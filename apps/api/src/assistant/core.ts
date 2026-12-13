// What the assistant connection shares: the platform's settings, the public addresses, which
// shops may use it, and the keys an assistant holds (kept only as hashes).
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { FastifyRequest } from "fastify";
import { readAssistantConfig, type AssistantAccess, type AssistantConfig } from "@pos/shared";
import type { Db, Tx } from "../db";

/** The path the API sits under on the public address (Vercel and Caddy serve it at /api). */
let prefix = (process.env.API_PREFIX ?? "").replace(/\/+$/, "");
export const setApiPrefix = (p: string) => void (prefix = p.replace(/\/+$/, ""));

/** The address the caller used, as the proxy in front passed it on. */
export function originOf(req: FastifyRequest): string {
  return `${req.protocol}://${req.host}`;
}
/** Where the API's own routes are on the public address. */
export const apiBase = (req: FastifyRequest) => `${originOf(req)}${prefix}`;
/** The address the owner pastes into Claude or ChatGPT. */
export const mcpUrl = (req: FastifyRequest) => `${apiBase(req)}/mcp`;
/** Where an assistant reads how to sign in for that address (RFC 9728, the path after the well-known part). */
export const resourceMetadataUrl = (req: FastifyRequest) => `${originOf(req)}/.well-known/oauth-protected-resource${prefix}/mcp`;

export async function assistantConfig(q: Db | Tx): Promise<AssistantConfig> {
  return readAssistantConfig((await q.query(`SELECT value FROM platform_settings WHERE key = 'assistant'`)).rows[0]?.value);
}

export const TZ = "Africa/Tripoli";

export interface AccessInfo {
  access: AssistantAccess;
  planName: string;
  addonUntil: string | null;
  trialUsed: number;
  today: number;
  lastMinute: number;
}

/**
 * Why the assistant works for this shop, or why not. The platform's switch first, then a shop the
 * platform closed it for, then its plan (or the platform opened it for the shop), then the paid
 * add-on, then the free tries.
 */
export async function accessOf(q: Db | Tx, tid: string, cfg: AssistantConfig): Promise<AccessInfo> {
  const r = (await q.query(
    `SELECT t.features AS own, p.features AS plan, p.name AS plan_name, t.assistant_until,
            (SELECT count(*)::int FROM assistant_calls c WHERE c.tenant_id = t.id AND c.trial) AS trial_used,
            (SELECT count(*)::int FROM assistant_calls c WHERE c.tenant_id = t.id AND c.at >= (date_trunc('day', now() AT TIME ZONE '${TZ}') AT TIME ZONE '${TZ}')) AS today,
            (SELECT count(*)::int FROM assistant_calls c WHERE c.tenant_id = t.id AND c.at > now() - interval '1 minute') AS last_minute
       FROM tenants t JOIN plans p ON p.code = t.plan_code WHERE t.id = $1`,
    [tid],
  )).rows[0];
  const own = (r?.own ?? {}) as Record<string, boolean | undefined>;
  const plan = (r?.plan ?? {}) as Record<string, boolean | undefined>;
  const until = r?.assistant_until ? new Date(r.assistant_until) : null;
  const trialUsed = Number(r?.trial_used ?? 0);
  const access: AssistantAccess = !cfg.enabled ? "off"
    : own.assistant === false ? "blocked"
      : own.assistant === true || (plan.assistant ?? true) ? "plan"
        : until && until.getTime() > Date.now() ? "addon"
          : trialUsed < cfg.freeCalls ? "trial"
            : "ended";
  return { access, planName: (r?.plan_name as string) ?? "", addonUntil: until ? until.toISOString() : null, trialUsed, today: Number(r?.today ?? 0), lastMinute: Number(r?.last_minute ?? 0) };
}

