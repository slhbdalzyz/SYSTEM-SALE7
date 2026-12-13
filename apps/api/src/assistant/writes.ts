// Changes an assistant may make for the owner. A tool never changes anything by itself: it checks
// the request, works out exactly what will happen, and returns it for the owner to read. Only
// confirm_change, after the owner says yes in the chat, makes it, through the same routes the
// owner's own screens use.
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { CatalogProduct } from "@pos/shared";
import { loadProducts } from "../routes/catalog";
import { NORM_SQL, lyd, norm, qty, toMilli, toMinor } from "./shape";
import { ToolError, day, defineTool, storeOf, uuid, type Prepared, type ToolCtx, type ToolDef } from "./tools";

const money = z.number().min(0).max(1e9);
const fmt = (minor: number | null | undefined) => (minor === null || minor === undefined ? "—" : `${(minor / 1000).toFixed(3)} د.ل`);
const fmtQty = (milli: number) => `${Number((milli / 1000).toFixed(3))}`;

// ── The steps a confirmed change runs ──────────────────────────────────────────────
export type Op =
  | { op: "category.create"; ref: string; name: string; icon?: string }
  | { op: "product.create"; ref: string; body: Record<string, unknown>; categoryRef?: string; stock?: { storeId: string; qtyMilli: number } }
  | { op: "product.update"; productId: string; name: string; set: ProductSet; categoryRef?: string }
  | { op: "stock.change"; storeId: string; productId: string; name: string; mode: "set" | "add"; qtyMilli: number; reason: string }
  | { op: "customer.create"; body: Record<string, unknown> }
  | { op: "customer.update"; id: string; body: Record<string, unknown> }
  | { op: "customer.pay"; id: string; body: Record<string, unknown> }
  | { op: "supplier.create"; body: Record<string, unknown> }
  | { op: "supplier.update"; id: string; body: Record<string, unknown> }
  | { op: "supplier.pay"; id: string; body: Record<string, unknown> }
  | { op: "expense.create"; body: Record<string, unknown> }
  | { op: "purchase.create"; body: Record<string, unknown> }
  | { op: "product.stop"; productId: string; name: string }
  | { op: "expense.delete"; id: string; what: string }
  | { op: "category.delete"; id: string; name: string };

interface ProductSet {
  name?: string;
  prices?: { unitId: string; priceMinor: number }[];
  costMinor?: number;
  categoryId?: string;
  minStockMilli?: number;
  active?: boolean;
}

/** A product card as the item form sends it back, so a save keeps everything not being changed. */
function asInput(p: CatalogProduct) {
  return {
    name: p.name, sku: p.sku, categoryId: p.categoryId, isWeighted: p.isWeighted, scaleCode: p.scaleCode, taxBp: p.taxBp, costMinor: p.costMinor,
    minStockMilli: p.minStockMilli, active: p.active, trackExpiry: p.trackExpiry, quick: !!p.quick, genericName: p.genericName ?? null, rx: !!p.rx,
    serialized: !!p.serialized, warrantyMonths: p.warrantyMonths ?? 0, partNumber: p.partNumber ?? null, fits: p.fits ?? null, location: p.location ?? null,
    isService: !!p.isService,
    units: p.units.map((u) => ({ id: u.id, name: u.name, factorMilli: u.factorMilli, priceMinor: u.priceMinor, isBase: u.isBase, barcodes: u.barcodes })),
  };
}

async function stockOf(ctx: ToolCtx, storeId: string, productId: string) {
  return Number((await ctx.app.db.query(
    `SELECT COALESCE(sum(qty_milli), 0)::bigint AS q FROM stock_movements WHERE tenant_id = $1 AND store_id = $2 AND product_id = $3`,
    [ctx.caller.tenantId, storeId, productId],
  )).rows[0].q);
}

export interface OpResult { ok: boolean; what: string; error?: string; id?: string }

