import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { OTHER_METHODS, customerInputSchema, type CatalogCustomer } from "@pos/shared";
import { audit, inTx, type Tx } from "../db";
import { ownBank } from "./money";
import { HttpError, authenticate, requireDevice, requirePerm } from "../auth";

function conflict(e: unknown): never {
  const err = e as { code?: string };
  if (err.code === "23505") throw new HttpError(409, "رقم الهاتف مسجل لعميل ثاني");
  throw e;
}

/** One part of a payment on a customer's balance: cash, or any way a sale can be paid. */
const settlePart = z.object({
  id: z.string().uuid(),
  method: z.enum(["cash", ...OTHER_METHODS]),
  amountMinor: z.number().int().positive(),
  /** The shop's own name for the way (one of its added methods). */
  label: z.string().trim().max(40).optional(),
  bankAccountId: z.string().uuid().nullable().optional(),
  /** The transfer or cheque number. */
  reference: z.string().trim().max(60).optional(),
});
export type SettlePart = z.infer<typeof settlePart>;

/**
 * The body of a payment on a balance: several parts (some cash, the rest by transfer…), or the
 * old single `{ id, method, amountMinor }` that tills on an older version still send.
 */
const settleBody = z
  .object({
    parts: z.array(settlePart).min(1).max(8).optional(),
    id: z.string().uuid().optional(),
    method: z.enum(["cash", ...OTHER_METHODS]).optional(),
    amountMinor: z.number().int().positive().optional(),
    shiftId: z.string().uuid().nullable().optional(),
    storeId: z.string().uuid().optional(),
    note: z.string().trim().max(200).optional(),
  })
  .transform((b, ctx) => {
    const parts = b.parts ?? (b.id && b.method && b.amountMinor ? [{ id: b.id, method: b.method, amountMinor: b.amountMinor }] : null);
    if (!parts) {
      ctx.addIssue({ code: "custom", message: "المبلغ وطريقة الدفع مطلوبين" });
      return z.NEVER;
    }
    if (new Set(parts.map((p) => p.id)).size !== parts.length) {
      ctx.addIssue({ code: "custom", message: "أجزاء الدفع مكررة" });
      return z.NEVER;
    }
    return { parts, shiftId: b.shiftId ?? null, storeId: b.storeId, note: b.note || null };
  });

/**
 * Records the parts of one payment. A transfer or a cheque goes to the bank account the customer
 * sent it to (the shop's default when none is picked); a card or a wallet to the picked account,
 * else the one this till's card machine pays into. The ids come from the client, so a retry adds
 * nothing twice. Returns the parts that were new.
 */
export async function settle(tx: Tx, a: { tid: string; customerId: string; storeId: string; deviceId: string | null; shiftId: string | null; userId: string; note: string | null; parts: SettlePart[] }) {
  const added: SettlePart[] = [];
  for (const p of a.parts) {
    const picked = p.method === "cash" ? null : await ownBank(tx, a.tid, p.bankAccountId);
    const r = await tx.query(
      `INSERT INTO customer_payments (id, tenant_id, customer_id, store_id, device_id, shift_id, user_id, method, amount_minor, note, label, reference, bank_account_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,
               COALESCE($13::uuid, CASE WHEN $8 NOT IN ('cash', 'transfer', 'cheque') THEN (SELECT card_bank_id FROM devices WHERE id = $5 AND tenant_id = $2) END))
       ON CONFLICT (id) DO NOTHING RETURNING id`,
      [p.id, a.tid, a.customerId, a.storeId, a.deviceId, a.shiftId, a.userId, p.method, p.amountMinor, a.note, p.label || null, p.reference || null, picked],
    );
    if (r.rowCount) added.push(p);
  }
  if (added.length) {
    await audit(tx, {
      tenantId: a.tid, userId: a.userId, deviceId: a.deviceId, action: "customer.payment", entity: "customer", entityId: a.customerId,
      data: { amount: added.reduce((x, p) => x + p.amountMinor, 0), method: added.length === 1 ? added[0].method : "split", parts: added.map((p) => ({ method: p.method, amount: p.amountMinor, ...(p.label ? { label: p.label } : {}), ...(p.reference ? { reference: p.reference } : {}) })) },
    });
  }
  return added;
}

