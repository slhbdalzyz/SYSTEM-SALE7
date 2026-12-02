import type { FastifyInstance } from "fastify";
import { numberSeq, plainNumber, readNumber } from "../invoice-number";
import { z } from "zod";
import { refundFor, returnInputSchema } from "@pos/shared";
import { audit, inTx } from "../db";
import { HttpError, authenticate, requireDevice, verifyApproval } from "../auth";
import { alertBigReturn, flushPushes } from "../alerts";
import { payrollReturn } from "./payroll";
import { returnShares } from "./oils";
import { addPoints } from "../loyalty";

export async function returnRoutes(app: FastifyInstance) {
  async function loadSale(tenantId: string, where: { id?: string; number?: string; seq?: string; deviceId?: string | null }) {
    const s = (await app.db.query(
      `SELECT s.id, s.number, s.kind, s.created_at, s.total_minor, s.discount_minor, s.customer_id, s.employee_id, c.name AS customer_name, u.name AS cashier
       FROM sales s JOIN users u ON u.id = s.user_id LEFT JOIN customers c ON c.id = s.customer_id
       WHERE s.tenant_id = $1 AND ($2::uuid IS NULL OR s.id = $2)
         AND ($3::text IS NULL OR ${plainNumber("s.number")} = $3)
         AND ($4::text IS NULL OR (s.kind = 'sale' AND ${numberSeq("s.number")} = $4))
       ORDER BY (s.device_id = $5::uuid) DESC NULLS LAST, s.created_at DESC LIMIT 1`,
      [tenantId, where.id ?? null, where.number ?? null, where.seq ?? null, where.deviceId ?? null],
    )).rows[0];
    if (!s) return null;
    const lines = (await app.db.query(
      `SELECT l.id, l.product_id, l.unit_id, l.name, l.qty_milli, l.price_minor, l.discount_minor, l.tax_minor, l.total_minor, l.cost_minor, l.serials, l.warranty_until, u.factor_milli,
         COALESCE((SELECT -sum(r.qty_milli) FROM sale_lines r WHERE r.original_line_id = l.id), 0)::bigint AS returned_milli
       FROM sale_lines l JOIN product_units u ON u.id = l.unit_id WHERE l.sale_id = $1 ORDER BY l.id`,
      [s.id],
    )).rows;
    const lineDiscount = lines.reduce((a, l) => a + l.discount_minor, 0);
    const linesNet = lines.reduce((a, l) => a + l.total_minor, 0);
    const payments = (await app.db.query(`SELECT method, amount_minor FROM payments WHERE sale_id = $1`, [s.id])).rows;
    return { ...s, invoice_discount_minor: s.discount_minor - lineDiscount, lines_net_minor: linesNet, lines, payments };
  }

  /** Finds a sale by its invoice number, with how much of each line can still come back. */
  app.get("/sales/lookup", { preHandler: authenticate }, async (req) => {
    const { number } = z.object({ number: z.string().min(1).max(40) }).parse(req.query);
    // The full number, or just its count ("123"): this till's invoice first, then the latest one.
    const n = readNumber(number);
    const s = await loadSale(req.user.tid, {
      // Stored numbers are compared without the zeros after the dash, so what was typed loses them too.
      ...(n === null ? { number: number.trim().toUpperCase().replace(/-0+([0-9])/, "-$1") } : "full" in n ? { number: n.full } : { seq: n.seq }),
      deviceId: (req.user as { did?: string }).did ?? null,
    });
    if (!s) throw new HttpError(404, "الفاتورة غير موجودة");
    if (s.kind !== "sale") throw new HttpError(400, "هذي فاتورة مرتجع");
    return s;
  });

  app.post("/returns", { preHandler: requireDevice }, async (req) => {
    const who = req.user;
    const b = returnInputSchema.parse(req.body);
    const done = await app.db.query(`SELECT 1 FROM sales WHERE id = $1 AND tenant_id = $2`, [b.id, who.tid]);
    if (done.rowCount) return { id: b.id, status: "duplicate" };

    const approvedBy = !["owner", "manager"].includes(who.role) ? await verifyApproval(app.db, who.tid, b.approval) : who.sub;
    const orig = await loadSale(who.tid, { id: b.originalSaleId });
    if (!orig || orig.kind !== "sale") throw new HttpError(404, "الفاتورة الأصلية غير موجودة");
    if (b.refundMethod === "credit" && !orig.customer_id) throw new HttpError(400, "الإرجاع على الحساب يحتاج فاتورة عليها عميل");
    if (b.refundMethod === "payroll" && !orig.employee_id) throw new HttpError(400, "الإرجاع على الراتب يحتاج فاتورة مخصومة من راتب موظف");
    if (b.shiftId) {
      const sh = await app.db.query(`SELECT 1 FROM shifts WHERE id = $1 AND tenant_id = $2 AND device_id = $3 AND closed_at IS NULL`, [b.shiftId, who.tid, who.did]);
      if (!sh.rowCount) throw new HttpError(400, "الوردية غير مفتوحة على هذا الجهاز");
    }

    const priced = b.lines.map((r) => {
      const l = orig.lines.find((x: { id: string }) => x.id === r.saleLineId);
      if (!l) throw new HttpError(400, "صنف مش من هذي الفاتورة");
      if (r.qtyMilli > l.qty_milli - l.returned_milli) throw new HttpError(400, `الكمية المرجعة أكبر من المتبقي: ${l.name}`);
      const refund = refundFor(
        { qtyMilli: l.qty_milli, priceMinor: l.price_minor, discountMinor: l.discount_minor, costMinor: l.cost_minor },
        { linesNetMinor: orig.lines_net_minor, invoiceDiscountMinor: orig.invoice_discount_minor },
        r.qtyMilli,
      );
      return { l, qty: r.qtyMilli, ...refund, taxMinor: Math.round((l.tax_minor * r.qtyMilli) / l.qty_milli) };
    });
    const total = priced.reduce((a, p) => a + p.totalMinor, 0);
    const tax = priced.reduce((a, p) => a + p.taxMinor, 0);

    // Loyalty: the part of the sale paid with points comes back as points, not money, and the points
    // the sale earned go back in the same share. Worked out on the running total of everything
    // returned from this sale, so several partial returns never add up to more than the whole.
    const loyalty = { pointsMinor: 0, pointsBack: 0, pointsTaken: 0 };
    if (orig.customer_id && orig.total_minor > 0) {
      const pointsPaid = orig.payments.filter((p: { method: string }) => p.method === "points").reduce((a: number, p: { amount_minor: number }) => a + p.amount_minor, 0);
      const ledger = (await app.db.query(
        `SELECT COALESCE(-sum(points) FILTER (WHERE kind = 'redeem'), 0)::bigint AS redeemed, COALESCE(sum(points) FILTER (WHERE kind = 'earn'), 0)::bigint AS earned
         FROM loyalty_entries WHERE sale_id = $1`,
        [orig.id],
      )).rows[0];
      const before = Number((await app.db.query(`SELECT COALESCE(-sum(total_minor), 0)::bigint AS t FROM sales WHERE original_sale_id = $1 AND kind = 'return'`, [orig.id])).rows[0].t);
      const share = (n: number, upto: number) => Math.round((n * Math.min(upto, orig.total_minor)) / orig.total_minor);
      const part = (n: number) => share(n, before + total) - share(n, before);
      loyalty.pointsMinor = Math.min(part(pointsPaid), total);
      loyalty.pointsBack = part(Number(ledger.redeemed));
      loyalty.pointsTaken = part(Number(ledger.earned));
    }

    try {
      await inTx(app.db, async (tx) => {
        await tx.query(
          `INSERT INTO sales (id, tenant_id, store_id, device_id, shift_id, user_id, number, subtotal_minor, discount_minor, tax_minor, total_minor, paid_minor, change_minor,
             created_at, customer_id, kind, original_sale_id, approved_by, reason)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,0,$9,$8,$8,0,now(),$10,'return',$11,$12,$13)`,
          [b.id, who.tid, who.sid, who.did, b.shiftId ?? null, who.sub, b.number, -total, -tax, orig.customer_id, orig.id, approvedBy, b.reason],
        );
        const shareBack: { origLineId: string; lineId: string; fraction: number }[] = [];
        for (const p of priced) {
          const lineId = (await tx.query(
            `INSERT INTO sale_lines (tenant_id, sale_id, product_id, unit_id, name, qty_milli, price_minor, discount_minor, tax_minor, total_minor, cost_minor, original_line_id)
             VALUES ($1,$2,$3,$4,$5,$6,$7,0,$8,$9,$10,$11) RETURNING id`,
            [who.tid, b.id, p.l.product_id, p.l.unit_id, p.l.name, -p.qty, p.l.price_minor, -p.taxMinor, -p.totalMinor, -p.costMinor, p.l.id],
          )).rows[0].id as string;
          shareBack.push({ origLineId: p.l.id, lineId, fraction: Math.min(1, p.qty / Number(p.l.qty_milli)) });
          // A cooked dish does not go back on the shelf, and its ingredients are already used.
          await tx.query(
            `INSERT INTO stock_movements (tenant_id, store_id, product_id, qty_milli, kind, ref_id, note, user_id)
             SELECT $1,$2,$3,$4,'return',$5,$6,$7 WHERE NOT EXISTS (SELECT 1 FROM recipe_lines WHERE product_id = $3) AND NOT EXISTS (SELECT 1 FROM products WHERE id = $3 AND is_service)`,
            [who.tid, who.sid, p.l.product_id, Math.round((p.qty * p.l.factor_milli) / 1000), b.id, b.reason, who.sub],
          );
          // Phones with their own numbers go back in stock under the same numbers.
          if (p.l.serials?.length) {
            const pieces = Math.round((p.qty * p.l.factor_milli) / 1e6);
            await tx.query(
              `UPDATE product_serials SET status = 'in_stock', sale_id = NULL, sold_at = NULL, warranty_until = NULL, store_id = $4
               WHERE id IN (SELECT id FROM product_serials WHERE tenant_id = $1 AND sale_id = $2 AND status = 'sold' AND serial = ANY($3::text[]) ORDER BY serial LIMIT $5)`,
              [who.tid, orig.id, p.l.serials, who.sid, pieces],
            );
            await tx.query(`UPDATE products SET updated_at = now() WHERE id = $1`, [p.l.product_id]);
          }
        }
        // A service coming back takes its technicians' share back with it.
        await returnShares(tx, { tid: who.tid, storeId: who.sid ?? null, returnId: b.id, number: b.number, by: who.sub, lines: shareBack });
        if (loyalty.pointsMinor > 0) {
          await tx.query(`INSERT INTO payments (tenant_id, sale_id, method, amount_minor) VALUES ($1,$2,'points',$3)`, [who.tid, b.id, -loyalty.pointsMinor]);
        }
        const refund = total - loyalty.pointsMinor;
        if (refund > 0 || loyalty.pointsMinor === 0) {
          await tx.query(`INSERT INTO payments (tenant_id, sale_id, method, amount_minor) VALUES ($1,$2,$3,$4)`, [who.tid, b.id, b.refundMethod, -refund]);
        }
        if (b.refundMethod === "payroll" && refund > 0) {
          await payrollReturn(tx, { tid: who.tid, employeeId: orig.employee_id, originalSaleId: orig.id, returnId: b.id, number: b.number, amountMinor: refund, by: who.sub });
        }
        if (orig.customer_id) {
          const p = { tenantId: who.tid, customerId: orig.customer_id, kind: "return" as const, saleId: b.id, userId: who.sub };
          await addPoints(tx, { ...p, points: loyalty.pointsBack, note: "نقاط مدفوعة رجعت" });
          await addPoints(tx, { ...p, points: -loyalty.pointsTaken, note: "نقاط الفاتورة انسحبت" });
        }
        await audit(tx, {
          tenantId: who.tid, userId: who.sub, deviceId: who.did, action: "sale.return", entity: "sale", entityId: orig.id,
          data: { returnNumber: b.number, original: orig.number, total, method: b.refundMethod, approvedBy, reason: b.reason, ...(loyalty.pointsMinor || loyalty.pointsTaken ? { loyalty } : {}) },
        });
        const cashier = (await tx.query(`SELECT name FROM users WHERE id = $1`, [who.sub])).rows[0]?.name ?? "";
        await alertBigReturn(tx, { tenantId: who.tid, storeId: who.sid!, totalMinor: total, number: b.number, original: orig.number, reason: b.reason, cashier });
      });
    } catch (e) {
      const err = e as { code?: string; constraint?: string };
      if (err.code === "23505" && err.constraint === "sales_pkey") return { id: b.id, status: "duplicate" };
      if (err.code === "23505") throw new HttpError(409, "رقم الفاتورة مكرر");
      throw e;
    }
    await flushPushes(app.db, who.tid);
    return { id: b.id, status: "accepted", totalMinor: total, refundMinor: total - loyalty.pointsMinor, ...loyalty, lines: priced.map((p) => ({ name: p.l.name, qtyMilli: p.qty, priceMinor: p.l.price_minor, totalMinor: p.totalMinor })) };
  });
}
