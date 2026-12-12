// How Claude, ChatGPT and other assistants get a shop owner's permission (OAuth 2.1, as MCP asks):
// they find this server's sign-in details, register themselves, send the owner to our page to sign in
// and allow it, then swap the one-time code for keys. Only the shop's owner can allow it.
import { createHmac, randomBytes } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import bcrypt from "bcryptjs";
import { z } from "zod";
import { redirectAllowed, verifyTotp } from "@pos/shared";
import { audit } from "../db";
import {
  ACCESS_TTL_S, apiBase, assistantConfig, issueTokens, mcpUrl, newSecret, originOf, pkceS256, sameHash, sha256, sweepTokens,
} from "./core";
import { authorizePage, errorPage, type AuthorizeParams } from "./page";

const SCOPES = ["read", "write", "delete"];
const scopeOf = (g: { can_write: boolean; can_delete: boolean }) => ["read", ...(g.can_write ? ["write"] : []), ...(g.can_delete ? ["delete"] : [])].join(" ");

/** The same address, whatever a client did with a trailing slash. */
function sameResource(a: string, b: string) {
  try {
    const n = (s: string) => new URL(s).href.replace(/\/+$/, "");
    return n(a) === n(b);
  } catch {
    return false;
  }
}

function withParams(uri: string, p: Record<string, string | undefined>) {
  const u = new URL(uri);
  for (const [k, v] of Object.entries(p)) if (v !== undefined) u.searchParams.set(k, v);
  return u.toString();
}

/** Our own page: it may only post to us and then go back to the app's site, and nobody may frame it. */
function sendPage(reply: FastifyReply, body: string, status: number, redirectUri?: string) {
  let back = "";
  try {
    back = redirectUri ? ` ${new URL(redirectUri).origin}` : "";
  } catch {
    back = "";
  }
  return reply
    .status(status)
    .header("content-security-policy", `default-src 'none'; style-src 'unsafe-inline'; form-action 'self'${back}; frame-ancestors 'none'; base-uri 'none'`)
    .header("x-frame-options", "DENY")
    .header("cache-control", "no-store")
    .type("text/html; charset=utf-8")
    .send(body);
}

const registerSchema = z.object({
  redirect_uris: z.array(z.string().max(500)).min(1).max(10),
  client_name: z.string().max(200).optional(),
  token_endpoint_auth_method: z.enum(["none", "client_secret_post", "client_secret_basic"]).optional(),
  grant_types: z.array(z.string()).optional(),
  response_types: z.array(z.string()).optional(),
  scope: z.string().max(300).optional(),
});

interface Ticket { sub: string; tid: string; cid: string; w: boolean; d: boolean; exp: number }

