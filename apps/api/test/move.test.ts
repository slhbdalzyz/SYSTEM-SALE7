// Moving a shop between the online edition and the Windows one, both ways, with the demo shops'
// data: sales, debts, purchases, stock, banks, recipes, oils. Every row and every balance must be
// the same on the other side. MOVE_CLOUD_URL runs the online side on PostgreSQL (its data is dropped).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { gzipSync } from "node:zlib";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { buildApp } from "../src/app";
import { createPool, type Db } from "../src/db";
import { migrate } from "../src/migrate";
import { PgliteDb, pgliteParsers } from "../src/pglite-db";
import { migrateLocal } from "../src/local/migrate";
import { moveIn } from "../src/local/move-in";
import { BACKUP_TABLES } from "../src/routes/owner";
import { FLOWS } from "../src/routes/money";
import { seedDemo } from "../../web/src/demo/seed";

type App = Awaited<ReturnType<typeof buildApp>>;
type Line = { t: string; r: Record<string, unknown> };
interface Side { app: App; db: Db; local: boolean; close: () => Promise<void> }
interface File { manifest: { tenantId: string; edition?: string; tables: { name: string; rows: number }[] }; lines: Line[] }

const migrations = path.join(__dirname, "..", "migrations");
const NEW_OWNER = { email: "me@shop.ly", password: "new-password", pin: "4321" };
const opened: Side[] = [];

async function side(local: boolean, fill?: (db: Db) => Promise<void>): Promise<Side> {
  let db: Db;
  let end: () => Promise<unknown>;
  const url = process.env.MOVE_CLOUD_URL;
  if (!local && url) {
    const pool = createPool(url);
    await pool.query(`DROP SCHEMA public CASCADE; CREATE SCHEMA public;`);
    await migrate(pool);
    db = pool;
    end = () => pool.end();
  } else {
    const pg = await PGlite.create({ parsers: pgliteParsers });
    await migrateLocal(pg, migrations);
    db = new PgliteDb(pg) as unknown as Db;
    end = () => pg.close();
  }
  const app = await buildApp({ db, jwtSecret: "move-test-secret-move-test-secret-1234" });
  const s: Side = { app, db, local, close: async () => { await app.close(); await end(); } };
  opened.push(s);
  if (fill) await on(s, () => fill(db));
  return s;
}

/** Which edition the server is comes from the environment. */
async function on<T>(s: Side, fn: () => Promise<T>): Promise<T> {
  const was = process.env.POS_LOCAL;
  if (s.local) process.env.POS_LOCAL = "1";
  else delete process.env.POS_LOCAL;
  try {
    return await fn();
  } finally {
    if (was) process.env.POS_LOCAL = was;
    else delete process.env.POS_LOCAL;
  }
}
let calls = 0;
const call = (s: Side, method: string, url: string, token?: string, body?: unknown) =>
  on(s, async () => {
    const res = await s.app.inject({ method: method as "GET", url, remoteAddress: `10.2.${Math.floor(calls++ / 400)}.1`, headers: token ? { authorization: `Bearer ${token}` } : {}, payload: body as object });
    return { status: res.statusCode, body: res.json() };
  });
const login = async (s: Side, email: string, password: string) => {
  const r = await call(s, "POST", "/auth/login", undefined, { email, password });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body.token as string;
};

async function backup(s: Side, token: string): Promise<File> {
  const manifest = (await call(s, "GET", "/backup", token)).body;
  const lines: Line[] = [];
  for (const t of manifest.tables as { name: string; rows: number }[]) {
    let after: string | null = null;
    let n = 0;
    do {
      const page = await call(s, "GET", `/backup/${t.name}?limit=1000${after ? `&after=${after}` : ""}`, token);
      expect(page.status, JSON.stringify(page.body)).toBe(200);
      for (const r of page.body.rows) lines.push({ t: t.name, r });
      n += page.body.rows.length;
      after = page.body.next;
    } while (after);
    if (t.name !== "audit_log") expect(n, t.name).toBe(t.rows);
  }
  return { manifest, lines };
}
const pack = (f: File) => gzipSync([JSON.stringify({ manifest: f.manifest }), ...f.lines.map((l) => JSON.stringify(l))].join("\n") + "\n");

