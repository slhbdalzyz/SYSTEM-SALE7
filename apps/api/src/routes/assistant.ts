// The owner's page «🔌 ربط Claude و ChatGPT» (what is connected, what it may do, what it did) and
// the platform's side of it (the add-on a shop pays for, and its settings).
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { ASSISTANT_TOOLS, type AssistantStatus } from "@pos/shared";
import { HttpError, platformGuard, requireRole } from "../auth";
import { audit, inTx } from "../db";
import { forgetTenant } from "../billing";
import { isLocal } from "../edition";
import { accessOf, assistantConfig, mcpUrl } from "../assistant/core";
import { platformAudit } from "./platform";

export async function assistantRoutes(app: FastifyInstance) {
  const owner = { preHandler: requireRole("owner") };

  app.get("/assistant", owner, async (req): Promise<AssistantStatus> => {
    const tid = req.user.tid;
    const cfg = await assistantConfig(app.db);
    const a = await accessOf(app.db, tid, cfg);
    const [grants, recent, company] = await Promise.all([
      app.db.query(
        `SELECT g.id, c.name AS client, c.redirect_uris[1] AS uri, g.can_write, g.can_delete, g.created_at, g.last_used_at,
                (SELECT count(*)::int FROM assistant_calls x WHERE x.grant_id = g.id AND x.at > now() - interval '30 days') AS calls30
           FROM assistant_grants g JOIN assistant_clients c ON c.id = g.client_id
          WHERE g.tenant_id = $1 AND g.revoked_at IS NULL
            AND EXISTS (SELECT 1 FROM assistant_tokens k WHERE k.grant_id = g.id AND k.kind = 'refresh' AND k.expires_at > now() AND (k.used_at IS NULL OR k.used_at > now() - interval '30 seconds'))
          ORDER BY g.created_at DESC`,
        [tid],
      ),
      app.db.query(
        `SELECT x.at, x.tool, x.ok, x.note, c.name AS client FROM assistant_calls x
           LEFT JOIN assistant_grants g ON g.id = x.grant_id LEFT JOIN assistant_clients c ON c.id = g.client_id
          WHERE x.tenant_id = $1 ORDER BY x.at DESC LIMIT 30`,
        [tid],
      ),
      app.db.query(`SELECT value->>'phone' AS phone FROM platform_settings WHERE key = 'company'`),
    ]);
    const site = (uri: string) => {
      try {
        return new URL(uri).host;
      } catch {
        return "";
      }
    };
    return {
      edition: isLocal() ? "local" : "cloud",
      access: a.access,
      planName: a.planName,
      addonUntil: a.addonUntil,
      priceMinor: cfg.priceMinor,
      trial: { free: cfg.freeCalls, used: a.trialUsed },
      today: { calls: a.today, limit: cfg.dailyLimit },
      mcpUrl: mcpUrl(req),
      supportPhone: company.rows[0]?.phone || null,
      grants: grants.rows.map((g) => ({
        id: g.id, client: g.client, site: site(g.uri), write: g.can_write, delete: g.can_delete,
        createdAt: new Date(g.created_at).toISOString(), lastUsedAt: g.last_used_at ? new Date(g.last_used_at).toISOString() : null, calls30: g.calls30,
      })),
      recent: recent.rows.map((r) => ({
        at: new Date(r.at).toISOString(), tool: ASSISTANT_TOOLS[r.tool as keyof typeof ASSISTANT_TOOLS]?.label ?? r.tool, client: r.client ?? null, ok: r.ok, note: r.ok ? null : r.note,
      })),
    };
  });

  /** What one connection may do. Reading is always on. */
  app.patch("/assistant/grants/:id", owner, async (req) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const b = z.object({ write: z.boolean().optional(), delete: z.boolean().optional() }).parse(req.body);
    const r = await app.db.query(
      `UPDATE assistant_grants SET can_write = COALESCE($3, can_write), can_delete = COALESCE($4, can_delete)
        WHERE id = $1 AND tenant_id = $2 AND revoked_at IS NULL RETURNING (SELECT name FROM assistant_clients WHERE id = client_id) AS client, can_write, can_delete`,
      [id, req.user.tid, b.write ?? null, b.delete ?? null],
    );
    if (!r.rowCount) throw new HttpError(404, "الربط غير موجود");
    // Changes it prepared under the old rights are dropped.
    await app.db.query(`UPDATE assistant_changes SET status = 'failed', result = '{"error":"rights changed"}', done_at = now() WHERE grant_id = $1 AND status = 'pending'`, [id]);
    await audit(app.db, { tenantId: req.user.tid, userId: req.user.sub, action: "assistant.rights", entity: "assistant", entityId: id, data: { client: r.rows[0].client, write: r.rows[0].can_write, delete: r.rows[0].can_delete } });
    return { ok: true };
  });

  /** Disconnect: every key it holds stops working at once. */
  app.post("/assistant/grants/:id/revoke", owner, async (req) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const r = await app.db.query(
      `UPDATE assistant_grants SET revoked_at = now() WHERE id = $1 AND tenant_id = $2 AND revoked_at IS NULL RETURNING (SELECT name FROM assistant_clients WHERE id = client_id) AS client`,
      [id, req.user.tid],
    );
    if (!r.rowCount) throw new HttpError(404, "الربط غير موجود");
    await app.db.query(`DELETE FROM assistant_tokens WHERE grant_id = $1`, [id]);
    await app.db.query(`UPDATE assistant_changes SET status = 'failed', result = '{"error":"disconnected"}', done_at = now() WHERE grant_id = $1 AND status = 'pending'`, [id]);
    await audit(app.db, { tenantId: req.user.tid, userId: req.user.sub, action: "assistant.disconnect", entity: "assistant", entityId: id, data: { client: r.rows[0].client } });
    return { ok: true };
  });

  // ── The platform ─────────────────────────────────────────────────────────────────
  const g = (perm: Parameters<typeof platformGuard>[0]) => ({ preHandler: platformGuard(perm) });

  /** A shop's assistant: why it works or not, its connections, and how much it is used. */
  app.get("/platform/tenants/:id/assistant", g("view"), async (req) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const cfg = await assistantConfig(app.db);
    const a = await accessOf(app.db, id, cfg);
    const u = (await app.db.query(
      `SELECT (SELECT count(*)::int FROM assistant_grants WHERE tenant_id = $1 AND revoked_at IS NULL) AS connections,
              (SELECT count(*)::int FROM assistant_calls WHERE tenant_id = $1 AND at > now() - interval '30 days') AS calls30,
              (SELECT max(at) FROM assistant_calls WHERE tenant_id = $1) AS last_at`,
      [id],
    )).rows[0];
    return { access: a.access, addonUntil: a.addonUntil, trial: { free: cfg.freeCalls, used: a.trialUsed }, priceMinor: cfg.priceMinor, connections: u.connections, calls30: u.calls30, lastAt: u.last_at };
  });

  /** The shop paid for the add-on: recorded with its subscription payments, and the date moves on. */
  app.post("/platform/tenants/:id/assistant", g("payments"), async (req) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const b = z.object({
      months: z.number().int().min(1).max(36),
      amountMinor: z.number().int().min(0).optional(),
      method: z.enum(["cash", "bank", "card", "other"]),
      reference: z.string().max(200).optional(),
    }).parse(req.body);
    const cfg = await assistantConfig(app.db);
    const out = await inTx(app.db, async (tx) => {
      const t = (await tx.query(`SELECT plan_code, assistant_until FROM tenants WHERE id = $1 FOR UPDATE`, [id])).rows[0];
      if (!t) throw new HttpError(404, "المحل غير موجود");
      const from = new Date(Math.max(Date.now(), t.assistant_until ? new Date(t.assistant_until).getTime() : 0));
      const to = new Date(from);
      to.setMonth(to.getMonth() + b.months);
      const amount = b.amountMinor ?? cfg.priceMinor * b.months;
      const r = await tx.query(
        `INSERT INTO subscription_payments (tenant_id, plan_code, months, amount_minor, method, reference, period_from, period_to, recorded_by, item)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'assistant') RETURNING id, invoice_no`,
        [id, t.plan_code, b.months, amount, b.method, b.reference ?? null, from, to, req.user.sub],
      );
      await tx.query(`UPDATE tenants SET assistant_until = $2 WHERE id = $1`, [id, to]);
      await platformAudit(tx, { adminId: req.user.sub, tenantId: id, action: "assistant.addon", data: { months: b.months, amountMinor: amount, method: b.method, until: to.toISOString() } });
      return { id: r.rows[0].id as string, invoiceNo: Number(r.rows[0].invoice_no), until: to.toISOString(), amountMinor: amount };
    });
    forgetTenant(id);
    return out;
  });

  /** Stop the add-on now (it was recorded by mistake, or the shop asked). */
  app.post("/platform/tenants/:id/assistant/stop", g("edit"), async (req) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const r = await app.db.query(`UPDATE tenants SET assistant_until = NULL WHERE id = $1 RETURNING id`, [id]);
    if (!r.rowCount) throw new HttpError(404, "المحل غير موجود");
    await platformAudit(app.db, { adminId: req.user.sub, tenantId: id, action: "assistant.addon_stop" });
    return { ok: true };
  });
}