/** Runs the steps in order. One that fails is reported and the rest still run, unless they needed it. */
export async function runOps(ctx: ToolCtx, ops: Op[]): Promise<OpResult[]> {
  const refs = new Map<string, string | null>();
  const out: OpResult[] = [];
  const need = (ref: string | undefined) => {
    if (!ref) return undefined;
    const v = refs.get(ref);
    if (!v) throw new ToolError("ما تمش لأن الخطوة اللي قبلها ما نجحتش");
    return v;
  };
  for (const o of ops) {
    let what = o.op as string;
    try {
      switch (o.op) {
        case "category.create": {
          what = `قسم «${o.name}»`;
          refs.set(o.ref, null);
          const r = await ctx.api("POST", "/categories", { name: o.name, ...(o.icon ? { icon: o.icon } : {}) });
          refs.set(o.ref, r.id);
          out.push({ ok: true, what, id: r.id });
          break;
        }
        case "product.create": {
          what = `صنف «${String(o.body.name)}»`;
          refs.set(o.ref, null);
          const categoryId = o.categoryRef ? need(o.categoryRef) : o.body.categoryId;
          const r = await ctx.api("POST", "/products", { ...o.body, categoryId: categoryId ?? null });
          refs.set(o.ref, r.id);
          if (o.stock && o.stock.qtyMilli > 0) {
            await ctx.api("POST", "/stock/adjust", { storeId: o.stock.storeId, productId: r.id, qtyMilli: o.stock.qtyMilli, reason: "رصيد أول (من المساعد)" });
          }
          out.push({ ok: true, what, id: r.id });
          break;
        }
        case "product.update": {
          what = `صنف «${o.name}»`;
          const p = (await loadProducts(ctx.app.db, ctx.caller.tenantId, { ids: [o.productId] }))[0];
          if (!p) throw new ToolError("الصنف ما عادش موجود");
          const body = asInput(p);
          const s = o.set;
          if (s.name !== undefined) body.name = s.name;
          if (s.costMinor !== undefined) body.costMinor = s.costMinor;
          if (s.minStockMilli !== undefined) body.minStockMilli = s.minStockMilli;
          if (s.active !== undefined) body.active = s.active;
          if (s.categoryId !== undefined) body.categoryId = s.categoryId;
          if (o.categoryRef) body.categoryId = need(o.categoryRef) ?? null;
          for (const x of s.prices ?? []) {
            const u = body.units.find((y) => y.id === x.unitId);
            if (!u) throw new ToolError("وحدة الصنف تغيّرت من بعد المعاينة");
            u.priceMinor = x.priceMinor;
          }
          await ctx.api("PUT", `/products/${o.productId}`, body);
          out.push({ ok: true, what, id: o.productId });
          break;
        }
        case "stock.change": {
          what = `مخزون «${o.name}»`;
          const now = await stockOf(ctx, o.storeId, o.productId);
          const delta = o.mode === "set" ? o.qtyMilli - now : o.qtyMilli;
          if (delta !== 0) await ctx.api("POST", "/stock/adjust", { storeId: o.storeId, productId: o.productId, qtyMilli: delta, reason: o.reason });
          out.push({ ok: true, what: `${what}: ${fmtQty(now)} ← ${fmtQty(now + delta)}`, id: o.productId });
          break;
        }
        case "customer.create": {
          what = `عميل «${String(o.body.name)}»`;
          const r = await ctx.api("POST", "/customers", o.body);
          out.push({ ok: true, what, id: r.id });
          break;
        }
        case "customer.update": {
          what = "تعديل العميل";
          const r = await ctx.api("PATCH", `/customers/${o.id}`, o.body);
          out.push({ ok: true, what: `عميل «${r.name}»`, id: o.id });
          break;
        }
        case "customer.pay": {
          what = "دفعة العميل";
          const r = await ctx.api("POST", `/customers/${o.id}/settle`, o.body);
          out.push({ ok: true, what: `دفعة من «${r.name}»، الباقي عليه ${fmt(r.balanceMinor)}`, id: o.id });
          break;
        }
        case "supplier.create": {
          what = `مورد «${String(o.body.name)}»`;
          const r = await ctx.api("POST", "/suppliers", o.body);
          out.push({ ok: true, what, id: r.id });
          break;
        }
        case "supplier.update": {
          what = "تعديل المورد";
          await ctx.api("PATCH", `/suppliers/${o.id}`, o.body);
          out.push({ ok: true, what, id: o.id });
          break;
        }
        case "supplier.pay": {
          what = "دفعة للمورد";
          const r = await ctx.api("POST", `/suppliers/${o.id}/payments`, o.body);
          out.push({ ok: true, what: `دفعة للمورد، الباقي له ${fmt(r.balanceMinor)}`, id: r.id });
          break;
        }
        case "expense.create": {
          what = `مصروف «${String(o.body.category)}» ${fmt(o.body.amountMinor as number)}`;
          const r = await ctx.api("POST", "/expenses", o.body);
          out.push({ ok: true, what, id: r.id });
          break;
        }
        case "purchase.create": {
          what = "فاتورة التوريد";
          const r = await ctx.api("POST", "/purchases", o.body);
          out.push({ ok: true, what: `فاتورة توريد بقيمة ${fmt(r.totalMinor)}`, id: r.id });
          break;
        }
        case "product.stop": {
          what = `إيقاف «${o.name}»`;
          const p = (await loadProducts(ctx.app.db, ctx.caller.tenantId, { ids: [o.productId] }))[0];
          if (!p) throw new ToolError("الصنف ما عادش موجود");
          await ctx.api("PUT", `/products/${o.productId}`, { ...asInput(p), active: false });
          out.push({ ok: true, what, id: o.productId });
          break;
        }
        case "expense.delete": {
          what = `حذف مصروف ${o.what}`;
          await ctx.api("POST", `/expenses/${o.id}/delete`);
          out.push({ ok: true, what, id: o.id });
          break;
        }
        case "category.delete": {
          what = `حذف قسم «${o.name}»`;
          await ctx.api("POST", `/categories/${o.id}/delete`);
          out.push({ ok: true, what, id: o.id });
          break;
        }
      }
    } catch (e) {
      out.push({ ok: false, what, error: (e as Error).message });
    }
  }
  return out;
}

// ── Shared lookups for the previews ─────────────────────────────────────────────────
async function categories(ctx: ToolCtx) {
  return (await ctx.app.db.query(`SELECT id, name FROM categories WHERE tenant_id = $1`, [ctx.caller.tenantId])).rows as { id: string; name: string }[];
}