async function restore(s: Side, token: string, password: string, f: File) {
  const start = await call(s, "POST", "/restore", token, { manifest: f.manifest });
  if (start.status !== 200) return start;
  for (let i = 0; i < f.lines.length; i += 500) expect((await call(s, "POST", `/restore/${start.body.id}/rows`, token, { rows: f.lines.slice(i, i + 500) })).status).toBe(200);
  return call(s, "POST", `/restore/${start.body.id}/commit`, token, { password });
}

/** The rows of a file without what belongs to one edition: who signs in, which tills are on, the plan. */
function shape(f: File, ids: Record<string, string> = {}) {
  const out: Record<string, string[]> = {};
  for (const { t, r } of f.lines) {
    if (t === "audit_log" || t === "subscription_payments") continue;
    const row = { ...r };
    if (t === "alerts") delete row.id;
    if (t === "users") delete row.email;
    if (t === "devices") for (const k of ["active", "last_seen_at"]) delete row[k];
    if (t === "tenants") for (const k of ["id", "plan_code", "status", "paid_until", "restored_at", "moved_from", "created_at", "status_reason", "shop_code", "support_until", "assistant_until", "features", "agent_id", "device_auto_approve"]) delete row[k];
    let text = JSON.stringify(Object.fromEntries(Object.entries(row).sort(([a], [b]) => a.localeCompare(b))));
    for (const [from, to] of Object.entries(ids)) text = text.split(from).join(to);
    (out[t] ??= []).push(text);
  }
  for (const k in out) out[k].sort();
  return out;
}

/** Where the shop stands: stock, debts, the treasury, points, and sales in all. */
async function standing(s: Side, tid: string) {
  const many = async (sql: string) => (await s.db.query(sql, [tid])).rows.map((r) => Object.values(r as object).map(String).join(" | "));
  return {
    sales: await many(`SELECT count(*), COALESCE(sum(total_minor), 0) FROM sales WHERE tenant_id = $1`),
    stock: await many(`SELECT p.name, sum(m.qty_milli) FROM stock_movements m JOIN products p ON p.id = m.product_id WHERE m.tenant_id = $1 GROUP BY 1 HAVING sum(m.qty_milli) <> 0 ORDER BY 1`).then((r) => r.sort()),
    customers: await many(`SELECT c.name, b.balance_minor FROM customers c JOIN customer_balances b ON b.customer_id = c.id WHERE c.tenant_id = $1 AND b.balance_minor <> 0`).then((r) => r.sort()),
    suppliers: await many(`SELECT s.name, b.balance_minor FROM suppliers s JOIN supplier_balances b ON b.supplier_id = s.id WHERE s.tenant_id = $1 AND b.balance_minor <> 0`).then((r) => r.sort()),
    money: await many(`WITH f AS (${FLOWS}) SELECT account, COALESCE(bank_id::text, ''), sum(amount) FROM f GROUP BY 1, 2 HAVING sum(amount) <> 0`).then((r) => r.sort()),
    points: await many(`SELECT customer_id, sum(points) FROM loyalty_entries WHERE tenant_id = $1 GROUP BY 1 HAVING sum(points) <> 0`).then((r) => r.sort()),
  };
}

let cloud: Side;
let shops: { id: string; name: string; email: string }[];

