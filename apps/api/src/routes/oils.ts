import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { computeLine, nextChange, oilReminder, plateKey, readShopSettings, techRateFor, techShare, type LineTech, type Pour, type SaleCar, type TechRate } from "@pos/shared";
import { audit, inTx, type Db, type Tx } from "../db";
import { HttpError, authenticate, requireDevice, requirePerm, type TokenPayload } from "../auth";
import { saveProduct } from "./catalog";
import { payrollCommission } from "./payroll";

/**
 * Oils shops. An oil is one product whose base unit is the loose litre; its sealed packs (1, 4,
 * 5 litres) are units of it marked as packs, each with its own barcode and price. Stock stays in
 * litres. A pack opened in the shop becomes an open container that loose sales are poured from;
 * «خلصت» closes one and writes what was left off as loss.
 *
 * Sealed packs on the shelf are worked out from the books: bought, less sold, less opened, plus
 * what a count found different.
 */

type Q = Pick<Tx, "query">;
const TZ = "Africa/Tripoli";
const uuid = z.string().uuid();
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

const rateOf = (kind: string | null, value: number | string | null): TechRate | null => (kind && Number(value) > 0 ? { kind: kind as TechRate["kind"], value: Number(value) } : null);

/** Sealed packs of each pack unit in a branch (or every branch). */
export async function sealedCounts(q: Q, tid: string, storeId: string | null, unitIds?: string[]): Promise<Map<string, number>> {
  const r = await q.query(
    `SELECT u.id,
       (COALESCE((SELECT sum(pl.qty_milli) FROM purchase_lines pl JOIN purchase_invoices pi ON pi.id = pl.invoice_id WHERE pl.unit_id = u.id AND ($2::uuid IS NULL OR pi.store_id = $2)), 0)
        - COALESCE((SELECT sum(sl.qty_milli) FROM sale_lines sl JOIN sales s ON s.id = sl.sale_id WHERE sl.unit_id = u.id AND ($2::uuid IS NULL OR s.store_id = $2)), 0)) / 1000
       - (SELECT count(*) FROM oil_containers c WHERE c.unit_id = u.id AND ($2::uuid IS NULL OR c.store_id = $2))
       + COALESCE((SELECT sum(pc.qty) FROM pack_counts pc WHERE pc.unit_id = u.id AND ($2::uuid IS NULL OR pc.store_id = $2)), 0) AS sealed
     FROM product_units u WHERE u.tenant_id = $1 AND u.is_pack AND ($3::uuid[] IS NULL OR u.id = ANY($3::uuid[]))`,
    [tid, storeId, unitIds ?? null],
  );
  return new Map(r.rows.map((x) => [x.id as string, Math.round(Number(x.sealed))]));
}

/** The open containers of a branch, as the till and the owner see them. */
async function openContainers(q: Q, tid: string, storeId: string | null) {
  const r = await q.query(
    `SELECT c.id, c.product_id, c.unit_id, c.store_id, c.size_milli, c.left_milli, c.cost_minor, c.opened_at, p.name AS product_name, COALESCE(u.name, 'عبوة') AS pack_name, st.name AS store_name, ob.name AS opened_by
     FROM oil_containers c JOIN products p ON p.id = c.product_id LEFT JOIN product_units u ON u.id = c.unit_id JOIN stores st ON st.id = c.store_id LEFT JOIN users ob ON ob.id = c.opened_by
     WHERE c.tenant_id = $1 AND c.closed_at IS NULL AND ($2::uuid IS NULL OR c.store_id = $2)
     ORDER BY p.name, c.left_milli`,
    [tid, storeId],
  );
  return r.rows.map((c) => ({
    id: c.id as string, productId: c.product_id as string, unitId: c.unit_id as string | null, storeId: c.store_id as string, storeName: c.store_name as string,
    productName: c.product_name as string, packName: c.pack_name as string, sizeMilli: Number(c.size_milli), leftMilli: Number(c.left_milli),
    costMinor: Number(c.cost_minor), openedAt: (c.opened_at as Date).toISOString(), openedBy: c.opened_by as string | null,
  }));
}

/** Opens a sealed pack: a new container holding all of it, at what a litre of the oil costs today. */
async function openContainer(tx: Q, a: { tid: string; storeId: string; id: string; productId: string; unitId: string; at: string; by: string | null; saleId?: string | null }) {
  const u = (await tx.query(
    // A litre of it costs what this pack cost when last bought (a gallon is cheaper a litre than a bottle), else the oil's cost.
    `SELECT u.factor_milli, u.is_pack, p.loose_mode,
       COALESCE((SELECT round(pl.unit_cost_minor * 1000.0 / u.factor_milli) FROM purchase_lines pl JOIN purchase_invoices pi ON pi.id = pl.invoice_id WHERE pl.unit_id = u.id ORDER BY pi.created_at DESC LIMIT 1), p.cost_minor) AS cost_minor
     FROM product_units u JOIN products p ON p.id = u.product_id WHERE u.id = $1 AND u.tenant_id = $2 AND u.product_id = $3`,
    [a.unitId, a.tid, a.productId],
  )).rows[0];
  if (!u) throw new HttpError(404, "العبوة غير موجودة");
  await tx.query(
    `INSERT INTO oil_containers (id, tenant_id, store_id, product_id, unit_id, size_milli, left_milli, cost_minor, opened_at, opened_by, sale_id)
     VALUES ($1,$2,$3,$4,$5,$6,$6,$7,LEAST($8::timestamptz, now()),$9,$10) ON CONFLICT (id) DO NOTHING`,
    [a.id, a.tid, a.storeId, a.productId, a.unitId, Number(u.factor_milli), Number(u.cost_minor), a.at, a.by, a.saleId ?? null],
  );
}

/** «خلصت»: the container is put away, and what was still in it is written off as loss. */
async function finishContainer(tx: Q, a: { tid: string; id: string; by: string | null; at?: string; note?: string | null }) {
  const c = (await tx.query(`SELECT * FROM oil_containers WHERE id = $1 AND tenant_id = $2 FOR UPDATE`, [a.id, a.tid])).rows[0];
  if (!c) throw new HttpError(404, "العبوة غير موجودة");
  if (c.closed_at) return { lossMilli: 0, already: true };
  const loss = Number(c.left_milli);
  await tx.query(`UPDATE oil_containers SET left_milli = 0, loss_milli = $2, closed_at = LEAST(COALESCE($3::timestamptz, now()), now()), closed_by = $4, note = COALESCE($5, note) WHERE id = $1`, [a.id, loss, a.at ?? null, a.by, a.note ?? null]);
  if (loss > 0) {
    await tx.query(
      `INSERT INTO stock_movements (tenant_id, store_id, product_id, qty_milli, kind, ref_id, note, user_id) VALUES ($1,$2,$3,$4,'adjust',$5,'فاقد فرط',$6)`,
      [a.tid, c.store_id, c.product_id, -loss, a.id, a.by],
    );
  }
  return { lossMilli: loss, already: false };
}

/**
 * A loose line of a sale, poured from the containers the till chose. A container the till opened
 * (offline too) is made here. Returns what the litres cost, from the containers they came from.
 */