/** A department by its name, or the step that makes it (once, however many items ask for it). */
function categoryPlan(all: { id: string; name: string }[], made: Map<string, Op & { op: "category.create" }>) {
  return (name: string | undefined): { categoryId?: string | null; categoryRef?: string; label?: string } => {
    if (name === undefined) return {};
    const n = norm(name);
    if (!n) return { categoryId: null, label: "بدون قسم" };
    const hit = all.find((c) => norm(c.name) === n);
    if (hit) return { categoryId: hit.id, label: hit.name };
    let op = made.get(n);
    if (!op) {
      op = { op: "category.create", ref: `c${made.size}`, name: name.trim().slice(0, 60) };
      made.set(n, op);
    }
    return { categoryRef: op.ref, label: `${op.name} (قسم جديد)` };
  };
}

async function products(ctx: ToolCtx, ids: string[]) {
  const list = await loadProducts(ctx.app.db, ctx.caller.tenantId, { ids: [...new Set(ids)] });
  const byId = new Map(list.map((p) => [p.id, p]));
  const missing = ids.filter((id) => !byId.has(id));
  if (missing.length) throw new ToolError(`فيه أصناف مش موجودة (${missing.length}). دوّرها بـ find_products وخوذ أرقامها من هناك.`);
  return byId;
}

function unitOf(p: CatalogProduct, unit?: string) {
  if (!unit) return p.units.find((u) => u.isBase)!;
  const n = norm(unit);
  const u = p.units.find((x) => x.id === unit || norm(x.name) === n);
  if (!u) throw new ToolError(`الصنف «${p.name}» ما فيهش وحدة «${unit}». الوحدات: ${p.units.map((x) => x.name).join("، ")}`);
  return u;
}

async function customerRow(ctx: ToolCtx, id: string) {
  const c = (await ctx.app.db.query(
    `SELECT c.id, c.name, c.phone, c.note, c.credit_limit_minor, c.price_tier, b.balance_minor FROM customers c JOIN customer_balances b ON b.customer_id = c.id WHERE c.id = $1 AND c.tenant_id = $2`,
    [id, ctx.caller.tenantId],
  )).rows[0];
  if (!c) throw new ToolError("العميل غير موجود. دوّره بـ find_customers.");
  return c;
}

async function supplierRow(ctx: ToolCtx, id: string) {
  const s = (await ctx.app.db.query(
    `SELECT s.id, s.name, s.phone, s.note, b.balance_minor FROM suppliers s JOIN supplier_balances b ON b.supplier_id = s.id WHERE s.id = $1 AND s.tenant_id = $2`,
    [id, ctx.caller.tenantId],
  )).rows[0];
  if (!s) throw new ToolError("المورد غير موجود. دوّره بـ find_suppliers.");
  return s;
}

const phone = z.string().regex(/^[+\d][\d\s-]{5,19}$/, "رقم هاتف غير صحيح");
const CUSTOMER_METHODS = ["cash", "card", "transfer", "cheque", "sadad", "edfali", "mobicash"] as const;
const METHOD_AR: Record<string, string> = { cash: "كاش", card: "بطاقة", transfer: "تحويل مصرفي", cheque: "صك", sadad: "سداد", edfali: "إدفع لي", mobicash: "موبي كاش", credit: "آجل (دين)", other: "أخرى" };

