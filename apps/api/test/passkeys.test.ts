import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { buildApp } from "../src/app";
import type { Db } from "../src/db";
import { PgliteDb, pgliteParsers } from "../src/pglite-db";

let app: Awaited<ReturnType<typeof buildApp>>;
let token: string;
beforeAll(async () => {
  const pg = await PGlite.create({ parsers: pgliteParsers });
  await pg.exec(`CREATE TABLE schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
  const dir = path.join(__dirname, "..", "migrations");
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) await pg.exec(readFileSync(path.join(dir, f), "utf8"));
  app = await buildApp({ db: new PgliteDb(pg) as unknown as Db, jwtSecret: "test-secret-test-secret-test-secret-123" });
  const r = await app.inject({ method: "POST", url: "/auth/register", payload: { businessName: "بقالة", storeName: "الرئيسي", ownerName: "سالم", email: "finger@test.ly", password: "password123" } });
  token = r.json().token;
}, 120_000);
afterAll(() => app.close());

const post = (url: string, origin: string | undefined, auth = true) =>
  app.inject({ method: "POST", url, payload: {}, headers: { ...(origin ? { origin } : {}), ...(auth ? { authorization: `Bearer ${token}` } : {}) } });

describe("sign-in with the fingerprint (passkeys)", () => {
  it("binds the passkey to the https site the page is on", async () => {
    const r = await post("/auth/passkeys/register/options", "https://shop.example.ly");
    expect(r.statusCode).toBe(200);
    const o = r.json().options;
    expect(o.rp.id).toBe("shop.example.ly");
    expect(o.authenticatorSelection).toMatchObject({ residentKey: "required", userVerification: "required", authenticatorAttachment: "platform" });
    expect(o.user.name).toBe("finger@test.ly");
  });

  it("works on the Windows app's own page (localhost), not from a browser on the shop network", async () => {
    expect((await post("/auth/passkey/options", "http://tauri.localhost", false)).statusCode).toBe(200);
    expect((await post("/auth/passkey/options", "http://localhost:5173", false)).statusCode).toBe(200);
    expect((await post("/auth/passkey/options", "http://192.168.1.10:7400", false)).statusCode).toBe(400);
    expect((await post("/auth/passkey/options", undefined, false)).statusCode).toBe(400);
  });

  it("needs a signed-in account to add one, and refuses a made-up answer", async () => {
    expect((await post("/auth/passkeys/register/options", "https://shop.example.ly", false)).statusCode).toBe(401);
    const o = (await post("/auth/passkey/options", "https://shop.example.ly", false)).json();
    const r = await app.inject({ method: "POST", url: "/auth/passkey/login", headers: { origin: "https://shop.example.ly" }, payload: { challengeId: o.challengeId, response: { id: "nope", rawId: "nope", type: "public-key", response: {} } } });
    expect(r.statusCode).toBe(401);
    // The challenge is single-use.
    const again = await app.inject({ method: "POST", url: "/auth/passkey/login", headers: { origin: "https://shop.example.ly" }, payload: { challengeId: o.challengeId, response: { id: "nope" } } });
    expect(again.statusCode).toBe(400);
    expect((await app.inject({ method: "GET", url: "/auth/passkeys", headers: { authorization: `Bearer ${token}` } })).json().passkeys).toEqual([]);
  });
});