export async function customerRoutes(app: FastifyInstance) {
  const managers = { preHandler: requirePerm("customers") };

  async function list(tenantId: string, q?: string, id?: string): Promise<CatalogCustomer[]> {
    const r = await app.db.query(
      `SELECT c.id, c.name, c.phone, c.credit_limit_minor, c.active, c.price_tier, b.balance_minor,
         COALESCE((SELECT sum(e.points) FROM loyalty_entries e WHERE e.customer_id = c.id), 0)::bigint AS points
       FROM customers c JOIN customer_balances b ON b.customer_id = c.id
       WHERE c.tenant_id = $1 AND ($2::text IS NULL OR c.name ILIKE '%' || $2 || '%' OR c.phone LIKE '%' || $2 || '%')
         AND ($3::uuid IS NULL OR c.id = $3)
       ORDER BY c.name LIMIT 1000`,
      [tenantId, q ?? null, id ?? null],
    );
    return r.rows.map((c) => ({ id: c.id, name: c.name, phone: c.phone, creditLimitMinor: c.credit_limit_minor, balanceMinor: c.balance_minor, points: Number(c.points), active: c.active, priceTier: c.price_tier }));
  }

  /** Devices keep this list for picking a customer and checking credit while offline. */
  app.get("/customers", { preHandler: authenticate }, async (req) => {
    const { q } = z.object({ q: z.string().max(60).optional() }).parse(req.query);
    return list(req.user.tid, q);
  });

  /** Cashiers can add a customer at the counter; only managers set or change credit limits. */
  app.post("/customers", { preHandler: authenticate }, async (req) => {
    const b = customerInputSchema.parse(req.body);
    const limit = req.user.role === "cashier" ? 0 : (b.creditLimitMinor ?? null);
    try {
      const r = await app.db.query(
        `INSERT INTO customers (tenant_id, name, phone, note, credit_limit_minor, price_tier) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
        [req.user.tid, b.name, b.phone ?? null, b.note ?? null, limit, req.user.role === "cashier" ? "retail" : (b.priceTier ?? "retail")],
      );
      await audit(app.db, { tenantId: req.user.tid, userId: req.user.sub, deviceId: req.user.did, action: "customer.create", entity: "customer", entityId: r.rows[0].id, data: { name: b.name, creditLimit: limit } });
      return (await list(req.user.tid, undefined, r.rows[0].id))[0];
    } catch (e) {
      conflict(e);
    }
  });

  app.patch("/customers/:id", managers, async (req) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const b = customerInputSchema.partial().parse(req.body);
    const before = (await list(req.user.tid, undefined, id))[0];
    if (!before) throw new HttpError(404, "العميل غير موجود");
    try {
      await app.db.query(
        `UPDATE customers SET name = COALESCE($3, name), phone = CASE WHEN $4 THEN $5 ELSE phone END, note = COALESCE($6, note),
           credit_limit_minor = CASE WHEN $7 THEN $8 ELSE credit_limit_minor END, active = COALESCE($9, active), price_tier = COALESCE($10, price_tier), updated_at = now()
         WHERE id = $1 AND tenant_id = $2`,
        [id, req.user.tid, b.name ?? null, "phone" in b, b.phone ?? null, b.note ?? null, "creditLimitMinor" in b, b.creditLimitMinor ?? null, b.active ?? null, b.priceTier ?? null],
      );
    } catch (e) {
      conflict(e);
    }
    if ("creditLimitMinor" in b && b.creditLimitMinor !== before.creditLimitMinor) {
      await audit(app.db, { tenantId: req.user.tid, userId: req.user.sub, action: "customer.credit_limit", entity: "customer", entityId: id, data: { from: before.creditLimitMinor, to: b.creditLimitMinor } });
    }
    return (await list(req.user.tid, undefined, id))[0];
  });

  /** A customer pays down their balance at the counter, in one way or split across several. */
  app.post("/customers/:id/payments", { preHandler: requireDevice }, async (req) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const b = settleBody.parse(req.body);
    const c = (await list(req.user.tid, undefined, id))[0];
    if (!c) throw new HttpError(404, "العميل غير موجود");
    if (b.shiftId) {
      const sh = await app.db.query(`SELECT 1 FROM shifts WHERE id = $1 AND tenant_id = $2 AND device_id = $3`, [b.shiftId, req.user.tid, req.user.did]);
      if (!sh.rowCount) throw new HttpError(400, "الوردية غير موجودة على هذا الجهاز");
    }
    await inTx(app.db, (tx) => settle(tx, { tid: req.user.tid, customerId: id, storeId: req.user.sid!, deviceId: req.user.did!, shiftId: b.shiftId, userId: req.user.sub, note: b.note, parts: b.parts }));
    return (await list(req.user.tid, undefined, id))[0];
  });

  /**
   * The owner or a manager takes a payment from the office or the phone (a transfer that came to
   * the bank, a cheque handed over…). No till and no shift: it shows in the treasury, not in a drawer.
   */
  app.post("/customers/:id/settle", managers, async (req) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const b = settleBody.parse(req.body);
    const c = (await list(req.user.tid, undefined, id))[0];
    if (!c) throw new HttpError(404, "العميل غير موجود");
    const st = await app.db.query(
      `SELECT id FROM stores WHERE tenant_id = $1 AND ($2::uuid IS NULL OR id = $2) ORDER BY (id = $2) DESC NULLS LAST, active DESC, created_at LIMIT 1`,
      [req.user.tid, b.storeId ?? null],
    );
    if (!st.rows[0] || (b.storeId && st.rows[0].id !== b.storeId)) throw new HttpError(400, "الفرع غير موجود");
    await inTx(app.db, (tx) => settle(tx, { tid: req.user.tid, customerId: id, storeId: st.rows[0].id, deviceId: null, shiftId: null, userId: req.user.sub, note: b.note, parts: b.parts }));
    return (await list(req.user.tid, undefined, id))[0];
  });

  /** Every credit sale, credit refund and payment, oldest first, with a running balance. */
  app.get("/customers/:id/statement", { preHandler: authenticate }, async (req) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const c = (await list(req.user.tid, undefined, id))[0];
    if (!c) throw new HttpError(404, "العميل غير موجود");
    const r = await app.db.query(
      `SELECT * FROM (
         SELECT s.created_at AS at, s.kind AS type, s.number AS ref, p.amount_minor AS amount_minor,
                NULL::text AS label, NULL::text AS bank, NULL::text AS reference, NULL::text AS note, NULL::text AS by_name
         FROM payments p JOIN sales s ON s.id = p.sale_id WHERE s.customer_id = $1 AND p.method = 'credit'
         UNION ALL
         SELECT cp.created_at, 'payment', cp.method, -cp.amount_minor, cp.label,
                (SELECT ba.bank_name || COALESCE(' · ' || ba.name, '') FROM bank_accounts ba WHERE ba.id = cp.bank_account_id), cp.reference, cp.note,
                (SELECT u.name FROM users u WHERE u.id = cp.user_id)
           FROM customer_payments cp WHERE cp.customer_id = $1
         UNION ALL
         SELECT c.created_at, 'opening', '', c.opening_balance_minor, NULL, NULL, NULL, NULL, NULL FROM customers c WHERE c.id = $1 AND c.opening_balance_minor <> 0
       ) t ORDER BY at, type = 'opening' DESC`,
      [id],
    );
    let running = 0;
    const entries = r.rows.map((e) => ({ ...e, balance_minor: (running += e.amount_minor) }));
    return { customer: c, entries };
  });
}