/** Why a shop can't use it right now, in words the owner can act on; null when it can. */
export function accessProblem(a: AccessInfo, cfg: AssistantConfig): string | null {
  if (a.access === "off") return "خدمة ربط المساعد متوقفة حالياً من المنصة.";
  if (a.access === "blocked") return "ربط المساعد مقفول لهذا المحل. تواصل مع خدمة Sale7.";
  if (a.access === "ended") return `خلصت المحاولات المجانية (${cfg.freeCalls}). صاحب المحل يقدر يفعّل «ربط Claude و ChatGPT» من صفحة الربط في المنظومة.`;
  if (a.today >= cfg.dailyLimit) return `وصلت حد اليوم (${cfg.dailyLimit} طلب). يرجع يشتغل بكرة.`;
  if (a.lastMinute >= 60) return "طلبات كثيرة في دقيقة وحدة. استنى شوية وعاود.";
  return null;
}

// ── Keys ──────────────────────────────────────────────────────────────────────────

export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
/** A random key with a readable start, so a leaked one is easy to recognise. */
export const newSecret = (kind: string) => `s7${kind}_${randomBytes(32).toString("base64url")}`;
export const sameHash = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
/** PKCE: the app proves it is the one that started the sign-in. */
export const pkceS256 = (verifier: string) => createHash("sha256").update(verifier).digest("base64url");

export const ACCESS_TTL_S = 3600;
export const REFRESH_TTL_DAYS = 60;

/** A fresh pair of keys for a connection. */
export async function issueTokens(q: Db | Tx, grantId: string) {
  const access = newSecret("a");
  const refresh = newSecret("r");
  await q.query(
    `INSERT INTO assistant_tokens (hash, kind, grant_id, expires_at) VALUES
       ($1, 'access', $3, now() + make_interval(secs => ${ACCESS_TTL_S})),
       ($2, 'refresh', $3, now() + make_interval(days => ${REFRESH_TTL_DAYS}))`,
    [sha256(access), sha256(refresh), grantId],
  );
  return { access, refresh };
}

export interface Caller {
  grantId: string;
  tenantId: string;
  userId: string;
  clientId: string;
  client: string;
  canWrite: boolean;
  canDelete: boolean;
}

/** Who an access key belongs to. Only a live key of a connection still allowed, of an owner still active. */
export async function callerOf(db: Db, token: string): Promise<Caller | null> {
  const r = (await db.query(
    `SELECT g.id, g.tenant_id, g.user_id, g.client_id, g.can_write, g.can_delete, c.name AS client, u.role, u.active, g.last_used_at
       FROM assistant_tokens k JOIN assistant_grants g ON g.id = k.grant_id JOIN assistant_clients c ON c.id = g.client_id JOIN users u ON u.id = g.user_id
      WHERE k.hash = $1 AND k.kind = 'access' AND k.expires_at > now() AND g.revoked_at IS NULL AND u.tenant_id = g.tenant_id`,
    [sha256(token)],
  )).rows[0];
  if (!r || r.role !== "owner" || !r.active) return null;
  if (!r.last_used_at || Date.now() - new Date(r.last_used_at).getTime() > 60_000) {
    await db.query(`UPDATE assistant_grants SET last_used_at = now() WHERE id = $1`, [r.id]);
  }
  return { grantId: r.id, tenantId: r.tenant_id, userId: r.user_id, clientId: r.client_id, client: r.client, canWrite: r.can_write, canDelete: r.can_delete };
}

/** Old codes and keys are of no use to anyone: cleared about once an hour, by whatever request comes. */
let sweptAt = 0;
export async function sweepTokens(db: Db) {
  if (Date.now() - sweptAt < 3_600_000) return;
  sweptAt = Date.now();
  await db.query(`DELETE FROM assistant_tokens WHERE expires_at < now() - interval '1 day'`).catch(() => {});
  await db.query(`UPDATE assistant_changes SET status = 'failed', result = '{"error":"expired"}' WHERE status = 'pending' AND expires_at < now() - interval '1 day'`).catch(() => {});
  // Apps that registered and never got anyone's yes.
  await db.query(
    `DELETE FROM assistant_clients c WHERE c.created_at < now() - interval '7 days' AND NOT EXISTS (SELECT 1 FROM assistant_grants g WHERE g.client_id = c.id)`,
  ).catch(() => {});
}