export async function oauthRoutes(app: FastifyInstance, opts: { secret: string }) {
  // A short signed note between the password step and the authenticator-code step. Signed with its
  // own key, so it can never pass for a sign-in token anywhere else in the API.
  const ticketKey = createHmac("sha256", opts.secret).update("assistant-2fa-ticket").digest();
  const signTicket = (t: Omit<Ticket, "exp">) => {
    const body = Buffer.from(JSON.stringify({ ...t, exp: Date.now() + 5 * 60_000 })).toString("base64url");
    return `${body}.${createHmac("sha256", ticketKey).update(body).digest("base64url")}`;
  };
  const readTicket = (s: string): Ticket | null => {
    const [body, sig] = s.split(".");
    if (!body || !sig || !sameHash(createHmac("sha256", ticketKey).update(body).digest("base64url"), sig)) return null;
    try {
      const t = JSON.parse(Buffer.from(body, "base64url").toString()) as Ticket;
      return t.exp > Date.now() ? t : null;
    } catch {
      return null;
    }
  };

  app.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string", bodyLimit: 64 * 1024 }, (_req, body, done) => {
    done(null, Object.fromEntries(new URLSearchParams(body as string)));
  });

  // ── Discovery: where to sign in, for the MCP address ────────────────────────────
  const protectedResource = (req: FastifyRequest) => ({
    resource: mcpUrl(req),
    authorization_servers: [originOf(req)],
    scopes_supported: SCOPES,
    bearer_methods_supported: ["header"],
    resource_name: "Sale7",
  });
  app.get("/.well-known/oauth-protected-resource", async (req) => protectedResource(req));
  app.get("/.well-known/oauth-protected-resource/*", async (req) => protectedResource(req));

  const serverMeta = (req: FastifyRequest) => {
    const base = apiBase(req);
    return {
      issuer: originOf(req),
      authorization_endpoint: `${base}/oauth/authorize`,
      token_endpoint: `${base}/oauth/token`,
      registration_endpoint: `${base}/oauth/register`,
      revocation_endpoint: `${base}/oauth/revoke`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
      revocation_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
      scopes_supported: SCOPES,
    };
  };
  app.get("/.well-known/oauth-authorization-server", async (req) => serverMeta(req));
  app.get("/.well-known/oauth-authorization-server/*", async (req) => serverMeta(req));

  // ── An app introduces itself (dynamic client registration) ──────────────────────
  app.post("/oauth/register", { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } }, async (req, reply) => {
    reply.header("cache-control", "no-store");
    const p = registerSchema.safeParse(req.body ?? {});
    if (!p.success) return reply.status(400).send({ error: "invalid_client_metadata", error_description: p.error.issues[0]?.message ?? "bad metadata" });
    const b = p.data;
    const cfg = await assistantConfig(app.db);
    const bad = b.redirect_uris.find((u) => !redirectAllowed(u, cfg.redirectHosts));
    if (bad) return reply.status(400).send({ error: "invalid_redirect_uri", error_description: `This redirect address is not allowed: ${bad}` });
    const method = b.token_endpoint_auth_method ?? "none";
    const id = `s7c_${randomBytes(16).toString("hex")}`;
    const secret = method === "none" ? null : newSecret("s");
    // eslint-disable-next-line no-control-regex
    const name = (b.client_name ?? "").replace(/[\u0000-\u001f\u007f<>]/g, "").trim().slice(0, 60) || new URL(b.redirect_uris[0]).hostname;
    await app.db.query(`INSERT INTO assistant_clients (id, secret_hash, name, redirect_uris) VALUES ($1,$2,$3,$4)`, [id, secret ? sha256(secret) : null, name, b.redirect_uris]);
    void sweepTokens(app.db);
    return reply.status(201).send({
      client_id: id,
      client_id_issued_at: Math.floor(Date.now() / 1000),
      ...(secret ? { client_secret: secret, client_secret_expires_at: 0 } : {}),
      client_name: name,
      redirect_uris: b.redirect_uris,
      token_endpoint_auth_method: method,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      scope: SCOPES.join(" "),
    });
  });

  // ── The owner signs in and allows it ────────────────────────────────────────────
  type Checked = { fail: string } | { back: string } | { ok: { params: AuthorizeParams; client: string; site: string } };
  async function check(req: FastifyRequest, raw: Record<string, unknown>): Promise<Checked> {
    const s = (k: string) => (typeof raw[k] === "string" ? (raw[k] as string) : undefined);
    const cid = s("client_id") ?? "";
    const ruri = s("redirect_uri") ?? "";
    const c = cid.length <= 100 && cid ? (await app.db.query(`SELECT name, redirect_uris FROM assistant_clients WHERE id = $1`, [cid])).rows[0] : null;
    if (!c) return { fail: "التطبيق اللي طلب الربط مش معروف عندنا." };
    // Never send anything to an address the app didn't register: it could be someone else's site.
    if (!(c.redirect_uris as string[]).includes(ruri)) return { fail: "عنوان الرجوع مش مطابق للتطبيق اللي طلب الربط." };
    const cfg = await assistantConfig(app.db);
    if (!redirectAllowed(ruri, cfg.redirectHosts)) return { fail: "الموقع اللي طلب الربط مش من المواقع المسموحة." };
    if (!cfg.enabled) return { fail: "خدمة ربط المساعد متوقفة حالياً." };
    const state = s("state")?.slice(0, 1000);
    const back = (error: string, desc?: string): Checked => ({ back: withParams(ruri, { error, error_description: desc, state }) });
    if (s("response_type") !== "code") return back("unsupported_response_type");
    const challenge = s("code_challenge");
    if (!challenge || !/^[A-Za-z0-9_-]{43,128}$/.test(challenge) || s("code_challenge_method") !== "S256") return back("invalid_request", "PKCE with S256 is required");
    const resource = s("resource");
    if (resource && !sameResource(resource, mcpUrl(req))) return back("invalid_target", "Unknown resource");
    return {
      ok: {
        params: { response_type: "code", client_id: cid, redirect_uri: ruri, state, code_challenge: challenge, code_challenge_method: "S256", scope: s("scope")?.slice(0, 300), resource },
        client: c.name as string,
        site: new URL(ruri).host,
      },
    };
  }

  app.get("/oauth/authorize", async (req, reply) => {
    const raw = (req.query ?? {}) as Record<string, unknown>;
    const c = await check(req, raw);
    if ("fail" in c) return sendPage(reply, errorPage(c.fail), 400);
    if ("back" in c) return reply.redirect(c.back);
    const asked = (c.ok.params.scope ?? "").split(/\s+/);
    return sendPage(reply, authorizePage({ ...c.ok, write: !c.ok.params.scope || asked.includes("write"), del: false }), 200, c.ok.params.redirect_uri);
  });

  app.post("/oauth/authorize", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (req, reply) => {
    const raw = (req.body ?? {}) as Record<string, unknown>;
    const c = await check(req, raw);
    if ("fail" in c) return sendPage(reply, errorPage(c.fail), 400);
    if ("back" in c) return reply.redirect(c.back);
    const { params, client, site } = c.ok;
    if (raw.action === "deny") return reply.redirect(withParams(params.redirect_uri, { error: "access_denied", state: params.state }));
    const write = raw.allow_write === "1";
    const del = raw.allow_delete === "1";
    const page = (o: { error?: string; email?: string; ticket?: string }) => sendPage(reply, authorizePage({ params, client, site, write, del, ...o }), 200, params.redirect_uri);

    let who: { userId: string; tenantId: string; w: boolean; d: boolean };
    if (typeof raw.ticket === "string" && raw.ticket) {
      // Second step: the authenticator code, for an owner who turned it on.
      const t = readTicket(raw.ticket);
      if (!t || t.cid !== params.client_id) return page({ error: "انتهى وقت الخطوة. دخّل بريدك وكلمة السر من جديد." });
      const u = (await app.db.query(`SELECT totp_secret, totp_enabled FROM users WHERE id = $1 AND tenant_id = $2 AND active AND role = 'owner'`, [t.sub, t.tid])).rows[0];
      if (!u) return page({ error: "الحساب مش متاح." });
      const code = typeof raw.code === "string" ? raw.code.trim() : "";
      if (u.totp_enabled && !(/^\d{6}$/.test(code) && (await verifyTotp(u.totp_secret, code)))) {
        await audit(app.db, { tenantId: t.tid, userId: t.sub, action: "user.2fa_failed" });
        return page({ ticket: raw.ticket, error: "رمز التحقق غير صحيح" });
      }
      who = { userId: t.sub, tenantId: t.tid, w: t.w, d: t.d };
    } else {
      const email = typeof raw.email === "string" ? raw.email.trim().toLowerCase().slice(0, 200) : "";
      const pass = typeof raw.password === "string" ? raw.password.slice(0, 200) : "";
      const u = email && pass ? (await app.db.query(`SELECT id, tenant_id, role, password_hash, totp_enabled FROM users WHERE email = $1 AND active`, [email])).rows[0] : null;
      if (!u?.password_hash || !(await bcrypt.compare(pass, u.password_hash))) return page({ email, error: "البريد أو كلمة السر غير صحيحة" });
      if (u.role !== "owner") return page({ email, error: "بس صاحب المحل يقدر يربط المساعد. ادخل بحساب صاحب المحل." });
      if (u.totp_enabled) return page({ ticket: signTicket({ sub: u.id, tid: u.tenant_id, cid: params.client_id, w: write, d: del }) });
      who = { userId: u.id, tenantId: u.tenant_id, w: write, d: del };
    }

    const g = (await app.db.query(
      `INSERT INTO assistant_grants (tenant_id, user_id, client_id, can_write, can_delete) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
      [who.tenantId, who.userId, params.client_id, who.w, who.d],
    )).rows[0].id as string;
    const code = newSecret("c");
    await app.db.query(
      `INSERT INTO assistant_tokens (hash, kind, grant_id, redirect_uri, challenge, expires_at) VALUES ($1, 'code', $2, $3, $4, now() + interval '5 minutes')`,
      [sha256(code), g, params.redirect_uri, params.code_challenge],
    );
    await app.db.query(`UPDATE assistant_clients SET last_used_at = now() WHERE id = $1`, [params.client_id]);
    await audit(app.db, { tenantId: who.tenantId, userId: who.userId, action: "assistant.connect", entity: "assistant", entityId: g, data: { client, site, write: who.w, delete: who.d } });
    return reply.redirect(withParams(params.redirect_uri, { code, state: params.state }));
  });

  // ── The app swaps the code (or an old refresh key) for keys ─────────────────────
  app.post("/oauth/token", { config: { rateLimit: { max: 120, timeWindow: "1 minute" } } }, async (req, reply) => {
    reply.header("cache-control", "no-store").header("pragma", "no-cache");
    const b = (req.body ?? {}) as Record<string, unknown>;
    const s = (k: string) => (typeof b[k] === "string" ? (b[k] as string) : undefined);
    const fail = (error: string, desc?: string, status = 400) => reply.status(status).send({ error, ...(desc ? { error_description: desc } : {}) });
    let cid = s("client_id");
    let secret = s("client_secret");
    const basic = /^Basic\s+(.+)$/i.exec(req.headers.authorization ?? "");
    if (basic) {
      const [u, p] = Buffer.from(basic[1], "base64").toString().split(":");
      try {
        cid = decodeURIComponent(u ?? "");
        secret = decodeURIComponent(p ?? "");
      } catch {
        return fail("invalid_client", "Bad client credentials", 401);
      }
    }
    const c = cid && cid.length <= 100 ? (await app.db.query(`SELECT id, secret_hash FROM assistant_clients WHERE id = $1`, [cid])).rows[0] : null;
    if (!c) return fail("invalid_client", "Unknown client", 401);
    if (c.secret_hash && !(secret && sameHash(sha256(secret), c.secret_hash))) return fail("invalid_client", "Bad client secret", 401);
    const resource = s("resource");
    if (resource && !sameResource(resource, mcpUrl(req))) return fail("invalid_target", "Unknown resource");

    let grantId: string;
    if (s("grant_type") === "authorization_code") {
      const code = s("code");
      const verifier = s("code_verifier");
      if (!code || !verifier) return fail("invalid_request", "code and code_verifier are required");
      // Used once: a second try with the same code finds nothing.
      const row = (await app.db.query(
        `UPDATE assistant_tokens SET used_at = now() WHERE hash = $1 AND kind = 'code' AND used_at IS NULL AND expires_at > now() RETURNING grant_id, redirect_uri, challenge`,
        [sha256(code)],
      )).rows[0];
      if (!row) return fail("invalid_grant", "The code is wrong, used or expired");
      const redirect = s("redirect_uri");
      if (redirect && redirect !== row.redirect_uri) return fail("invalid_grant", "redirect_uri does not match");
      if (!sameHash(pkceS256(verifier), row.challenge)) return fail("invalid_grant", "PKCE check failed");
      grantId = row.grant_id;
    } else if (s("grant_type") === "refresh_token") {
      const token = s("refresh_token");
      if (!token) return fail("invalid_request", "refresh_token is required");
      // Each refresh key works once; a retry within a few seconds (two requests at once) still works.
      const row = (await app.db.query(
        `UPDATE assistant_tokens SET used_at = COALESCE(used_at, now()) WHERE hash = $1 AND kind = 'refresh' AND expires_at > now() AND (used_at IS NULL OR used_at > now() - interval '30 seconds') RETURNING grant_id`,
        [sha256(token)],
      )).rows[0];
      if (!row) return fail("invalid_grant", "The refresh token is wrong, used or expired");
      grantId = row.grant_id;
    } else {
      return fail("unsupported_grant_type");
    }
    // The connection is still allowed, by an owner who still is one.
    const g = (await app.db.query(
      `SELECT g.id, g.client_id, g.can_write, g.can_delete FROM assistant_grants g JOIN users u ON u.id = g.user_id
        WHERE g.id = $1 AND g.revoked_at IS NULL AND u.active AND u.role = 'owner' AND u.tenant_id = g.tenant_id`,
      [grantId],
    )).rows[0];
    if (!g || g.client_id !== c.id) return fail("invalid_grant", "This connection was removed");
    const t = await issueTokens(app.db, g.id);
    await app.db.query(`UPDATE assistant_clients SET last_used_at = now() WHERE id = $1`, [c.id]);
    void sweepTokens(app.db);
    return { access_token: t.access, token_type: "Bearer", expires_in: ACCESS_TTL_S, refresh_token: t.refresh, scope: scopeOf(g) };
  });

  /** The app lets go of a key; letting go of the refresh key ends the connection. */
  app.post("/oauth/revoke", { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } }, async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const token = typeof b.token === "string" ? b.token : "";
    if (token) {
      const row = (await app.db.query(`DELETE FROM assistant_tokens WHERE hash = $1 AND kind IN ('access', 'refresh') RETURNING kind, grant_id`, [sha256(token)])).rows[0];
      if (row?.kind === "refresh") await app.db.query(`UPDATE assistant_grants SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL`, [row.grant_id]);
    }
    return reply.status(200).header("cache-control", "no-store").send({});
  });
}