beforeAll(async () => {
  cloud = await side(false, (db) => seedDemo(db));
  await cloud.db.query(`UPDATE users SET password_hash = (SELECT password_hash FROM users WHERE email = 'owner@demo.ly') WHERE role = 'owner'`);
  await cloud.db.query(`UPDATE tenants SET status = 'active', paid_until = now() + interval '30 days'`);
  // An invoice made from a quote: each points at the other.
  const quote = (await cloud.db.query(`SELECT q.id, q.tenant_id FROM quotes q JOIN tenants t ON t.id = q.tenant_id WHERE t.name = 'سوبرماركت التجربة' LIMIT 1`)).rows[0];
  expect(quote).toBeTruthy();
  const sold = (await cloud.db.query(`UPDATE sales SET quote_id = $1 WHERE id = (SELECT id FROM sales WHERE tenant_id = $2 AND kind = 'sale' ORDER BY id LIMIT 1) RETURNING id`, [quote.id, quote.tenant_id])).rows[0].id;
  await cloud.db.query(`UPDATE quotes SET sale_id = $2 WHERE id = $1`, [quote.id, sold]);
  shops = (await cloud.db.query(`SELECT DISTINCT ON (t.id) t.id, t.name, u.email FROM tenants t JOIN users u ON u.tenant_id = t.id AND u.role = 'owner' AND u.email IS NOT NULL ORDER BY t.id, u.created_at`)).rows;
}, 180_000);
afterAll(async () => {
  for (const s of opened) await s.close();
});