export async function pourLine(tx: Q, a: { tid: string; who: TokenPayload; saleId: string; number: string; at: string; productId: string; name: string; pours: Pour[] }): Promise<number> {
  let cost = 0;
  const over: { container: string; asked: number; had: number }[] = [];
  for (const p of a.pours) {
    let c = (await tx.query(`SELECT id, left_milli, cost_minor, closed_at FROM oil_containers WHERE id = $1 AND tenant_id = $2 FOR UPDATE`, [p.containerId, a.tid])).rows[0];
    if (!c && p.unitId) {
      await openContainer(tx, { tid: a.tid, storeId: a.who.sid!, id: p.containerId, productId: a.productId, unitId: p.unitId, at: a.at, by: a.who.sub, saleId: a.saleId });
      c = (await tx.query(`SELECT id, left_milli, cost_minor, closed_at FROM oil_containers WHERE id = $1 FOR UPDATE`, [p.containerId])).rows[0];
    }
    if (!c) {
      // The till poured from a container the server never heard of, with no pack to make it from:
      // the sale stands, and the owner sees it.
      over.push({ container: p.containerId, asked: p.qtyMilli, had: 0 });
      const pc = (await tx.query(`SELECT cost_minor FROM products WHERE id = $1`, [a.productId])).rows[0];
      cost += Math.round((Number(pc?.cost_minor ?? 0) * p.qtyMilli) / 1000);
      continue;
    }
    const left = Number(c.left_milli);
    if (p.qtyMilli > left) over.push({ container: p.containerId, asked: p.qtyMilli, had: left });
    const after = Math.max(0, left - p.qtyMilli);
    await tx.query(`UPDATE oil_containers SET left_milli = $2::bigint, closed_at = CASE WHEN $2::bigint = 0 AND closed_at IS NULL THEN LEAST($3::timestamptz, now()) ELSE closed_at END WHERE id = $1`, [c.id, after, a.at]);
    const pourCost = Math.round((Number(c.cost_minor) * p.qtyMilli) / 1000);
    cost += pourCost;
    await tx.query(
      `INSERT INTO oil_pours (tenant_id, container_id, sale_id, product_id, qty_milli, cost_minor, created_at) VALUES ($1,$2,$3,$4,$5,$6,LEAST($7::timestamptz, now()))`,
      [a.tid, c.id, a.saleId, a.productId, p.qtyMilli, pourCost, a.at],
    );
  }
  if (over.length) await audit(tx as Tx, { tenantId: a.tid, userId: a.who.sub, deviceId: a.who.did, action: "oil.pour_over", entity: "sale", entityId: a.saleId, data: { sale: a.number, item: a.name, over } });
  return cost;
}

/** The car on a bill: its card made or brought up to date, and the visit written down. */
export async function saleCar(tx: Q, a: { tid: string; saleId: string; at: string; totalMinor: number; customerId: string | null; car: SaleCar; items: string }) {
  const c = a.car;
  const s = readShopSettings((await tx.query(`SELECT settings FROM tenants WHERE id = $1`, [a.tid])).rows[0]?.settings).oils;
  const key = plateKey(c.plate);
  const was = (await tx.query(`SELECT * FROM cars WHERE tenant_id = $1 AND (id = $2 OR plate_key = $3) ORDER BY (id = $2) DESC LIMIT 1 FOR UPDATE`, [a.tid, c.id, key])).rows[0];
  const intervalKm = c.intervalKm ?? (was?.interval_km as number | null) ?? s.intervalKm;
  const intervalMonths = c.intervalMonths ?? (was?.interval_months as number | null) ?? s.intervalMonths;
  const next = c.changed ? nextChange({ km: c.km ?? null, at: a.at, intervalKm, intervalMonths }) : null;
  const id = (was?.id as string | undefined) ?? c.id;
  if (!was) {
    await tx.query(
      `INSERT INTO cars (id, tenant_id, plate, plate_key, name, owner_name, phone, customer_id, oil_product_id, oil_qty_milli, filter_product_id, interval_km, interval_months, last_km, last_at, next_km, next_at, note)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)`,
      [id, a.tid, c.plate, key, c.name || null, c.ownerName || null, c.phone || null, a.customerId, c.oilProductId ?? null, c.oilQtyMilli ?? null, c.filterProductId ?? null,
        c.intervalKm ?? null, c.intervalMonths ?? null, c.km ?? null, c.changed ? a.at : null, next?.nextKm ?? null, next?.nextAt ?? null, c.note || null],
    );
  } else {
    await tx.query(
      `UPDATE cars SET plate = $2, name = COALESCE($3, name), owner_name = COALESCE($4, owner_name), phone = COALESCE($5, phone), customer_id = COALESCE($6, customer_id),
         oil_product_id = COALESCE($7, oil_product_id), oil_qty_milli = COALESCE($8, oil_qty_milli), filter_product_id = COALESCE($9, filter_product_id),
         interval_km = COALESCE($10, interval_km), interval_months = COALESCE($11, interval_months), note = COALESCE($12, note),
         last_km = CASE WHEN $13::boolean THEN COALESCE($14, last_km) ELSE last_km END,
         last_at = CASE WHEN $13::boolean AND (last_at IS NULL OR last_at < $15::timestamptz) THEN $15::timestamptz ELSE last_at END,
         next_km = CASE WHEN $13::boolean AND (last_at IS NULL OR last_at < $15::timestamptz) THEN $16 ELSE next_km END,
         next_at = CASE WHEN $13::boolean AND (last_at IS NULL OR last_at < $15::timestamptz) THEN $17::date ELSE next_at END,
         reminded_at = CASE WHEN $13::boolean THEN NULL ELSE reminded_at END,
         updated_at = now()
       WHERE id = $1`,
      [id, c.plate, c.name || null, c.ownerName || null, c.phone || null, a.customerId, c.oilProductId ?? null, c.oilQtyMilli ?? null, c.filterProductId ?? null,
        c.intervalKm ?? null, c.intervalMonths ?? null, c.note || null, !!c.changed, c.km ?? null, a.at, next?.nextKm ?? null, next?.nextAt ?? null],
    );
  }
  await tx.query(
    `INSERT INTO car_visits (tenant_id, car_id, sale_id, km, changed, items, total_minor, at) VALUES ($1,$2,$3,$4,$5,$6,$7,LEAST($8::timestamptz, now())) ON CONFLICT (sale_id) DO NOTHING`,
    [a.tid, id, a.saleId, c.km ?? null, !!c.changed, a.items.slice(0, 500), a.totalMinor, a.at],
  );
}

/**
 * The technicians' shares of the service lines on a bill. The share is worked out on the fee the
 * customer really paid for the service (after its discount and its part of the bill's discount, without tax).
 */