// ── Adding and changing ────────────────────────────────────────────────────────────
export const WRITE_TOOLS: ToolDef[] = [
  defineTool({
    name: "add_products",
    description:
      "Prepare adding new items (up to 50). Each gets an in-store barcode unless one is given; a department that doesn't exist yet is created. " +
      "Optionally a bigger pack (carton of 24…) and the quantity on the shelf now. Returns a preview: nothing changes until confirm_change.",
    input: z.object({
      items: z.array(z.object({
        name: z.string().trim().min(1).max(200),
        price: money.describe("Selling price of one unit, LYD"),
        cost: money.optional().describe("Buying cost of one unit, LYD"),
        unit: z.string().trim().min(1).max(40).optional().describe("Unit sold: حبة، علبة، كيلو، لتر… Default حبة (كيلو when weighted)"),
        barcode: z.string().trim().regex(/^[0-9A-Za-z-]{3,64}$/).optional().describe("The barcode printed on it; leave out to make one"),
        category: z.string().trim().max(60).optional().describe("Department name"),
        alertAt: z.number().min(0).optional().describe("Warn when stock falls to this quantity"),
        openingStock: z.number().min(0).max(1e7).optional().describe("Quantity on the shelf now"),
        weighted: z.boolean().optional().describe("Sold by weight on the scale"),
        service: z.boolean().optional().describe("A service, with no stock"),
        pack: z.object({
          name: z.string().trim().min(1).max(40).describe("كرتونة، صندوق، شد…"),
          count: z.number().positive().max(100000).describe("How many units are in it"),
          price: money.optional().describe("Price of the whole pack; default unit price × count"),
          barcode: z.string().trim().regex(/^[0-9A-Za-z-]{3,64}$/).optional(),
        }).optional(),
      })).min(1).max(50),
      storeId: uuid.optional().describe("Branch the opening stock goes to; default the first branch"),
    }),
    async run(ctx, a): Promise<Prepared> {
      const store = storeOf(ctx, a.storeId);
      const made = new Map<string, Op & { op: "category.create" }>();
      const cat = categoryPlan(await categories(ctx), made);
      const codes = a.items.flatMap((i) => [i.barcode, i.pack?.barcode]).filter((c): c is string => !!c);
      if (new Set(codes).size !== codes.length) throw new ToolError("فيه باركود مكرر بين الأصناف الجديدة.");
      const taken = codes.length
        ? (await ctx.app.db.query(
          `SELECT b.code, p.name FROM barcodes b JOIN product_units u ON u.id = b.unit_id JOIN products p ON p.id = u.product_id WHERE b.tenant_id = $1 AND b.code = ANY($2)`,
          [ctx.caller.tenantId, codes],
        )).rows
        : [];
      if (taken.length) throw new ToolError(`باركود مستعمل من قبل: ${taken.map((t) => `${t.code} (${t.name})`).join("، ")}`);
      const names = (await ctx.app.db.query(`SELECT name FROM products WHERE tenant_id = $1 AND ${NORM_SQL("name")} = ANY($2)`, [ctx.caller.tenantId, a.items.map((i) => norm(i.name))])).rows;
      const warnings = names.length ? [`فيه أصناف بنفس الاسم موجودة من قبل: ${names.map((n) => n.name).join("، ")}. تأكد إنها مش مكررة.`] : [];
      const ops: Op[] = [];
      const details = a.items.map((i, n) => {
        const c = cat(i.category);
        const unit = i.unit ?? (i.weighted ? "كيلو" : "حبة");
        const units: Record<string, unknown>[] = [{ name: unit, factorMilli: 1000, priceMinor: toMinor(i.price), isBase: true, barcodes: i.barcode ? [i.barcode] : [] }];
        if (i.pack && !i.weighted) {
          units.push({ name: i.pack.name, factorMilli: toMilli(i.pack.count), priceMinor: toMinor(i.pack.price ?? i.price * i.pack.count), isBase: false, barcodes: i.pack.barcode ? [i.pack.barcode] : [] });
        }
        const body = {
          name: i.name, categoryId: c.categoryId ?? null, isWeighted: !!i.weighted && !i.service, isService: !!i.service, autoCode: true,
          costMinor: toMinor(i.cost ?? 0), minStockMilli: i.service ? 0 : toMilli(i.alertAt ?? 0), units,
        };
        const stock = !i.service && i.openingStock ? { storeId: store.id, qtyMilli: toMilli(i.openingStock) } : undefined;
        ops.push({ op: "product.create", ref: `p${n}`, body, ...(c.categoryRef ? { categoryRef: c.categoryRef } : {}), ...(stock ? { stock } : {}) });
        return {
          name: i.name, unit, price: lyd(toMinor(i.price)), cost: i.cost !== undefined ? lyd(toMinor(i.cost)) : undefined, department: c.label,
          barcode: i.barcode ?? "يتعمل تلقائي", weighted: i.weighted || undefined, service: i.service || undefined,
          pack: i.pack ? `${i.pack.name} فيها ${i.pack.count} بـ ${fmt(toMinor(i.pack.price ?? i.price * i.pack.count))}` : undefined,
          openingStock: stock ? `${i.openingStock} في ${store.name}` : undefined, alertAt: i.alertAt,
        };
      });
      const newCats = [...made.values()];
      return {
        summary: `إضافة ${a.items.length} ${a.items.length === 1 ? "صنف" : "أصناف"}${newCats.length ? ` وقسم جديد: ${newCats.map((c) => c.name).join("، ")}` : ""}`,
        details,
        warnings,
        ops: [...newCats, ...ops],
      };
    },
  }),

  defineTool({
    name: "update_products",
    description:
      "Prepare changing existing items (up to 100): name, price of the base unit or of any unit (by unit name), cost, department, alert level, or restarting a stopped item. " +
      "Get the ids from find_products first. Returns a before/after preview: nothing changes until confirm_change.",
    input: z.object({
      changes: z.array(z.object({
        productId: uuid,
        name: z.string().trim().min(1).max(200).optional(),
        price: money.optional().describe("New price of the base unit, LYD"),
        unitPrices: z.array(z.object({ unit: z.string().min(1).max(60).describe("Unit name or id"), price: money })).max(10).optional(),
        cost: money.optional().describe("New buying cost of the base unit, LYD"),
        category: z.string().trim().max(60).optional().describe("Department name (created if new; empty = none)"),
        alertAt: z.number().min(0).optional(),
        restart: z.boolean().optional().describe("true: start selling a stopped item again"),
      })).min(1).max(100),
    }),
    async run(ctx, a): Promise<Prepared> {
      const byId = await products(ctx, a.changes.map((c) => c.productId));
      const made = new Map<string, Op & { op: "category.create" }>();
      const all = await categories(ctx);
      const cat = categoryPlan(all, made);
      const catName = (id: string | null) => all.find((c) => c.id === id)?.name ?? "بدون قسم";
      const ops: Op[] = [];
      const details = a.changes.map((ch) => {
        const p = byId.get(ch.productId)!;
        const set: ProductSet = {};
        const lines: string[] = [];
        if (ch.name !== undefined && ch.name !== p.name) {
          set.name = ch.name;
          lines.push(`الاسم: ${p.name} ← ${ch.name}`);
        }
        const prices = new Map<string, number>();
        if (ch.price !== undefined) prices.set(unitOf(p).id, toMinor(ch.price));
        for (const x of ch.unitPrices ?? []) prices.set(unitOf(p, x.unit).id, toMinor(x.price));
        for (const [unitId, priceMinor] of prices) {
          const u = p.units.find((y) => y.id === unitId)!;
          if (u.priceMinor === priceMinor) continue;
          (set.prices ??= []).push({ unitId, priceMinor });
          lines.push(`سعر ${u.name}: ${fmt(u.priceMinor)} ← ${fmt(priceMinor)}`);
          if (p.costMinor && priceMinor < Math.round((p.costMinor * u.factorMilli) / 1000)) lines.push(`⚠️ السعر الجديد أقل من التكلفة (${fmt(Math.round((p.costMinor * u.factorMilli) / 1000))})`);
        }
        if (ch.cost !== undefined && toMinor(ch.cost) !== p.costMinor) {
          set.costMinor = toMinor(ch.cost);
          lines.push(`التكلفة: ${fmt(p.costMinor)} ← ${fmt(set.costMinor)}`);
        }
        let categoryRef: string | undefined;
        if (ch.category !== undefined) {
          const c = cat(ch.category);
          if (c.categoryRef) categoryRef = c.categoryRef;
          else if (c.categoryId !== undefined && c.categoryId !== p.categoryId) set.categoryId = c.categoryId as string;
          if (c.categoryRef || (c.categoryId !== undefined && c.categoryId !== p.categoryId)) lines.push(`القسم: ${catName(p.categoryId)} ← ${c.label}`);
        }
        if (ch.alertAt !== undefined && toMilli(ch.alertAt) !== p.minStockMilli) {
          set.minStockMilli = toMilli(ch.alertAt);
          lines.push(`حد التنبيه: ${fmtQty(p.minStockMilli)} ← ${ch.alertAt}`);
        }
        if (ch.restart && !p.active) {
          set.active = true;
          lines.push("يرجع يتباع");
        }
        if (lines.length) ops.push({ op: "product.update", productId: p.id, name: p.name, set, ...(categoryRef ? { categoryRef } : {}) });
        return { item: p.name, changes: lines.length ? lines : ["ما فيش تغيير"] };
      });
      if (!ops.length) throw new ToolError("ما فيش أي تغيير: القيم الجديدة نفس اللي موجودة.");
      return { summary: `تعديل ${ops.length} ${ops.length === 1 ? "صنف" : "أصناف"}`, details, ops: [...made.values(), ...ops] };
    },
  }),

  defineTool({
    name: "adjust_stock",
    description:
      "Prepare correcting stock quantities after a count, damage or loss: set the counted quantity, or add/take away. One branch at a time. " +
      "Returns a preview with the quantity now and after: nothing changes until confirm_change.",
    input: z.object({
      items: z.array(z.object({
        productId: uuid,
        setTo: z.number().min(0).max(1e7).optional().describe("The counted quantity now on the shelf (base unit)"),
        add: z.number().min(-1e7).max(1e7).optional().describe("Add this many (negative to take away), base unit"),
        reason: z.string().trim().min(2).max(200).optional().describe("Why: جرد، تالف، ضايع…"),
      })).min(1).max(100),
      storeId: uuid.optional().describe("Default the first branch"),
    }),
    async run(ctx, a): Promise<Prepared> {
      const store = storeOf(ctx, a.storeId);
      const byId = await products(ctx, a.items.map((i) => i.productId));
      const ops: Op[] = [];
      const details = [];
      for (const i of a.items) {
        const p = byId.get(i.productId)!;
        if ((i.setTo === undefined) === (i.add === undefined)) throw new ToolError(`«${p.name}»: حط setTo (الكمية بعد الجرد) أو add (زيادة أو نقص)، واحد منهم بس.`);
        if (p.isService) throw new ToolError(`«${p.name}» خدمة، ما عندهاش مخزون.`);
        const now = await stockOf(ctx, store.id, p.id);
        const after = i.setTo !== undefined ? toMilli(i.setTo) : now + toMilli(i.add!);
        if (after === now) continue;
        ops.push({ op: "stock.change", storeId: store.id, productId: p.id, name: p.name, mode: i.setTo !== undefined ? "set" : "add", qtyMilli: i.setTo !== undefined ? toMilli(i.setTo) : toMilli(i.add!), reason: i.reason ?? (i.setTo !== undefined ? "جرد (من المساعد)" : "تعديل (من المساعد)") });
        details.push({ item: p.name, now: qty(now), after: qty(after), reason: i.reason });
      }
      if (!ops.length) throw new ToolError("الكميات نفس اللي موجودة، ما فيش تغيير.");
      return { summary: `تعديل مخزون ${ops.length} ${ops.length === 1 ? "صنف" : "أصناف"} في ${store.name}`, details, ops };
    },
  }),

  defineTool({
    name: "add_category",
    description: "Prepare adding a department (category) for items. Nothing changes until confirm_change.",
    input: z.object({ name: z.string().trim().min(1).max(60), icon: z.string().max(8).optional().describe("One emoji") }),
    async run(ctx, a): Promise<Prepared> {
      if ((await categories(ctx)).some((c) => norm(c.name) === norm(a.name))) throw new ToolError(`القسم «${a.name}» موجود من قبل.`);
      return { summary: `إضافة قسم «${a.name}»`, details: [{ name: a.name, icon: a.icon }], ops: [{ op: "category.create", ref: "c0", name: a.name, icon: a.icon }] };
    },
  }),

  defineTool({
    name: "save_customer",
    description: "Prepare adding a customer, or changing one (with customerId): name, phone, credit limit, price tier, note. Nothing changes until confirm_change.",
    input: z.object({
      customerId: uuid.optional().describe("Leave out to add a new customer"),
      name: z.string().trim().min(2).max(120).optional(),
      phone: phone.optional(),
      creditLimit: money.optional().describe("Most debt allowed, LYD. 0 = no credit"),
      priceTier: z.enum(["retail", "wholesale", "contractor", "workshop"]).optional(),
      note: z.string().trim().max(300).optional(),
    }),
    async run(ctx, a): Promise<Prepared> {
      const body = {
        ...(a.name !== undefined ? { name: a.name } : {}), ...(a.phone !== undefined ? { phone: a.phone } : {}),
        ...(a.creditLimit !== undefined ? { creditLimitMinor: toMinor(a.creditLimit) } : {}), ...(a.priceTier ? { priceTier: a.priceTier } : {}), ...(a.note !== undefined ? { note: a.note } : {}),
      };
      if (!a.customerId) {
        if (!a.name) throw new ToolError("اسم العميل مطلوب.");
        if (a.phone) {
          const d = (await ctx.app.db.query(`SELECT name FROM customers WHERE tenant_id = $1 AND phone = $2`, [ctx.caller.tenantId, a.phone])).rows[0];
          if (d) throw new ToolError(`الرقم ${a.phone} مسجل للعميل «${d.name}».`);
        }
        return { summary: `إضافة عميل «${a.name}»`, details: [{ name: a.name, phone: a.phone, creditLimit: a.creditLimit, priceTier: a.priceTier, note: a.note }], ops: [{ op: "customer.create", body }] };
      }
      const c = await customerRow(ctx, a.customerId);
      const lines: string[] = [];
      if (a.name !== undefined && a.name !== c.name) lines.push(`الاسم: ${c.name} ← ${a.name}`);
      if (a.phone !== undefined && a.phone !== c.phone) lines.push(`الهاتف: ${c.phone ?? "—"} ← ${a.phone}`);
      if (a.creditLimit !== undefined && toMinor(a.creditLimit) !== c.credit_limit_minor) lines.push(`حد الدين: ${fmt(c.credit_limit_minor)} ← ${fmt(toMinor(a.creditLimit))}`);
      if (a.priceTier && a.priceTier !== c.price_tier) lines.push(`نوع السعر: ${c.price_tier} ← ${a.priceTier}`);
      if (a.note !== undefined && a.note !== (c.note ?? "")) lines.push(`ملاحظة: ${a.note}`);
      if (!lines.length) throw new ToolError("ما فيش تغيير على العميل.");
      return { summary: `تعديل العميل «${c.name}»`, details: lines, ops: [{ op: "customer.update", id: c.id, body }] };
    },
  }),

  defineTool({
    name: "record_customer_payment",
    description: "Prepare recording money a customer paid on their debt (cash, card, bank transfer, cheque, Sadad, Edfali, MobiCash). Shows the debt before and after. Nothing changes until confirm_change.",
    input: z.object({
      customerId: uuid,
      amount: z.number().positive().max(1e9).describe("LYD"),
      method: z.enum(CUSTOMER_METHODS).default("cash"),
      reference: z.string().trim().max(60).optional().describe("Transfer or cheque number"),
      note: z.string().trim().max(200).optional(),
      storeId: uuid.optional(),
    }),
    async run(ctx, a): Promise<Prepared> {
      const c = await customerRow(ctx, a.customerId);
      const amount = toMinor(a.amount);
      const warnings = amount > Number(c.balance_minor) ? [`المبلغ أكبر من الدين اللي عليه (${fmt(Number(c.balance_minor))})، الزيادة تولي رصيد له.`] : [];
      const body = {
        parts: [{ id: randomUUID(), method: a.method, amountMinor: amount, ...(a.reference ? { reference: a.reference } : {}) }],
        ...(a.note ? { note: a.note } : {}), ...(a.storeId ? { storeId: storeOf(ctx, a.storeId).id } : {}),
      };
      return {
        summary: `دفعة من «${c.name}» بـ ${fmt(amount)} (${METHOD_AR[a.method]})`,
        details: [{ customer: c.name, debtNow: lyd(c.balance_minor), paid: lyd(amount), debtAfter: lyd(Number(c.balance_minor) - amount), method: METHOD_AR[a.method], reference: a.reference, note: a.note }],
        warnings,
        ops: [{ op: "customer.pay", id: c.id, body }],
      };
    },
  }),

  defineTool({
    name: "save_supplier",
    description: "Prepare adding a supplier, or changing one (with supplierId): name, phone, note. Nothing changes until confirm_change.",
    input: z.object({
      supplierId: uuid.optional(),
      name: z.string().trim().min(2).max(120).optional(),
      phone: z.string().trim().max(40).optional(),
      note: z.string().trim().max(500).optional(),
    }),
    async run(ctx, a): Promise<Prepared> {
      const body = { ...(a.name !== undefined ? { name: a.name } : {}), ...(a.phone !== undefined ? { phone: a.phone } : {}), ...(a.note !== undefined ? { note: a.note } : {}) };
      if (!a.supplierId) {
        if (!a.name) throw new ToolError("اسم المورد مطلوب.");
        return { summary: `إضافة مورد «${a.name}»`, details: [body], ops: [{ op: "supplier.create", body }] };
      }
      const s = await supplierRow(ctx, a.supplierId);
      const lines = [
        a.name !== undefined && a.name !== s.name ? `الاسم: ${s.name} ← ${a.name}` : null,
        a.phone !== undefined && a.phone !== s.phone ? `الهاتف: ${s.phone ?? "—"} ← ${a.phone}` : null,
        a.note !== undefined && a.note !== (s.note ?? "") ? `ملاحظة: ${a.note}` : null,
      ].filter(Boolean);
      if (!lines.length) throw new ToolError("ما فيش تغيير على المورد.");
      return { summary: `تعديل المورد «${s.name}»`, details: lines, ops: [{ op: "supplier.update", id: s.id, body }] };
    },
  }),

  defineTool({
    name: "pay_supplier",
    description: "Prepare recording a payment the shop made to a supplier. Shows what is owed before and after. Nothing changes until confirm_change.",
    input: z.object({
      supplierId: uuid,
      amount: z.number().positive().max(1e9).describe("LYD"),
      method: z.enum(["cash", "card", "transfer", "cheque", "other"]).default("cash"),
      bankId: uuid.optional().describe("Bank account it was paid from (ids from shop_setup); default the main one"),
      note: z.string().trim().max(200).optional(),
    }),
    async run(ctx, a): Promise<Prepared> {
      const s = await supplierRow(ctx, a.supplierId);
      const amount = toMinor(a.amount);
      const warnings = amount > Number(s.balance_minor) ? [`المبلغ أكبر من اللي عليك للمورد (${fmt(Number(s.balance_minor))}).`] : [];
      return {
        summary: `دفعة للمورد «${s.name}» بـ ${fmt(amount)} (${METHOD_AR[a.method]})`,
        details: [{ supplier: s.name, owedNow: lyd(s.balance_minor), paid: lyd(amount), owedAfter: lyd(Number(s.balance_minor) - amount), method: METHOD_AR[a.method], note: a.note }],
        warnings,
        ops: [{ op: "supplier.pay", id: s.id, body: { amountMinor: amount, method: a.method, ...(a.note ? { note: a.note } : {}), ...(a.bankId ? { bankId: a.bankId } : {}) } }],
      };
    },
  }),

  defineTool({
    name: "add_expense",
    description: "Prepare recording an expense (rent, electricity, salaries, transport…). Use the shop's usual headings from shop_setup when one fits. Nothing changes until confirm_change.",
    input: z.object({
      amount: z.number().positive().max(1e9).describe("LYD"),
      heading: z.string().trim().min(1).max(40).describe("The expense heading, e.g. إيجار، كهرباء، نقل"),
      note: z.string().trim().max(200).optional(),
      date: day.optional().describe("Default today"),
      method: z.enum(["cash", "card", "transfer"]).default("cash").describe("Paid from the cash drawer/safe, by card, or by bank transfer"),
      storeId: uuid.optional().describe("Default the first branch"),
    }),
    async run(ctx, a): Promise<Prepared> {
      const store = storeOf(ctx, a.storeId);
      const date = a.date ?? ctx.today;
      if (date > ctx.today) throw new ToolError("تاريخ المصروف في المستقبل.");
      const body = { storeId: store.id, category: a.heading, amountMinor: toMinor(a.amount), spentOn: date, paymentMethod: a.method, ...(a.note ? { note: a.note } : {}) };
      return {
        summary: `مصروف «${a.heading}» بـ ${fmt(body.amountMinor)} (${METHOD_AR[a.method]})`,
        details: [{ heading: a.heading, amount: lyd(body.amountMinor), date, method: METHOD_AR[a.method], branch: store.name, note: a.note }],
        ops: [{ op: "expense.create", body }],
      };
    },
  }),

  defineTool({
    name: "add_purchase_invoice",
    description:
      "Prepare a supply (purchase) invoice: goods received from a supplier. Stock goes up, the item's cost is updated, and what isn't paid now is owed to the supplier. " +
      "Each line is an existing item (ids from find_products), the unit bought (e.g. كرتونة) and the cost of one of that unit; optionally a new selling price and an expiry date. " +
      "Nothing changes until confirm_change.",
    input: z.object({
      supplierId: uuid.optional().describe("Leave out for goods bought with no supplier on file (counted as paid)"),
      lines: z.array(z.object({
        productId: uuid,
        unit: z.string().max(60).optional().describe("Unit bought (name or id); default the base unit"),
        qty: z.number().positive().max(1e7).describe("How many of that unit"),
        cost: money.describe("Cost of ONE of that unit, LYD"),
        newPrice: money.optional().describe("New selling price of that unit, LYD"),
        expiry: day.optional().describe("Expiry date, YYYY-MM-DD (needed for items that track expiry)"),
      })).min(1).max(200),
      payment: z.enum(["credit", "cash", "card", "transfer", "cheque"]).default("credit").describe("credit = nothing paid now (all owed); otherwise paid now by that way"),
      paidAmount: money.optional().describe("If only part was paid now, LYD; default all of it (when not credit)"),
      supplierInvoiceNo: z.string().trim().max(60).optional(),
      date: day.optional().describe("Invoice date; default today"),
      note: z.string().trim().max(300).optional(),
      storeId: uuid.optional().describe("Branch receiving the goods; default the first"),
    }),
    async run(ctx, a): Promise<Prepared> {
      const store = storeOf(ctx, a.storeId);
      const supplier = a.supplierId ? await supplierRow(ctx, a.supplierId) : null;
      const byId = await products(ctx, a.lines.map((l) => l.productId));
      let total = 0;
      const lines = a.lines.map((l) => {
        const p = byId.get(l.productId)!;
        if (p.isService) throw new ToolError(`«${p.name}» خدمة، ما تدخلش في فاتورة توريد.`);
        const u = unitOf(p, l.unit);
        if (p.trackExpiry && !l.expiry) throw new ToolError(`«${p.name}» يحتاج تاريخ صلاحية (expiry).`);
        const lineTotal = Math.round((toMilli(l.qty) * toMinor(l.cost)) / 1000);
        total += lineTotal;
        return {
          body: { unitId: u.id, qtyMilli: toMilli(l.qty), unitCostMinor: toMinor(l.cost), ...(l.newPrice !== undefined ? { sellPriceMinor: toMinor(l.newPrice) } : {}), ...(l.expiry ? { expiryDate: l.expiry } : {}) },
          show: {
            item: p.name, unit: u.name, qty: l.qty, cost: lyd(toMinor(l.cost)), total: lyd(lineTotal),
            ...(l.newPrice !== undefined ? { price: `${fmt(u.priceMinor)} ← ${fmt(toMinor(l.newPrice))}` } : {}), expiry: l.expiry,
          },
        };
      });
      const paid = !supplier ? total : a.payment === "credit" ? 0 : Math.min(total, a.paidAmount !== undefined ? toMinor(a.paidAmount) : total);
      const body = {
        storeId: store.id, supplierId: supplier?.id ?? null, ...(a.supplierInvoiceNo ? { supplierRef: a.supplierInvoiceNo } : {}), invoiceDate: a.date ?? ctx.today,
        ...(a.note ? { note: a.note } : {}), updateCost: true, paymentMethod: !supplier && a.payment === "credit" ? "cash" : a.payment,
        ...(supplier && a.payment !== "credit" ? { paidMinor: paid } : {}), lines: lines.map((l) => l.body),
      };
      return {
        summary: `فاتورة توريد${supplier ? ` من «${supplier.name}»` : ""} بـ ${fmt(total)}: مدفوع ${fmt(paid)}${supplier ? `، يبقى للمورد ${fmt(total - paid)}` : ""}`,
        details: [
          { branch: store.name, supplier: supplier?.name, date: body.invoiceDate, total: lyd(total), paidNow: lyd(paid), ...(supplier ? { owedToSupplierAfter: lyd(Number(supplier.balance_minor) + total - paid) } : {}) },
          ...lines.map((l) => l.show),
        ],
        ops: [{ op: "purchase.create", body }],
      };
    },
  }),
];

