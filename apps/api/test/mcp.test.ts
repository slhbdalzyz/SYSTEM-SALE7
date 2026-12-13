// Connecting Claude / ChatGPT to a shop (MCP + OAuth): only the owner can allow it, every key is
// checked, nothing changes without a confirmed preview, and the plan / add-on / free tries decide
// whether it answers. Always on PGlite in memory, so it never shares a database with api.test.ts.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import bcrypt from "bcryptjs";
import { ASSISTANT_TOOLS, newTotpSecret, totpCode } from "@pos/shared";
import { buildApp } from "../src/app";
import type { Db } from "../src/db";
import { PgliteDb, pgliteParsers } from "../src/pglite-db";

let pg: PGlite;
let db: Db;
let app: Awaited<ReturnType<typeof buildApp>>;

const REDIRECT = "https://claude.ai/api/mcp/auth_callback";
const MCP = "http://localhost:80/mcp";

let n = 0;
const addr = () => `10.9.${Math.floor(n / 200) % 250}.${(n++ % 200) + 1}`;

async function call(method: string, url: string, token?: string, body?: unknown) {
  const res = await app.inject({ method: method as "GET", url, remoteAddress: addr(), headers: token ? { authorization: `Bearer ${token}` } : {}, payload: body as object });
  return { status: res.statusCode, body: res.body ? res.json() : null };
}
async function form(url: string, fields: Record<string, string | undefined>, headers: Record<string, string> = {}) {
  const clean = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined)) as Record<string, string>;
  return app.inject({ method: "POST", url, remoteAddress: addr(), headers: { "content-type": "application/x-www-form-urlencoded", ...headers }, payload: new URLSearchParams(clean).toString() });
}
const pkce = () => {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
};

async function register(name = "Claude") {
  const r = await call("POST", "/oauth/register", undefined, { client_name: name, redirect_uris: [REDIRECT] });
  expect(r.status).toBe(201);
  return r.body.client_id as string;
}

/** The whole sign-in, as Claude does it: register, the owner allows, the code is swapped for keys. */
async function connect(email: string, password: string, o: { write?: boolean; del?: boolean } = {}) {
  const clientId = await register();
  const { verifier, challenge } = pkce();
  const r = await form("/oauth/authorize", {
    response_type: "code", client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: "S256", state: "s1", resource: MCP,
    email, password, allow_write: o.write === false ? undefined : "1", allow_delete: o.del ? "1" : undefined,
  });
  expect(r.statusCode).toBe(302);
  const code = new URL(r.headers.location as string).searchParams.get("code")!;
  const t = await form("/oauth/token", { grant_type: "authorization_code", code, code_verifier: verifier, client_id: clientId, redirect_uri: REDIRECT, resource: MCP });
  expect(t.statusCode).toBe(200);
  const body = t.json();
  const grant = (await db.query(`SELECT g.id FROM assistant_grants g WHERE g.client_id = $1`, [clientId])).rows[0].id as string;
  return { clientId, access: body.access_token as string, refresh: body.refresh_token as string, scope: body.scope as string, grant };
}