export async function saleShares(tx: Q, a: {
  tid: string; storeId: string | null; saleId: string; number: string; at: string; by: string; invoiceFactor: number;
  lines: { lineId: string; productId: string; name: string; qtyMilli: number; priceMinor: number; discountMinor: number; promoMinor: number; taxBp: number; techs: LineTech[] }[];
}) {
  const lines = a.lines.filter((l) => l.techs.length);
  if (!lines.length) return;
  const productIds = [...new Set(lines.map((l) => l.productId))];
  const userIds = [...new Set(lines.flatMap((l) => l.techs.map((t) => t.userId)))];
  const prods = new Map((await tx.query(`SELECT id, is_service, tech_kind, tech_value FROM products WHERE tenant_id = $1 AND id = ANY($2::uuid[])`, [a.tid, productIds])).rows.map((r) => [r.id as string, r]));
  const users = new Map((await tx.query(`SELECT id, tech_kind, tech_value FROM users WHERE tenant_id = $1 AND id = ANY($2::uuid[])`, [a.tid, userIds])).rows.map((r) => [r.id as string, r]));
  const overrides = new Map((await tx.query(`SELECT user_id, product_id, kind, value FROM technician_rates WHERE tenant_id = $1 AND user_id = ANY($2::uuid[]) AND product_id = ANY($3::uuid[])`, [a.tid, userIds, productIds])).rows.map((r) => [`${r.user_id}:${r.product_id}`, rateOf(r.kind, r.value)]));
  const per = new Map<string, number>();
  for (const l of lines) {
    const p = prods.get(l.productId);
    if (!p?.is_service) continue;
    const t = computeLine(l);
    const base = Math.round((t.total - t.tax) * a.invoiceFactor);
    for (const tech of l.techs) {
      const u = users.get(tech.userId);
      if (!u) continue;
      const rate = techRateFor(overrides.get(`${tech.userId}:${l.productId}`), rateOf(p.tech_kind, p.tech_value), rateOf(u.tech_kind, u.tech_value));
      const amount = techShare(rate, base, l.qtyMilli, tech.partBp);
      await tx.query(
        `INSERT INTO technician_shares (tenant_id, store_id, sale_id, line_id, user_id, product_id, name, qty_milli, base_minor, part_bp, amount_minor, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,LEAST($12::timestamptz, now()))`,
        [a.tid, a.storeId, a.saleId, l.lineId, tech.userId, l.productId, l.name, l.qtyMilli, Math.round((base * tech.partBp) / 10000), tech.partBp, amount, a.at],
      );
      per.set(tech.userId, (per.get(tech.userId) ?? 0) + amount);
    }
  }
  for (const [userId, amount] of per) await payrollCommission(tx, { tid: a.tid, userId, saleId: a.saleId, number: a.number, amountMinor: amount, createdAt: a.at, by: a.by });
}