describe("moving a shop between the online and the Windows edition", () => {
  it("has every table of a shop in the backup, or left out on purpose", async () => {
    const r = await cloud.db.query(`SELECT table_name FROM information_schema.columns WHERE table_schema = current_schema() AND column_name = 'tenant_id' AND table_name IN (SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema() AND table_type = 'BASE TABLE')`);
    const saved = new Set(BACKUP_TABLES.map((t) => t.name));
    // The platform's own, sign-ins and requests of one edition, and tickets that last an evening.
    const left = ["platform_audit", "payment_intents", "push_subscriptions", "restore_jobs", "server_errors", "coupon_redemptions", "subscription_reminders", "support_tickets", "kitchen_tickets", "device_requests", "device_links", "ai_usage", "assistant_grants", "assistant_changes", "assistant_calls", "passkeys"];
    expect(r.rows.map((x) => x.table_name as string).filter((t) => !saved.has(t)).sort()).toEqual(left.sort());
    // A restore fills them in this order. What a row points at is in before it, except these links,
    // which are put back at the end (so they must be allowed to be empty).
    const names = BACKUP_TABLES.map((t) => t.name);
    const fks = await cloud.db.query(`SELECT c.conrelid::regclass::text AS child, c.confrelid::regclass::text AS parent, a.attname AS col, a.attnotnull AS needed FROM pg_constraint c JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1] WHERE c.contype = 'f'`);
    expect(fks.rows.filter((f) => names.includes(f.child) && names.indexOf(f.parent) > names.indexOf(f.child))).toEqual([{ child: "sales", parent: "quotes", col: "quote_id", needed: false }]);
  });

  it("takes a shop to Windows and back with the same rows and balances", async () => {
    for (const shop of shops.filter((s) => ["سوبرماركت التجربة", "أسواق الواحة"].includes(s.name))) {
      
      const owner = await login(cloud, shop.email, "demo12345");
      const file = await backup(cloud, owner);
      const before = await standing(cloud, shop.id);
      const pc = await side(true, (db) => moveIn(db, pack(file), NEW_OWNER));
      const mine = await login(pc, NEW_OWNER.email, NEW_OWNER.password);
      const there = await backup(pc, mine);
      expect(there.manifest.edition).toBe("local");
      expect(shape(there), shop.name).toEqual(shape(file));
      expect(await standing(pc, shop.id)).toEqual(before);
      const back = await restore(cloud, owner, "demo12345", there);
      expect(back.status, JSON.stringify(back.body)).toBe(200);
      expect(shape(await backup(cloud, owner))).toEqual(shape(file));
      expect(await standing(cloud, shop.id)).toEqual(before);
    }
  }, 600_000);

  it("keeps selling after the move, and brings the new sales back online", async () => {
    const shop = shops.find((s) => s.name === "سوبرماركت التجربة")!;
    const online = await login(cloud, shop.email, "demo12345");
    const file = await backup(cloud, online);
    const pc = await side(true, (db) => moveIn(db, pack(file), NEW_OWNER));
    const mine = await login(pc, NEW_OWNER.email, NEW_OWNER.password);

    // The tills of the shop online are in the history but off; this computer gets a number of its own.
    const storeId = file.lines.find((l) => l.t === "sales")!.r.store_id as string;
    const till = await call(pc, "POST", "/devices", mine, { storeId, name: "كاشير المحل", kind: "pos" });
    expect(till.status, JSON.stringify(till.body)).toBe(200);
    expect(file.lines.filter((l) => l.t === "devices").map((l) => l.r.prefix)).not.toContain(till.body.prefix);
    expect((await pc.db.query(`SELECT count(*)::int AS n FROM devices WHERE active`)).rows[0].n).toBe(1);

    // The owner signs in at the till with the PIN given on the move, sells for cash and on credit.
    const me = (await call(pc, "GET", "/me", mine)).body.user.id;
    const pin = await on(pc, () => pc.app.inject({ method: "POST", url: "/auth/pin", headers: { "x-device-token": till.body.deviceToken }, payload: { deviceToken: till.body.deviceToken, userId: me, pin: NEW_OWNER.pin } }));
    expect(pin.statusCode, pin.body).toBe(200);
    const staff = pin.json().token as string;
    const shiftId = randomUUID();
    expect((await call(pc, "POST", "/shifts/open", staff, { id: shiftId, openingCashMinor: 0 })).status).toBe(200);
    const unit = file.lines.find((l) => l.t === "product_units" && l.r.is_base && Number(l.r.price_minor) > 0 && file.lines.some((p) => p.t === "products" && p.r.id === l.r.product_id && p.r.active && !p.r.is_weighed && !p.r.is_service && !p.r.track_serial))!.r;
    const customer = file.lines.find((l) => l.t === "customers")!.r;
    const price = Number(unit.price_minor);
    const sale = (n: number, method: string, extra: object = {}) => ({
      id: randomUUID(), number: `${till.body.prefix}-${n}`, shiftId, createdAt: new Date().toISOString(),
      lines: [{ productId: unit.product_id, unitId: unit.id, name: "صنف", qtyMilli: 1000, priceMinor: price }], payments: [{ method, amountMinor: price }], totalMinor: price, ...extra,
    });
    const before = await standing(pc, shop.id);
    const sold = await call(pc, "POST", "/sales/batch", staff, { sales: [sale(1, "cash"), sale(2, "credit", { customerId: customer.id })] });
    expect(sold.body.results.map((r: { status: string }) => r.status), JSON.stringify(sold.body)).toEqual(["accepted", "accepted"]);
    const after = await standing(pc, shop.id);
    const n = (x: typeof after) => x.sales[0].split(" | ").map(Number);
    expect(n(after)).toEqual([n(before)[0] + 2, n(before)[1] + 2 * price]);

    // Back online, into the same shop: the two sales are there, once, and its own till still works.
    const home = await backup(pc, mine);
    expect((await restore(cloud, online, "demo12345", home)).status).toBe(200);
    expect(await standing(cloud, shop.id)).toEqual(after);
    expect((await cloud.db.query(`SELECT count(*)::int AS n FROM devices WHERE tenant_id = $1 AND active`, [shop.id])).rows[0].n).toBe(file.lines.filter((l) => l.t === "devices" && l.r.active).length);
    await login(cloud, shop.email, "demo12345");
    // And to the computer again, over what is there: the owner's new password works, staff keep their PINs.
    await pc.db.query(`UPDATE users SET pin_hash = 'kept' WHERE role = 'cashier'`);
    const again = await side(true, async (db) => moveIn(db, pack(await backup(cloud, online)), { ...NEW_OWNER, password: "third-password" }, pc.db));
    await login(again, NEW_OWNER.email, "third-password");
    expect(await standing(again, shop.id)).toEqual(after);
    expect((await again.db.query(`SELECT DISTINCT pin_hash FROM users WHERE role = 'cashier'`)).rows).toEqual([{ pin_hash: "kept" }]);
  }, 120_000);

  it("takes a Windows shop into a new empty shop online, again later, and no other shop's file", async () => {
    // The computer's shop started on the computer: nothing of it is online.
    const pc = await side(true, (db) => seedDemo(db));
    const other = await side(true);
    const src = (await pc.db.query(`SELECT t.id FROM tenants t JOIN users u ON u.tenant_id = t.id AND u.email = 'owner@demo.ly'`)).rows[0].id as string;
    const theirs = await login(pc, "owner@demo.ly", "demo12345");
    const file = await backup(pc, theirs);
    const made = await call(other, "POST", "/auth/register", undefined, { businessName: "محلي على النت", storeName: "الرئيسي", ownerName: "أنا", email: "online@shop.ly", password: "password123" });
    expect(made.status).toBe(200);
    other.local = false; // from here on it is the online server
    const token = made.body.token as string;
    const tid = (await other.db.query(`SELECT id FROM tenants`)).rows[0].id as string;
    const done = await restore(other, token, "password123", file);
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    const ids = (await other.db.query(`SELECT moved_from FROM tenants`)).rows[0].moved_from.ids as Record<string, string>;
    expect(Object.keys(ids)).toHaveLength(2);
    expect(shape(await backup(other, token)).sales).toEqual(shape(file, { ...ids, [src]: tid }).sales);
    const same = (x: Awaited<ReturnType<typeof standing>>) => x;
    expect(same(await standing(other, tid))).toEqual(await standing(pc, src));
    expect((await other.db.query(`SELECT count(*)::int AS n FROM stores`)).rows[0].n).toBe(file.lines.filter((l) => l.t === "stores").length);
    await login(other, "online@shop.ly", "password123");

    // The computer goes on; its next file replaces the first.
    expect((await call(pc, "POST", "/customers", theirs, { name: "زبون جديد", phone: "0910000009" })).status).toBe(200);
    expect((await restore(other, token, "password123", await backup(pc, theirs))).status).toBe(200);
    expect((await other.db.query(`SELECT 1 FROM customers WHERE name = 'زبون جديد'`)).rows).toHaveLength(1);
    expect(await standing(other, tid)).toEqual(await standing(pc, src));

    // A third shop's file is refused: this one is not empty, and it is not the shop it came from.
    const stranger = { ...file, manifest: { ...file.manifest, tenantId: randomUUID() } };
    expect((await restore(other, token, "password123", stranger)).body.error).toContain("لمحل ثاني");
  }, 120_000);

  it("refuses a cut or foreign file on the computer", async () => {
    const shop = shops[0];
    const file = await backup(cloud, await login(cloud, shop.email, "demo12345"));
    const empty = await side(true);
    const bad = (f: Buffer) => expect(on(empty, () => moveIn(empty.db, f, NEW_OWNER))).rejects;
    await bad(Buffer.from("hello")).toThrow("مش نسخة");
    await bad(pack({ ...file, lines: file.lines.filter((l) => l.t !== "stores") })).toThrow("ناقص");
    await bad(pack(file).subarray(0, 300)).toThrow("تالف");
    await bad(pack({ ...file, manifest: { ...file.manifest, schema: "999_new.sql" } as never })).toThrow("حدّث");
    expect((await empty.db.query(`SELECT count(*)::int AS n FROM tenants`)).rows[0].n).toBe(0);
  }, 60_000);
});