let rpc = 0;
async function mcp(token: string, method: string, params?: object, headers: Record<string, string> = {}) {
  return app.inject({
    method: "POST", url: "/mcp", remoteAddress: addr(),
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
    payload: { jsonrpc: "2.0", id: ++rpc, method, ...(params ? { params } : {}) },
  });
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function tool(token: string, name: string, args: object = {}): Promise<{ isError: boolean; text: string; data: any }> {
  const r = await mcp(token, "tools/call", { name, arguments: args });
  expect(r.statusCode).toBe(200);
  const b = r.json();
  if (b.error) throw new Error(`${name}: ${JSON.stringify(b.error)}`);
  const text = b.result.content[0].text as string;
  return { isError: !!b.result.isError, text, data: b.result.isError ? null : JSON.parse(text) };
}
async function ok(token: string, name: string, args: object = {}) {
  const r = await tool(token, name, args);
  if (r.isError) throw new Error(`${name} failed: ${r.text}`);
  return r.data;
}
const toolNames = async (token: string) => ((await mcp(token, "tools/list")).json().result.tools as { name: string }[]).map((t) => t.name);

let owner: string;
let tenantId: string;
let storeId: string;
let pepsi: { productId: string; unitId: string };
let customerId: string;
let staff: string;
let conn: Awaited<ReturnType<typeof connect>>;

beforeAll(async () => {
  pg = await PGlite.create({ parsers: pgliteParsers });
  await pg.exec(`CREATE TABLE schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
  const dir = path.join(__dirname, "..", "migrations");
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
    await pg.exec(readFileSync(path.join(dir, f), "utf8"));
    await pg.query(`INSERT INTO schema_migrations (name) VALUES ($1)`, [f]);
  }
  db = new PgliteDb(pg) as unknown as Db;
  app = await buildApp({ db, jwtSecret: "test-secret-test-secret-test-secret-123" });

  // A grocery on the basic plan, with an item, a sale and a customer who owes.
  const r = await call("POST", "/auth/register", undefined, { businessName: "بقالة الأمل", storeName: "الرئيسي", ownerName: "سالم", email: "owner@amal.ly", password: "password123" });
  owner = r.body.token;
  storeId = r.body.storeId;
  tenantId = (await db.query(`SELECT tenant_id FROM users WHERE email = 'owner@amal.ly'`)).rows[0].tenant_id;
  const p = await call("POST", "/products", owner, { name: "بيبسي علبة", costMinor: 900, units: [{ name: "علبة", factorMilli: 1000, priceMinor: 1500, isBase: true, barcodes: ["6281234567890"] }] });
  pepsi = { productId: p.body.id, unitId: p.body.units[0].id };
  await call("POST", "/purchases", owner, { storeId, lines: [{ unitId: pepsi.unitId, qtyMilli: 48000, unitCostMinor: 900 }] });
  customerId = (await call("POST", "/customers", owner, { name: "محمد الطاهر", phone: "0912345678", creditLimitMinor: 100000 })).body.id;
  const d = await call("POST", "/devices", owner, { storeId, name: "كاشير 1" });
  const u = await call("POST", "/users", owner, { name: "أحمد", role: "cashier", pin: "1234" });
  const cashier = (await call("POST", "/auth/pin", undefined, { deviceToken: d.body.deviceToken, userId: u.body.id, pin: "1234" })).body.token;
  const shiftId = randomUUID();
  await call("POST", "/shifts/open", cashier, { id: shiftId, openingCashMinor: 0 });
  const line = (q: number) => ({ productId: pepsi.productId, unitId: pepsi.unitId, name: "بيبسي علبة", qtyMilli: q * 1000, priceMinor: 1500 });
  const sales = [
    { id: randomUUID(), number: "P1-1", shiftId, createdAt: new Date().toISOString(), lines: [line(3)], payments: [{ method: "cash", amountMinor: 4500 }], totalMinor: 4500 },
    { id: randomUUID(), number: "P1-2", shiftId, createdAt: new Date().toISOString(), lines: [line(2)], payments: [{ method: "credit", amountMinor: 3000 }], totalMinor: 3000, customerId },
  ];
  const s = await call("POST", "/sales/batch", cashier, { sales });
  expect(s.body.results.map((x: { status: string }) => x.status)).toEqual(["accepted", "accepted"]);

  await db.query(`INSERT INTO platform_admins (name, email, password_hash) VALUES ('صالح', 'admin@sale7.ly', $1)`, [await bcrypt.hash("platform-pass", 4)]);
  staff = (await call("POST", "/platform/login", undefined, { email: "admin@sale7.ly", password: "platform-pass" })).body.token;
}, 120_000);

afterAll(async () => {
  await app.close();
  await pg.close();
});

// The suite makes in seconds what an assistant makes in minutes: keep each test under the
// 60-a-minute cap by moving the last minute's calls just out of it (without drifting further back).
beforeEach(async () => {
  if (db) await db.query(`UPDATE assistant_calls SET at = now() - interval '61 seconds' WHERE at > now() - interval '1 minute'`);
});

describe("finding how to sign in", () => {
  it("publishes where to sign in for the MCP address", async () => {
    const pr = await call("GET", "/.well-known/oauth-protected-resource/mcp");
    expect(pr.body).toMatchObject({ resource: MCP, authorization_servers: ["http://localhost:80"], scopes_supported: ["read", "write", "delete"] });
    const as = await call("GET", "/.well-known/oauth-authorization-server");
    expect(as.body).toMatchObject({
      issuer: "http://localhost:80",
      authorization_endpoint: "http://localhost:80/oauth/authorize",
      token_endpoint: "http://localhost:80/oauth/token",
      registration_endpoint: "http://localhost:80/oauth/register",
      code_challenge_methods_supported: ["S256"],
    });
  });

  it("answers an app with no key by pointing it there", async () => {
    const r = await app.inject({ method: "POST", url: "/mcp", payload: { jsonrpc: "2.0", id: 1, method: "initialize", params: {} } });
    expect(r.statusCode).toBe(401);
    expect(r.headers["www-authenticate"]).toBe(`Bearer resource_metadata="http://localhost:80/.well-known/oauth-protected-resource/mcp"`);
    const bad = await mcp("s7a_not-a-real-key", "initialize");
    expect(bad.statusCode).toBe(401);
    expect(bad.headers["www-authenticate"]).toContain(`error="invalid_token"`);
    expect((await app.inject({ method: "GET", url: "/mcp" })).statusCode).toBe(405);
    expect((await app.inject({ method: "GET", url: "/mcp", headers: { accept: "text/event-stream" } })).statusCode).toBe(405);
  });

  it("tells a person who opens the address in a browser where to paste it", async () => {
    const r = await app.inject({ method: "GET", url: "/mcp", headers: { accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8" } });
    expect(r.statusCode).toBe(200);
    expect(r.headers["content-type"]).toContain("text/html");
    expect(r.headers["content-security-policy"]).toContain("default-src 'none'");
    expect(r.headers["x-frame-options"]).toBe("DENY");
    expect(r.body).toContain("http://localhost:80/mcp");
    expect(r.body).toContain("Add custom connector");
    expect(r.body).toContain("Add custom MCP server");
  });
});

describe("the owner allows an app", () => {
  it("registers only apps that come back to an allowed site", async () => {
    const evil = await call("POST", "/oauth/register", undefined, { client_name: "x", redirect_uris: ["https://evil.example/cb"] });
    expect(evil.status).toBe(400);
    expect(evil.body.error).toBe("invalid_redirect_uri");
    expect((await call("POST", "/oauth/register", undefined, { redirect_uris: ["http://claude.ai/cb"] })).status).toBe(400);
    const pub = await call("POST", "/oauth/register", undefined, { client_name: "Claude <b>", redirect_uris: [REDIRECT] });
    expect(pub.status).toBe(201);
    expect(pub.body.client_secret).toBeUndefined();
    expect(pub.body.client_name).toBe("Claude b");
    const conf = await call("POST", "/oauth/register", undefined, { client_name: "ChatGPT", redirect_uris: ["https://chatgpt.com/connector_platform_oauth_redirect"], token_endpoint_auth_method: "client_secret_post" });
    expect(conf.body.client_secret).toMatch(/^s7s_/);
  });

  it("shows the sign-in page only for a known app and its own return address", async () => {
    const clientId = await register();
    const { challenge } = pkce();
    const q = (p: Record<string, string>) => `/oauth/authorize?${new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: "S256", state: "abc", ...p })}`;
    expect((await app.inject({ method: "GET", url: q({ client_id: "s7c_unknown" }) })).statusCode).toBe(400);
    // Never redirected to an address the app didn't register.
    const other = await app.inject({ method: "GET", url: q({ redirect_uri: "https://claude.ai/other" }) });
    expect(other.statusCode).toBe(400);
    expect(other.headers.location).toBeUndefined();
    const noPkce = await app.inject({ method: "GET", url: q({ code_challenge_method: "plain" }) });
    expect(noPkce.statusCode).toBe(302);
    expect(noPkce.headers.location).toContain("error=invalid_request");
    const wrongResource = await app.inject({ method: "GET", url: q({ resource: "https://other.example/mcp" }) });
    expect(wrongResource.headers.location).toContain("error=invalid_target");
    const page = await app.inject({ method: "GET", url: q({ resource: MCP }) });
    expect(page.statusCode).toBe(200);
    expect(page.headers["content-type"]).toContain("text/html");
    expect(page.headers["content-security-policy"]).toContain("form-action 'self' https://claude.ai");
    expect(page.headers["content-security-policy"]).toContain("frame-ancestors 'none'");
    expect(page.body).toContain("Claude");
    expect(page.body).toContain('name="allow_delete"');
  });

  it("works from the page itself, sending only what its form sends", async () => {
    const clientId = await register();
    const { verifier, challenge } = pkce();
    const page = await app.inject({ method: "GET", url: `/oauth/authorize?${new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: "S256", state: "pg", scope: "read write delete" })}` });
    const fields = Object.fromEntries([...page.body.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)].map((m) => [m[1], m[2].replace(/&amp;/g, "&")]));
    expect(fields).toMatchObject({ response_type: "code", client_id: clientId, redirect_uri: REDIRECT, state: "pg" });
    // Deleting is never ticked for the owner, even when the app asks for it.
    expect(page.body).toMatch(/name="allow_write" value="1" checked/);
    expect(page.body).not.toMatch(/name="allow_delete" value="1" checked/);
    const r = await form("/oauth/authorize", { ...fields, email: "owner@amal.ly", password: "password123", allow_write: "1", action: "allow" });
    expect(r.statusCode).toBe(302);
    const code = new URL(r.headers.location as string).searchParams.get("code")!;
    expect((await form("/oauth/token", { grant_type: "authorization_code", code, code_verifier: verifier, client_id: clientId })).statusCode).toBe(200);
  });

  it("goes back with a refusal when the owner says no", async () => {
    const clientId = await register();
    const { challenge } = pkce();
    const r = await form("/oauth/authorize", { response_type: "code", client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: "S256", state: "xyz", action: "deny" });
    expect(r.statusCode).toBe(302);
    const u = new URL(r.headers.location as string);
    expect(u.origin + u.pathname).toBe(REDIRECT);
    expect(u.searchParams.get("error")).toBe("access_denied");
    expect(u.searchParams.get("state")).toBe("xyz");
  });

  it("lets only the shop's owner allow it", async () => {
    const clientId = await register();
    const { challenge } = pkce();
    const base = { response_type: "code", client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: "S256", state: "s" };
    const grants = async () => (await db.query(`SELECT count(*)::int AS n FROM assistant_grants`)).rows[0].n as number;
    const before = await grants();
    const wrong = await form("/oauth/authorize", { ...base, email: "owner@amal.ly", password: "nope-nope" });
    expect(wrong.statusCode).toBe(200);
    expect(wrong.body).toContain("البريد أو كلمة السر غير صحيحة");
    expect((await call("POST", "/users", owner, { name: "مدير", role: "manager", email: "manager@amal.ly", password: "manager-pass1" })).status).toBe(200);
    const mgr = await form("/oauth/authorize", { ...base, email: "manager@amal.ly", password: "manager-pass1" });
    expect(mgr.statusCode).toBe(200);
    expect(mgr.body).toContain("بس صاحب المحل يقدر يربط المساعد");
    expect(await grants()).toBe(before);
  });

  it("swaps the code once, with the right proof, for keys", async () => {
    const clientId = await register();
    const { verifier, challenge } = pkce();
    const r = await form("/oauth/authorize", {
      response_type: "code", client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: "S256", state: "st", resource: MCP,
      email: "OWNER@amal.ly", password: "password123", allow_write: "1",
    });
    expect(r.statusCode).toBe(302);
    const back = new URL(r.headers.location as string);
    expect(back.searchParams.get("state")).toBe("st");
    const code = back.searchParams.get("code")!;
    expect(code).toMatch(/^s7c_/);
    const swap = (c: string, v: string) => form("/oauth/token", { grant_type: "authorization_code", code: c, code_verifier: v, client_id: clientId, redirect_uri: REDIRECT });
    const t = await swap(code, verifier);
    expect(t.statusCode).toBe(200);
    expect(t.headers["cache-control"]).toBe("no-store");
    expect(t.json()).toMatchObject({ token_type: "Bearer", expires_in: 3600, scope: "read write" });
    expect(t.json().access_token).toMatch(/^s7a_/);
    // Used once.
    expect((await swap(code, verifier)).json().error).toBe("invalid_grant");
    // Only hashes are kept.
    const rows = (await db.query(`SELECT hash FROM assistant_tokens`)).rows.map((x) => x.hash as string);
    expect(rows).not.toContain(t.json().access_token);
    expect(rows).toContain(createHash("sha256").update(t.json().access_token).digest("hex"));

    // A wrong proof burns the code.
    const p2 = pkce();
    const r2 = await form("/oauth/authorize", { response_type: "code", client_id: clientId, redirect_uri: REDIRECT, code_challenge: p2.challenge, code_challenge_method: "S256", email: "owner@amal.ly", password: "password123" });
    const code2 = new URL(r2.headers.location as string).searchParams.get("code")!;
    expect((await swap(code2, pkce().verifier)).json().error).toBe("invalid_grant");
    expect((await swap(code2, p2.verifier)).json().error).toBe("invalid_grant");
    // Another app can't use this app's code.
    const other = await register();
    const p3 = pkce();
    const r3 = await form("/oauth/authorize", { response_type: "code", client_id: clientId, redirect_uri: REDIRECT, code_challenge: p3.challenge, code_challenge_method: "S256", email: "owner@amal.ly", password: "password123" });
    const code3 = new URL(r3.headers.location as string).searchParams.get("code")!;
    expect((await form("/oauth/token", { grant_type: "authorization_code", code: code3, code_verifier: p3.verifier, client_id: other })).json().error).toBe("invalid_grant");
  });

  it("turns a refresh key into new keys once", async () => {
    const c = await connect("owner@amal.ly", "password123");
    const again = await form("/oauth/token", { grant_type: "refresh_token", refresh_token: c.refresh, client_id: c.clientId });
    expect(again.statusCode).toBe(200);
    const next = again.json();
    expect(next.refresh_token).not.toBe(c.refresh);
    expect((await mcp(next.access_token, "ping")).statusCode).toBe(200);
    // A retry a moment later still works (two requests at once); long after, the old key is dead.
    expect((await form("/oauth/token", { grant_type: "refresh_token", refresh_token: c.refresh, client_id: c.clientId })).statusCode).toBe(200);
    await db.query(`UPDATE assistant_tokens SET used_at = now() - interval '5 minutes' WHERE hash = $1`, [createHash("sha256").update(c.refresh).digest("hex")]);
    expect((await form("/oauth/token", { grant_type: "refresh_token", refresh_token: c.refresh, client_id: c.clientId })).json().error).toBe("invalid_grant");
    // Another app can't use it.
    const other = await register();
    expect((await form("/oauth/token", { grant_type: "refresh_token", refresh_token: next.refresh_token, client_id: other })).json().error).toBe("invalid_grant");
  });

  it("asks for the authenticator code when the owner turned it on", async () => {
    const secret = newTotpSecret();
    await db.query(`UPDATE users SET totp_secret = $1, totp_enabled = true WHERE email = 'owner@amal.ly'`, [secret]);
    try {
      const clientId = await register();
      const { verifier, challenge } = pkce();
      const base = { response_type: "code", client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: "S256", state: "t" };
      const step1 = await form("/oauth/authorize", { ...base, email: "owner@amal.ly", password: "password123", allow_write: "1" });
      expect(step1.statusCode).toBe(200);
      const ticket = /name="ticket" value="([^"]+)"/.exec(step1.body)?.[1];
      expect(ticket).toBeTruthy();
      // The note between the two steps opens nothing else.
      expect((await call("GET", "/dashboard", ticket)).status).toBe(401);
      expect((await call("GET", "/dashboard", owner)).status).toBe(200);
      const bad = await form("/oauth/authorize", { ...base, ticket, code: "000000" });
      expect(bad.body).toContain("رمز التحقق غير صحيح");
      const forged = await form("/oauth/authorize", { ...base, ticket: `${ticket!.split(".")[0]}.AAAA`, code: "000000" });
      expect(forged.body).toContain("انتهى وقت الخطوة");
      const good = await form("/oauth/authorize", { ...base, ticket, code: await totpCode(secret, Math.floor(Date.now() / 30_000)) });
      expect(good.statusCode).toBe(302);
      const code = new URL(good.headers.location as string).searchParams.get("code")!;
      const t = await form("/oauth/token", { grant_type: "authorization_code", code, code_verifier: verifier, client_id: clientId });
      expect(t.json().scope).toBe("read write");
    } finally {
      await db.query(`UPDATE users SET totp_secret = NULL, totp_enabled = false WHERE email = 'owner@amal.ly'`);
    }
  });
});

describe("the assistant reads the shop", () => {
  beforeAll(async () => {
    // Plenty of free tries here; "who may use it" counts them.
    await db.query(`INSERT INTO platform_settings (key, value) VALUES ('assistant', '{"freeCalls": 5000}')`);
    conn = await connect("owner@amal.ly", "password123");
  });

  it("starts a session", async () => {
    const r = await mcp(conn.access, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "claude-ai", version: "1" } });
    const b = r.json();
    expect(b.result.protocolVersion).toBe("2025-06-18");
    expect(b.result.serverInfo.name).toBe("sale7");
    expect(b.result.capabilities.tools).toBeTruthy();
    expect(b.result.instructions).toContain("confirm_change");
    const later = await mcp(conn.access, "initialize", { protocolVersion: "2099-01-01" });
    expect(later.json().result.protocolVersion).toBe("2025-11-25");
    // A notification gets no answer.
    const note = await app.inject({ method: "POST", url: "/mcp", headers: { authorization: `Bearer ${conn.access}` }, payload: { jsonrpc: "2.0", method: "notifications/initialized" } });
    expect(note.statusCode).toBe(202);
    expect((await mcp(conn.access, "ping", undefined, { "mcp-protocol-version": "1999-01-01" })).statusCode).toBe(400);
    expect((await mcp(conn.access, "resources/list")).json().error.code).toBe(-32601);
  });

  it("lists what this connection may use", async () => {
    const r = (await mcp(conn.access, "tools/list")).json().result.tools as { name: string; inputSchema: { type: string }; annotations: { readOnlyHint: boolean } }[];
    const names = r.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(["shop_overview", "sales_report", "find_products", "add_products", "update_products", "confirm_change"]));
    // Deleting wasn't allowed, and a grocery has no oils or cars.
    expect(names).not.toContain("stop_products");
    expect(names).not.toContain("oils_report");
    expect(names).not.toContain("cars_due");
    for (const t of r) {
      expect(t.inputSchema.type).toBe("object");
      expect(ASSISTANT_TOOLS[t.name as keyof typeof ASSISTANT_TOOLS]).toBeTruthy();
    }
    expect(r.find((t) => t.name === "add_products")!.annotations.readOnlyHint).toBe(true);
    expect(r.find((t) => t.name === "confirm_change")!.annotations.readOnlyHint).toBe(false);
  });

  it("gives today's figures in dinars", async () => {
    const o = await ok(conn.access, "shop_overview");
    expect(o.shop).toBe("بقالة الأمل");
    expect(o.branches).toEqual([{ id: storeId, name: "الرئيسي" }]);
    expect(o.today).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    const s = await ok(conn.access, "sales_report");
    expect(s.summary.total).toBe(7.5);
    expect(s.summary.salesCount).toBe(2);
    expect(s.byPaymentMethod.cash).toBe(4.5);
    expect(JSON.stringify(s)).not.toMatch(/Minor|_minor|Milli|_milli/);
  });

  it("finds items however the name is written, or by barcode", async () => {
    const a = await ok(conn.access, "find_products", { query: "بيبسى" });
    expect(a.found).toBe(1);
    expect(a.items[0]).toMatchObject({ name: "بيبسي علبة", cost: 0.9, stock: 43 });
    expect(a.items[0].units[0]).toMatchObject({ name: "علبة", price: 1.5, base: true, barcodes: ["6281234567890"] });
    expect((await ok(conn.access, "find_products", { query: "6281234567890" })).found).toBe(1);
    expect((await ok(conn.access, "find_products", { query: "حليب" })).found).toBe(0);
  });

  it("knows who owes what", async () => {
    const c = await ok(conn.access, "find_customers", { query: "محمد" });
    expect(c.customers?.[0] ?? c.items?.[0]).toMatchObject({ name: "محمد الطاهر" });
    const acc = await ok(conn.access, "customer_account", { customerId });
    expect(JSON.stringify(acc)).toContain("3");
    const d = await ok(conn.access, "debts_report");
    expect(JSON.stringify(d)).not.toMatch(/Minor|_minor/);
  });

  it("answers every reading tool without an error", async () => {
    const today = (await ok(conn.access, "shop_overview")).today as string;
    const month = today.slice(0, 7);
    const inv = await ok(conn.access, "find_invoices", { from: today, to: today });
    const invoiceId = (inv.invoices ?? inv.items ?? [])[0]?.id;
    const supplierId = (await call("POST", "/suppliers", owner, { name: "شركة التوريد" })).body.id;
    const args: Record<string, object> = {
      product_profits: {}, stock_report: { kind: "reorder" }, customers_report: {}, invoice_details: { invoiceId }, expenses_report: {}, money_balances: {},
      find_suppliers: {}, supplier_account: { supplierId }, purchase_invoices: {}, shifts_report: {}, alerts: {}, shop_setup: {}, activity_log: {},
      technicians_report: { month },
    };
    for (const kind of ["expiring", "value", "running_out"]) {
      const r = await tool(conn.access, "stock_report", { kind });
      expect(r.isError, `stock_report ${kind}: ${r.text}`).toBe(false);
    }
    const names = await toolNames(conn.access);
    for (const [name, a] of Object.entries(args)) {
      if (!names.includes(name)) continue;
      const r = await tool(conn.access, name, a);
      expect(r.isError, `${name}: ${r.text}`).toBe(false);
      expect(r.text, name).not.toMatch(/"[a-zA-Z]+(Minor|_minor)"/);
    }
  });

  it("offers the oils, cars and technicians tools to a shop that uses them", async () => {
    expect((await call("PATCH", "/settings/modules", owner, { oils: true, cars: true, technicians: true })).status).toBe(200);
    const names = await toolNames(conn.access);
    expect(names).toEqual(expect.arrayContaining(["oils_report", "cars_due", "technicians_report"]));
    for (const [name, a] of [["oils_report", {}], ["cars_due", { due: "all" }], ["technicians_report", {}]] as const) {
      const r = await tool(conn.access, name, a);
      expect(r.isError, `${name}: ${r.text}`).toBe(false);
    }
    await call("PATCH", "/settings/modules", owner, { oils: false, cars: false, technicians: false });
    expect(await toolNames(conn.access)).not.toContain("oils_report");
  });

  it("reads expenses month by month and invoices by filter", async () => {
    for (const [name, a] of [
      ["expenses_report", { months: 6 }],
      ["find_invoices", { kind: "sale", method: "credit", minAmount: 1 }],
      ["find_invoices", { query: "P1-2" }],
      ["find_customers", { owingOnly: true }],
      ["find_products", { lowStockOnly: true }],
      ["sales_report", { from: "2026-01-01", to: "2026-12-31" }],
      ["product_profits", { sort: "lowest_margin" }],
    ] as const) {
      const r = await tool(conn.access, name, a);
      expect(r.isError, `${name} ${JSON.stringify(a)}: ${r.text}`).toBe(false);
    }
  });

  it("tells the app what's wrong with its arguments", async () => {
    const r = await tool(conn.access, "customer_account", { customerId: "nope" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("customerId");
    const unknown = (await mcp(conn.access, "tools/call", { name: "drop_tables", arguments: {} })).json();
    expect(unknown.error.code).toBe(-32602);
  });
});

describe("the assistant changes things only after a yes", () => {
  it("prepares new items and adds them on confirm, once", async () => {
    const before = (await db.query(`SELECT count(*)::int AS n FROM products`)).rows[0].n;
    const p = await ok(conn.access, "add_products", {
      items: [
        { name: "حليب المراعي لتر", price: 4.25, cost: 3.6, category: "ألبان", openingStock: 12, alertAt: 4 },
        { name: "ماء 600 مل", price: 0.5, barcode: "6111111111111", pack: { name: "شد", count: 12, price: 5.5 } },
      ],
    });
    expect(p.status).toBe("needs_confirmation");
    expect(p.summary).toContain("2");
    expect(p.summary).toContain("ألبان");
    expect((await db.query(`SELECT count(*)::int AS n FROM products`)).rows[0].n).toBe(before);
    const done = await ok(conn.access, "confirm_change", { changeId: p.changeId });
    expect(done.status).toBe("done");
    expect(done.results.every((r: { ok: boolean }) => r.ok)).toBe(true);
    expect((await db.query(`SELECT count(*)::int AS n FROM products`)).rows[0].n).toBe(before + 2);
    const milk = (await ok(conn.access, "find_products", { query: "حليب" })).items[0];
    expect(milk).toMatchObject({ category: "ألبان", cost: 3.6, stock: 12, alertAt: 4 });
    expect(milk.units[0].price).toBe(4.25);
    const water = (await ok(conn.access, "find_products", { query: "6111111111111" })).items[0];
    expect(water.units.map((u: { name: string }) => u.name)).toEqual(["حبة", "شد"]);
    // Asking twice does it once.
    const again = await ok(conn.access, "confirm_change", { changeId: p.changeId });
    expect(again.note).toContain("already");
    expect((await db.query(`SELECT count(*)::int AS n FROM products`)).rows[0].n).toBe(before + 2);
    // A barcode already in use is caught before anything is prepared.
    const dup = await tool(conn.access, "add_products", { items: [{ name: "x", price: 1, barcode: "6111111111111" }] });
    expect(dup.isError).toBe(true);
    expect(dup.text).toContain("6111111111111");
  });

  it("shows prices before and after, and warns under cost", async () => {
    const p = await ok(conn.access, "update_products", { changes: [{ productId: pepsi.productId, price: 0.75 }] });
    expect(JSON.stringify(p.details)).toContain("1.500");
    expect(JSON.stringify(p.details)).toContain("أقل من التكلفة");
    const p2 = await ok(conn.access, "update_products", { changes: [{ productId: pepsi.productId, price: 1.75, alertAt: 10 }] });
    await ok(conn.access, "confirm_change", { changeId: p2.changeId });
    const row = (await call("GET", `/products?storeId=${storeId}`, owner)).body.find((x: { id: string }) => x.id === pepsi.productId);
    expect(row.units[0].priceMinor).toBe(1750);
    expect(row.units[0].barcodes).toEqual(["6281234567890"]);
    expect(row.minStockMilli).toBe(10000);
    // The first preview was never confirmed, so nothing else changed.
    expect(row.costMinor).toBe(900);
  });

  it("corrects stock after a count", async () => {
    const p = await ok(conn.access, "adjust_stock", { items: [{ productId: pepsi.productId, setTo: 40, reason: "جرد" }] });
    expect(p.details[0]).toMatchObject({ now: 43, after: 40 });
    await ok(conn.access, "confirm_change", { changeId: p.changeId });
    expect((await ok(conn.access, "find_products", { query: "بيبسي" })).items[0].stock).toBe(40);
  });

  it("records a customer's payment on their debt", async () => {
    const p = await ok(conn.access, "record_customer_payment", { customerId, amount: 2, method: "cash" });
    expect(p.details[0]).toMatchObject({ debtNow: 3, paid: 2, debtAfter: 1 });
    await ok(conn.access, "confirm_change", { changeId: p.changeId });
    const c = (await call("GET", "/customers?q=محمد", owner)).body[0];
    expect(c.balanceMinor).toBe(1000);
  });

  it("adds a customer, a supplier and an expense", async () => {
    for (const [name, args] of [
      ["save_customer", { name: "خالد", phone: "0925555555" }],
      ["save_supplier", { name: "مخازن الجودة", phone: "0911111111" }],
      ["add_expense", { heading: "كهرباء", amount: 35 }],
      ["add_category", { name: "منظفات" }],
    ] as const) {
      const p = await tool(conn.access, name, args);
      expect(p.isError, `${name}: ${p.text}`).toBe(false);
      const d = await ok(conn.access, "confirm_change", { changeId: p.data.changeId });
      expect(d.status, `${name}: ${JSON.stringify(d)}`).toBe("done");
    }
    expect((await db.query(`SELECT count(*)::int AS n FROM customers WHERE name = 'خالد'`)).rows[0].n).toBe(1);
    expect((await db.query(`SELECT amount_minor FROM expenses WHERE category = 'كهرباء'`)).rows[0].amount_minor).toBe(35000);
  });

  it("records a purchase invoice from a supplier", async () => {
    const supplierId = (await db.query(`SELECT id FROM suppliers WHERE name = 'مخازن الجودة'`)).rows[0].id;
    const p = await tool(conn.access, "add_purchase_invoice", { supplierId, lines: [{ productId: pepsi.productId, qty: 24, cost: 0.95 }], paid: 0 });
    expect(p.isError, p.text).toBe(false);
    const d = await ok(conn.access, "confirm_change", { changeId: p.data.changeId });
    expect(d.status, JSON.stringify(d)).toBe("done");
    expect((await ok(conn.access, "find_products", { query: "بيبسي" })).items[0].stock).toBe(64);
  });

  it("can't delete until the owner allows it, and a preview dies when rights change", async () => {
    const r = await tool(conn.access, "stop_products", { productIds: [pepsi.productId] });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("صلاحية");
    const pending = await ok(conn.access, "update_products", { changes: [{ productId: pepsi.productId, name: "بيبسي 330" }] });
    expect((await call("PATCH", `/assistant/grants/${conn.grant}`, owner, { delete: true })).status).toBe(200);
    const stale = await tool(conn.access, "confirm_change", { changeId: pending.changeId });
    expect(stale.isError).toBe(true);
    expect(await toolNames(conn.access)).toContain("stop_products");
    const s = await ok(conn.access, "stop_products", { productIds: [pepsi.productId] });
    await ok(conn.access, "confirm_change", { changeId: s.changeId });
    expect((await db.query(`SELECT active FROM products WHERE id = $1`, [pepsi.productId])).rows[0].active).toBe(false);
    // Read-only again: no change tools at all.
    await call("PATCH", `/assistant/grants/${conn.grant}`, owner, { write: false, delete: false });
    const names = await toolNames(conn.access);
    expect(names).not.toContain("add_products");
    expect(names).not.toContain("confirm_change");
    await call("PATCH", `/assistant/grants/${conn.grant}`, owner, { write: true });
  });

  it("can't confirm another connection's change", async () => {
    const other = await connect("owner@amal.ly", "password123");
    const p = await ok(conn.access, "add_category", { name: "حلويات" });
    const r = await tool(other.access, "confirm_change", { changeId: p.changeId });
    expect(r.isError).toBe(true);
  });

  it("keeps changes away from other shops", async () => {
    const r = await call("POST", "/auth/register", undefined, { businessName: "محل آخر", storeName: "فرع", ownerName: "علي", email: "ali@other.ly", password: "password123" });
    expect(r.status).toBe(200);
    const theirs = await connect("ali@other.ly", "password123");
    const found = await ok(theirs.access, "find_products", { query: "بيبسي", includeStopped: true });
    expect(found.found).toBe(0);
    const u = await tool(theirs.access, "update_products", { changes: [{ productId: pepsi.productId, price: 0.1 }] });
    expect(u.isError).toBe(true);
    const c = await tool(theirs.access, "customer_account", { customerId });
    expect(c.isError).toBe(true);
  });
});

describe("who may use it", () => {
  const setCfg = (v: object) => db.query(`INSERT INTO platform_settings (key, value) VALUES ('assistant', $1) ON CONFLICT (key) DO UPDATE SET value = $1`, [JSON.stringify(v)]);
  const cfg = { enabled: true, priceMinor: 50000, freeCalls: 100, dailyLimit: 500, redirectHosts: ["claude.ai", "claude.com", "chatgpt.com", "openai.com", "localhost", "127.0.0.1"] };

  it("gives a shop without it in its plan a few free tries", async () => {
    await db.query(`DELETE FROM assistant_calls`);
    await setCfg({ ...cfg, freeCalls: 3 });
    for (let i = 0; i < 3; i++) await ok(conn.access, "shop_overview");
    const r = await tool(conn.access, "shop_overview");
    expect(r.isError).toBe(true);
    expect(r.text).toContain("خلصت المحاولات المجانية");
    const s = await call("GET", "/assistant", owner);
    expect(s.body).toMatchObject({ access: "ended", trial: { free: 3, used: 3 }, priceMinor: 50000, mcpUrl: MCP });
  });

  it("works again once the add-on is paid, and stops when it is stopped", async () => {
    const p = await call("POST", `/platform/tenants/${tenantId}/assistant`, staff, { months: 2, method: "cash" });
    expect(p.status).toBe(200);
    expect(p.body.amountMinor).toBe(100000);
    expect((await ok(conn.access, "shop_overview")).shop).toBe("بقالة الأمل");
    const s = await call("GET", "/assistant", owner);
    expect(s.body.access).toBe("addon");
    // On the shop's payments and its invoice, named as the add-on.
    const sub = await call("GET", "/subscription", owner);
    expect(sub.body.payments[0].item).toBe("assistant");
    const inv = await call("GET", `/platform/tenants/${tenantId}`, staff);
    expect(inv.status).toBe(200);
    expect((await call("POST", `/platform/tenants/${tenantId}/assistant/stop`, staff)).status).toBe(200);
    expect((await tool(conn.access, "shop_overview")).isError).toBe(true);
    // Only platform staff record it.
    expect((await call("POST", `/platform/tenants/${tenantId}/assistant`, owner, { months: 1, method: "cash" })).status).toBe(403);
  });

  it("is open for a plan that includes it, and closed for a shop the platform closed it for", async () => {
    await db.query(`UPDATE tenants SET plan_code = 'chain' WHERE id = $1`, [tenantId]);
    expect((await call("GET", "/assistant", owner)).body.access).toBe("plan");
    expect((await tool(conn.access, "shop_overview")).isError).toBe(false);
    await db.query(`UPDATE tenants SET features = '{"assistant": false}' WHERE id = $1`, [tenantId]);
    expect((await call("GET", "/assistant", owner)).body.access).toBe("blocked");
    expect((await tool(conn.access, "shop_overview")).isError).toBe(true);
    await db.query(`UPDATE tenants SET features = '{}' WHERE id = $1`, [tenantId]);
  });

  it("stops everywhere when the platform turns it off, and keeps a daily limit", async () => {
    await setCfg({ ...cfg, enabled: false });
    expect((await tool(conn.access, "shop_overview")).text).toContain("متوقفة");
    await setCfg({ ...cfg, dailyLimit: 1 });
    expect((await tool(conn.access, "shop_overview")).text).toContain("حد اليوم");
    await setCfg(cfg);
    // And no more than 60 a minute for one shop.
    await db.query(`INSERT INTO assistant_calls (tenant_id, tool, ok) SELECT $1, 'shop_overview', true FROM generate_series(1, 60)`, [tenantId]);
    expect((await tool(conn.access, "shop_overview")).text).toContain("طلبات كثيرة");
  });

  it("lets the platform change its settings", async () => {
    const g = await call("GET", "/platform/settings", staff);
    expect(g.body.assistant).toMatchObject({ enabled: true, freeCalls: 100, priceMinor: 50000 });
    expect(g.body.assistant_usage.connectedShops).toBeGreaterThan(0);
    expect((await call("PUT", "/platform/settings", staff, { assistant: { ...cfg, freeCalls: 50, redirectHosts: ["claude.ai", "chatgpt.com"] } })).status).toBe(200);
    expect((await call("GET", "/platform/settings", staff)).body.assistant.freeCalls).toBe(50);
    // A site taken off the list can't start a sign-in any more.
    const r = await call("POST", "/oauth/register", undefined, { redirect_uris: ["http://localhost:6274/oauth/callback"] });
    expect(r.status).toBe(400);
    await setCfg(cfg);
  });
});

describe("the owner's page", () => {
  it("shows the connections and what they did, to the owner only", async () => {
    const s = await call("GET", "/assistant", owner);
    expect(s.status).toBe(200);
    expect(s.body.grants.length).toBeGreaterThan(0);
    const g = s.body.grants.find((x: { id: string }) => x.id === conn.grant);
    expect(g).toMatchObject({ client: "Claude", site: "claude.ai", write: true, delete: false });
    expect(s.body.recent[0].tool).toBe(ASSISTANT_TOOLS.shop_overview.label);
    const mgr = (await call("POST", "/auth/login", undefined, { email: "manager@amal.ly", password: "manager-pass1" })).body.token;
    expect((await call("GET", "/assistant", mgr)).status).toBe(403);
    expect((await call("POST", `/assistant/grants/${conn.grant}/revoke`, mgr)).status).toBe(403);
    const audit = (await call("GET", "/audit", owner)).body.map((a: { action: string }) => a.action);
    expect(audit).toEqual(expect.arrayContaining(["assistant.connect", "assistant.change", "assistant.rights"]));
  });

  it("disconnects at once", async () => {
    expect((await call("POST", `/assistant/grants/${conn.grant}/revoke`, owner)).status).toBe(200);
    expect((await mcp(conn.access, "tools/list")).statusCode).toBe(401);
    expect((await form("/oauth/token", { grant_type: "refresh_token", refresh_token: conn.refresh, client_id: conn.clientId })).json().error).toBe("invalid_grant");
    expect((await call("GET", "/assistant", owner)).body.grants.find((x: { id: string }) => x.id === conn.grant)).toBeUndefined();
  });

  it("stops working when the owner's account is stopped, and when the app lets go", async () => {
    const c = await connect("owner@amal.ly", "password123");
    await db.query(`UPDATE users SET active = false WHERE email = 'owner@amal.ly'`);
    expect((await mcp(c.access, "ping")).statusCode).toBe(401);
    await db.query(`UPDATE users SET active = true WHERE email = 'owner@amal.ly'`);
    expect((await mcp(c.access, "ping")).statusCode).toBe(200);
    expect((await form("/oauth/revoke", { token: c.refresh, client_id: c.clientId })).statusCode).toBe(200);
    expect((await form("/oauth/token", { grant_type: "refresh_token", refresh_token: c.refresh, client_id: c.clientId })).json().error).toBe("invalid_grant");
    expect((await db.query(`SELECT revoked_at FROM assistant_grants WHERE id = $1`, [c.grant])).rows[0].revoked_at).not.toBeNull();
  });
});