/** A service coming back: each technician gives back the same part of their share. */
export async function returnShares(tx: Q, a: { tid: string; storeId: string | null; returnId: string; number: string; by: string; lines: { origLineId: string; lineId: string; fraction: number }[] }) {
  const per = new Map<string, number>();
  for (const l of a.lines) {
    const rows = (await tx.query(`SELECT user_id, product_id, name, qty_milli, base_minor, part_bp, amount_minor FROM technician_shares WHERE line_id = $1 AND amount_minor > 0`, [l.origLineId])).rows;
    for (const r of rows) {
      const back = Math.round(Number(r.amount_minor) * l.fraction);
      if (back <= 0) continue;
      await tx.query(
        `INSERT INTO technician_shares (tenant_id, store_id, sale_id, line_id, user_id, product_id, name, qty_milli, base_minor, part_bp, amount_minor)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [a.tid, a.storeId, a.returnId, l.lineId, r.user_id, r.product_id, r.name, -Math.round(Number(r.qty_milli) * l.fraction), -Math.round(Number(r.base_minor) * l.fraction), r.part_bp, -back],
      );
      per.set(r.user_id, (per.get(r.user_id) ?? 0) + back);
    }
  }
  const at = new Date().toISOString();
  for (const [userId, amount] of per) await payrollCommission(tx, { tid: a.tid, userId, saleId: a.returnId, number: a.number, amountMinor: amount, createdAt: at, by: a.by, back: true });
}

const packSchema = z.object({
  id: uuid.optional(),
  name: z.string().trim().min(1).max(40),
  sizeMilli: z.number().int().min(50).max(1_000_000),
  priceMinor: z.number().int().min(0),
  barcode: z.string().trim().max(64).optional().default(""),
  /** "pack" mode: a loose litre poured from this pack costs this much. */
  loosePriceMinor: z.number().int().min(0).nullable().optional(),
});
const oilSchema = z.object({
  name: z.string().trim().min(1).max(200),
  categoryId: uuid.nullable().optional(),
  /** What a litre costs the shop (worked out from the pack's cost when bought). */
  costMinor: z.number().int().min(0).default(0),
  looseMode: z.enum(["fixed", "pack"]).default("fixed"),
  /** The loose litre's price ("fixed" mode, and the fallback in "pack" mode). */
  loosePriceMinor: z.number().int().min(0),
  minStockMilli: z.number().int().min(0).default(0),
  location: z.string().trim().max(60).nullable().optional(),
  packs: z.array(packSchema).max(8).default([]),
});

export async function oilRoutes(app: FastifyInstance) {
  const products = { preHandler: requirePerm("products") };
  const reports = { preHandler: requirePerm("reports") };

  /** The oils, each with its packs, what is sealed on the shelf and what is open. */
  app.get("/oils/products", products, async (req) => {
    const q = z.object({ storeId: uuid.optional() }).parse(req.query);
    const tid = req.user.tid;
    const ps = (await app.db.query(
      `SELECT p.id, p.name, p.category_id, p.cost_minor, p.loose_mode, p.min_stock_milli, p.location, p.active,
         COALESCE((SELECT sum(m.qty_milli) FROM stock_movements m WHERE m.product_id = p.id AND ($2::uuid IS NULL OR m.store_id = $2)), 0)::bigint AS stock_milli,
         (SELECT json_agg(json_build_object('id', u.id, 'name', u.name, 'factorMilli', u.factor_milli, 'priceMinor', u.price_minor, 'isBase', u.is_base, 'isPack', u.is_pack, 'loosePriceMinor', u.loose_price_minor,
            'barcode', (SELECT min(b.code) FROM barcodes b WHERE b.unit_id = u.id)) ORDER BY u.is_base DESC, u.factor_milli) FROM product_units u WHERE u.product_id = p.id) AS units
       FROM products p WHERE p.tenant_id = $1 AND p.loose_mode IS NOT NULL ORDER BY p.active DESC, p.name`,
      [tid, q.storeId ?? null],
    )).rows;
    const sealed = await sealedCounts(app.db, tid, q.storeId ?? null);
    const open = await openContainers(app.db, tid, q.storeId ?? null);
    return ps.map((p) => ({
      id: p.id, name: p.name, categoryId: p.category_id, costMinor: Number(p.cost_minor), looseMode: p.loose_mode, minStockMilli: Number(p.min_stock_milli), location: p.location, active: p.active,
      stockMilli: Number(p.stock_milli),
      units: (p.units ?? []).map((u: Record<string, unknown>) => ({ ...u, factorMilli: Number(u.factorMilli), priceMinor: Number(u.priceMinor), loosePriceMinor: u.loosePriceMinor == null ? null : Number(u.loosePriceMinor), sealed: u.isPack ? sealed.get(u.id as string) ?? 0 : null })),
      open: open.filter((c) => c.productId === p.id),
    }));
  });

  /** Adds or changes an oil: the loose litre as its base unit, and its sealed packs. */
  app.post("/oils/products", products, async (req) => {
    const b = z.object({ id: uuid.optional() }).passthrough().parse(req.body);
    const o = oilSchema.parse(req.body);
    const tid = req.user.tid;
    const id = await inTx(app.db, async (tx) => {
      let units: { id?: string; name: string; factorMilli: number; priceMinor: number; isBase: boolean; barcodes: string[] }[];
      const old = b.id ? (await tx.query(`SELECT id, is_base, is_pack FROM product_units WHERE product_id = $1 AND tenant_id = $2`, [b.id, tid])).rows : [];
      if (b.id && !old.length) throw new HttpError(404, "الصنف غير موجود");
      const base = old.find((u) => u.is_base);
      const keepBase = (await tx.query(`SELECT array_agg(b.code) AS codes FROM barcodes b WHERE b.unit_id = $1`, [base?.id ?? null])).rows[0]?.codes ?? [];
      units = [{ ...(base ? { id: base.id } : {}), name: "لتر فرط", factorMilli: 1000, priceMinor: o.loosePriceMinor, isBase: true, barcodes: keepBase }];
      for (const p of o.packs) units.push({ ...(p.id && old.some((u) => u.id === p.id) ? { id: p.id } : {}), name: p.name, factorMilli: p.sizeMilli, priceMinor: p.priceMinor, isBase: false, barcodes: p.barcode ? [p.barcode] : [] });
      // Other units the oil had (a carton of 12 bottles) stay as they are.
      const others = b.id ? (await tx.query(
        `SELECT u.id, u.name, u.factor_milli, u.price_minor, COALESCE((SELECT array_agg(code) FROM barcodes WHERE unit_id = u.id), '{}') AS codes FROM product_units u WHERE u.product_id = $1 AND NOT u.is_base AND NOT u.is_pack`, [b.id],
      )).rows : [];
      for (const x of others) units.push({ id: x.id, name: x.name, factorMilli: Number(x.factor_milli), priceMinor: Number(x.price_minor), isBase: false, barcodes: x.codes });
      const current = b.id ? (await tx.query(`SELECT sku, tax_bp, quick, track_expiry FROM products WHERE id = $1`, [b.id])).rows[0] : null;
      const pid = await saveProduct(tx, tid, b.id ?? null, {
        name: o.name, sku: current?.sku ?? null, categoryId: o.categoryId ?? null, costMinor: o.costMinor, minStockMilli: o.minStockMilli, location: o.location ?? null,
        taxBp: current?.tax_bp ?? 0, quick: current?.quick ?? false, trackExpiry: current?.track_expiry ?? false, units,
      });
      await tx.query(`UPDATE products SET loose_mode = $2, updated_at = now() WHERE id = $1`, [pid, o.looseMode]);
      // Which units are the packs: matched by size and name, as saved.
      const saved = (await tx.query(`SELECT id, name, factor_milli, is_base FROM product_units WHERE product_id = $1`, [pid])).rows;
      for (const u of saved) {
        const p = o.packs.find((x) => x.name === u.name && x.sizeMilli === Number(u.factor_milli));
        await tx.query(`UPDATE product_units SET is_pack = $2, loose_price_minor = $3 WHERE id = $1`, [u.id, !!p && !u.is_base, p?.loosePriceMinor ?? null]);
      }
      await audit(tx, { tenantId: tid, userId: req.user.sub, action: b.id ? "oil.update" : "oil.create", entity: "product", entityId: pid, data: { name: o.name, mode: o.looseMode, packs: o.packs.length } });
      return pid;
    });
    return { id };
  });

  /** An item already in the catalog becomes an oil sold loose (its base unit must be the litre). */
  app.post("/oils/products/:id/loose", products, async (req) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    const b = z.object({ looseMode: z.enum(["fixed", "pack"]).nullable(), packUnitIds: z.array(uuid).max(8).default([]) }).parse(req.body);
    await inTx(app.db, async (tx) => {
      const r = await tx.query(`UPDATE products SET loose_mode = $3, updated_at = now() WHERE id = $1 AND tenant_id = $2 RETURNING id`, [id, req.user.tid, b.looseMode]);
      if (!r.rowCount) throw new HttpError(404, "الصنف غير موجود");
      await tx.query(`UPDATE product_units SET is_pack = (id = ANY($2::uuid[]) AND NOT is_base) WHERE product_id = $1`, [id, b.packUnitIds]);
    });
    return { ok: true };
  });

  /** The till: this branch's open containers and sealed packs, kept on the device for working offline. */
  app.get("/sync/containers", { preHandler: requireDevice }, async (req) => {
    const open = await openContainers(app.db, req.user.tid, req.user.sid ?? null);
    const sealed = await sealedCounts(app.db, req.user.tid, req.user.sid ?? null);
    return { open: open.map(({ costMinor: _c, storeName: _s, ...c }) => c), sealed: Object.fromEntries(sealed) };
  });

  /** The till opened a pack, or finished one («خلصت»), maybe while offline. */
  app.post("/oils/containers/events", { preHandler: requireDevice }, async (req) => {
    const b = z.object({
      events: z.array(z.object({ id: uuid, action: z.enum(["open", "finish"]), productId: uuid.optional(), unitId: uuid.optional(), at: z.string().datetime(), note: z.string().max(200).optional() })).min(1).max(100),
    }).parse(req.body);
    const done: { id: string; lossMilli?: number }[] = [];
    await inTx(app.db, async (tx) => {
      for (const e of b.events) {
        if (e.action === "open") {
          if (!e.productId || !e.unitId) throw new HttpError(400, "اختار العبوة");
          await openContainer(tx, { tid: req.user.tid, storeId: req.user.sid!, id: e.id, productId: e.productId, unitId: e.unitId, at: e.at, by: req.user.sub });
          done.push({ id: e.id });
        } else {
          const exists = (await tx.query(`SELECT 1 FROM oil_containers WHERE id = $1 AND tenant_id = $2`, [e.id, req.user.tid])).rowCount;
          if (!exists) { done.push({ id: e.id, lossMilli: 0 }); continue; }
          const r = await finishContainer(tx, { tid: req.user.tid, id: e.id, by: req.user.sub, at: e.at, note: e.note });
          done.push({ id: e.id, lossMilli: r.lossMilli });
        }
      }
    });
    return { done };
  });

  /** The owner's list: open containers in every branch (or one), and the last ones closed. */
  app.get("/oils/containers", products, async (req) => {
    const q = z.object({ storeId: uuid.optional() }).parse(req.query);
    const open = await openContainers(app.db, req.user.tid, q.storeId ?? null);
    const closed = (await app.db.query(
      `SELECT c.id, p.name AS product_name, COALESCE(u.name, 'عبوة') AS pack_name, c.size_milli, c.loss_milli, c.cost_minor, c.opened_at, c.closed_at, cb.name AS closed_by, st.name AS store_name,
         COALESCE((SELECT sum(qty_milli) FROM oil_pours op WHERE op.container_id = c.id), 0)::bigint AS sold_milli
       FROM oil_containers c JOIN products p ON p.id = c.product_id LEFT JOIN product_units u ON u.id = c.unit_id LEFT JOIN users cb ON cb.id = c.closed_by JOIN stores st ON st.id = c.store_id
       WHERE c.tenant_id = $1 AND c.closed_at IS NOT NULL AND ($2::uuid IS NULL OR c.store_id = $2) ORDER BY c.closed_at DESC LIMIT 100`,
      [req.user.tid, q.storeId ?? null],
    )).rows.map((c) => ({ ...c, size_milli: Number(c.size_milli), loss_milli: Number(c.loss_milli), cost_minor: Number(c.cost_minor), sold_milli: Number(c.sold_milli) }));
    return { open, closed };
  });

  app.post("/oils/containers", products, async (req) => {
    const b = z.object({ storeId: uuid, productId: uuid, unitId: uuid }).parse(req.body);
    const st = await app.db.query(`SELECT 1 FROM stores WHERE id = $1 AND tenant_id = $2`, [b.storeId, req.user.tid]);
    if (!st.rowCount) throw new HttpError(404, "الفرع غير موجود");
    const id = crypto.randomUUID();
    await inTx(app.db, (tx) => openContainer(tx, { tid: req.user.tid, storeId: b.storeId, id, productId: b.productId, unitId: b.unitId, at: new Date().toISOString(), by: req.user.sub }));
    return { id };
  });

  app.post("/oils/containers/:id/finish", products, async (req) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    const b = z.object({ note: z.string().max(200).optional() }).parse(req.body ?? {});
    return inTx(app.db, (tx) => finishContainer(tx, { tid: req.user.tid, id, by: req.user.sub, note: b.note ?? null }));
  });

  /** Sealed packs counted on the shelf: the difference from the books is written down. */
  app.post("/oils/pack-count", products, async (req) => {
    const b = z.object({ storeId: uuid, counts: z.array(z.object({ unitId: uuid, counted: z.number().int().min(0).max(1_000_000) })).min(1).max(200), note: z.string().max(200).optional() }).parse(req.body);
    const tid = req.user.tid;
    const changed = await inTx(app.db, async (tx) => {
      const now = await sealedCounts(tx, tid, b.storeId, b.counts.map((c) => c.unitId));
      let n = 0;
      for (const c of b.counts) {
        if (!now.has(c.unitId)) continue;
        const diff = c.counted - (now.get(c.unitId) ?? 0);
        if (!diff) continue;
        await tx.query(`INSERT INTO pack_counts (tenant_id, store_id, unit_id, qty, note, user_id) VALUES ($1,$2,$3,$4,$5,$6)`, [tid, b.storeId, c.unitId, diff, b.note ?? "جرد العبوات", req.user.sub]);
        n++;
      }
      return n;
    });
    return { changed };
  });

  /** Loose against sealed, loose profit, loss, and what is open and sealed now. */
  app.get("/oils/report", reports, async (req) => {
    const q = z.object({ storeId: uuid.optional(), from: day, to: day }).parse(req.query);
    const tid = req.user.tid;
    const args = [tid, q.storeId ?? null, q.from, q.to];
    const inRange = `s.tenant_id = $1 AND ($2::uuid IS NULL OR s.store_id = $2) AND (s.created_at AT TIME ZONE '${TZ}')::date BETWEEN $3::date AND $4::date`;
    const [loose, packs, loss, byProduct] = await Promise.all([
      app.db.query(
        `SELECT COALESCE(sum(l.qty_milli), 0)::bigint AS qty_milli, COALESCE(sum(l.total_minor), 0)::bigint AS total_minor, COALESCE(sum(l.total_minor - l.cost_minor), 0)::bigint AS profit_minor, count(DISTINCT s.id)::int AS bills
         FROM sale_lines l JOIN sales s ON s.id = l.sale_id JOIN product_units u ON u.id = l.unit_id JOIN products p ON p.id = l.product_id
         WHERE ${inRange} AND p.loose_mode IS NOT NULL AND u.is_base`, args),
      app.db.query(
        `SELECT u.id, p.name AS product_name, u.name AS pack_name, u.factor_milli, COALESCE(sum(l.qty_milli), 0)::bigint AS qty_milli, COALESCE(sum(l.total_minor), 0)::bigint AS total_minor, COALESCE(sum(l.total_minor - l.cost_minor), 0)::bigint AS profit_minor
         FROM sale_lines l JOIN sales s ON s.id = l.sale_id JOIN product_units u ON u.id = l.unit_id JOIN products p ON p.id = l.product_id
         WHERE ${inRange} AND u.is_pack GROUP BY u.id, p.name, u.name, u.factor_milli ORDER BY sum(l.total_minor) DESC`, args),
      app.db.query(
        `SELECT p.name AS product_name, COALESCE(u.name, 'عبوة') AS pack_name, c.loss_milli, c.cost_minor, c.closed_at
         FROM oil_containers c JOIN products p ON p.id = c.product_id LEFT JOIN product_units u ON u.id = c.unit_id
         WHERE c.tenant_id = $1 AND ($2::uuid IS NULL OR c.store_id = $2) AND c.loss_milli > 0 AND (c.closed_at AT TIME ZONE '${TZ}')::date BETWEEN $3::date AND $4::date ORDER BY c.closed_at DESC`, args),
      app.db.query(
        `SELECT p.id, p.name,
           COALESCE(sum(l.qty_milli * u.factor_milli / 1000) FILTER (WHERE u.is_base), 0)::bigint AS loose_milli,
           COALESCE(sum(l.total_minor) FILTER (WHERE u.is_base), 0)::bigint AS loose_minor,
           COALESCE(sum(l.total_minor - l.cost_minor) FILTER (WHERE u.is_base), 0)::bigint AS loose_profit_minor,
           COALESCE(sum(l.qty_milli * u.factor_milli / 1000) FILTER (WHERE NOT u.is_base), 0)::bigint AS sealed_milli,
           COALESCE(sum(l.total_minor) FILTER (WHERE NOT u.is_base), 0)::bigint AS sealed_minor,
           COALESCE(sum(l.total_minor - l.cost_minor) FILTER (WHERE NOT u.is_base), 0)::bigint AS sealed_profit_minor
         FROM sale_lines l JOIN sales s ON s.id = l.sale_id JOIN product_units u ON u.id = l.unit_id JOIN products p ON p.id = l.product_id
         WHERE ${inRange} AND p.loose_mode IS NOT NULL GROUP BY p.id, p.name ORDER BY sum(l.total_minor) DESC`, args),
    ]);
    const n = (r: Record<string, unknown>) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, /_(milli|minor)$/.test(k) ? Number(v) : v]));
    const lossRows = loss.rows.map((r) => ({ ...n(r), loss_milli: Number(r.loss_milli), value_minor: Math.round((Number(r.loss_milli) * Number(r.cost_minor)) / 1000) }));
    const open = await openContainers(app.db, tid, q.storeId ?? null);
    const sealed = await sealedCounts(app.db, tid, q.storeId ?? null);
    const units = (await app.db.query(`SELECT u.id, u.name, u.factor_milli, p.name AS product_name FROM product_units u JOIN products p ON p.id = u.product_id WHERE u.tenant_id = $1 AND u.is_pack AND p.active ORDER BY p.name, u.factor_milli`, [tid])).rows;
    return {
      loose: n(loose.rows[0]),
      packs: packs.rows.map(n),
      loss: { rows: lossRows, milli: lossRows.reduce((a, r) => a + Number(r.loss_milli), 0), valueMinor: lossRows.reduce((a, r) => a + r.value_minor, 0) },
      byProduct: byProduct.rows.map(n),
      open: open.map((c) => ({ ...c, valueMinor: Math.round((c.leftMilli * c.costMinor) / 1000) })),
      sealed: units.map((u) => ({ unitId: u.id, name: u.name, productName: u.product_name, sizeMilli: Number(u.factor_milli), sealed: sealed.get(u.id) ?? 0 })),
    };
  });

  // ---- Cars ----

  /** The till's list of cars (plates, owners, the oil each takes), for finding one offline. */
  app.get("/sync/cars", { preHandler: requireDevice }, async (req) => {
    const r = await app.db.query(
      `SELECT id, plate, name, owner_name, phone, customer_id, oil_product_id, oil_qty_milli, filter_product_id, interval_km, interval_months, last_km, last_at, next_km, to_char(next_at, 'YYYY-MM-DD') AS next_at
       FROM cars WHERE tenant_id = $1 ORDER BY updated_at DESC LIMIT 20000`,
      [req.user.tid],
    );
    return r.rows.map(carOut);
  });

  /** The owner's list of cars: search, due soon, overdue. */
  app.get("/cars", { preHandler: requirePerm("customers") }, async (req) => {
    const q = z.object({ q: z.string().max(60).optional(), due: z.enum(["all", "soon", "late"]).default("all") }).parse(req.query);
    const s = readShopSettings((await app.db.query(`SELECT settings FROM tenants WHERE id = $1`, [req.user.tid])).rows[0]?.settings).oils;
    const today = (await app.db.query(`SELECT (now() AT TIME ZONE '${TZ}')::date::text AS d`)).rows[0].d as string;
    const like = q.q ? `%${q.q.trim()}%` : null;
    const r = await app.db.query(
      `SELECT c.*, to_char(c.next_at, 'YYYY-MM-DD') AS next_at, op.name AS oil_name, fp.name AS filter_name,
         (SELECT count(*) FROM car_visits v WHERE v.car_id = c.id)::int AS visits
       FROM cars c LEFT JOIN products op ON op.id = c.oil_product_id LEFT JOIN products fp ON fp.id = c.filter_product_id
       WHERE c.tenant_id = $1
         AND ($2::text IS NULL OR c.plate ILIKE $2 OR c.plate_key ILIKE $3 OR c.name ILIKE $2 OR c.owner_name ILIKE $2 OR c.phone ILIKE $2)
         AND ($4 = 'all' OR ($4 = 'late' AND c.next_at < $5::date) OR ($4 = 'soon' AND c.next_at <= $5::date + $6::int))
       ORDER BY CASE WHEN $4 = 'all' THEN NULL ELSE c.next_at END, c.updated_at DESC LIMIT 500`,
      [req.user.tid, like, like ? `%${plateKey(q.q!)}%` : null, q.due, today, s.remindDays],
    );
    return { today, remindDays: s.remindDays, cars: r.rows.map((c) => ({ ...carOut(c), oilName: c.oil_name, filterName: c.filter_name, visits: c.visits, remindedAt: c.reminded_at, note: c.note })) };
  });

  app.get("/cars/:id", { preHandler: requirePerm("customers") }, async (req) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    const c = (await app.db.query(`SELECT c.*, to_char(c.next_at, 'YYYY-MM-DD') AS next_at, op.name AS oil_name, fp.name AS filter_name FROM cars c LEFT JOIN products op ON op.id = c.oil_product_id LEFT JOIN products fp ON fp.id = c.filter_product_id WHERE c.id = $1 AND c.tenant_id = $2`, [id, req.user.tid])).rows[0];
    if (!c) throw new HttpError(404, "السيارة غير موجودة");
    const visits = (await app.db.query(
      `SELECT v.id, v.km, v.changed, v.items, v.total_minor, v.at, s.number, s.id AS sale_id FROM car_visits v LEFT JOIN sales s ON s.id = v.sale_id WHERE v.car_id = $1 ORDER BY v.at DESC LIMIT 200`, [id],
    )).rows.map((v) => ({ ...v, total_minor: Number(v.total_minor) }));
    return { ...carOut(c), oilName: c.oil_name, filterName: c.filter_name, note: c.note, remindedAt: c.reminded_at, visits };
  });

  app.put("/cars/:id", { preHandler: requirePerm("customers") }, async (req) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    const b = z.object({
      plate: z.string().trim().min(1).max(30), name: z.string().trim().max(80).nullable().optional(), ownerName: z.string().trim().max(120).nullable().optional(), phone: z.string().trim().max(30).nullable().optional(),
      oilProductId: uuid.nullable().optional(), oilQtyMilli: z.number().int().min(0).max(100_000).nullable().optional(), filterProductId: uuid.nullable().optional(),
      intervalKm: z.number().int().min(0).max(100_000).nullable().optional(), intervalMonths: z.number().int().min(0).max(36).nullable().optional(),
      lastKm: z.number().int().min(0).nullable().optional(), nextKm: z.number().int().min(0).nullable().optional(), nextAt: day.nullable().optional(), note: z.string().max(300).nullable().optional(),
    }).parse(req.body);
    try {
      const r = await app.db.query(
        `INSERT INTO cars (id, tenant_id, plate, plate_key, name, owner_name, phone, oil_product_id, oil_qty_milli, filter_product_id, interval_km, interval_months, last_km, next_km, next_at, note)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
         ON CONFLICT (id) DO UPDATE SET plate = $3, plate_key = $4, name = $5, owner_name = $6, phone = $7, oil_product_id = $8, oil_qty_milli = $9, filter_product_id = $10,
           interval_km = $11, interval_months = $12, last_km = $13, next_km = $14, next_at = $15, note = $16, updated_at = now()
         WHERE cars.tenant_id = $2 RETURNING id`,
        [id, req.user.tid, b.plate, plateKey(b.plate), b.name ?? null, b.ownerName ?? null, b.phone ?? null, b.oilProductId ?? null, b.oilQtyMilli ?? null, b.filterProductId ?? null,
          b.intervalKm ?? null, b.intervalMonths ?? null, b.lastKm ?? null, b.nextKm ?? null, b.nextAt ?? null, b.note ?? null],
      );
      if (!r.rowCount) throw new HttpError(404, "السيارة غير موجودة");
    } catch (e) {
      if ((e as { code?: string }).code === "23505") throw new HttpError(409, "اللوحة هذي مسجلة لسيارة ثانية");
      throw e;
    }
    return { id };
  });

  /** The WhatsApp reminder was sent: kept so the list shows it, until the next change. */
  app.post("/cars/:id/reminded", { preHandler: requirePerm("customers") }, async (req) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    await app.db.query(`UPDATE cars SET reminded_at = now() WHERE id = $1 AND tenant_id = $2`, [id, req.user.tid]);
    return { ok: true };
  });

  /** The reminder's text for one car, filled in. */
  app.get("/cars/:id/reminder", { preHandler: requirePerm("customers") }, async (req) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    const t = (await app.db.query(`SELECT name, settings FROM tenants WHERE id = $1`, [req.user.tid])).rows[0];
    const s = readShopSettings(t?.settings).oils;
    const c = (await app.db.query(`SELECT *, to_char(next_at, 'DD/MM/YYYY') AS next_txt, to_char(last_at AT TIME ZONE '${TZ}', 'DD/MM/YYYY') AS last_txt FROM cars WHERE id = $1 AND tenant_id = $2`, [id, req.user.tid])).rows[0];
    if (!c) throw new HttpError(404, "السيارة غير موجودة");
    const due = [c.next_txt ? `يوم ${c.next_txt}` : "", c.next_km ? `أو عند ${Number(c.next_km).toLocaleString("en")} كم` : ""].filter(Boolean).join(" ") || "قرّب";
    const last = [c.last_txt ?? "", c.last_km ? `عند ${Number(c.last_km).toLocaleString("en")} كم` : ""].filter(Boolean).join(" ") || "—";
    return { phone: c.phone, text: oilReminder(s.reminder, { name: c.owner_name || "", car: c.name || "", plate: c.plate, due, last, shop: t.name }) };
  });

  // ---- Technicians ----

  /** The till's technicians, to pick who did a service. */
  app.get("/technicians", { preHandler: authenticate }, async (req) => {
    const r = await app.db.query(`SELECT id, name FROM users WHERE tenant_id = $1 AND active AND technician ORDER BY name`, [req.user.tid]);
    return r.rows;
  });

  /** Each technician's month: cars, services, what they brought in, their share, paid and left. */
  app.get("/technicians/board", { preHandler: requirePerm("payroll") }, async (req) => {
    const q = z.object({ month: z.string().regex(/^\d{4}-\d{2}$/).optional() }).parse(req.query);
    const month = q.month ?? (await app.db.query(`SELECT to_char(now() AT TIME ZONE '${TZ}', 'YYYY-MM') AS m`)).rows[0].m;
    const r = await app.db.query(
      `SELECT u.id, u.name, u.phone, u.job_title, u.active, u.salary_minor, u.tech_kind, u.tech_value, u.pin_hash IS NOT NULL AS has_pin,
         COALESCE(sum(t.amount_minor), 0)::bigint AS share_minor,
         COALESCE(sum(t.base_minor) FILTER (WHERE t.amount_minor >= 0), 0)::bigint - COALESCE(-sum(t.base_minor) FILTER (WHERE t.amount_minor < 0), 0)::bigint AS base_minor,
         count(DISTINCT t.sale_id) FILTER (WHERE t.amount_minor >= 0)::int AS bills,
         COALESCE(sum(t.qty_milli), 0)::bigint AS qty_milli,
         (SELECT count(DISTINCT v.car_id) FROM car_visits v WHERE v.sale_id IN (SELECT ts.sale_id FROM technician_shares ts WHERE ts.user_id = u.id AND to_char(ts.created_at AT TIME ZONE '${TZ}', 'YYYY-MM') = $2))::int AS cars,
         COALESCE((SELECT sum(e.amount_minor) FROM payroll_entries e WHERE e.user_id = u.id AND e.kind = 'payment' AND e.month = ($2 || '-01')::date), 0)::bigint AS paid_minor,
         COALESCE((SELECT sum(e.amount_minor) FROM payroll_entries e WHERE e.user_id = u.id AND e.kind = 'advance' AND e.month = ($2 || '-01')::date), 0)::bigint AS advance_minor
       FROM users u LEFT JOIN technician_shares t ON t.user_id = u.id AND to_char(t.created_at AT TIME ZONE '${TZ}', 'YYYY-MM') = $2
       WHERE u.tenant_id = $1 AND (u.technician OR t.id IS NOT NULL)
       GROUP BY u.id ORDER BY u.active DESC, u.name`,
      [req.user.tid, month],
    );
    return {
      month,
      technicians: r.rows.map((x) => ({
        id: x.id, name: x.name, phone: x.phone, jobTitle: x.job_title, active: x.active, hasPin: x.has_pin, salaryMinor: Number(x.salary_minor), rate: rateOf(x.tech_kind, x.tech_value),
        shareMinor: Number(x.share_minor), baseMinor: Number(x.base_minor), bills: x.bills, cars: x.cars, qtyMilli: Number(x.qty_milli), paidMinor: Number(x.paid_minor), advanceMinor: Number(x.advance_minor),
      })),
    };
  });

  /** One technician's month, service by service: for the statement on paper or WhatsApp. */
  app.get("/technicians/:id/statement", { preHandler: requirePerm("payroll") }, async (req) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    const q = z.object({ month: z.string().regex(/^\d{4}-\d{2}$/) }).parse(req.query);
    const u = (await app.db.query(`SELECT id, name, phone, job_title FROM users WHERE id = $1 AND tenant_id = $2`, [id, req.user.tid])).rows[0];
    if (!u) throw new HttpError(404, "الفني غير موجود");
    const rows = (await app.db.query(
      `SELECT t.id, t.created_at, t.name, t.qty_milli, t.base_minor, t.part_bp, t.amount_minor, s.number, s.kind, c.plate, c.name AS car
       FROM technician_shares t JOIN sales s ON s.id = t.sale_id
       LEFT JOIN car_visits v ON v.sale_id = COALESCE(s.original_sale_id, s.id) LEFT JOIN cars c ON c.id = v.car_id
       WHERE t.tenant_id = $1 AND t.user_id = $2 AND to_char(t.created_at AT TIME ZONE '${TZ}', 'YYYY-MM') = $3 ORDER BY t.created_at`,
      [req.user.tid, id, q.month],
    )).rows.map((r) => ({ ...r, qty_milli: Number(r.qty_milli), base_minor: Number(r.base_minor), amount_minor: Number(r.amount_minor) }));
    const pay = (await app.db.query(
      `SELECT kind, COALESCE(sum(amount_minor), 0)::bigint AS amount_minor FROM payroll_entries WHERE user_id = $1 AND month = ($2 || '-01')::date GROUP BY kind`, [id, q.month],
    )).rows;
    const k = (x: string) => Number(pay.find((p) => p.kind === x)?.amount_minor ?? 0);
    return {
      technician: { id: u.id, name: u.name, phone: u.phone, jobTitle: u.job_title }, month: q.month, rows,
      shareMinor: rows.reduce((a, r) => a + r.amount_minor, 0), baseMinor: rows.reduce((a, r) => a + r.base_minor, 0),
      paidMinor: k("payment"), advanceMinor: k("advance"),
    };
  });

  const techSchema = z.object({
    name: z.string().trim().min(2).max(80),
    phone: z.string().trim().max(30).nullable().optional(),
    jobTitle: z.string().trim().max(60).nullable().optional(),
    salaryMinor: z.number().int().min(0).default(0),
    rate: z.object({ kind: z.enum(["percent", "fixed"]), value: z.number().int().min(0) }).nullable().optional(),
    active: z.boolean().optional(),
  });

  /** A technician: a member of staff with no login of their own (the owner can give one a PIN later from «الموظفين»). */
  app.post("/technicians", { preHandler: requirePerm("payroll") }, async (req) => {
    const b = techSchema.parse(req.body);
    const r = await app.db.query(
      `INSERT INTO users (tenant_id, name, role, job_title, permissions, salary_minor, technician, phone, tech_kind, tech_value) VALUES ($1,$2,'cashier',$3,'{}',$4,true,$5,$6,$7) RETURNING id`,
      [req.user.tid, b.name, b.jobTitle || "فني", b.salaryMinor, b.phone || null, b.rate?.kind ?? null, b.rate?.value ?? 0],
    );
    await audit(app.db, { tenantId: req.user.tid, userId: req.user.sub, action: "technician.create", entity: "user", entityId: r.rows[0].id, data: { name: b.name } });
    return { id: r.rows[0].id };
  });

  app.patch("/technicians/:id", { preHandler: requirePerm("payroll") }, async (req) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    const b = techSchema.partial().extend({ technician: z.boolean().optional() }).parse(req.body);
    const target = (await app.db.query(`SELECT role FROM users WHERE id = $1 AND tenant_id = $2`, [id, req.user.tid])).rows[0];
    if (!target) throw new HttpError(404, "الفني غير موجود");
    if (target.role === "owner" && b.active === false) throw new HttpError(400, "ما تقدرش توقف حساب صاحب المحل");
    const r = await app.db.query(
      `UPDATE users SET name = COALESCE($3, name), phone = CASE WHEN $4::boolean THEN $5 ELSE phone END, job_title = COALESCE($6, job_title), salary_minor = COALESCE($7, salary_minor),
         tech_kind = CASE WHEN $8::boolean THEN $9 ELSE tech_kind END, tech_value = CASE WHEN $8::boolean THEN $10 ELSE tech_value END,
         active = COALESCE($11, active), technician = COALESCE($12, technician)
       WHERE id = $1 AND tenant_id = $2 RETURNING id`,
      [id, req.user.tid, b.name ?? null, b.phone !== undefined, b.phone || null, b.jobTitle ?? null, b.salaryMinor ?? null, b.rate !== undefined, b.rate?.kind ?? null, b.rate?.value ?? 0, b.active ?? null, b.technician ?? null],
    );
    if (!r.rowCount) throw new HttpError(404, "الفني غير موجود");
    return { ok: true };
  });

  /** The services, each with its share for whoever does it, and each technician's own rates. */
  app.get("/technicians/rates", { preHandler: requirePerm("payroll") }, async (req) => {
    const services = (await app.db.query(
      `SELECT p.id, p.name, p.tech_kind, p.tech_value, (SELECT price_minor FROM product_units WHERE product_id = p.id AND is_base) AS price_minor
       FROM products p WHERE p.tenant_id = $1 AND p.is_service AND p.active ORDER BY p.name`, [req.user.tid],
    )).rows.map((s) => ({ id: s.id, name: s.name, priceMinor: Number(s.price_minor ?? 0), rate: rateOf(s.tech_kind, s.tech_value) }));
    const overrides = (await app.db.query(`SELECT user_id, product_id, kind, value FROM technician_rates WHERE tenant_id = $1`, [req.user.tid])).rows
      .map((r) => ({ userId: r.user_id, productId: r.product_id, rate: { kind: r.kind, value: Number(r.value) } }));
    return { services, overrides };
  });

  /** A service's share (for everyone), or one technician's own share for it (null takes it off). */
  app.put("/technicians/rates", { preHandler: requirePerm("payroll") }, async (req) => {
    const b = z.object({ productId: uuid, userId: uuid.nullable().optional(), rate: z.object({ kind: z.enum(["percent", "fixed"]), value: z.number().int().min(0).max(1e10) }).nullable() }).parse(req.body);
    if (b.rate?.kind === "percent" && b.rate.value > 10000) throw new HttpError(400, "النسبة أكبر من 100%");
    const tid = req.user.tid;
    const p = await app.db.query(`SELECT 1 FROM products WHERE id = $1 AND tenant_id = $2`, [b.productId, tid]);
    if (!p.rowCount) throw new HttpError(404, "الخدمة غير موجودة");
    if (!b.userId) {
      await app.db.query(`UPDATE products SET tech_kind = $3, tech_value = $4 WHERE id = $1 AND tenant_id = $2`, [b.productId, tid, b.rate?.kind ?? null, b.rate?.value ?? 0]);
    } else if (!b.rate) {
      await app.db.query(`DELETE FROM technician_rates WHERE user_id = $1 AND product_id = $2 AND tenant_id = $3`, [b.userId, b.productId, tid]);
    } else {
      const u = await app.db.query(`SELECT 1 FROM users WHERE id = $1 AND tenant_id = $2`, [b.userId, tid]);
      if (!u.rowCount) throw new HttpError(404, "الفني غير موجود");
      await app.db.query(
        `INSERT INTO technician_rates (tenant_id, user_id, product_id, kind, value) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (user_id, product_id) DO UPDATE SET kind = $4, value = $5`,
        [tid, b.userId, b.productId, b.rate.kind, b.rate.value],
      );
    }
    return { ok: true };
  });

  /** For the owner's phone and the reports: shares earned in a period, and service profit after them. */
  app.get("/technicians/summary", reports, async (req) => {
    const q = z.object({ from: day, to: day, storeId: uuid.optional() }).parse(req.query);
    return techSummary(app.db, req.user.tid, q.from, q.to, q.storeId ?? null);
  });
}

/** Shares earned in a period, and what the services brought in and made before and after them. */
export async function techSummary(db: Db | Q, tid: string, from: string, to: string, storeId: string | null) {
  const r = (await db.query(
    `SELECT COALESCE((SELECT sum(t.amount_minor) FROM technician_shares t WHERE t.tenant_id = $1 AND ($4::uuid IS NULL OR t.store_id = $4) AND (t.created_at AT TIME ZONE '${TZ}')::date BETWEEN $2::date AND $3::date), 0)::bigint AS shares_minor,
       COALESCE(sum(l.total_minor), 0)::bigint AS services_minor, COALESCE(sum(l.total_minor - l.cost_minor), 0)::bigint AS services_profit_minor
     FROM sale_lines l JOIN sales s ON s.id = l.sale_id JOIN products p ON p.id = l.product_id
     WHERE s.tenant_id = $1 AND ($4::uuid IS NULL OR s.store_id = $4) AND p.is_service AND (s.created_at AT TIME ZONE '${TZ}')::date BETWEEN $2::date AND $3::date`,
    [tid, from, to, storeId],
  )).rows[0];
  const shares = Number(r.shares_minor);
  return { sharesMinor: shares, servicesMinor: Number(r.services_minor), servicesProfitMinor: Number(r.services_profit_minor), afterSharesMinor: Number(r.services_profit_minor) - shares };
}

function carOut(c: Record<string, unknown>) {
  return {
    id: c.id as string, plate: c.plate as string, name: c.name as string | null, ownerName: c.owner_name as string | null, phone: c.phone as string | null, customerId: c.customer_id as string | null,
    oilProductId: c.oil_product_id as string | null, oilQtyMilli: c.oil_qty_milli == null ? null : Number(c.oil_qty_milli), filterProductId: c.filter_product_id as string | null,
    intervalKm: c.interval_km as number | null, intervalMonths: c.interval_months as number | null, lastKm: c.last_km as number | null,
    lastAt: c.last_at ? (c.last_at as Date).toISOString() : null, nextKm: c.next_km as number | null, nextAt: c.next_at as string | null,
  };
}