// ── Stopping and deleting (only for connections the owner allowed to delete) ──────────
export const DELETE_TOOLS: ToolDef[] = [
  defineTool({
    name: "stop_products",
    description: "Prepare stopping items (up to 100): they leave the till and the lists, their history stays, and they can be restarted later. Nothing changes until confirm_change.",
    input: z.object({ productIds: z.array(uuid).min(1).max(100) }),
    async run(ctx, a): Promise<Prepared> {
      const byId = await products(ctx, a.productIds);
      const live = [...byId.values()].filter((p) => p.active);
      if (!live.length) throw new ToolError("الأصناف هذي موقفة من قبل.");
      return {
        summary: `إيقاف ${live.length} ${live.length === 1 ? "صنف" : "أصناف"}`,
        details: live.map((p) => p.name),
        ops: live.map((p) => ({ op: "product.stop", productId: p.id, name: p.name })),
      };
    },
  }),

  defineTool({
    name: "delete_expense",
    description: "Prepare deleting an expense recorded by mistake (its id from expenses_report). Nothing changes until confirm_change.",
    input: z.object({ expenseId: uuid }),
    async run(ctx, a): Promise<Prepared> {
      const e = (await ctx.app.db.query(
        `SELECT category, amount_minor, to_char(spent_on, 'YYYY-MM-DD') AS day, note FROM expenses WHERE id = $1 AND tenant_id = $2`,
        [a.expenseId, ctx.caller.tenantId],
      )).rows[0];
      if (!e) throw new ToolError("المصروف غير موجود.");
      const what = `«${e.category}» ${fmt(Number(e.amount_minor))} يوم ${e.day}`;
      return { summary: `حذف مصروف ${what}`, details: [{ heading: e.category, amount: lyd(e.amount_minor), date: e.day, note: e.note }], ops: [{ op: "expense.delete", id: a.expenseId, what }] };
    },
  }),

  defineTool({
    name: "delete_category",
    description: "Prepare deleting a department. Its items stay, with no department. Nothing changes until confirm_change.",
    input: z.object({ categoryId: uuid }),
    async run(ctx, a): Promise<Prepared> {
      const c = (await ctx.app.db.query(
        `SELECT c.name, (SELECT count(*)::int FROM products p WHERE p.category_id = c.id) AS items FROM categories c WHERE c.id = $1 AND c.tenant_id = $2`,
        [a.categoryId, ctx.caller.tenantId],
      )).rows[0];
      if (!c) throw new ToolError("القسم غير موجود.");
      return {
        summary: `حذف قسم «${c.name}»`,
        details: [{ department: c.name, items: c.items, note: c.items ? `${c.items} صنف يبقوا بدون قسم` : undefined }],
        ops: [{ op: "category.delete", id: a.categoryId, name: c.name }],
      };
    },
  }),
];
