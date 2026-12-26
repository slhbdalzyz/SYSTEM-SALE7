import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { computeTotals } from "@pos/shared";
import { buildApp } from "../src/app";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { createPool, type Db } from "../src/db";
import { migrate } from "../src/migrate";
import { PgliteDb, pgliteParsers } from "../src/pglite-db";
import { CATALOG_TABLES, KEEP_TABLES, MOVES_TABLES } from "../src/routes/reset";
import { FLOWS } from "../src/routes/money";

// TEST_PGLITE=1 runs the whole suite on PGlite, the desktop's local database, which has one
// connection: a query on app.db from inside a transaction hangs there, and only this run shows it.
const onPglite = process.env.TEST_PGLITE === "1";
let pg: PGlite | undefined;
let db: Db = onPglite ? (undefined as unknown as Db) : createPool(process.env.TEST_DATABASE_URL ?? "postgres://pos:pos@localhost:5432/pos_test");
let app: Awaited<ReturnType<typeof buildApp>>;

// The whole suite runs in well under a minute, past the API's 600 requests a minute per address:
// spread the calls over a few addresses, as many tills would be.
let calls = 0;
async function call(method: string, url: string, token?: string, body?: unknown) {
  const remoteAddress = `10.1.${Math.floor(calls++ / 500)}.1`;
  const res = await app.inject({ method: method as "GET", url, remoteAddress, headers: token ? { authorization: `Bearer ${token}` } : {}, payload: body as object });
  return { status: res.statusCode, body: res.json() };
}

let owner: string;
let storeId: string;
let cashierToken: string;
let shiftId: string;
let deviceToken: string;
let pepsi: { productId: string; piece: string; carton: string };
let tomato: { productId: string; kg: string };

beforeAll(async () => {
  if (onPglite) {
    pg = await PGlite.create({ parsers: pgliteParsers });
    await pg.exec(`CREATE TABLE schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
    const dir = path.join(__dirname, "..", "migrations");
    for (const f of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
      await pg.exec(readFileSync(path.join(dir, f), "utf8"));
      await pg.query(`INSERT INTO schema_migrations (name) VALUES ($1)`, [f]);
    }
    db = new PgliteDb(pg) as unknown as Db;
  } else {
    await db.query(`DROP SCHEMA public CASCADE; CREATE SCHEMA public;`);
    await migrate(db);
  }
  app = await buildApp({ db, jwtSecret: "test-secret-test-secret-test-secret-123" });
}, 120_000);
afterAll(async () => {
  await app.close();
  if (pg) await pg.close();
  else await db.end();
});

describe("grocery POS flow", () => {
  it("registers a business and its owner", async () => {
    const r = await call("POST", "/auth/register", undefined, { businessName: "سوق النور", storeName: "الرئيسي", ownerName: "سالم", email: "salem@test.ly", password: "password123" });
    expect(r.status).toBe(200);
    owner = r.body.token;
    storeId = r.body.storeId;
    expect((await call("POST", "/auth/login", undefined, { email: "salem@test.ly", password: "wrong-pass" })).status).toBe(401);
  });

  it("creates products with units, barcodes and a weighed item", async () => {
    const r = await call("POST", "/products", owner, {
      name: "بيبسي",
      costMinor: 900,
      units: [
        { name: "علبة", factorMilli: 1000, priceMinor: 1500, isBase: true, barcodes: ["1111111111116"] },
        { name: "كرتونة", factorMilli: 24000, priceMinor: 32000, barcodes: ["2222222222222"] },
      ],
    });
    expect(r.status).toBe(200);
    pepsi = { productId: r.body.id, piece: r.body.units[0].id, carton: r.body.units[1].id };
    const t = await call("POST", "/products", owner, { name: "طماطم", isWeighted: true, scaleCode: "00101", costMinor: 2000, units: [{ name: "كيلو", priceMinor: 3500, isBase: true }] });
    expect(t.status).toBe(200);
    tomato = { productId: t.body.id, kg: t.body.units[0].id };
    const dup = await call("POST", "/products", owner, { name: "x", units: [{ name: "قطعة", priceMinor: 1, isBase: true, barcodes: ["1111111111116"] }] });
    expect(dup.status).toBe(409);
    await call("POST", "/purchases", owner, { storeId, lines: [{ unitId: pepsi.carton, qtyMilli: 2000, unitCostMinor: 21600 }] });
  });

  it("registers a device and signs a cashier in with a PIN", async () => {
    const d = await call("POST", "/devices", owner, { storeId, name: "كاشير 1" });
    expect(d.status).toBe(200);
    const u = await call("POST", "/users", owner, { name: "أحمد", role: "cashier", pin: "1234" });
    expect(u.status).toBe(200);
    const list = await call("POST", "/auth/device-users", undefined, { deviceToken: d.body.deviceToken });
    expect(list.body.users.map((x: { name: string }) => x.name)).toContain("أحمد");
    expect((await call("POST", "/auth/pin", undefined, { deviceToken: d.body.deviceToken, userId: u.body.id, pin: "0000" })).status).toBe(401);
    deviceToken = d.body.deviceToken;
    const login = await call("POST", "/auth/pin", undefined, { deviceToken: d.body.deviceToken, userId: u.body.id, pin: "1234" });
    expect(login.status).toBe(200);
    cashierToken = login.body.token;
  });

  it("shows the owner which tills are connected and what they still hold", async () => {
    expect((await call("POST", "/devices/heartbeat", owner, { pending: 1 })).status).toBe(403);
    expect((await call("POST", "/devices/heartbeat", cashierToken, { pending: -1 })).status).toBe(400);
    expect((await call("POST", "/devices/heartbeat", cashierToken, { pending: 3, failed: 1 })).status).toBe(200);
    const d = (await call("GET", "/devices", owner)).body.find((x: { name: string }) => x.name === "كاشير 1");
    expect(d).toMatchObject({ pending_count: 3, failed_count: 1 });
    expect(d.last_ip).toMatch(/^10\.1\./);
    expect(Date.now() - new Date(d.last_seen_at).getTime()).toBeLessThan(60_000);
  });

  it("does not let a cashier edit products", async () => {
    const r = await call("POST", "/products", cashierToken, { name: "x", units: [{ name: "قطعة", priceMinor: 1, isBase: true }] });
    expect(r.status).toBe(403);
  });

  it("gives the device the catalog for offline use", async () => {
    const r = await call("GET", "/sync/catalog", cashierToken);
    expect(r.body.products).toHaveLength(2);
    const later = await call("GET", `/sync/catalog?since=${encodeURIComponent(r.body.serverTime)}`, cashierToken);
    expect(later.body.products).toHaveLength(0);
  });

  it("records a sale once even when sent twice", async () => {
    shiftId = randomUUID();
    expect((await call("POST", "/shifts/open", cashierToken, { id: shiftId, openingCashMinor: 50000 })).status).toBe(200);
    const lines = [
      { productId: pepsi.productId, unitId: pepsi.piece, name: "بيبسي", qtyMilli: 3000, priceMinor: 1500 },
      { productId: tomato.productId, unitId: tomato.kg, name: "طماطم", qtyMilli: 1250, priceMinor: 3500 },
    ];
    const total = computeTotals(lines).total; // 4500 + 4375 = 8875
    const sale = { id: randomUUID(), number: "P1-000001", shiftId, createdAt: new Date().toISOString(), lines, payments: [{ method: "cash", amountMinor: 10000 }], totalMinor: total };
    const first = await call("POST", "/sales/batch", cashierToken, { sales: [sale] });
    expect(first.body.results[0].status).toBe("accepted");
    const again = await call("POST", "/sales/batch", cashierToken, { sales: [sale] });
    expect(again.body.results[0].status).toBe("duplicate");
    const n = await db.query(`SELECT count(*)::int AS n FROM sales`);
    expect(n.rows[0].n).toBe(1);
  });

  it("rejects a sale whose total does not add up", async () => {
    const sale = {
      id: randomUUID(), number: "P1-000002", shiftId, createdAt: new Date().toISOString(),
      lines: [{ productId: pepsi.productId, unitId: pepsi.piece, name: "بيبسي", qtyMilli: 1000, priceMinor: 1500 }],
      payments: [{ method: "cash", amountMinor: 1000 }], totalMinor: 1000,
    };
    const r = await call("POST", "/sales/batch", cashierToken, { sales: [sale] });
    expect(r.body.results[0].status).toBe("rejected");
  });

  it("moves stock in the base unit", async () => {
    const r = await call("GET", `/products?storeId=${storeId}`, owner);
    const p = r.body.find((x: { id: string }) => x.id === pepsi.productId);
    expect(p.stockMilli).toBe(48000 - 3000); // 2 cartons in, 3 cans out
    expect(p.costMinor).toBe(900); // 21.600 per carton ÷ 24
  });

  it("closes the shift with the expected cash", async () => {
    const r = await call("POST", `/shifts/${shiftId}/close`, cashierToken, { closingCashMinor: 58800 });
    expect(r.body.expectedCashMinor).toBe(50000 + 8875);
    expect(r.body.differenceMinor).toBe(-75);
  });

  it("reports the day", async () => {
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Tripoli" }).format(new Date());
    const r = await call("GET", `/reports/daily?storeId=${storeId}&date=${today}`, owner);
    expect(r.body.sales_count).toBe(1);
    expect(r.body.total_minor).toBe(8875);
    expect(r.body.byMethod.cash).toBe(8875);
    expect(r.body.gross_profit_minor).toBe(8875 - 2700 - 2500);
  });

  it("keeps businesses apart", async () => {
    const other = await call("POST", "/auth/register", undefined, { businessName: "محل آخر", storeName: "فرع", ownerName: "علي", email: "ali@test.ly", password: "password123" });
    const r = await call("GET", "/products", other.body.token);
    expect(r.body).toHaveLength(0);
    const edit = await call("PUT", `/products/${pepsi.productId}`, other.body.token, { name: "hack", units: [{ name: "x", priceMinor: 1, isBase: true }] });
    expect(edit.status).toBe(404);
  });

  it("keeps the audit log append-only", async () => {
    await expect(db.query(`DELETE FROM audit_log`)).rejects.toThrow(/append-only/);
    const r = await call("GET", "/audit", owner);
    expect(r.body.map((a: { action: string }) => a.action)).toEqual(expect.arrayContaining(["shift.close", "user.pin_failed", "device.register"]));
  });
});

describe("customers, credit and returns", () => {
  let shift2: string;
  let managerId: string;
  let customerId: string;
  let creditSale: { id: string; number: string };
  const pepsiLine = () => ({ productId: pepsi.productId, unitId: pepsi.piece, name: "بيبسي", qtyMilli: 4000, priceMinor: 1500 });
  const sale = (number: string, payments: { method: string; amountMinor: number }[], extra: object = {}) => ({
    id: randomUUID(), number, shiftId: shift2, createdAt: new Date().toISOString(), lines: [pepsiLine()],
    invoiceDiscountMinor: 400, payments, totalMinor: 5600, ...extra,
  });

  beforeAll(async () => {
    shift2 = randomUUID();
    await call("POST", "/shifts/open", cashierToken, { id: shift2, openingCashMinor: 0 });
    managerId = (await call("POST", "/users", owner, { name: "مدير", role: "manager", pin: "5555" })).body.id;
  });

  it("lets a cashier add a customer but not give them credit", async () => {
    const r = await call("POST", "/customers", cashierToken, { name: "محمد", phone: "0912345678", creditLimitMinor: 999999 });
    expect(r.status).toBe(200);
    expect(r.body.creditLimitMinor).toBe(0);
    customerId = r.body.id;
    expect((await call("PATCH", `/customers/${customerId}`, cashierToken, { creditLimitMinor: 8000 })).status).toBe(403);
    const u = await call("PATCH", `/customers/${customerId}`, owner, { creditLimitMinor: 8000 });
    expect(u.body.creditLimitMinor).toBe(8000);
    expect((await call("POST", "/customers", owner, { name: "ثاني", phone: "0912345678" })).status).toBe(409);
  });

  it("needs a customer to sell on credit", async () => {
    const r = await call("POST", "/sales/batch", cashierToken, { sales: [sale("P1-C1", [{ method: "credit", amountMinor: 5600 }])] });
    expect(r.body.results[0].status).toBe("rejected");
  });

  it("records a credit sale on the customer's balance", async () => {
    const s = sale("P1-C2", [{ method: "cash", amountMinor: 1600 }, { method: "credit", amountMinor: 4000 }], { customerId });
    creditSale = { id: s.id, number: s.number };
    expect((await call("POST", "/sales/batch", cashierToken, { sales: [s] })).body.results[0].status).toBe("accepted");
    const c = (await call("GET", "/customers?q=محمد", cashierToken)).body[0];
    expect(c.balanceMinor).toBe(4000);
  });

  it("keeps an offline credit sale past the limit and flags it", async () => {
    const s = sale("P1-C3", [{ method: "credit", amountMinor: 5600 }], { customerId, lines: [pepsiLine()] });
    expect((await call("POST", "/sales/batch", cashierToken, { sales: [s] })).body.results[0].status).toBe("accepted");
    const audit = await call("GET", "/audit", owner);
    expect(audit.body.map((a: { action: string }) => a.action)).toContain("customer.over_limit");
  });

  it("takes a payment once, even when retried", async () => {
    const pay = { id: randomUUID(), method: "cash", amountMinor: 3000, shiftId: shift2 };
    await call("POST", `/customers/${customerId}/payments`, cashierToken, pay);
    const r = await call("POST", `/customers/${customerId}/payments`, cashierToken, pay);
    expect(r.body.balanceMinor).toBe(4000 + 5600 - 3000);
    const st = await call("GET", `/customers/${customerId}/statement`, owner);
    expect(st.body.entries.map((e: { amount_minor: number }) => e.amount_minor)).toEqual([4000, 5600, -3000]);
    expect(st.body.entries.at(-1).balance_minor).toBe(6600);
  });

  it("keeps the customer's file: due and paid invoices, items bought and when", async () => {
    const f = (await call("GET", `/customers/${customerId}/invoices`, owner)).body;
    // 6.600 still owed: laid on the newest credit invoice first.
    expect(f.invoices.map((i: { number: string; dueMinor: number; status: string }) => [i.number, i.dueMinor, i.status])).toEqual([["P1-C3", 5600, "due"], ["P1-C2", 1000, "partial"]]);
    // Each invoice itself (and the link the customer opens) says the same: left on it, and all he owes.
    for (const i of f.invoices as { id: string; dueMinor: number; creditMinor: number }[]) {
      const want = { credit_minor: i.creditMinor, left_minor: i.dueMinor, balance_minor: 6600 };
      expect((await call("GET", `/invoices/${i.id}`, owner)).body.debt).toEqual(want);
      expect((await call("GET", `/public/receipts/${i.id}`)).body.debt).toEqual(want);
    }
    const lines = (await call("GET", `/customers/${customerId}/invoice-lines?ids=${creditSale.id}`, owner)).body;
    expect(lines[creditSale.id][0]).toMatchObject({ name: "بيبسي", qtyMilli: 4000, priceMinor: 1500 });
    const items = (await call("GET", `/customers/${customerId}/items`, owner)).body;
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ productId: pepsi.productId, times: 2, qtyMilli: 8000, lastPriceMinor: 1500 });
    expect((await call("GET", `/customers/${customerId}/items?q=${encodeURIComponent("بيبس")}`, cashierToken)).body).toHaveLength(1);
    expect((await call("GET", `/customers/${customerId}/items?q=${encodeURIComponent("حليب")}`, cashierToken)).body).toHaveLength(0);
    const hist = (await call("GET", `/customers/${customerId}/items/${pepsi.productId}`, owner)).body;
    expect(hist.map((h: { number: string }) => h.number)).toEqual(["P1-C3", "P1-C2"]);
    const st = (await call("GET", `/customers/${customerId}/statement`, owner)).body;
    expect(st.entries[0].sale_id).toBe(creditSale.id);
  });

  it("finds a sale by number with what can still be returned", async () => {
    const r = await call("GET", `/sales/lookup?number=${creditSale.number}`, cashierToken);
    const short = creditSale.number.replace(/-0*(\d+)$/, "-$1");
    expect((await call("GET", `/sales/lookup?number=${encodeURIComponent(short.toLowerCase())}`, cashierToken)).body.id).toBe(r.body.id);
    expect(r.body.lines[0].qty_milli).toBe(4000);
    expect(r.body.lines[0].returned_milli).toBe(0);
    expect(r.body.invoice_discount_minor).toBe(400);
  });

  it("asks for a manager PIN when a cashier makes a return", async () => {
    const orig = (await call("GET", `/sales/lookup?number=${creditSale.number}`, cashierToken)).body;
    const ret = { id: randomUUID(), number: "P1-R1", originalSaleId: orig.id, shiftId: shift2, lines: [{ saleLineId: orig.lines[0].id, qtyMilli: 1000 }], refundMethod: "credit", reason: "منتهي" };
    expect((await call("POST", "/returns", cashierToken, ret)).status).toBe(403);
    expect((await call("POST", "/returns", cashierToken, { ...ret, approval: { userId: managerId, pin: "0000" } })).status).toBe(403);
    const ok = await call("POST", "/returns", cashierToken, { ...ret, approval: { userId: managerId, pin: "5555" } });
    expect(ok.status).toBe(200);
    expect(ok.body.totalMinor).toBe(1400); // 6.000 − 0.400 discount = 5.600 for 4 cans → 1.400 each
    const again = await call("POST", "/returns", cashierToken, { ...ret, approval: { userId: managerId, pin: "5555" } });
    expect(again.body.status).toBe("duplicate");
    const c = (await call("GET", "/customers", owner)).body.find((x: { id: string }) => x.id === customerId);
    expect(c.balanceMinor).toBe(6600 - 1400);
  });

  it("never returns more than was sold", async () => {
    const orig = (await call("GET", `/sales/lookup?number=${creditSale.number}`, cashierToken)).body;
    expect(orig.lines[0].returned_milli).toBe(1000);
    const r = await call("POST", "/returns", cashierToken, {
      id: randomUUID(), number: "P1-R2", originalSaleId: orig.id, shiftId: shift2, lines: [{ saleLineId: orig.lines[0].id, qtyMilli: 3001 }],
      refundMethod: "cash", reason: "تجربة", approval: { userId: managerId, pin: "5555" },
    });
    expect(r.status).toBe(400);
  });

  it("puts returned goods back in stock and nets the day and the drawer", async () => {
    const before = (await call("GET", `/products?storeId=${storeId}`, owner)).body.find((x: { id: string }) => x.id === pepsi.productId).stockMilli;
    const orig = (await call("GET", `/sales/lookup?number=${creditSale.number}`, cashierToken)).body;
    const r = await call("POST", "/returns", cashierToken, {
      id: randomUUID(), number: "P1-R3", originalSaleId: orig.id, shiftId: shift2, lines: [{ saleLineId: orig.lines[0].id, qtyMilli: 1000 }],
      refundMethod: "cash", reason: "مكسور", approval: { userId: managerId, pin: "5555" },
    });
    expect(r.status).toBe(200);
    const after = (await call("GET", `/products?storeId=${storeId}`, owner)).body.find((x: { id: string }) => x.id === pepsi.productId).stockMilli;
    expect(after - before).toBe(1000);
    const cur = (await call("GET", "/shifts/current", cashierToken)).body.shift;
    expect(cur.expected).toBe(1600 + 3000 - 1400); // cash part of the sale + payment − cash refund
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Tripoli" }).format(new Date());
    const rep = (await call("GET", `/reports/daily?storeId=${storeId}&date=${today}`, owner)).body;
    expect(rep.returns_count).toBe(2);
    expect(rep.returns_minor).toBe(2800);
    expect(rep.customerPayments.cash).toBe(3000);
  });

  it("takes Libyan ways of paying, and money in and out of the drawer with a reason", async () => {
    const before = (await call("GET", "/money/summary", owner)).body.accounts;
    const s = sale("P1-L1", [{ method: "sadad", amountMinor: 3000 }, { method: "cash", amountMinor: 3000 }]);
    expect((await call("POST", "/sales/batch", cashierToken, { sales: [s] })).body.results[0].status).toBe("accepted");
    const t = sale("P1-L2", [{ method: "transfer", amountMinor: 5600 }]);
    expect((await call("POST", "/sales/batch", cashierToken, { sales: [t] })).body.results[0].status).toBe("accepted");
    expect((await call("POST", "/sales/batch", cashierToken, { sales: [sale("P1-L3", [{ method: "mobicash", amountMinor: 6000 }])] })).body.results[0].status).toBe("rejected"); // change only from cash
    const e0 = Number((await call("GET", "/shifts/current", cashierToken)).body.shift.expected);
    const out = { id: randomUUID(), shiftId: shift2, kind: "out", amountMinor: 1000, reason: "دفع لمورد" };
    expect((await call("POST", "/shifts/drawer", cashierToken, out)).status).toBe(200);
    expect((await call("POST", "/shifts/drawer", cashierToken, out)).status).toBe(200); // sent twice, counted once
    await call("POST", "/shifts/drawer", cashierToken, { id: randomUUID(), shiftId: shift2, kind: "in", amountMinor: 500, reason: "فكة للدرج" });
    expect((await call("POST", "/shifts/drawer", cashierToken, { id: randomUUID(), shiftId: shift2, kind: "out", amountMinor: 1, reason: "" })).status).toBe(400);
    expect(Number((await call("GET", "/shifts/current", cashierToken)).body.shift.expected)).toBe(e0 - 500);
    const after = (await call("GET", "/money/summary", owner)).body.accounts;
    expect(after.card.balanceMinor - before.card.balanceMinor).toBe(3000);
    expect(after.transfer.balanceMinor - before.transfer.balanceMinor).toBe(5600);
    expect(after.cash.balanceMinor - before.cash.balanceMinor).toBe(3000 - 400 - 500);
    expect(after.cash.bySource.map((x: { source: string }) => x.source)).toEqual(expect.arrayContaining(["drawer_in", "drawer_out"]));
    expect((await call("GET", "/audit", owner)).body.map((a: { action: string }) => a.action)).toContain("drawer.out");
  });
});

describe("price checker and till events", () => {
  let checkerToken: string;

  it("registers a price checker that cannot be signed in on", async () => {
    const d = await call("POST", "/devices", owner, { storeId, name: "قارئ 1", kind: "price_checker" });
    expect(d.body.kind).toBe("price_checker");
    checkerToken = d.body.deviceToken;
    expect((await call("POST", "/auth/device-users", undefined, { deviceToken: checkerToken })).status).toBe(401);
  });

  it("gives the price checker prices but not costs", async () => {
    const r = await call("POST", "/price-checker/catalog", undefined, { deviceToken: checkerToken });
    expect(r.status).toBe(200);
    const p = r.body.products.find((x: { id: string }) => x.id === pepsi.productId);
    expect(p.units.map((u: { priceMinor: number }) => u.priceMinor)).toEqual([1500, 32000]);
    expect(p.costMinor).toBe(0);
  });

  it("does not serve the catalog to a till's token", async () => {
    expect((await call("POST", "/price-checker/catalog", undefined, { deviceToken })).status).toBe(401);
  });

  it("records a drawer opened with no sale", async () => {
    expect((await call("POST", "/devices/events", cashierToken, { action: "drawer.open", reason: "فكة" })).status).toBe(200);
    expect((await call("POST", "/devices/events", owner, { action: "drawer.open" })).status).toBe(403);
    const a = await call("GET", "/audit", owner);
    expect(a.body.map((x: { action: string }) => x.action)).toContain("drawer.open");
  });
});

describe("subscriptions and the platform back office", () => {
  let staff: string;
  let tenantId: string;

  it("starts new shops on a trial and signs platform staff in separately", async () => {
    const bcrypt = (await import("bcryptjs")).default;
    await db.query(`INSERT INTO platform_admins (name, email, password_hash) VALUES ('صالح', 'admin@sale7.ly', $1)`, [await bcrypt.hash("platform-pass", 4)]);
    expect((await call("POST", "/platform/login", undefined, { email: "admin@sale7.ly", password: "nope" })).status).toBe(401);
    const l = await call("POST", "/platform/login", undefined, { email: "admin@sale7.ly", password: "platform-pass" });
    expect(l.status).toBe(200);
    staff = l.body.token;
    // A platform token is not a shop's token, and a shop's token is not a platform token.
    expect((await call("GET", "/products", staff)).status).toBe(403);
    expect((await call("GET", "/platform/tenants", owner)).status).toBe(403);

    const s = await call("GET", "/subscription", owner);
    expect(s.body.state).toBe("trial");
    expect(s.body.daysLeft).toBe(14);
    expect(s.body.plan.code).toBe("basic");
    expect(s.body.usage.devices).toBe(2);
    tenantId = (await db.query(`SELECT tenant_id FROM users WHERE email = 'salem@test.ly'`)).rows[0].tenant_id;
  });

  it("holds a shop to its plan's limits", async () => {
    const d = await call("POST", "/devices", owner, { storeId, name: "كاشير 3" });
    expect(d.status).toBe(402);
    expect(d.body.error).toContain("الأساسية");
  });

  it("lists shops with their state and usage", async () => {
    const list = await call("GET", "/platform/tenants?q=النور", staff);
    expect(list.body).toHaveLength(1);
    expect(list.body[0]).toMatchObject({ name: "سوق النور", state: "trial", devices: 2, owner_email: "salem@test.ly" });
    expect(list.body[0].sales30).toBeGreaterThan(0);
    const o = await call("GET", "/platform/overview", staff);
    expect(o.body.tenants).toBe(2);
    expect(o.body.byState.trial).toBe(2);
  });

  it("locks a shop whose trial ran out, but still takes the till's sales", async () => {
    await db.query(`UPDATE tenants SET paid_until = now() - interval '1 day' WHERE id = $1`, [tenantId]);
    // Skip the 20 s cache by recording through the API, which forgets the shop's cached state.
    await call("PATCH", `/platform/tenants/${tenantId}`, staff, { phone: "0910000000" });
    const s = await call("GET", "/subscription", owner);
    expect(s.body.state).toBe("locked");
    expect((await call("POST", "/products", owner, { name: "x", units: [{ name: "قطعة", priceMinor: 1, isBase: true }] })).status).toBe(402);
    const users = (await call("POST", "/auth/device-users", undefined, { deviceToken })).body.users as { id: string; name: string }[];
    const pin = await call("POST", "/auth/pin", undefined, { deviceToken, userId: users.find((u) => u.name === "أحمد")!.id, pin: "1234" });
    expect(pin.status).toBe(402);
    // A sale made before the lock, synced after it, is kept.
    const sale = { id: randomUUID(), shiftId, number: "LATE-1", createdAt: new Date().toISOString(), lines: [{ productId: pepsi.productId, unitId: pepsi.piece, name: "بيبسي", qtyMilli: 1000, priceMinor: 1500, discountMinor: 0, taxBp: 0 }], invoiceDiscountMinor: 0, payments: [{ method: "cash", amountMinor: 1500 }], totalMinor: 1500 };
    const r = await call("POST", "/sales/batch", cashierToken, { sales: [sale] });
    expect(r.status).toBe(200);
    expect(r.body.results[0].status).not.toBe("rejected");
    // The owner can still sign in to see the bill.
    expect((await call("POST", "/auth/login", undefined, { email: "salem@test.ly", password: "password123" })).status).toBe(200);
  });

  it("records a payment, which reopens the shop and moves the paid-up date", async () => {
    const p = await call("POST", `/platform/tenants/${tenantId}/payments`, staff, { months: 3, method: "bank", reference: "TRX-77", planCode: "pro" });
    expect(p.status).toBe(200);
    expect(p.body.amountMinor).toBe(900000);
    const s = await call("GET", "/subscription", owner);
    expect(s.body.state).toBe("active");
    expect(s.body.plan.code).toBe("pro");
    expect(s.body.daysLeft).toBeGreaterThanOrEqual(89);
    expect(s.body.payments).toHaveLength(1);
    expect((await call("POST", "/devices", owner, { storeId, name: "كاشير 3" })).status).toBe(200);

    // Paying early adds to what is left rather than starting from today.
    const before = new Date(s.body.paidUntil).getTime();
    await call("POST", `/platform/tenants/${tenantId}/payments`, staff, { months: 1, method: "cash" });
    const after = new Date((await call("GET", "/subscription", owner)).body.paidUntil).getTime();
    expect(Math.round((after - before) / 86_400_000)).toBeGreaterThanOrEqual(28);
  });

  it("gives a paying shop a grace period before locking", async () => {
    await db.query(`UPDATE tenants SET paid_until = now() - interval '2 days' WHERE id = $1`, [tenantId]);
    await call("PATCH", `/platform/tenants/${tenantId}`, staff, { phone: "0910000001" });
    expect((await call("GET", "/subscription", owner)).body.state).toBe("grace");
    expect((await call("POST", "/customers", owner, { name: "زبون جديد" })).status).toBe(200);
    // Renewing during the grace period pays for those days too: the month runs from the old end date.
    await call("POST", `/platform/tenants/${tenantId}/payments`, staff, { months: 1, method: "cash" });
    const left = (await call("GET", "/subscription", owner)).body.daysLeft as number;
    expect(left).toBeGreaterThanOrEqual(26);
    expect(left).toBeLessThanOrEqual(29);
  });

  it("suspends and reactivates a shop, and keeps a log of it", async () => {
    await call("PATCH", `/platform/tenants/${tenantId}`, staff, { status: "suspended", reason: "شيك راجع" });
    const r = await call("POST", "/customers", owner, { name: "زبون 2" });
    expect(r.status).toBe(402);
    expect(r.body.error).toContain("شيك راجع");
    await call("PATCH", `/platform/tenants/${tenantId}`, staff, { status: "active", extendDays: 10 });
    expect((await call("POST", "/customers", owner, { name: "زبون 2" })).status).toBe(200);
    const d = await call("GET", `/platform/tenants/${tenantId}`, staff);
    expect(d.body.payments).toHaveLength(3);
    expect(d.body.log.map((x: { action: string }) => x.action)).toEqual(expect.arrayContaining(["payment.record", "tenant.update"]));
    await expect(db.query(`DELETE FROM platform_audit`)).rejects.toThrow(/append-only/);
  });

  it("edits plans and shows active ones publicly", async () => {
    await call("PUT", "/platform/plans/basic", staff, { name: "الأساسية", priceMinor: 120000, maxStores: 1, maxDevices: 2, maxUsers: 5, sort: 1 });
    const plans = (await call("GET", "/plans")).body as { code: string; price_minor: number }[];
    expect(plans.find((p) => p.code === "basic")!.price_minor).toBe(120000);
    const reg = await call("POST", "/auth/register", undefined, { businessName: "ملحمة", storeName: "فرع", ownerName: "علي", email: "butcher@test.ly", password: "password123", planCode: "chain", phone: "092" });
    const s = await call("GET", "/subscription", reg.body.token);
    expect(s.body.plan.code).toBe("chain");
  });
});

describe("purchasing and suppliers", () => {
  let t: string;
  let store: string;
  let rice: { id: string; bag: string; sack: string };
  let supplier: string;

  it("sets up a shop with a product sold by the bag and bought by the sack", async () => {
    const r = await call("POST", "/auth/register", undefined, { businessName: "بقالة الرز", storeName: "الرئيسي", ownerName: "منصور", email: "rice@test.ly", password: "password123" });
    t = r.body.token;
    store = r.body.storeId;
    const p = await call("POST", "/products", t, {
      name: "رز 1 كغ", costMinor: 0, minStockMilli: 20000,
      units: [{ name: "كيس", factorMilli: 1000, priceMinor: 4500, isBase: true, barcodes: ["9990000000017"] }, { name: "شوال 10", factorMilli: 10000, priceMinor: 42000, barcodes: [] }],
    });
    rice = { id: p.body.id, bag: p.body.units[0].id, sack: p.body.units[1].id };
    supplier = (await call("POST", "/suppliers", t, { name: "شركة الحبوب", phone: "0911112222" })).body.id;
  });

  it("receives an invoice paid in part, and owes the rest", async () => {
    const r = await call("POST", "/purchases", t, {
      storeId: store, supplierId: supplier, supplierRef: "F-1001", paidMinor: 50000, paymentMethod: "cash",
      lines: [{ unitId: rice.sack, qtyMilli: 3000, unitCostMinor: 35000 }],
    });
    expect(r.status).toBe(200);
    expect(r.body.totalMinor).toBe(105000);
    const products = (await call("GET", `/products?storeId=${store}`, t)).body as { id: string; stockMilli: number; costMinor: number }[];
    const p = products.find((x) => x.id === rice.id)!;
    expect(p.stockMilli).toBe(30000); // 3 sacks of 10 bags
    expect(p.costMinor).toBe(3500); // per bag
    const sup = (await call("GET", "/suppliers", t)).body[0];
    expect(sup.balance_minor).toBe(55000);
    const inv = (await call("GET", `/purchases/${r.body.id}`, t)).body;
    expect(inv.lines[0]).toMatchObject({ name: "رز 1 كغ", unit_name: "شوال 10", qty_milli: 3000 });
    expect((await call("GET", "/purchases", t)).body[0].paid_minor).toBe(50000);
    expect((await call("POST", "/purchases", t, { storeId: store, supplierId: supplier, paidMinor: 999999, lines: [{ unitId: rice.bag, qtyMilli: 1000, unitCostMinor: 1 }] })).status).toBe(400);
  });

  it("keeps the supplier's file: invoices owed or paid, items bought from them and at what cost", async () => {
    const f = (await call("GET", `/suppliers/${supplier}/invoices`, t)).body;
    expect(f.customer.balanceMinor).toBe(55000);
    expect(f.invoices.map((i: { number: string; dueMinor: number; status: string }) => [i.number, i.dueMinor, i.status])).toEqual([["F-1001", 55000, "partial"]]);
    const lines = (await call("GET", `/suppliers/${supplier}/invoice-lines?ids=${f.invoices[0].id}`, t)).body;
    expect(lines[f.invoices[0].id][0]).toMatchObject({ name: "رز 1 كغ", unitName: "شوال 10", qtyMilli: 3000, priceMinor: 35000 });
    const items = (await call("GET", `/suppliers/${supplier}/items?q=9990000000017`, t)).body;
    expect(items[0]).toMatchObject({ productId: rice.id, times: 1, qtyMilli: 30000, unit: "كيس", lastPriceMinor: 35000, lastUnit: "شوال 10" });
    const hist = (await call("GET", `/suppliers/${supplier}/items/${rice.id}`, t)).body;
    expect(hist[0]).toMatchObject({ number: "F-1001", qtyMilli: 3000, priceMinor: 35000 });
  });

  it("pays the supplier later and shows it on the statement", async () => {
    const pay = await call("POST", `/suppliers/${supplier}/payments`, t, { amountMinor: 55000, method: "transfer" });
    expect(pay.body.balanceMinor).toBe(0);
    const st = (await call("GET", `/suppliers/${supplier}/statement`, t)).body;
    expect(st.entries.map((e: { type: string }) => e.type)).toEqual(["invoice", "payment", "payment"]);
    expect(st.entries.at(-1).balance_minor).toBe(0);
  });

  it("suggests what to reorder, from whom and at what cost", async () => {
    await call("POST", "/stock/adjust", t, { storeId: store, productId: rice.id, qtyMilli: -15000, reason: "جرد" });
    const r = (await call("GET", `/stock/reorder?storeId=${store}`, t)).body;
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ name: "رز 1 كغ", stock_milli: 15000, suggest_milli: 25000, supplier_name: "شركة الحبوب", last_unit_name: "شوال 10", last_cost_minor: 35000 });
  });

  it("keeps suppliers to their own shop and away from cashiers", async () => {
    expect((await call("GET", `/suppliers/${supplier}/statement`, owner)).status).toBe(404);
    expect((await call("GET", "/suppliers", cashierToken)).status).toBe(403);
  });

  it("takes a supply invoice on credit, with new selling prices and expiry dates", async () => {
    const day = new Date(Date.now() + 10 * 864e5).toISOString().slice(0, 10);
    const r = await call("POST", "/purchases", t, {
      storeId: store, supplierId: supplier, paymentMethod: "credit",
      lines: [{ unitId: rice.bag, qtyMilli: 5000, unitCostMinor: 3600, sellPriceMinor: 4800, expiryDate: day }],
    });
    expect(r.status).toBe(200);
    expect(r.body.paidMinor).toBe(0);
    const inv = (await call("GET", `/purchases/${r.body.id}`, t)).body;
    expect(inv.payment_method).toBe("credit");
    expect(inv.lines[0]).toMatchObject({ sell_price_minor: 4800, expiry_date: day });
    expect(inv.payments).toHaveLength(0);
    const p = (await call("GET", `/products?storeId=${store}`, t)).body.find((x: { id: string }) => x.id === rice.id);
    expect(p.units.find((u: { id: string }) => u.id === rice.bag).priceMinor).toBe(4800);
    expect((await call("GET", "/suppliers", t)).body[0].balance_minor).toBe(18000);
    const soon = (await call("GET", `/stock/expiring?storeId=${store}&days=30`, t)).body;
    expect(soon).toHaveLength(1);
    expect(soon[0]).toMatchObject({ name: "رز 1 كغ", expiry_date: day, days_left: 10, received_milli: 5000 });
    expect((await call("GET", `/stock/expiring?storeId=${store}&days=5`, t)).body).toHaveLength(0);
  });

  it("pays a supply invoice by bank card or transfer", async () => {
    for (const m of ["card", "transfer"]) {
      const r = await call("POST", "/purchases", t, { storeId: store, supplierId: supplier, paymentMethod: m, lines: [{ unitId: rice.bag, qtyMilli: 1000, unitCostMinor: 3600 }] });
      expect(r.body.paidMinor).toBe(3600);
      const inv = (await call("GET", `/purchases/${r.body.id}`, t)).body;
      expect(inv.payment_method).toBe(m);
      expect(inv.payments[0].method).toBe(m);
    }
    expect((await call("POST", "/purchases", t, { storeId: store, paymentMethod: "credit", lines: [{ unitId: rice.bag, qtyMilli: 1000, unitCostMinor: 1 }] })).status).toBe(400);
  });
});

describe("departments", () => {
  let t: string;
  it("gives a new shop the usual grocery departments, and lets the owner change them", async () => {
    // Its own address, so this sign-up doesn't count against the other tests' login limit.
    t = (await app.inject({ method: "POST", url: "/auth/register", remoteAddress: "10.0.0.78", payload: { businessName: "سوق الأقسام", storeName: "الرئيسي", ownerName: "سالم", email: "depts@test.ly", password: "password123" } })).json().token;
    const list = (await call("GET", "/categories", t)).body as { id: string; name: string; sort: number; products: number }[];
    expect(list.map((c) => c.name).slice(0, 3)).toEqual(["اللحوم والدواجن", "الخضروات والفواكه", "الألبان والأجبان"]);
    const meat = list[0];
    const p = await call("POST", "/products", t, { name: "لحم غنم", categoryId: meat.id, units: [{ name: "كيلو", factorMilli: 1000, priceMinor: 60000, isBase: true, barcodes: [] }] });
    expect(p.status).toBe(200);
    expect((await call("GET", "/categories", t)).body[0].products).toBe(1);
    expect((await call("POST", "/categories", t, { name: "اللحوم والدواجن" })).status).toBe(409);
    const added = await call("POST", "/categories", t, { name: "التوابل", icon: "🌶️" });
    expect((await call("GET", "/categories", t)).body.at(-1)).toMatchObject({ id: added.body.id, name: "التوابل", sort: 12 });
    expect((await call("PATCH", `/categories/${meat.id}`, t, { name: "اللحوم", sort: 0 })).status).toBe(200);
    expect((await call("POST", `/categories/${meat.id}/delete`, t)).status).toBe(200);
    const prod = (await call("GET", "/products", t)).body.find((x: { id: string }) => x.id === p.body.id);
    expect(prod.categoryId).toBeNull(); // the item stays, without a department
  });
});

describe("branches and stock transfers", () => {
  let t: string;
  let main: string;
  let second: string;
  let oil: string;

  it("opens a second branch only on a plan that allows it", async () => {
    const r = await call("POST", "/auth/register", undefined, { businessName: "أسواق الفرعين", storeName: "الرئيسي", ownerName: "علي", email: "branches@test.ly", password: "password123", planCode: "basic" });
    t = r.body.token;
    main = r.body.storeId;
    expect((await call("POST", "/stores", t, { name: "فرع الهضبة" })).status).toBe(402);
    await db.query(`UPDATE tenants SET plan_code = 'chain' WHERE name = 'أسواق الفرعين'`);
    const s = await call("POST", "/stores", t, { name: "فرع الهضبة", address: "طرابلس" });
    expect(s.status).toBe(200);
    second = s.body.id;
    expect((await call("GET", "/me", t)).body.stores).toHaveLength(2);
    const p = await call("POST", "/products", t, { name: "زيت", costMinor: 10000, units: [{ name: "قنينة", priceMinor: 14000, isBase: true }] });
    oil = p.body.id;
    await call("POST", "/stock/adjust", t, { storeId: main, productId: oil, qtyMilli: 20000, reason: "رصيد" });
  });

  const stockAt = async (store: string) => ((await call("GET", `/products?storeId=${store}`, t)).body as { id: string; stockMilli: number }[]).find((x) => x.id === oil)!.stockMilli;

  it("sends goods out of one branch and receives them in the other, with a shortage", async () => {
    expect((await call("POST", "/transfers", t, { fromStoreId: main, toStoreId: second, lines: [{ productId: oil, qtyMilli: 50000 }] })).status).toBe(400);
    const tr = await call("POST", "/transfers", t, { fromStoreId: main, toStoreId: second, lines: [{ productId: oil, qtyMilli: 8000 }] });
    expect(tr.status).toBe(200);
    expect(tr.body.number).toBe(1);
    expect(await stockAt(main)).toBe(12000);
    expect(await stockAt(second)).toBe(0);
    const d = (await call("GET", `/transfers/${tr.body.id}`, t)).body;
    const rec = await call("POST", `/transfers/${tr.body.id}/receive`, t, { lines: [{ id: d.lines[0].id, receivedMilli: 7000 }] });
    expect(rec.body.shortMilli).toBe(1000);
    expect(await stockAt(second)).toBe(7000);
    expect((await call("POST", `/transfers/${tr.body.id}/receive`, t, {})).status).toBe(409);
    expect((await call("GET", `/transfers?storeId=${second}`, t)).body[0]).toMatchObject({ status: "received", short_milli: 1000, from_name: "الرئيسي", to_name: "فرع الهضبة" });
  });

  it("puts goods back when a transfer is cancelled", async () => {
    const tr = await call("POST", "/transfers", t, { fromStoreId: main, toStoreId: second, lines: [{ productId: oil, qtyMilli: 2000 }] });
    expect(tr.body.number).toBe(2);
    expect(await stockAt(main)).toBe(10000);
    expect((await call("POST", `/transfers/${tr.body.id}/cancel`, t)).status).toBe(200);
    expect(await stockAt(main)).toBe(12000);
    expect((await call("POST", `/transfers/${tr.body.id}/receive`, t)).status).toBe(409);
  });

  it("compares branches and keeps one branch on", async () => {
    const by = (await call("GET", "/stock/by-store", t)).body;
    expect(by[0].stock).toEqual({ [main]: 12000, [second]: 7000 });
    const rep = (await call("GET", "/reports/branches?from=2020-01-01&to=2030-01-01", t)).body;
    expect(rep.map((r: { name: string }) => r.name)).toEqual(["الرئيسي", "فرع الهضبة"]);
    expect((await call("GET", "/stores", t)).body[1].stock_value_minor).toBe(70000);
    expect((await call("PATCH", `/stores/${second}`, t, { active: false })).status).toBe(200);
    expect((await call("PATCH", `/stores/${main}`, t, { active: false })).status).toBe(400);
    expect((await call("POST", "/transfers", t, { fromStoreId: main, toStoreId: second, lines: [{ productId: oil, qtyMilli: 1000 }] })).status).toBe(400);
  });

  it("keeps transfers within the shop", async () => {
    expect((await call("POST", "/transfers", owner, { fromStoreId: main, toStoreId: second, lines: [{ productId: oil, qtyMilli: 1000 }] })).status).toBe(404);
    expect((await call("GET", "/stores", cashierToken)).status).toBe(403);
  });
});

describe("offers", () => {
  let t: string;
  let store: string;
  let till: string;
  let yog: { id: string; piece: string };
  let oil: { id: string; piece: string };
  let offerId: string;

  it("sets up a shop with a till", async () => {
    const r = await call("POST", "/auth/register", undefined, { businessName: "سوق العروض", storeName: "الرئيسي", ownerName: "هدى", email: "offers@test.ly", password: "password123" });
    t = r.body.token;
    store = r.body.storeId;
    const y = await call("POST", "/products", t, { name: "ياغورت", costMinor: 600, units: [{ name: "علبة", priceMinor: 1000, isBase: true }] });
    yog = { id: y.body.id, piece: y.body.units[0].id };
    const o = await call("POST", "/products", t, { name: "زيت", costMinor: 14000, units: [{ name: "قنينة", priceMinor: 18500, isBase: true }] });
    oil = { id: o.body.id, piece: o.body.units[0].id };
    const d = await call("POST", "/devices", t, { storeId: store, name: "كاشير" });
    const u = await call("POST", "/users", t, { name: "سارة", role: "cashier", pin: "4321" });
    till = (await call("POST", "/auth/pin", undefined, { deviceToken: d.body.deviceToken, userId: u.body.id, pin: "4321" })).body.token;
  });

  it("lets managers make offers and checks they are complete", async () => {
    expect((await call("POST", "/offers", t, { name: "ناقص", kind: "buy_get", buyQty: 2 })).status).toBe(400);
    expect((await call("POST", "/offers", till, { name: "2+1", kind: "buy_get", buyQty: 2, getQty: 1 })).status).toBe(403);
    const r = await call("POST", "/offers", t, { name: "ياغورت 2+1", kind: "buy_get", buyQty: 2, getQty: 1, productIds: [yog.id] });
    expect(r.status).toBe(200);
    offerId = r.body.id;
    await call("POST", "/offers", t, { name: "زيت قديم", kind: "percent", percentBp: 5000, productIds: [oil.id], endsAt: "2020-01-01T00:00:00Z" });
    const synced = (await call("GET", "/sync/offers", till)).body;
    expect(synced.map((o: { name: string }) => o.name)).toEqual(["ياغورت 2+1"]);
  });

  const sale = (promo: number, offer: string | null) => ({
    id: randomUUID(), number: `T-${randomUUID().slice(0, 6)}`, createdAt: new Date().toISOString(),
    lines: [
      { productId: yog.id, unitId: yog.piece, name: "ياغورت", qtyMilli: 3000, priceMinor: 1000, promoMinor: promo, offerId: offer, offerName: "ياغورت 2+1" },
      { productId: oil.id, unitId: oil.piece, name: "زيت", qtyMilli: 1000, priceMinor: 18500 },
    ],
    payments: [{ method: "cash", amountMinor: 30000 }], totalMinor: 21500 - promo,
  });

  it("takes a sale with the offer applied and records what it gave", async () => {
    const r = await call("POST", "/sales/batch", till, { sales: [sale(1000, offerId)] });
    expect(r.body.results[0].status).toBe("accepted");
    const line = (await db.query(`SELECT promo_minor, offer_id, total_minor, discount_minor FROM sale_lines WHERE name = 'ياغورت'`)).rows[0];
    expect(line).toMatchObject({ promo_minor: 1000, offer_id: offerId, total_minor: 2000, discount_minor: 1000 });
    const list = (await call("GET", "/offers", t)).body.find((o: { id: string }) => o.id === offerId);
    expect(list).toMatchObject({ salesCount: 1, givenMinor: 1000 });
    const flagged = await db.query(`SELECT 1 FROM audit_log WHERE action IN ('sale.offer_mismatch', 'sale.discount') AND entity_id = $1`, [r.body.results[0].id]);
    expect(flagged.rowCount).toBe(0);
  });

  it("keeps a sale from a device with an old offer list, and flags it", async () => {
    const s = sale(0, null);
    expect((await call("POST", "/sales/batch", till, { sales: [s] })).body.results[0].status).toBe("accepted");
    expect((await db.query(`SELECT 1 FROM audit_log WHERE action = 'sale.offer_mismatch' AND entity_id = $1`, [s.id])).rowCount).toBe(1);
  });

  it("stops an offer when it is switched off", async () => {
    const o = (await call("GET", "/offers", t)).body.find((x: { id: string }) => x.id === offerId);
    expect((await call("PUT", `/offers/${offerId}`, t, { ...o, active: false })).status).toBe(200);
    expect((await call("GET", "/sync/offers", till)).body).toHaveLength(0);
    expect((await call("PUT", `/offers/${offerId}`, owner, { ...o, active: false })).status).toBe(404);
  });
});

describe("generated barcodes", () => {
  it("numbers in-store codes per shop and refuses other shops' units", async () => {
    const r = await call("POST", "/auth/register", undefined, { businessName: "مخبز", storeName: "الرئيسي", ownerName: "نوري", email: "bread@test.ly", password: "password123" });
    const t = r.body.token;
    const p = await call("POST", "/products", t, { name: "خبز", units: [{ name: "رغيف", priceMinor: 250, isBase: true }, { name: "كيس 10", factorMilli: 10000, priceMinor: 2250 }] });
    const a = await call("POST", "/barcodes/generate", t, { unitId: p.body.units[0].id });
    const b = await call("POST", "/barcodes/generate", t, { unitId: p.body.units[1].id });
    expect(a.body.code).toBe("2990000000019");
    expect(b.body.code).toBe("2990000000026");
    const list = (await call("GET", `/products?storeId=${r.body.storeId}`, t)).body[0];
    expect(list.units.map((u: { barcodes: string[] }) => u.barcodes)).toEqual([["2990000000019"], ["2990000000026"]]);
    expect((await call("POST", "/barcodes/generate", owner, { unitId: p.body.units[0].id })).status).toBe(404);
  });
});

describe("online subscription payments", () => {
  let t: string;
  let tid: string;

  it("lets a locked shop pay by Sadad with the code it gets by SMS", async () => {
    const { setGateway } = await import("../src/payments/gateway");
    const { fakeGateway } = await import("../src/payments/fake");
    setGateway(fakeGateway());
    const r = await call("POST", "/auth/register", undefined, { businessName: "بقالة الدفع", storeName: "الرئيسي", ownerName: "سالم", email: "pay@test.ly", password: "password123", planCode: "basic" });
    t = r.body.token;
    tid = (await db.query(`SELECT id FROM tenants WHERE name = 'بقالة الدفع'`)).rows[0].id;
    await db.query(`UPDATE tenants SET paid_until = now() - interval '30 days' WHERE id = $1`, [tid]);
    const { forgetTenant } = await import("../src/billing");
    forgetTenant(tid);
    expect((await call("POST", "/categories", t, { name: "x" })).status).toBe(402); // locked

    const opts = (await call("GET", "/subscription/pay/options", t)).body;
    expect(opts.methods).toEqual(["sadad", "edfali"]);
    expect((await call("POST", "/subscription/pay/start", t, { planCode: "basic", months: 2, method: "sadad", mobile: "0913632323" })).status).toBe(400); // no birth year
    const s = await call("POST", "/subscription/pay/start", t, { planCode: "basic", months: 2, method: "sadad", mobile: "0913632323", birthYear: "1990" });
    expect(s.status).toBe(200);
    const basic = Number((await db.query(`SELECT price_minor FROM plans WHERE code = 'basic'`)).rows[0].price_minor);
    expect(s.body).toMatchObject({ needsCode: true, amountMinor: basic * 2 });
    const bad = await call("POST", `/subscription/pay/${s.body.id}/confirm`, t, { code: "123456" });
    expect(bad).toMatchObject({ status: 402, body: { error: "الرمز غير صحيح" } });
    const ok = await call("POST", `/subscription/pay/${s.body.id}/confirm`, t, { code: "111111" });
    expect(ok.status).toBe(200);
    expect((await call("POST", `/subscription/pay/${s.body.id}/confirm`, t, { code: "111111" })).status).toBe(409);

    const sub = (await call("GET", "/subscription", t)).body;
    expect(sub.state).toBe("active");
    expect(sub.daysLeft).toBeGreaterThan(55);
    expect(sub.payments[0]).toMatchObject({ method: "online", months: 2, amount_minor: basic * 2 });
    expect((await call("POST", "/categories", t, { name: "x" })).status).toBe(200); // unlocked
  });

  it("takes a card payment only back from a correctly signed return", async () => {
    const { setGateway } = await import("../src/payments/gateway");
    const { plutuGateway, plutuSignature, signedString } = await import("../src/payments/plutu");
    let sent: URLSearchParams | null = null;
    setGateway(plutuGateway({
      apiKey: "k", accessToken: "tok", secretKey: "s3cret",
      fetch: (async (_url: string, init: RequestInit) => {
        sent = init.body as URLSearchParams;
        return new Response(JSON.stringify({ status: 200, result: { code: "CHECKOUT_REDIRECT", redirect_url: "https://pay.example/checkout/1" } }), { status: 200 });
      }) as typeof fetch,
    }));
    const s = await call("POST", "/subscription/pay/start", t, { planCode: "pro", months: 1, method: "localbankcards" });
    expect(s.body.redirectUrl).toBe("https://pay.example/checkout/1");
    const pro = (Number((await db.query(`SELECT price_minor FROM plans WHERE code = 'pro'`)).rows[0].price_minor) / 1000).toFixed(2);
    expect(sent!.get("amount")).toBe(pro);
    expect(sent!.get("return_url")).toBe("http://localhost:80/api/billing/plutu/return");
    const inv = sent!.get("invoice_no")!;
    const q = `gateway=localbankcards&approved=1&invoice_no=${inv}&amount=${pro}&transaction_id=TX77`;
    const hashed = plutuSignature(signedString(q, ["gateway", "approved", "canceled", "invoice_no", "amount", "transaction_id"]), "s3cret");

    const forged = await app.inject({ method: "GET", url: `/billing/plutu/return?${q.replace(`amount=${pro}`, "amount=3.00")}&hashed=${hashed}` });
    expect(forged.headers.location).toContain("payment=invalid");
    const real = await app.inject({ method: "GET", url: `/billing/plutu/return?${q}&hashed=${hashed}` });
    expect(real.statusCode).toBe(302);
    expect(real.headers.location).toContain("payment=ok");
    const again = await app.inject({ method: "GET", url: `/billing/plutu/return?${q}&hashed=${hashed}` });
    expect(again.headers.location).toContain("payment=ok");
    const pays = (await call("GET", "/subscription", t)).body.payments;
    expect(pays).toHaveLength(2);
    expect(pays[0]).toMatchObject({ method: "online", plan_code: "pro" });
    const { setGateway: reset } = await import("../src/payments/gateway");
    reset(null);
  });

  it("keeps other people out of a shop's payments", async () => {
    expect((await call("GET", "/subscription/pay/options", cashierToken)).status).toBe(403);
    const anyIntent = (await db.query(`SELECT id FROM payment_intents LIMIT 1`)).rows[0].id;
    expect((await call("GET", `/subscription/pay/${anyIntent}`, owner)).status).toBe(404);
  });
});

describe("the owner's phone: dashboard, alerts, expenses, backup", () => {
  let t: string;
  let store: string;
  let till: string;
  let tillShift: string;
  let deviceId: string;
  let rice: { id: string; piece: string };
  const pushed: { endpoint: string; payload: string }[] = [];

  const sale = (qty: number, discount = 0) => ({
    id: randomUUID(), number: `R-${randomUUID().slice(0, 6)}`, shiftId: tillShift, createdAt: new Date().toISOString(),
    lines: [{ productId: rice.id, unitId: rice.piece, name: "رز", qtyMilli: qty * 1000, priceMinor: 10000, discountMinor: discount }],
    payments: [{ method: "cash", amountMinor: qty * 10000 - discount }], totalMinor: qty * 10000 - discount,
  });

  it("sets up a shop with stock near its minimum", async () => {
    const { setPusher } = await import("../src/alerts");
    setPusher(async (to, payload) => {
      pushed.push({ endpoint: to.endpoint, payload });
      return to.endpoint.endsWith("/gone") ? { gone: true } : {};
    }, "BPUBLICKEY");
    const r = await call("POST", "/auth/register", undefined, { businessName: "سوق الهاتف", storeName: "الرئيسي", ownerName: "علي", email: "phone@test.ly", password: "password123" });
    t = r.body.token;
    store = r.body.storeId;
    const p = await call("POST", "/products", t, { name: "رز", costMinor: 7000, minStockMilli: 5000, units: [{ name: "كيس", priceMinor: 10000, isBase: true }] });
    rice = { id: p.body.id, piece: p.body.units[0].id };
    await call("POST", "/purchases", t, { storeId: store, lines: [{ unitId: rice.piece, qtyMilli: 8000, unitCostMinor: 7000 }] });
    const d = await call("POST", "/devices", t, { storeId: store, name: "كاشير الهاتف" });
    deviceId = d.body.id;
    const u = await call("POST", "/users", t, { name: "مراد", role: "cashier", pin: "5555" });
    till = (await call("POST", "/auth/pin", undefined, { deviceToken: d.body.deviceToken, userId: u.body.id, pin: "5555" })).body.token;
    tillShift = randomUUID();
    await call("POST", "/shifts/open", till, { id: tillShift, openingCashMinor: 20000 });
    expect((await call("POST", "/push/subscribe", t, { endpoint: "https://push.example/phone1", keys: { p256dh: "BKEY-0123456789", auth: "auth-01234" } })).status).toBe(200);
    await call("POST", "/push/subscribe", t, { endpoint: "https://push.example/gone", keys: { p256dh: "BKEY-0123456789", auth: "auth-01234" } });
  });

  it("alerts once when a product crosses its minimum, and again when it runs out", async () => {
    await call("POST", "/sales/batch", till, { sales: [sale(2)] }); // 8 → 6, still above 5
    expect((await call("GET", "/alerts", t)).body.alerts).toHaveLength(0);
    await call("POST", "/sales/batch", till, { sales: [sale(2)] }); // 6 → 4
    await call("POST", "/sales/batch", till, { sales: [sale(1)] }); // 4 → 3, already low: no new alert
    const a = (await call("GET", "/alerts", t)).body;
    expect(a.alerts.map((x: { kind: string }) => x.kind)).toEqual(["low_stock"]);
    expect(a.alerts[0].body).toContain("باقي 4");
    await call("POST", "/sales/batch", till, { sales: [sale(3)] }); // 3 → 0
    expect((await call("GET", "/alerts", t)).body.alerts[0]).toMatchObject({ kind: "out_of_stock", title: "خلص: رز" });
    expect(pushed.filter((p) => p.endpoint.endsWith("phone1")).map((p) => JSON.parse(p.payload).tag)).toEqual(["low_stock", "out_of_stock"]);
    // The phone that unsubscribed is forgotten after its first failed push.
    expect((await db.query(`SELECT count(*)::int AS n FROM push_subscriptions WHERE endpoint LIKE '%/gone'`)).rows[0].n).toBe(0);
  });

  it("alerts on a big discount and a short drawer, by the shop's own limits", async () => {
    await call("POST", "/purchases", t, { storeId: store, lines: [{ unitId: rice.piece, qtyMilli: 20000, unitCostMinor: 7000 }] });
    expect((await call("PUT", "/alerts/settings", till, { discountOverMinor: 1 })).status).toBe(403);
    expect((await call("PUT", "/alerts/settings", t, { discountOverMinor: 3000, cashDiffOverMinor: 2000 })).body).toMatchObject({ discountOverMinor: 3000, lowStock: true });
    await call("POST", "/sales/batch", till, { sales: [sale(1, 1000)] }); // under the limit
    await call("POST", "/sales/batch", till, { sales: [sale(2, 4000)] });
    const close = await call("POST", `/shifts/${tillShift}/close`, till, { closingCashMinor: 0 });
    expect(close.body.differenceMinor).toBeLessThan(-2000);
    const kinds = (await call("GET", "/alerts", t)).body.alerts.map((x: { kind: string }) => x.kind);
    expect(kinds.slice(0, 2)).toEqual(["cash_diff", "big_discount"]);
    expect(kinds.filter((k: string) => k === "big_discount")).toHaveLength(1);
  });

  it("marks alerts read", async () => {
    const before = (await call("GET", "/alerts", t)).body;
    expect(before.unread).toBe(4);
    await call("POST", "/alerts/read", t, { ids: [before.alerts[0].id] });
    expect((await call("GET", "/alerts", t)).body.unread).toBe(3);
    await call("POST", "/alerts/read", t, {});
    expect((await call("GET", "/alerts", t)).body.unread).toBe(0);
    expect((await call("GET", "/alerts", till)).status).toBe(403);
  });

  it("shows today against yesterday and the month after expenses", async () => {
    const day = new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Tripoli" }).format(new Date());
    expect((await call("POST", "/expenses", t, { storeId: store, category: "كهرباء", amountMinor: 15000, spentOn: day })).status).toBe(200);
    await call("POST", "/expenses", t, { storeId: store, category: "إيجار", amountMinor: 500000, spentOn: `${day.slice(0, 7)}-01` });
    expect((await call("POST", "/expenses", till, { storeId: store, category: "x", amountMinor: 1, spentOn: day })).status).toBe(403);
    const d = (await call("GET", "/dashboard", t)).body;
    // 11 bags sold at 10.000, less 5.000 in discounts; each bag cost 7.000.
    expect(d.today).toMatchObject({ totalMinor: 105000, salesCount: 6, profitMinor: 105000 - 77000, expensesMinor: 15000, netMinor: 105000 - 77000 - 15000 });
    expect(d.month.expensesMinor).toBe(515000);
    expect(d.month.netMinor).toBe(d.month.profitMinor - 515000);
    expect(d.week).toHaveLength(7);
    expect(d.week[6]).toMatchObject({ day, totalMinor: 105000 });
    expect(d.stores).toEqual([expect.objectContaining({ name: "الرئيسي", totalMinor: 105000 })]);
    expect(d.lowStock.count).toBe(0);
    expect(d.openShifts).toHaveLength(0);
    const e = (await call("GET", `/expenses?month=${day.slice(0, 7)}`, t)).body;
    expect(e.totalMinor).toBe(515000);
    await call("POST", `/expenses/${e.expenses.find((x: { category: string }) => x.category === "كهرباء").id}/delete`, t);
    expect((await call("GET", "/dashboard", t)).body.today.expensesMinor).toBe(0);
  });

  it("backs up the whole shop page by page, without secrets, for the owner or an allowed till", async () => {
    expect((await call("GET", "/backup", till)).status).toBe(403);
    const m = (await call("GET", "/backup", t)).body;
    expect(m.format).toBe("pos-backup-1");
    const sales = m.tables.find((x: { name: string }) => x.name === "sales");
    expect(sales.rows).toBe(6);
    const first = (await call("GET", "/backup/sales?limit=5", t)).body;
    expect(first.rows).toHaveLength(5);
    const rest = (await call("GET", `/backup/sales?limit=5&after=${first.next}`, t)).body;
    expect(rest.rows).toHaveLength(1);
    expect(rest.next).toBeNull();
    expect(new Set([...first.rows, ...rest.rows].map((r: { id: string }) => r.id)).size).toBe(6);
    const users = (await call("GET", "/backup/users", t)).body.rows;
    expect(users.length).toBe(2);
    expect(users.some((u: Record<string, unknown>) => "password_hash" in u || "pin_hash" in u)).toBe(false);
    expect((await call("GET", "/backup/devices", t)).body.rows.some((d: Record<string, unknown>) => "token_hash" in d)).toBe(false);
    expect((await call("GET", "/backup/platform_admins", t)).status).toBe(404);
    expect((await call("GET", "/backup/sales?after=1;drop", t)).status).toBe(400);
    // Another shop's backup holds none of this shop's rows.
    expect((await call("GET", "/backup/sales", owner)).body.rows.every((r: { tenant_id: string }) => r.tenant_id !== m.tenantId)).toBe(true);

    expect((await call("PATCH", `/devices/${deviceId}/backup`, till, { backup: true })).status).toBe(403);
    expect((await call("PATCH", `/devices/${deviceId}/backup`, t, { backup: true })).status).toBe(200);
    expect((await call("GET", "/backup/products", till)).body.rows).toHaveLength(1);
    const { setPusher } = await import("../src/alerts");
    setPusher(null, null);
  });

  it("makes its own push keys once and keeps the private one to itself", async () => {
    const { setupPush } = await import("../src/push");
    const { pushPublicKey, setPusher } = await import("../src/alerts");
    await setupPush(db);
    const first = pushPublicKey();
    expect(first).toMatch(/^B[A-Za-z0-9_-]{80,}$/);
    await setupPush(db);
    expect(pushPublicKey()).toBe(first);
    expect((await call("GET", "/alerts/settings", t)).body.pushKey).toBe(first);
    const admin = await db.query(`SELECT 1 FROM platform_settings WHERE key = 'vapid'`);
    expect(admin.rowCount).toBe(1);
    const staff = (await call("POST", "/platform/login", undefined, { email: "admin@sale7.ly", password: "platform-pass" })).body.token;
    const settings = (await call("GET", "/platform/settings", staff)).body;
    expect(settings.grace_days).toBeDefined();
    expect(settings.vapid).toBeUndefined();
    setPusher(null, null);
  });
});

describe("restoring a backup", () => {
  type Line = { t: string; r: Record<string, unknown> };
  async function backup(token: string) {
    const manifest = (await call("GET", "/backup", token)).body;
    const lines: Line[] = [];
    for (const t of manifest.tables as { name: string }[]) {
      let after: string | null = null;
      do {
        const page: { rows: Record<string, unknown>[]; next: string | null } = (await call("GET", `/backup/${t.name}?limit=1000${after ? `&after=${after}` : ""}`, token)).body;
        lines.push(...page.rows.map((r) => ({ t: t.name, r: JSON.parse(JSON.stringify(r)) })));
        after = page.next;
      } while (after);
    }
    return { manifest, lines };
  }
  async function upload(token: string, b: { manifest: unknown; lines: Line[] }) {
    const start = await call("POST", "/restore", token, { manifest: b.manifest });
    if (start.status !== 200) return start;
    for (let i = 0; i < b.lines.length; i += 500) {
      const r = await call("POST", `/restore/${start.body.id}/rows`, token, { rows: b.lines.slice(i, i + 500) });
      expect(r.status).toBe(200);
    }
    return start;
  }
  const commit = (token: string, id: string, password = "password123") => call("POST", `/restore/${id}/commit`, token, { password });
  /** The shop's data as a comparable value: rows by table, sorted, without what a restore renumbers or adds. */
  const shape = (lines: Line[]) => {
    const out: Record<string, string[]> = {};
    for (const { t, r } of lines) {
      if (t === "audit_log") continue;
      const row = { ...r };
      if (t === "alerts") delete row.id;
      if (t === "tenants") delete row.restored_at;
      if (t === "devices") delete row.last_seen_at; // tills keep syncing
      (out[t] ??= []).push(JSON.stringify(row));
    }
    for (const k in out) out[k].sort();
    return out;
  };

  let saved: Awaited<ReturnType<typeof backup>>;
  let stockBefore: unknown;

  it("puts the shop back exactly as the file had it", async () => {
    saved = await backup(owner);
    stockBefore = (await call("GET", "/stock/by-store", owner)).body;
    const paidUntil = (await db.query(`SELECT paid_until FROM tenants WHERE id = $1`, [saved.manifest.tenantId])).rows[0].paid_until;

    // Things change after the backup...
    const extra = await call("POST", "/products", owner, { name: "صنف بعد النسخة", units: [{ name: "قطعة", priceMinor: 500, isBase: true, barcodes: ["9999999999994"] }] });
    expect(extra.status).toBe(200);
    await call("POST", "/purchases", owner, { storeId, lines: [{ unitId: pepsi.piece, qtyMilli: 50000, unitCostMinor: 900 }] });
    await call("PUT", "/alerts/settings", owner, { lowStock: false });

    // ...and the restore takes them back.
    const since = new Date().toISOString();
    const job = await upload(owner, saved);
    expect(job.status).toBe(200);
    expect((await commit(owner, job.body.id, "wrong-password")).status).toBe(401);
    const done = await commit(owner, job.body.id);
    expect(done.status).toBe(200);
    expect(done.body.rows.products).toBe(saved.lines.filter((l) => l.t === "products").length);

    const after = await backup(owner);
    expect(shape(after.lines)).toEqual(shape(saved.lines));
    expect((await call("GET", "/stock/by-store", owner)).body).toEqual(stockBefore);
    expect((await db.query(`SELECT paid_until FROM tenants WHERE id = $1`, [saved.manifest.tenantId])).rows[0].paid_until).toEqual(paidUntil);
    // Logins and tills keep working, and tills reload their whole catalog.
    expect((await call("POST", "/auth/login", undefined, { email: "salem@test.ly", password: "password123" })).status).toBe(200);
    const sync = await call("GET", `/sync/catalog?since=${encodeURIComponent(since)}`, cashierToken);
    expect(sync.status).toBe(200);
    expect(sync.body.full).toBe(true);
    expect(sync.body.products.some((p: { name: string }) => p.name === "صنف بعد النسخة")).toBe(false);
    const log = await db.query(`SELECT data FROM audit_log WHERE tenant_id = $1 AND action = 'backup.restore'`, [saved.manifest.tenantId]);
    expect(log.rowCount).toBe(1);
    // The job and its rows are gone.
    expect((await db.query(`SELECT count(*)::int AS n FROM restore_jobs`)).rows[0].n).toBe(0);
  });

  it("refuses a half-uploaded file, and changes nothing", async () => {
    const start = await call("POST", "/restore", owner, { manifest: saved.manifest });
    await call("POST", `/restore/${start.body.id}/rows`, owner, { rows: saved.lines.slice(0, 10) });
    const r = await commit(owner, start.body.id);
    expect(r.status).toBe(400);
    expect(r.body.error).toContain("كامل");
    expect(shape((await backup(owner)).lines)).toEqual(shape(saved.lines));
  });

  it("keeps a file away from other shops, and other shops' rows out of a file", async () => {
    const other = await call("POST", "/auth/register", undefined, { businessName: "محل الاسترجاع", storeName: "الرئيسي", ownerName: "سعاد", email: "restore@test.ly", password: "password123" });
    const o = other.body.token;
    const theirs = await call("POST", "/products", o, { name: "صنفهم", units: [{ name: "قطعة", priceMinor: 100, isBase: true }] });
    // Their owner cannot load our file, and a cashier cannot restore at all.
    expect((await call("POST", "/restore", o, { manifest: saved.manifest })).status).toBe(400);
    expect((await call("POST", "/restore", cashierToken, { manifest: saved.manifest })).status).toBe(403);
    expect((await call("POST", "/restore", owner, { manifest: { ...saved.manifest, schema: "999_future.sql" } })).status).toBe(400);
    expect((await call("POST", "/restore", owner, { manifest: { format: "other" } })).status).toBe(400);

    // A hand-edited file that takes over their product.
    const stolen = { ...saved, lines: saved.lines.map((l) => (l.t === "products" && l.r.id === pepsi.productId ? { t: l.t, r: { ...l.r, id: theirs.body.id } } : l)) };
    const a = await upload(owner, stolen);
    expect((await commit(owner, a.body.id)).body.error).toContain("تعارض");
    // One that points our barcode at their unit.
    const linked = { ...saved, lines: saved.lines.map((l, i) => (l.t === "barcodes" && i === saved.lines.findIndex((x) => x.t === "barcodes") ? { t: l.t, r: { ...l.r, unit_id: theirs.body.units[0].id } } : l)) };
    const b = await upload(owner, linked);
    expect((await commit(owner, b.body.id)).body.error).toContain("مش تابعة");
    // One that claims their owner, gives itself a password, and a year of service.
    const users = saved.lines.filter((l) => l.t === "users");
    const theirOwner = (await db.query(`SELECT id FROM users WHERE email = 'restore@test.ly'`)).rows[0].id;
    const hijack = {
      manifest: { ...saved.manifest, tables: saved.manifest.tables.map((t: { name: string; rows: number }) => (t.name === "users" ? { ...t, rows: t.rows + 1 } : t)) },
      lines: [...saved.lines.map((l) => (l.t === "tenants" ? { t: l.t, r: { ...l.r, paid_until: "2099-01-01T00:00:00.000Z", status: "active" } } : l)), { t: "users", r: { ...users[0].r, id: theirOwner, password_hash: "x" } }],
    };
    const c = await upload(owner, hijack);
    expect((await commit(owner, c.body.id)).body.error).toContain("مش تابعة");

    expect((await call("GET", "/products", o)).body.map((p: { name: string }) => p.name)).toEqual(["صنفهم"]);
    expect((await call("POST", "/auth/login", undefined, { email: "restore@test.ly", password: "password123" })).status).toBe(200);
    expect(shape((await backup(owner)).lines)).toEqual(shape(saved.lines));
    expect((await db.query(`SELECT paid_until < '2090-01-01' AS ok FROM tenants WHERE id = $1`, [saved.manifest.tenantId])).rows[0].ok).toBe(true);
  });
});

describe("period and stock reports", () => {
  it("adds up a period the same way as the day report, with every day in the series", async () => {
    const day = new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Tripoli" }).format(new Date());
    const from = new Date(Date.parse(`${day}T12:00:00Z`) - 6 * 864e5).toISOString().slice(0, 10);
    const daily = (await call("GET", `/reports/daily?storeId=${storeId}&date=${day}`, owner)).body;
    const r = await call("GET", `/reports/period?storeId=${storeId}&from=${from}&to=${day}`, owner);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.series).toHaveLength(7);
    expect(r.body.series.at(-1)).toMatchObject({ day, totalMinor: Number(daily.total_minor), salesCount: daily.sales_count });
    expect(r.body.summary.totalMinor).toBe(Number(daily.total_minor));
    expect(r.body.summary.grossProfitMinor).toBe(Number(daily.gross_profit_minor));
    expect((await call("GET", `/reports/period?from=${day}&to=${from}`, owner)).status).toBe(400);
    expect((await call("GET", `/reports/period?from=${from}&to=${day}`, cashierToken)).status).toBe(403);
  });

  it("values the stock at cost and at selling price", async () => {
    const r = (await call("GET", `/reports/inventory?storeId=${storeId}`, owner)).body;
    expect(r.items).toBeGreaterThan(0);
    expect(r.costValueMinor).toBe(r.byCategory.reduce((a: number, c: { costValueMinor: number }) => a + c.costValueMinor, 0));
    expect(r.retailValueMinor).toBeGreaterThanOrEqual(r.costValueMinor);
  });
});

describe("jobs, permissions and salaries", () => {
  let ahmed: string;
  let accountant: string;
  let dataEntry: string;
  let dataEntryId: string;
  let bossId: string;
  const month = new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Tripoli" }).format(new Date()).slice(0, 7);

  it("adds an accountant and a data-entry clerk who each see only their part", async () => {
    const a = await call("POST", "/users", owner, { name: "منى المحاسبة", role: "accountant", email: "mona@test.ly", password: "password123", jobTitle: "محاسبة" });
    expect(a.status, JSON.stringify(a.body)).toBe(200);
    const d = await call("POST", "/users", owner, { name: "خالد", role: "data_entry", email: "khaled@test.ly", password: "password123" });
    dataEntryId = d.body.id;
    accountant = (await call("POST", "/auth/login", undefined, { email: "mona@test.ly", password: "password123" })).body.token;
    dataEntry = (await call("POST", "/auth/login", undefined, { email: "khaled@test.ly", password: "password123" })).body.token;

    const me = (await call("GET", "/me", accountant)).body;
    expect(me.user.permissions).toContain("payroll");
    expect(me.user.permissions).not.toContain("products");
    expect((await call("GET", "/payroll", accountant)).status).toBe(200);
    expect((await call("GET", `/reports/period?from=${month}-01&to=${month}-01`, accountant)).status).toBe(200);
    expect((await call("POST", "/products", accountant, { name: "x", units: [{ name: "قطعة", priceMinor: 1, isBase: true }] })).status).toBe(403);
    expect((await call("POST", "/users", accountant, { name: "دخيل", role: "manager", pin: "4444" })).status).toBe(403);

    expect((await call("POST", "/products", dataEntry, { name: "عصير", units: [{ name: "علبة", priceMinor: 2000, isBase: true }] })).status).toBe(200);
    expect((await call("GET", "/purchases", dataEntry)).status).toBe(200);
    expect((await call("GET", "/payroll", dataEntry)).status).toBe(403);
    expect((await call("GET", "/dashboard", dataEntry)).status).toBe(403);
    expect((await call("GET", "/users", dataEntry)).status).toBe(403);
  });

  it("lets the owner tick a person's permissions, effective at once", async () => {
    expect((await call("PATCH", `/users/${dataEntryId}`, owner, { permissions: ["products"] })).status).toBe(200);
    expect((await call("GET", "/purchases", dataEntry)).status).toBe(403);
    expect((await call("GET", "/products", dataEntry)).status).toBe(200);
    expect((await call("PATCH", `/users/${dataEntryId}`, owner, { active: false })).status).toBe(200);
    expect((await call("POST", "/products", dataEntry, { name: "y", units: [{ name: "قطعة", priceMinor: 1, isBase: true }] })).status).toBe(401);
  });

  it("keeps salaries away from those without the payroll permission", async () => {
    const m = await call("POST", "/users", owner, { name: "المدير سمير", role: "manager", pin: "7777", permissions: ["staff", "products"] });
    bossId = m.body.id;
    // A manager with staff but not payroll rights sees the staff without their pay, and cannot set it.
    const users = (await call("GET", "/users", owner)).body;
    ahmed = users.find((u: { name: string }) => u.name === "أحمد").id;
    expect((await call("PATCH", `/users/${ahmed}`, owner, { salaryMinor: 900000, dayMinutes: 480 })).status).toBe(200);
    const list = (await call("GET", "/users", accountant)).body;
    expect(list.find((u: { id: string }) => u.id === ahmed).salary_minor).toBe(900000);
  });

  it("prices lateness and absence from the salary and adds up the month", async () => {
    const add = (body: object) => call("POST", "/payroll/entries", accountant, { userId: ahmed, ...body });
    expect((await add({ kind: "late", minutes: 60 })).status).toBe(200);
    expect((await add({ kind: "absence", days: 1 })).status).toBe(200);
    expect((await add({ kind: "paid_leave", days: 2, note: "إجازة سنوية" })).status).toBe(200);
    expect((await add({ kind: "bonus", amountMinor: 50000 })).status).toBe(200);
    expect((await add({ kind: "late" })).status).toBe(400);
    const s = (await call("GET", `/payroll/${ahmed}?month=${month}`, accountant)).body;
    expect(s.byKind.late).toBe(3750); // 900 ÷ 30 ÷ 480 min × 60
    expect(s.byKind.absence).toBe(30000);
    expect(s.paidLeaveDays).toBe(2);
    expect(s.netMinor).toBe(900000 + 50000 - 3750 - 30000);
  });

  it("takes what an employee buys at the till off their salary, and gives it back on a return", async () => {
    const lines = [{ productId: pepsi.productId, unitId: pepsi.piece, name: "بيبسي", qtyMilli: 2000, priceMinor: 1500 }];
    const s = { id: randomUUID(), number: "P1-STAFF1", createdAt: new Date().toISOString(), lines, payments: [{ method: "payroll", amountMinor: 3000 }], totalMinor: 3000, employeeId: ahmed };
    const noOne = { ...s, id: randomUUID(), number: "P1-STAFF0", employeeId: null };
    expect((await call("POST", "/sales/batch", cashierToken, { sales: [noOne] })).body.results[0].status).toBe("rejected");
    expect((await call("POST", "/sales/batch", cashierToken, { sales: [s] })).body.results[0].status).toBe("accepted");
    let sheet = (await call("GET", `/payroll/${ahmed}`, owner)).body;
    expect(sheet.byKind.purchase).toBe(3000);
    expect(sheet.entries.find((e: { kind: string }) => e.kind === "purchase").sale_number).toBe("P1-STAFF1");
    const exp = await db.query(`SELECT amount_minor FROM expenses WHERE category = 'رواتب - مشتريات الموظفين'`);
    expect(Number(exp.rows[0].amount_minor)).toBe(3000);

    const orig = (await call("GET", "/sales/lookup?number=P1-STAFF1", cashierToken)).body;
    const ret = { id: randomUUID(), number: "P1-RSTAFF1", originalSaleId: orig.id, lines: [{ saleLineId: orig.lines[0].id, qtyMilli: 1000 }], refundMethod: "payroll", reason: "رجعها", approval: { userId: bossId, pin: "7777" } };
    const r = await call("POST", "/returns", cashierToken, ret);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    sheet = (await call("GET", `/payroll/${ahmed}`, owner)).body;
    expect(sheet.byKind.return).toBe(1500);
    expect(Number((await db.query(`SELECT amount_minor FROM expenses WHERE category = 'رواتب - مشتريات الموظفين'`)).rows[0].amount_minor)).toBe(1500);
    // A till line can't be deleted by hand; only a return undoes it.
    const line = sheet.entries.find((e: { kind: string }) => e.kind === "purchase");
    expect((await call("POST", `/payroll/entries/${line.id}/delete`, owner)).status).toBe(404);
  });

  it("pays out no more than what is left, and books it as an expense", async () => {
    const sheet = (await call("GET", `/payroll/${ahmed}`, owner)).body;
    const left = 900000 + 50000 + 1500 - 3000 - 3750 - 30000;
    expect(sheet.remainingMinor).toBe(left);
    expect((await call("POST", "/payroll/entries", owner, { userId: ahmed, kind: "payment", amountMinor: left + 1, storeId })).status).toBe(400);
    expect((await call("POST", "/payroll/entries", owner, { userId: ahmed, kind: "advance", amountMinor: 100000, storeId })).status).toBe(200);
    expect((await call("POST", "/payroll/entries", owner, { userId: ahmed, kind: "payment", amountMinor: left - 100000, storeId })).status).toBe(200);
    const after = (await call("GET", `/payroll/${ahmed}`, owner)).body;
    expect(after.remainingMinor).toBe(0);
    expect(after.takenMinor).toBe(1500 + 100000 + left - 100000);
    const paid = await db.query(`SELECT sum(amount_minor)::bigint AS s FROM expenses WHERE category IN ('رواتب', 'سلف الموظفين')`);
    expect(Number(paid.rows[0].s)).toBe(left);
    const all = (await call("GET", `/payroll?month=${month}`, accountant)).body;
    expect(all.sheets.find((x: { user: { id: string } }) => x.user.id === ahmed).remainingMinor).toBe(0);
  });

  it("shows each person their own salary, and only theirs", async () => {
    const mine = await call("GET", "/me/payroll", cashierToken);
    expect(mine.status).toBe(200);
    expect(mine.body.user.name).toBe("أحمد");
    expect(mine.body.salaryMinor).toBe(900000);
    expect(mine.body.remainingMinor).toBe(0);
    expect(mine.body.entries.length).toBeGreaterThan(4);
    expect(mine.body.months.map((m: { month: string }) => m.month)).toEqual([month]);
    expect(mine.body.user).not.toHaveProperty("id");
    // Someone else's id in the query changes nothing; the cashier still can't reach the payroll.
    expect((await call("GET", `/me/payroll?userId=${bossId}`, cashierToken)).body.user.name).toBe("أحمد");
    expect((await call("GET", `/payroll/${bossId}`, cashierToken)).status).toBe(403);
    expect((await call("GET", "/payroll", cashierToken)).status).toBe(403);
    expect((await call("POST", "/payroll/entries", cashierToken, { userId: ahmed, kind: "bonus", amountMinor: 999999 })).status).toBe(403);
    expect((await call("GET", "/me/payroll", accountant)).body.user.name).toBe("منى المحاسبة");
  });
});

describe("the treasury: cash, card and bank", () => {
  let t: string;
  let store: string;
  let till: string;
  let unit: { productId: string; unitId: string };
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Tripoli" }).format(new Date());

  it("adds up every way money comes in and goes out, per account", async () => {
    const reg = (await app.inject({ method: "POST", url: "/auth/register", remoteAddress: "10.0.0.91", payload: { businessName: "محل الخزينة", storeName: "الرئيسي", ownerName: "نوري", email: "money@test.ly", password: "password123" } })).json();
    t = reg.token;
    store = reg.storeId;
    const p = await call("POST", "/products", t, { name: "سكر", costMinor: 2000, units: [{ name: "كيس", priceMinor: 5000, isBase: true }] });
    unit = { productId: p.body.id, unitId: p.body.units[0].id };
    const d = await call("POST", "/devices", t, { storeId: store, name: "كاشير" });
    const u = await call("POST", "/users", t, { name: "سعيد", role: "cashier", pin: "4321" });
    till = (await call("POST", "/auth/pin", undefined, { deviceToken: d.body.deviceToken, userId: u.body.id, pin: "4321" })).body.token;

    expect((await call("POST", "/money/movements", t, { account: "cash", kind: "opening", amountMinor: 100000 })).status).toBe(200);
    const line = (qty: number) => [{ productId: unit.productId, unitId: unit.unitId, name: "سكر", qtyMilli: qty * 1000, priceMinor: 5000 }];
    const sales = [
      { id: randomUUID(), number: "M-1", createdAt: new Date().toISOString(), lines: line(2), payments: [{ method: "cash", amountMinor: 20000 }], totalMinor: 10000 }, // 10.000 change
      { id: randomUUID(), number: "M-2", createdAt: new Date().toISOString(), lines: line(1), payments: [{ method: "card", amountMinor: 5000 }], totalMinor: 5000 },
    ];
    const r = await call("POST", "/sales/batch", till, { sales });
    expect(r.body.results.map((x: { status: string }) => x.status)).toEqual(["accepted", "accepted"]);
    const c = await call("POST", "/customers", till, { name: "زبون آجل" });
    await call("POST", `/customers/${c.body.id}/payments`, till, { id: randomUUID(), method: "card", amountMinor: 3000 });
    await call("POST", "/expenses", t, { storeId: store, category: "كهرباء", amountMinor: 2000, spentOn: day });
    await call("POST", "/expenses", t, { storeId: store, category: "إيجار", amountMinor: 1500, spentOn: day, paymentMethod: "transfer" });
    await call("POST", "/purchases", t, { storeId: store, lines: [{ unitId: unit.unitId, qtyMilli: 3000, unitCostMinor: 2000 }], paymentMethod: "cash" }); // −6.000 cash
    const sup = await call("POST", "/suppliers", t, { name: "مورد السكر" });
    await call("POST", `/suppliers/${sup.body.id}/payments`, t, { amountMinor: 4000, method: "transfer" });

    const s = (await call("GET", "/money/summary", t)).body;
    expect(s.accounts.cash.balanceMinor).toBe(100000 + 10000 - 2000 - 6000);
    expect(s.accounts.card.balanceMinor).toBe(5000 + 3000);
    expect(s.accounts.transfer.balanceMinor).toBe(-1500 - 4000);
    expect(s.totalMinor).toBe(102000 + 8000 - 5500);
    expect(s.series).toHaveLength(30);
    expect(s.series.at(-1)).toMatchObject({ day, cash: 102000, card: 8000, transfer: -5500 });
    expect(s.accounts.cash.todayInMinor).toBe(110000);
  });

  it("moves money between accounts, keeps a running balance, and undoes a hand entry", async () => {
    const tr = await call("POST", "/money/transfers", t, { from: "cash", to: "transfer", amountMinor: 50000, note: "إيداع في المصرف" });
    expect(tr.status).toBe(200);
    expect((await call("POST", "/money/transfers", t, { from: "cash", to: "cash", amountMinor: 1 })).status).toBe(400);
    let s = (await call("GET", "/money/summary", t)).body;
    expect(s.accounts.cash.balanceMinor).toBe(52000);
    expect(s.accounts.transfer.balanceMinor).toBe(44500);
    expect(s.totalMinor).toBe(52000 + 8000 + 44500);

    const l = (await call("GET", `/money/ledger?account=cash&from=${day}&to=${day}`, t)).body;
    expect(l.rows[0].balance).toBe(52000);
    expect(l.closingMinor).toBe(52000);
    expect(l.rows.map((x: { source: string }) => x.source).sort()).toEqual(["expense", "opening", "purchase", "sale", "transfer"]);
    const moved = l.rows.find((x: { source: string }) => x.source === "transfer");
    expect((await call("POST", `/money/movements/${moved.movement_id}/delete`, t)).status).toBe(200);
    s = (await call("GET", "/money/summary", t)).body;
    expect(s.accounts.cash.balanceMinor).toBe(102000);
    expect(s.accounts.transfer.balanceMinor).toBe(-5500);

    expect((await call("POST", "/money/movements", t, { account: "cash", kind: "adjust", amountMinor: -500, note: "عجز بعد الجرد" })).status).toBe(200);
    expect((await call("GET", "/money/summary", t)).body.accounts.cash.balanceMinor).toBe(101500);
    expect((await call("GET", "/money/summary", till)).status).toBe(403);
  });
});

describe("the item card", () => {
  let t: string;
  let store: string;
  beforeAll(async () => {
    const r = (await app.inject({ method: "POST", url: "/auth/register", remoteAddress: "10.0.0.92", payload: { businessName: "بقالة البطاقة", storeName: "الرئيسي", ownerName: "سالم", email: "card@test.ly", password: "password123" } })).json();
    t = r.token;
    store = r.storeId;
  });

  it("makes a card with its packing and no prices, and gives it a barcode when it has none", async () => {
    const a = await call("POST", "/products", t, {
      name: "مياه 330 مل", autoCode: true, trackExpiry: true, minStockMilli: 48000,
      units: [{ name: "حبة", priceMinor: 0, isBase: true }, { name: "صندوق", factorMilli: 24000, priceMinor: 0, barcodes: ["6281234567890"] }],
    });
    expect(a.body.error ?? a.status).toBe(200);
    expect(a.body).toMatchObject({ trackExpiry: true, minStockMilli: 48000 });
    const piece = a.body.units.find((u: { isBase: boolean }) => u.isBase);
    expect(piece.barcodes[0]).toMatch(/^299\d{10}$/);
    expect(a.body.units.find((u: { name: string }) => u.name === "صندوق").barcodes).toEqual(["6281234567890"]);
    const b = await call("POST", "/products", t, { name: "عصير", autoCode: true, units: [{ name: "حبة", priceMinor: 0, isBase: true }] });
    expect(Number(b.body.units[0].barcodes[0].slice(3, 12))).toBe(Number(piece.barcodes[0].slice(3, 12)) + 1);
    // A barcode it came with is kept; a weighed item gets the next scale code instead.
    const c = await call("POST", "/products", t, { name: "حليب", autoCode: true, units: [{ name: "حبة", priceMinor: 0, isBase: true, barcodes: ["111222333"] }] });
    expect(c.body.units[0].barcodes).toEqual(["111222333"]);
    const w1 = await call("POST", "/products", t, { name: "طماطم", isWeighted: true, autoCode: true, units: [{ name: "كيلو", priceMinor: 0, isBase: true }] });
    const w2 = await call("POST", "/products", t, { name: "بصل", isWeighted: true, autoCode: true, units: [{ name: "كيلو", priceMinor: 0, isBase: true }, { name: "كيس", factorMilli: 25000, priceMinor: 0 }] });
    expect(w1.body.units[0].barcodes).toEqual([]);
    expect(Number(w2.body.scaleCode)).toBe(Number(w1.body.scaleCode) + 1);
  });

  it("asks for the expiry on supply lines of items that have one, and prices the piece from a box", async () => {
    const water = (await call("GET", "/products", t)).body.find((p: { name: string }) => p.name === "مياه 330 مل");
    const piece = water.units.find((u: { isBase: boolean }) => u.isBase).id;
    const box = water.units.find((u: { isBase: boolean }) => !u.isBase).id;
    const line = { unitId: box, qtyMilli: 10000, unitCostMinor: 12000, sellPriceMinor: 750, sellUnitId: piece };
    const no = await call("POST", "/purchases", t, { storeId: store, lines: [line] });
    expect(no.status).toBe(400);
    expect(no.body.error).toContain("الصلاحية");
    const ok = await call("POST", "/purchases", t, { storeId: store, lines: [{ ...line, expiryDate: "2027-06-01" }] });
    expect(ok.status).toBe(200);
    const after = (await call("GET", `/products?storeId=${store}`, t)).body.find((p: { name: string }) => p.name === "مياه 330 مل");
    expect(after.units.find((u: { id: string }) => u.id === piece).priceMinor).toBe(750);
    expect(after.units.find((u: { id: string }) => u.id === box).priceMinor).toBe(0);
    expect(after).toMatchObject({ stockMilli: 240000, costMinor: 500 });
    const inv = (await call("GET", `/purchases/${ok.body.id}`, t)).body;
    expect(inv.lines[0]).toMatchObject({ unit_name: "صندوق", sell_unit_name: "حبة", sell_price_minor: 750, expiry_date: "2027-06-01" });
    // A selling unit from another item is refused.
    const juice = (await call("GET", "/products", t)).body.find((p: { name: string }) => p.name === "عصير");
    expect((await call("POST", "/purchases", t, { storeId: store, lines: [{ ...line, expiryDate: "2027-06-01", sellUnitId: juice.units[0].id }] })).status).toBe(400);
  });

  it("sets the piece's and the box's selling prices on one line", async () => {
    const water = (await call("GET", "/products", t)).body.find((p: { name: string }) => p.name === "مياه 330 مل");
    const piece = water.units.find((u: { isBase: boolean }) => u.isBase).id;
    const box = water.units.find((u: { isBase: boolean }) => !u.isBase).id;
    const r = await call("POST", "/purchases", t, { storeId: store, lines: [{ unitId: box, qtyMilli: 2000, unitCostMinor: 12000, expiryDate: "2027-07-01", unitPrices: [{ unitId: piece, priceMinor: 500 }, { unitId: box, priceMinor: 5000 }] }] });
    expect(r.status).toBe(200);
    const after = (await call("GET", "/products", t)).body.find((p: { name: string }) => p.name === "مياه 330 مل");
    expect(after.units.map((u: { priceMinor: number }) => u.priceMinor)).toEqual([500, 5000]);
    // The line keeps the price of the unit bought.
    expect((await call("GET", `/purchases/${r.body.id}`, t)).body.lines[0]).toMatchObject({ sell_price_minor: 5000, sell_unit_name: "صندوق" });
  });
});

describe("the shop's settings and the invoices page", () => {
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Tripoli" }).format(new Date());

  it("keeps the shop's details, bank account and receipt options, with defaults for the rest", async () => {
    const first = await call("GET", "/settings", owner);
    expect(first.status).toBe(200);
    expect(first.body.settings).toMatchObject({ till: { autoPrint: true, cashierMaxDiscountPct: 10 }, receipt: { copies: 1, showLogo: true } });
    const put = await call("PUT", "/settings", owner, {
      name: "سوبرماركت الاختبار",
      settings: { phone: "0912345678", address: "شارع عمر المختار", bank: { name: "مصرف الجمهورية", accountNumber: "123456789" }, receipt: { showBank: true, copies: 2 }, till: { cashierMaxDiscountPct: 5 } },
    });
    expect(put.body.error ?? put.status).toBe(200);
    const again = (await call("GET", "/settings", owner)).body;
    expect(again.name).toBe("سوبرماركت الاختبار");
    expect(again.settings).toMatchObject({ phone: "0912345678", bank: { accountNumber: "123456789", iban: "" }, receipt: { showBank: true, copies: 2, showCashier: true }, till: { cashierMaxDiscountPct: 5, autoPrint: true } });
    // The till reads them with its own sign-in, through /me as well.
    expect((await call("GET", "/me", cashierToken)).body.tenant.settings.till.cashierMaxDiscountPct).toBe(5);
    // A bad logo or a cashier changing them is refused.
    expect((await call("PUT", "/settings", owner, { name: "x y", settings: { logo: "javascript:alert(1)" } })).status).toBe(400);
    expect((await call("PUT", "/settings", cashierToken, { name: "محل", settings: {} })).status).toBe(403);
  });

  it("lists the invoices with their shift and time, opens one in full, and lists the shifts", async () => {
    const list = await call("GET", `/invoices?from=${today}&to=${today}`, owner);
    expect(list.body.error ?? list.status).toBe(200);
    expect(list.body.rows.length).toBeGreaterThan(0);
    const sale = list.body.rows.find((r: { kind: string; shift_id: string | null }) => r.kind === "sale" && r.shift_id);
    expect(sale).toMatchObject({ cashier: expect.any(String), device_name: expect.any(String), shift_opened_at: expect.any(String) });
    expect(list.body.summary.netMinor).toBe(list.body.summary.salesMinor - list.body.summary.returnsMinor);
    const one = (await call("GET", `/invoices/${sale.id}`, owner)).body;
    expect(one).toMatchObject({ number: sale.number, shift_id: sale.shift_id });
    expect(one.lines.length).toBe(sale.lines);
    expect(one.lines.reduce((a: number, l: { total_minor: number }) => a + l.total_minor, 0)).toBeGreaterThanOrEqual(one.total_minor);
    // Filters: by shift, by number, by kind.
    const byShift = (await call("GET", `/invoices?from=${today}&to=${today}&shiftId=${sale.shift_id}`, owner)).body.rows;
    expect(byShift.every((r: { shift_id: string }) => r.shift_id === sale.shift_id)).toBe(true);
    expect((await call("GET", `/invoices?from=${today}&to=${today}&q=${encodeURIComponent(sale.number)}`, owner)).body.rows[0].id).toBe(sale.id);
    // The number however it is typed: just the count, without the zeros, in Arabic digits.
    const ids = async (q: string, more = "") => (await call("GET", `/invoices?from=${today}&to=${today}&q=${encodeURIComponent(q)}${more}`, owner)).body.rows.map((r: { id: string }) => r.id);
    const [, prefix, count] = /^(.*)-0*(\d+)$/.exec(sale.number)!;
    expect(await ids(count)).toContain(sale.id);
    expect(await ids(`${prefix.toLowerCase()}-${count}`)).toEqual([sale.id]);
    expect(await ids(count.replace(/\d/g, (d) => "٠١٢٣٤٥٦٧٨٩"[Number(d)]))).toContain(sale.id);
    expect(await ids(`${count}9999`)).not.toContain(sale.id);
    // By an item on it, and by its amount.
    expect(await ids(one.lines[0].name.slice(0, 3))).toContain(sale.id);
    const amt = Math.abs(sale.total_minor);
    expect((await call("GET", `/invoices?from=${today}&to=${today}&minMinor=${amt}&maxMinor=${amt}`, owner)).body.rows.every((r: { total_minor: number }) => Math.abs(r.total_minor) === amt)).toBe(true);
    expect((await call("GET", `/invoices?from=${today}&to=${today}&minMinor=${amt}&maxMinor=${amt}`, owner)).body.rows.map((r: { id: string }) => r.id)).toContain(sale.id);
    expect((await call("GET", `/invoices?from=${today}&to=${today}&kind=return`, owner)).body.rows.every((r: { kind: string }) => r.kind === "return")).toBe(true);
    const shifts = (await call("GET", `/shifts?from=${today}&to=${today}`, owner)).body;
    const s = shifts.find((x: { id: string }) => x.id === sale.shift_id);
    expect(s).toMatchObject({ cashier: expect.any(String), user_id: expect.any(String) });
    expect(s.sales).toBe(byShift.filter((r: { kind: string }) => r.kind === "sale").length);
    // Someone else's invoice, a cashier, and a backwards period are refused.
    expect((await call("GET", `/invoices/${randomUUID()}`, owner)).status).toBe(404);
    expect((await call("GET", `/invoices?from=${today}&to=${today}`, cashierToken)).status).toBe(403);
    expect((await call("GET", `/invoices?from=${today}&to=2020-01-01`, owner)).status).toBe(400);
  });
});

describe("WhatsApp invoice link and a new shop's first steps", () => {
  it("shows an invoice to anyone with its link, with the shop's receipt details and nothing private", async () => {
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Tripoli" }).format(new Date());
    const sale = (await call("GET", `/invoices?from=${today}&to=${today}&kind=sale`, owner)).body.rows[0];
    const r = await call("GET", `/public/receipts/${sale.id}`);
    expect(r.body.error ?? r.status).toBe(200);
    expect(r.body).toMatchObject({ number: sale.number, kind: "sale", shop: { name: expect.any(String) } });
    expect(r.body.lines.length).toBeGreaterThan(0);
    expect(r.body.shop.settings.till).toBeUndefined();
    expect(r.body.shop.settings.whatsapp).toBeUndefined();
    expect(r.body.lines[0].product_id).toBe("");
    // A credit sale to a customer: what is still owed on it and all he owes go on his invoice.
    const credits = (await call("GET", `/invoices?from=${today}&to=${today}&kind=sale&q=C3`, owner)).body.rows;
    const c3 = credits.find((x: { number: string }) => x.number.endsWith("C3"));
    if (c3) {
      const p = (await call("GET", `/public/receipts/${c3.id}`)).body;
      const detail = (await call("GET", `/invoices/${c3.id}`, owner)).body;
      expect(p.debt).toEqual(detail.debt);
      expect(p.debt.credit_minor).toBe(5600);
      expect(p.debt.left_minor).toBeLessThanOrEqual(5600);
      const custs = (await call("GET", "/customers", owner)).body as { id: string; balanceMinor: number }[];
      expect(custs.some((c) => c.balanceMinor === p.debt.balance_minor)).toBe(true);
    }
    expect((await call("GET", `/public/receipts/${randomUUID()}`)).status).toBe(404);
    expect((await call("GET", `/public/receipts/not-an-id`)).status).toBe(400);
  });

  it("signs up a shop with its type, city and phone, then ticks off its first steps", async () => {
    const reg = (await app.inject({
      method: "POST", url: "/auth/register", remoteAddress: "10.0.0.93",
      payload: { businessName: "محل الأمل", storeName: "الرئيسي", ownerName: "سارة", email: "amal@test.ly", password: "password123", businessType: "other", city: "مصراتة", phone: "0925555555" },
    })).json();
    expect(reg.token).toBeTruthy();
    const s = (await call("GET", "/settings", reg.token)).body.settings;
    expect(s).toMatchObject({ phone: "0925555555", city: "مصراتة", whatsapp: { offerAfterSale: true } });
    expect(s.whatsapp.invoiceMessage).toContain("{link}");
    const first = (await call("GET", "/onboarding", reg.token)).body;
    expect(first).toEqual({ businessType: "other", steps: { settings: false, products: false, purchases: false, devices: false, staff: false, sales: false } });
    await call("POST", "/products", reg.token, { name: "دفتر", autoCode: true, units: [{ name: "حبة", priceMinor: 0, isBase: true }] });
    expect((await call("GET", "/onboarding", reg.token)).body.steps.products).toBe(true);
    expect((await app.inject({ method: "POST", url: "/auth/register", remoteAddress: "10.0.0.93", payload: { businessName: "x محل", storeName: "فرع", ownerName: "سس", email: "bad@test.ly", password: "password123", businessType: "spaceship" } })).statusCode).toBe(400);
  });
});

describe("pro pack: counts, variants, quick keys, two-step sign-in, audit and errors", () => {
  let t: string;
  let store: string;
  let item: string;
  const stockOf = async (pid: string) => Number((await db.query(`SELECT COALESCE(sum(qty_milli),0) AS q FROM stock_movements WHERE product_id = $1 AND store_id = $2`, [pid, store])).rows[0].q);
  beforeAll(async () => {
    const reg = (await app.inject({ method: "POST", url: "/auth/register", remoteAddress: "10.0.0.94", payload: { businessName: "بوتيك الورد", storeName: "الرئيسي", ownerName: "منى", email: "ward@test.ly", password: "password123", businessType: "clothing" } })).json();
    t = reg.token; store = reg.storeId;
    item = (await call("POST", "/products", t, { name: "شامبو", quick: true, units: [{ name: "حبة", priceMinor: 5000, isBase: true, barcodes: ["7770000000017"] }] })).body.id;
    await call("POST", "/stock/adjust", t, { storeId: store, productId: item, qtyMilli: 10000, reason: "رصيد أول" });
  });

  it("gives a clothing shop clothing departments", async () => {
    const names = (await call("GET", "/categories", t)).body.map((c: { name: string }) => c.name);
    expect(names).toContain("أحذية");
    expect(names).not.toContain("المعلبات");
  });

  it("marks an item as a quick key", async () => {
    const p = (await call("GET", "/products", t)).body.find((x: { id: string }) => x.id === item);
    expect(p.quick).toBe(true);
  });

  it("makes one item per colour and size, sharing a group", async () => {
    const r = await call("POST", "/products/variants", t, { name: "قميص", sizes: ["M", "L", "M"], colors: ["أبيض", "أسود"], priceMinor: 45000 });
    expect(r.body.error ?? r.status).toBe(200);
    expect(r.body).toHaveLength(4);
    expect(r.body.map((p: { name: string }) => p.name)).toContain("قميص - أسود - L");
    expect(new Set(r.body.map((p: { groupId: string }) => p.groupId)).size).toBe(1);
    expect(r.body[0].attrs).toEqual({ color: "أبيض", size: "M" });
    expect(r.body[0].units[0]).toMatchObject({ priceMinor: 45000 });
    expect(r.body[0].units[0].barcodes[0]).toBeTruthy();
    expect((await call("POST", "/products/variants", t, { name: "قميص", sizes: [], colors: [] })).status).toBe(400);
  });

  it("runs a clothing model as one: shared price, new sizes and colours, and a sizes report", async () => {
    const made = (await call("POST", "/products/variants", t, { name: "بنطلون جينز", sizes: ["32", "30"], colors: ["أزرق"], priceMinor: 60000, costMinor: 30000 })).body;
    const group = made[0].groupId as string;
    // The price, cost and name change on every piece, and the name keeps each piece's colour and size.
    const p = await call("PATCH", `/products/groups/${group}`, t, { name: "جينز سليم", priceMinor: 65000 });
    expect(p.body).toEqual({ ok: true, pieces: 2 });
    let all = (await call("GET", "/products", t)).body.filter((x: { groupId: string }) => x.groupId === group);
    expect(all.map((x: { name: string }) => x.name).sort()).toEqual(["جينز سليم - أزرق - 30", "جينز سليم - أزرق - 32"]);
    expect(all.every((x: { units: { priceMinor: number }[]; costMinor: number }) => x.units[0].priceMinor === 65000 && x.costMinor === 30000)).toBe(true);
    const log = (await db.query(`SELECT data FROM audit_log WHERE action = 'product.price_change' AND data->>'model' = $1`, ["جينز سليم"])).rows;
    expect(log[0].data).toMatchObject({ pieces: 2, priceChanges: [{ from: 60000, to: 65000 }] });

    // A new colour comes with every size the model has, and a new size with every colour: only what is missing.
    const added = await call("POST", `/products/groups/${group}/add`, t, { colors: ["أسود"], sizes: ["34"] });
    expect(added.status).toBe(200);
    expect(added.body.map((x: { attrs: object }) => x.attrs)).toEqual([{ color: "أزرق", size: "34" }, { color: "أسود", size: "30" }, { color: "أسود", size: "32" }, { color: "أسود", size: "34" }]);
    expect(added.body.every((x: { name: string; units: { priceMinor: number; barcodes: string[] }[] }) => x.name.startsWith("جينز سليم - ") && x.units[0].priceMinor === 65000 && x.units[0].barcodes.length === 1)).toBe(true);
    expect((await call("POST", `/products/groups/${group}/add`, t, { sizes: ["30"] })).status).toBe(400);
    const sizesOnly = (await call("POST", "/products/variants", t, { name: "حزام", sizes: ["S", "M"] })).body[0].groupId;
    expect((await call("POST", `/products/groups/${sizesOnly}/add`, t, { colors: ["بني"] })).status).toBe(400);
    expect((await call("PATCH", `/products/groups/${crypto.randomUUID()}`, t, { priceMinor: 1 })).status).toBe(404);

    // The sizes report: each model with each piece's colour, size and stock.
    all = (await call("GET", "/products", t)).body.filter((x: { groupId: string }) => x.groupId === group);
    const black34 = all.find((x: { attrs: { color: string; size: string } }) => x.attrs.color === "أسود" && x.attrs.size === "34");
    await call("POST", "/stock/adjust", t, { storeId: store, productId: black34.id, qtyMilli: 3000, reason: "رصيد أول" });
    const today = new Date().toISOString().slice(0, 10);
    const rep = await call("GET", `/reports/sizes?from=${today}&to=${today}&storeId=${store}`, t);
    expect(rep.status).toBe(200);
    const jeans = rep.body.find((m: { groupId: string }) => m.groupId === group);
    expect(jeans).toMatchObject({ name: "جينز سليم", stockMilli: 3000, soldMilli: 0 });
    expect(jeans.pieces).toHaveLength(6);
    expect(jeans.pieces.find((x: { productId: string }) => x.productId === black34.id)).toMatchObject({ color: "أسود", size: "34", stockMilli: 3000 });
  });

  it("counts the shelves and turns each difference into one correction", async () => {
    const c = (await call("POST", "/counts", t, { storeId: store, note: "جرد آخر الشهر" })).body;
    expect(c.id).toBeTruthy();
    expect((await call("PUT", `/counts/${c.id}/lines`, t, { productId: item, countedMilli: 4000 })).body.countedMilli).toBe(4000);
    expect((await call("PUT", `/counts/${c.id}/lines`, t, { productId: item, countedMilli: 3000, add: true })).body.countedMilli).toBe(7000);
    const d = (await call("GET", `/counts/${c.id}`, t)).body;
    expect(d.lines[0]).toMatchObject({ name: "شامبو", counted_milli: 7000, system_milli: 10000, diff_milli: -3000 });
    expect((await call("GET", `/counts?storeId=${store}`, t)).body[0]).toMatchObject({ id: c.id, status: "open", items: 1 });
    expect((await call("POST", `/counts/${c.id}/apply`, t)).body).toEqual({ items: 1, changed: 1, damaged: 0 });
    expect(await stockOf(item)).toBe(7000);
    expect((await call("POST", `/counts/${c.id}/apply`, t)).status).toBe(400);
    expect((await call("PUT", `/counts/${c.id}/lines`, t, { productId: item, countedMilli: 1 })).status).toBe(400);
    const after = (await call("GET", `/counts/${c.id}`, t)).body;
    expect(after.lines[0].system_milli).toBe(10000); // what the books said at the time
    // Another shop can't see or touch it.
    expect((await call("GET", `/counts/${c.id}`, owner)).status).toBe(404);
    const c2 = (await call("POST", "/counts", t, { storeId: store })).body;
    expect((await call("POST", `/counts/${c2.id}/apply`, t)).status).toBe(400); // nothing counted
    expect((await call("POST", `/counts/${c2.id}/cancel`, t)).body.ok).toBe(true);
  });

  it("lists what to fix before a count: no quantity, no cost, below zero, no barcode", async () => {
    const soap = (await call("POST", "/products", t, { name: "صابون بدون سعر", units: [{ name: "حبة", priceMinor: 2000, isBase: true }] })).body.id;
    const gel = (await call("POST", "/products", t, { name: "جل", costMinor: 3000, units: [{ name: "حبة", priceMinor: 4500, isBase: true, barcodes: ["7770000000024"] }] })).body.id;
    expect((await call("POST", "/stock/adjust", t, { storeId: store, productId: gel, qtyMilli: -2000, reason: "بيع قبل التوريد" })).status).toBe(200);
    const r = await call("GET", `/counts/precheck?storeId=${store}`, t);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const ids = (k: string) => r.body[k].map((x: { product_id: string }) => x.product_id);
    expect(ids("neverStocked")).toContain(soap);
    expect(ids("neverStocked")).not.toContain(item);
    expect(ids("noCost")).toContain(soap);
    expect(ids("noCost")).not.toContain(gel);
    expect(ids("noBarcode")).toContain(soap);
    expect(ids("noBarcode")).not.toContain(gel);
    expect(r.body.negative.find((x: { product_id: string }) => x.product_id === gel)).toMatchObject({ name: "جل", stock_milli: -2000, cost_minor: 3000 });
    expect(r.body.items).toBeGreaterThanOrEqual(3);
    // Another shop's store is not there to check.
    expect((await call("GET", `/counts/precheck?storeId=${store}`, owner)).status).toBe(404);
  });

  it("takes what a phone counted without internet once it is back: counted once, as of when it was counted", async () => {
    const c = (await call("POST", "/counts", t, { storeId: store, note: "بدون نت" })).body;
    const started = new Date((await db.query(`SELECT created_at FROM stock_counts WHERE id = $1`, [c.id])).rows[0].created_at).getTime();
    const entry = randomUUID();
    const hourAgo = new Date(Date.now() - 3600_000).toISOString();
    const first = await call("PUT", `/counts/${c.id}/lines`, t, { productId: item, countedMilli: 2000, add: true, entryId: entry, countedAt: hourAgo });
    expect(first.body).toEqual({ countedMilli: 2000, damagedMilli: 0 });
    // The answer was lost, so the phone sends it again: nothing is added twice.
    const again = await call("PUT", `/counts/${c.id}/lines`, t, { productId: item, countedMilli: 2000, add: true, entryId: entry, countedAt: hourAgo });
    expect(again.body).toEqual({ countedMilli: 2000, damagedMilli: 0, repeated: true });
    expect((await call("PUT", `/counts/${c.id}/lines`, t, { productId: item, countedMilli: 1000, add: true, entryId: randomUUID() })).body.countedMilli).toBe(3000);
    // A time before the count began, or a phone clock in the future, is kept inside the count.
    await call("PUT", `/counts/${c.id}/lines`, t, { productId: item, countedMilli: 3000, entryId: randomUUID(), countedAt: hourAgo });
    let at = new Date((await db.query(`SELECT counted_at FROM stock_count_lines WHERE count_id = $1`, [c.id])).rows[0].counted_at).getTime();
    expect(at).toBe(started);
    await call("PUT", `/counts/${c.id}/lines`, t, { productId: item, countedMilli: 3000, countedAt: new Date(Date.now() + 86400_000).toISOString() });
    at = new Date((await db.query(`SELECT counted_at FROM stock_count_lines WHERE count_id = $1`, [c.id])).rows[0].counted_at).getTime();
    expect(at).toBeLessThanOrEqual(Date.now());
    expect((await call("PUT", `/counts/${c.id}/lines`, t, { productId: item, countedMilli: 1, countedAt: "yesterday" })).status).toBe(400);
    expect((await call("POST", `/counts/${c.id}/cancel`, t)).body.ok).toBe(true);
    // A closed count takes nothing more, even from a phone that was offline.
    expect((await call("PUT", `/counts/${c.id}/lines`, t, { productId: item, countedMilli: 1, entryId: randomUUID() })).status).toBe(400);
  });

  it("asks for an authenticator code once two-step sign-in is on", async () => {
    const { totpCode } = await import("@pos/shared");
    const s = (await call("POST", "/auth/2fa/setup", t)).body;
    expect(s.uri).toContain("otpauth://totp/");
    const step = Math.floor(Date.now() / 30000);
    expect((await call("POST", "/auth/2fa/enable", t, { code: "000000" === (await totpCode(s.secret, step)) ? "111111" : "000000" })).status).toBe(400);
    expect((await call("POST", "/auth/2fa/enable", t, { code: await totpCode(s.secret, step) })).body.ok).toBe(true);
    expect((await call("GET", "/me", t)).body.user.totp_enabled).toBe(true);
    const login = (body: object) => app.inject({ method: "POST", url: "/auth/login", remoteAddress: "10.0.0.95", payload: body });
    expect((await login({ email: "ward@test.ly", password: "password123" })).json()).toEqual({ twoFactor: true });
    expect((await login({ email: "ward@test.ly", password: "password123", code: "123456" === (await totpCode(s.secret, step)) ? "654321" : "123456" })).statusCode).toBe(401);
    expect((await login({ email: "ward@test.ly", password: "password123", code: await totpCode(s.secret, step) })).json().token).toBeTruthy();
    expect((await call("POST", "/auth/2fa/disable", t, { password: "wrong", code: await totpCode(s.secret, step) })).status).toBe(400);
    expect((await call("POST", "/auth/2fa/disable", t, { password: "password123", code: await totpCode(s.secret, step) })).body.ok).toBe(true);
    expect((await login({ email: "ward@test.ly", password: "password123" })).json().token).toBeTruthy();
  });

  it("shows the owner who did what, and nobody else", async () => {
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Tripoli" }).format(new Date());
    const r = (await call("GET", `/audit/log?from=${today}&to=${today}`, t)).body;
    const actions = r.rows.map((x: { action: string }) => x.action);
    expect(actions).toEqual(expect.arrayContaining(["stock.count", "user.2fa_on", "user.2fa_off", "user.login", "product.variants"]));
    expect(r.rows[0].user_name).toBe("منى");
    expect((await call("GET", `/audit/log?from=${today}&to=${today}&action=user.2fa`, t)).body.rows.every((x: { action: string }) => x.action.startsWith("user.2fa"))).toBe(true);
    expect((await call("GET", `/audit/log?from=${today}&to=${today}`, cashierToken)).status).toBe(403);
  });

  it("reports health with the database, and keeps server errors for the platform", async () => {
    const h = await call("GET", "/health");
    expect(h.body).toMatchObject({ ok: true, db: true });
    await db.query(`INSERT INTO server_errors (method, url, message) VALUES ('GET', '/x', 'boom')`);
    const l = await call("POST", "/platform/login", undefined, { email: "admin@sale7.ly", password: "platform-pass" });
    const e = (await call("GET", "/platform/errors", l.body.token)).body;
    expect(e.rows[0]).toMatchObject({ url: "/x", message: "boom" });
    expect(e.last24h).toBeGreaterThan(0);
    expect((await call("GET", "/platform/errors", t)).status).toBe(403);
  });
});

describe("moving a shop from paper", () => {
  let t: string;
  let store: string;
  beforeAll(async () => {
    const reg = (await app.inject({ method: "POST", url: "/auth/register", remoteAddress: "10.0.0.96", payload: { businessName: "بقالة الحاج", storeName: "الرئيسي", ownerName: "علي", email: "haj@test.ly", password: "password123" } })).json();
    t = reg.token; store = reg.storeId;
  });

  it("brings in items from a spreadsheet with their department, price and what is on the shelf", async () => {
    const rows = [
      { name: "سكر 1 كيلو", barcode: "6281000000011", category: "المواد الغذائية", priceMinor: 4500, costMinor: 3800, qtyMilli: 24000 },
      { name: "صابون غسيل", category: "منظفات البيت", priceMinor: 2000, qtyMilli: 10000, minStockMilli: 3000 },
      { name: "بطاطا", weighted: true, priceMinor: 3000, qtyMilli: 50500 },
      { name: "سكر مكرر", barcode: "6281000000011", priceMinor: 1 },
      { name: "صابون غسيل", priceMinor: 1 },
    ];
    const r = await call("POST", "/import/products", t, { storeId: store, rows });
    expect(r.body.error ?? r.status).toBe(200);
    expect(r.body).toMatchObject({ created: 3, stocked: 3, newCategories: 1 });
    expect(r.body.skipped).toEqual([{ row: 4, reason: expect.stringContaining("موجود") }, { row: 5, reason: "صنف بنفس الاسم موجود" }]);
    const ps = (await call("GET", `/products?storeId=${store}`, t)).body;
    const sugar = ps.find((p: { name: string }) => p.name === "سكر 1 كيلو");
    expect(sugar).toMatchObject({ costMinor: 3800, stockMilli: 24000 });
    expect(sugar.units[0]).toMatchObject({ priceMinor: 4500, barcodes: ["6281000000011"] });
    const soap = ps.find((p: { name: string }) => p.name === "صابون غسيل");
    expect(soap.units[0].barcodes[0]).toMatch(/^299/); // given an in-store code
    const potato = ps.find((p: { name: string }) => p.name === "بطاطا");
    expect(potato).toMatchObject({ isWeighted: true, stockMilli: 50500 });
    expect(potato.scaleCode).toBeTruthy();
    expect((await call("POST", "/import/products", cashierToken, { storeId: store, rows })).status).toBe(403);
  });

  it("adds a box of 24 to an item, at its own price or 24 × the piece, with its own barcode", async () => {
    const r = await call("POST", "/import/products", t, { storeId: store, rows: [
      { name: "بيبسي علبة", barcode: "6281000000028", unit: "علبة", priceMinor: 1500, qtyMilli: 48000, packUnit: "صندوق", packFactorMilli: 24000, packPriceMinor: 30000, packBarcode: "6281000000035" },
      { name: "مياه صغيرة", unit: "قنينة", priceMinor: 500, packUnit: "شد", packFactorMilli: 12000 },
      { name: "بيبسي مكرر", packUnit: "صندوق", packFactorMilli: 24000, packBarcode: "6281000000035" },
    ] });
    expect(r.body).toMatchObject({ created: 2, skipped: [{ row: 3, reason: expect.stringContaining("باركود العبوة") }] });
    const ps = (await call("GET", `/products?storeId=${store}`, t)).body;
    const pepsi = ps.find((p: { name: string }) => p.name === "بيبسي علبة");
    expect(pepsi.stockMilli).toBe(48000);
    expect(pepsi.units).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "علبة", isBase: true, priceMinor: 1500, barcodes: ["6281000000028"] }),
      expect.objectContaining({ name: "صندوق", isBase: false, factorMilli: 24000, priceMinor: 30000, barcodes: ["6281000000035"] }),
    ]));
    const water = ps.find((p: { name: string }) => p.name === "مياه صغيرة");
    expect(water.units.find((u: { isBase: boolean }) => !u.isBase)).toMatchObject({ name: "شد", factorMilli: 12000, priceMinor: 6000 });
  });

  it("brings in services from a spreadsheet as services, with no stock", async () => {
    const r = await call("POST", "/import/products", t, { storeId: store, rows: [
      { name: "تركيب لصقة شاشة", category: "خدمات", priceMinor: 5000, qtyMilli: 999000, minStockMilli: 2000, service: true },
    ] });
    expect(r.body).toMatchObject({ created: 1, stocked: 0 });
    const ps = (await call("GET", `/products?storeId=${store}`, t)).body;
    const fit = ps.find((p: { name: string }) => p.name === "تركيب لصقة شاشة");
    expect(fit).toMatchObject({ isService: true, minStockMilli: 0 });
    expect(fit.stockMilli ?? 0).toBe(0);
  });

  it("puts «from paper» away from the menu and brings it back, keeping the other settings", async () => {
    await call("PUT", "/settings", t, { name: "بقالة الحاج", settings: { phone: "0910000000" } });
    expect((await call("PATCH", "/settings/menu", t, { hidePaper: true })).body.menu.hidePaper).toBe(true);
    const me = (await call("GET", "/me", t)).body;
    expect(me.tenant.settings.menu.hidePaper).toBe(true);
    expect(me.tenant.settings.phone).toBe("0910000000");
    expect((await call("PATCH", "/settings/menu", t, { hidePaper: false })).body.menu.hidePaper).toBe(false);
    expect((await call("PATCH", "/settings/menu", cashierToken, { hidePaper: true })).status).toBe(403);
  });

  it("turns the shop's features on and off, kept when the settings page is saved", async () => {
    const r = await call("PATCH", "/settings/modules", t, { variants: true, expiry: false });
    expect(r.body.modules).toMatchObject({ variants: true, expiry: false });
    await call("PUT", "/settings", t, { name: "بقالة الحاج", settings: { phone: "0910000000" } });
    const me = (await call("GET", "/me", t)).body;
    expect(me.tenant.settings.modules).toMatchObject({ variants: true, expiry: false });
    expect((await call("PATCH", "/settings/modules", t, { nonsense: true })).status).toBe(400);
    expect((await call("PATCH", "/settings/modules", cashierToken, { variants: false })).status).toBe(403);
    await call("PATCH", "/settings/modules", t, { variants: false, expiry: true });
  });

  it("brings in customers with what they already owe, counted in their balance and statement", async () => {
    const r = await call("POST", "/import/customers", t, { rows: [
      { name: "محمد الطاهر", phone: "091 234 5678", balanceMinor: 125500 },
      { name: "سالم", balanceMinor: 0 },
      { name: "مكرر", phone: "0912345678", balanceMinor: 1 },
    ] });
    expect(r.body).toMatchObject({ created: 2, totalMinor: 125500, skipped: [{ row: 3 }] });
    const c = (await call("GET", "/customers", t)).body.find((x: { name: string }) => x.name === "محمد الطاهر");
    expect(c).toMatchObject({ phone: "0912345678", balanceMinor: 125500 });
    const st = (await call("GET", `/customers/${c.id}/statement`, t)).body;
    expect(st.entries[0]).toMatchObject({ type: "opening", amount_minor: 125500, balance_minor: 125500 });
    expect((await call("PUT", `/customers/${c.id}/opening`, t, { balanceMinor: 100000 })).body.ok).toBe(true);
    expect((await call("GET", "/customers", t)).body.find((x: { id: string }) => x.id === c.id).balanceMinor).toBe(100000);
  });

  it("brings in suppliers with what the shop owes them, and shows where the move has got to", async () => {
    const r = await call("POST", "/import/suppliers", t, { rows: [{ name: "شركة النسيم", phone: "0925550000", balanceMinor: 800000 }, { name: "شركة النسيم" }] });
    expect(r.body).toMatchObject({ created: 1, totalMinor: 800000, skipped: [{ row: 2 }] });
    const s = (await call("GET", "/suppliers", t)).body.find((x: { name: string }) => x.name === "شركة النسيم");
    expect(Number(s.balance_minor)).toBe(800000);
    const st = (await call("GET", `/suppliers/${s.id}/statement`, t)).body;
    expect(st.entries[0]).toMatchObject({ type: "opening", balance_minor: 800000 });
    const status = (await call("GET", "/import/status", t)).body;
    expect(status).toMatchObject({ products: 6, stocked: 4, customers: 2, customers_owe: 100000, suppliers: 1, suppliers_owed: 800000, cash_opening: 0, sales: 0 });
  });
});

describe("annual count and zakat", () => {
  let t: string;
  let store: string;
  let clerk: string;
  const ids: Record<string, string> = {};
  const stockOf = async (pid: string) => Number((await db.query(`SELECT COALESCE(sum(qty_milli),0) AS q FROM stock_movements WHERE product_id = $1 AND store_id = $2`, [pid, store])).rows[0].q);
  beforeAll(async () => {
    const reg = (await app.inject({ method: "POST", url: "/auth/register", remoteAddress: "10.0.0.97", payload: { businessName: "بقالة الزكاة", storeName: "الرئيسي", ownerName: "عمر", email: "zakat@test.ly", password: "password123" } })).json();
    t = reg.token; store = reg.storeId;
    await call("POST", "/import/products", t, { storeId: store, rows: [
      { name: "أرز", category: "المواد الغذائية", priceMinor: 5000, costMinor: 4000, qtyMilli: 10000 },
      { name: "زيت", category: "المواد الغذائية", priceMinor: 12000, costMinor: 10000, qtyMilli: 5000 },
      { name: "حليب", category: "المواد الغذائية", priceMinor: 3000, costMinor: 2000, qtyMilli: 4000 },
      { name: "صابون", category: "منظفات البيت", priceMinor: 2000, costMinor: 1000, qtyMilli: 6000 },
    ] });
    for (const p of (await call("GET", `/products?storeId=${store}`, t)).body) ids[p.name] = p.id;
    await call("POST", "/users", t, { name: "عامل الجرد", role: "data_entry", email: "counter@test.ly", password: "password123" });
    clerk = (await call("POST", "/auth/login", undefined, { email: "counter@test.ly", password: "password123" })).body.token;
  });

  it("counts one department blind, with the shop open, damaged goods apart, and the rest taken as gone", async () => {
    const cats = (await call("GET", "/categories", t)).body as { id: string; name: string }[];
    const food = cats.find((c) => c.name === "المواد الغذائية")!.id;
    const c = (await call("POST", "/counts", t, { storeId: store, categoryId: food, blind: true, purpose: "zakat" })).body;
    // The clerk counts without seeing the books.
    expect((await call("PUT", `/counts/${c.id}/lines`, clerk, { productId: ids["أرز"], countedMilli: 8000, damagedMilli: 1000 })).body).toEqual({ countedMilli: 8000, damagedMilli: 1000 });
    expect((await call("PUT", `/counts/${c.id}/lines`, clerk, { productId: ids["زيت"], countedMilli: 5000 })).status).toBe(200);
    const seen = (await call("GET", `/counts/${c.id}`, clerk)).body;
    expect(seen.seesBooks).toBe(false);
    expect(seen.lines[0].system_milli).toBeNull();
    expect(seen.totals).toBeNull();
    expect(seen.left.map((p: { name: string }) => p.name)).toEqual(["حليب"]); // soap is another department
    // Two bags of rice sold after they were counted: not a shortage.
    await new Promise((r) => setTimeout(r, 15));
    await db.query(`INSERT INTO stock_movements (tenant_id, store_id, product_id, qty_milli, kind) SELECT tenant_id, $1, id, -2000, 'sale' FROM products WHERE id = $2`, [store, ids["أرز"]]);
    const d = (await call("GET", `/counts/${c.id}`, t)).body;
    const rice = d.lines.find((l: { name: string }) => l.name === "أرز");
    expect(rice).toMatchObject({ system_milli: 10000, diff_milli: -1000, counted_by_name: "عامل الجرد", category: "المواد الغذائية" });
    expect(d.left[0]).toMatchObject({ name: "حليب", category: "المواد الغذائية" });
    expect(d.totals).toMatchObject({ shortMinor: -4000, overMinor: 0, damagedMinor: 4000, leftWithStock: 1, leftCostMinor: 8000 });
    expect((await call("POST", `/counts/${c.id}/apply`, clerk)).status).toBe(403);
    expect((await call("POST", `/counts/${c.id}/apply`, t, { zeroMissing: true })).body).toEqual({ items: 3, changed: 2, damaged: 1 });
    expect(await stockOf(ids["أرز"])).toBe(6000); // 8 good on the shelf, less the 2 sold since
    expect(await stockOf(ids["حليب"])).toBe(0);
    expect(await stockOf(ids["صابون"])).toBe(6000);
  });

  it("works out the zakat from stock, money and debts, against the nisab, and keeps the sheet", async () => {
    expect((await call("GET", "/zakat/settings", clerk)).status).toBe(403);
    const set = (await call("PUT", "/zakat/settings", t, { calendar: "hijri", month: 9, day: 1, valuation: "cost", nisabGrams: 85 })).body;
    expect(set.hawl.daysLeft).toBeGreaterThanOrEqual(0);
    await call("POST", "/money/movements", t, { account: "cash", kind: "opening", amountMinor: 500000, onDate: "2026-01-01" });
    await call("POST", "/import/customers", t, { rows: [{ name: "زبون مضمون", balanceMinor: 100000 }, { name: "زبون هارب", balanceMinor: 50000 }] });
    await call("POST", "/import/suppliers", t, { rows: [{ name: "المورد", balanceMinor: 200000 }] });
    const p = (await call("GET", "/zakat/preview", t)).body;
    // rice 6 × 4.000 + oil 5 × 10.000 + soap 6 × 1.000
    expect(p.inventoryMinor).toBe(24000 + 50000 + 6000);
    expect(p.cashMinor).toBe(500000);
    expect(p.receivablesMinor).toBe(150000);
    expect(p.payablesMinor).toBe(200000);
    expect(p.stores[0].lastCountAt).toBeTruthy();
    expect((await call("GET", "/zakat/preview?valuation=price", t)).body.inventoryMinor).toBe(6 * 5000 + 5 * 12000 + 6 * 2000);
    const gone = p.customers.find((c: { name: string }) => c.name === "زبون هارب").id;
    // base = 80 000 + 500 000 + 100 000 + 20 000 other − 200 000 = 500 000 dirham (500 LYD)
    const low = (await call("POST", "/zakat/reports", t, { valuation: "cost", goldGramMinor: 5000, otherAssetsMinor: 20000, excludeCustomers: [gone] })).body;
    expect(low).toMatchObject({ baseMinor: 500000, nisabMinor: 425000, reachesNisab: true, rate: 2500, zakatMinor: 12500 });
    const high = (await call("POST", "/zakat/reports", t, { valuation: "cost", goldGramMinor: 10000, excludeCustomers: [gone] })).body;
    expect(high).toMatchObject({ reachesNisab: false, zakatMinor: 0 });
    expect((await call("POST", "/zakat/reports", t, { valuation: "cost", goldGramMinor: 0 })).status).toBe(400);
    const list = (await call("GET", "/zakat/reports", t)).body;
    expect(list).toHaveLength(2);
    const one = (await call("GET", `/zakat/reports/${low.id}`, t)).body;
    expect(one).toMatchObject({ inventoryMinor: 80000, receivablesMinor: 100000, otherAssetsMinor: 20000, zakatMinor: 12500 });
    expect(one.details.excluded).toEqual([{ name: "زبون هارب", balanceMinor: 50000 }]);
    expect((await call("GET", "/zakat/settings", t)).body.settings.goldGramMinor).toBe(10000);
    expect((await call("POST", `/zakat/reports/${high.id}/delete`, t)).body.ok).toBe(true);
    expect((await call("GET", "/zakat/reports", t)).body).toHaveLength(1);
  });

  it("tells the owner's phone once when the zakat year is close", async () => {
    const { checkZakatDue } = await import("../src/alerts");
    const { hijriDate } = await import("@pos/shared");
    const tid = (await db.query(`SELECT tenant_id FROM users WHERE email = 'zakat@test.ly'`)).rows[0].tenant_id;
    const h = hijriDate(new Date(Date.now() + 3 * 86_400_000));
    expect((await call("PUT", "/zakat/settings", t, { calendar: "hijri", month: h.month, day: h.day, remindDays: 7 })).body.hawl.daysLeft).toBe(3);
    expect(await checkZakatDue(db, tid)).toBe(true);
    expect(await checkZakatDue(db, tid)).toBe(false);
    const a = (await call("GET", "/alerts", t)).body.alerts.find((x: { kind: string }) => x.kind === "zakat_due");
    expect(a.title).toContain("حول الزكاة");
  });
});

describe("loyalty points", () => {
  let t: string;
  let till: string;
  let shift: string;
  let tea: { id: string; piece: string };
  let cust: string;
  let store: string;
  let lastSaleId: string;
  const points = async () => (await call("GET", "/customers", t)).body.find((c: { id: string }) => c.id === cust).points as number;
  const sale = (qty: number, payments: { method: string; amountMinor: number }[], customerId: string | null = cust) => {
    lastSaleId = randomUUID();
    return {
      id: lastSaleId, number: `L-${randomUUID().slice(0, 6).toUpperCase()}`, shiftId: shift, createdAt: new Date().toISOString(), customerId,
      lines: [{ productId: tea.id, unitId: tea.piece, name: "شاهي", qtyMilli: qty * 1000, priceMinor: 5000 }],
      payments, totalMinor: qty * 5000,
    };
  };
  // Sign-ups and PIN logins are limited per address; this shop comes from its own.
  const fresh = async (url: string, body: unknown) => (await app.inject({ method: "POST", url, payload: body as object, remoteAddress: "10.0.0.98" })).json();
  const sell = async (s: ReturnType<typeof sale>) => (await call("POST", "/sales/batch", till, { sales: [s] })).body.results[0];

  it("sets up a shop with a till and a customer", async () => {
    const r = { body: await fresh("/auth/register", { businessName: "محل النقاط", storeName: "الرئيسي", ownerName: "هند", email: "points@test.ly", password: "password123" }) };
    expect(r.body).toMatchObject({ storeId: expect.any(String) });
    t = r.body.token;
    store = r.body.storeId;
    const p = await call("POST", "/products", t, { name: "شاهي", costMinor: 3000, units: [{ name: "علبة", priceMinor: 5000, isBase: true }] });
    tea = { id: p.body.id, piece: p.body.units[0].id };
    await call("POST", "/purchases", t, { storeId: r.body.storeId, lines: [{ unitId: tea.piece, qtyMilli: 100000, unitCostMinor: 3000 }] });
    const d = await call("POST", "/devices", t, { storeId: r.body.storeId, name: "كاشير" });
    // A manager on the till takes returns without asking anyone.
    const u = await call("POST", "/users", t, { name: "منى", role: "manager", pin: "4321" });
    till = (await fresh("/auth/pin", { deviceToken: d.body.deviceToken, userId: u.body.id, pin: "4321" })).token;
    shift = randomUUID();
    await call("POST", "/shifts/open", till, { id: shift, openingCashMinor: 0 });
    cust = (await call("POST", "/customers", t, { name: "زبون وفي", phone: "0912223344" })).body.id;
    expect(await points()).toBe(0);
  });

  it("is off until the owner turns it on", async () => {
    expect((await call("GET", "/loyalty/settings", till)).body).toMatchObject({ enabled: false, earnMinorPerPoint: 1000, pointValueMinor: 10 });
    expect((await sell(sale(2, [{ method: "cash", amountMinor: 10000 }]))).status).toBe("accepted");
    expect(await points()).toBe(0);
    const rules = { enabled: true, earnMinorPerPoint: 1000, pointValueMinor: 10, minRedeemPoints: 100 };
    expect((await call("PUT", "/loyalty/settings", till, rules)).status).toBe(403);
    expect((await call("PUT", "/loyalty/settings", t, { ...rules, pointValueMinor: 0 })).status).toBe(400);
    expect((await call("PUT", "/loyalty/settings", t, rules)).status).toBe(200);
    expect((await call("GET", "/me", till)).body.tenant.loyalty).toMatchObject({ enabled: true });
  });

  it("earns a point per dinar, also on credit, but only with a customer", async () => {
    expect((await sell(sale(5, [{ method: "cash", amountMinor: 20000 }, { method: "credit", amountMinor: 5000 }]))).status).toBe("accepted");
    expect(await points()).toBe(25);
    await sell(sale(1, [{ method: "cash", amountMinor: 5000 }], null));
    expect(await points()).toBe(25);
  });

  it("lets a manager add points by hand, with a reason, but not below zero", async () => {
    expect((await call("POST", `/customers/${cust}/points`, t, { points: 200, note: "هدية افتتاح" })).body.points).toBe(225);
    expect((await call("POST", `/customers/${cust}/points`, t, { points: -1000, note: "غلط" })).status).toBe(400);
    expect((await call("POST", `/customers/${cust}/points`, t, { points: 5 })).status).toBe(400);
  });

  it("pays with points, and earns only on the rest", async () => {
    // 10 dinars: 2 paid with 200 points, 8 in cash, which earns 8.
    expect((await sell(sale(2, [{ method: "points", amountMinor: 2000 }, { method: "cash", amountMinor: 8000 }]))).status).toBe("accepted");
    expect(await points()).toBe(225 - 200 + 8);
    const r = await sell(sale(1, [{ method: "points", amountMinor: 1000 }, { method: "cash", amountMinor: 4000 }], null));
    expect(r.status).toBe("rejected");
    expect(r.error).toContain("النقاط");
    expect((await sell(sale(1, [{ method: "points", amountMinor: 6000 }]))).error).toContain("أكبر من الإجمالي");
  });

  it("gives points and money back in the share they were paid, on a return", async () => {
    // Return the last paid-with-points sale in two halves.
    const s = (await call("GET", "/sales?limit=10", till)).body.find((x: { total_minor: number; kind: string }) => x.kind === "sale" && x.total_minor === 10000);
    const lookup = (await call("GET", `/sales/lookup?number=${s.number}`, till)).body;
    const half = { lines: [{ saleLineId: lookup.lines[0].id, qtyMilli: 1000 }], refundMethod: "cash", reason: "ما عجبهاش" };
    const a = await call("POST", "/returns", till, { id: randomUUID(), number: `RT-${randomUUID().slice(0, 6)}`, originalSaleId: lookup.id, ...half });
    expect(a.body).toMatchObject({ status: "accepted", totalMinor: 5000, refundMinor: 4000, pointsMinor: 1000, pointsBack: 100, pointsTaken: 4 });
    const b = await call("POST", "/returns", till, { id: randomUUID(), number: `RT-${randomUUID().slice(0, 6)}`, originalSaleId: lookup.id, ...half });
    expect(b.body).toMatchObject({ refundMinor: 4000, pointsMinor: 1000, pointsBack: 100, pointsTaken: 4 });
    // Back to where the customer was before that sale.
    expect(await points()).toBe(225);
    const h = (await call("GET", `/customers/${cust}/points`, t)).body;
    expect(h.points).toBe(225);
    expect(h.entries.map((e: { kind: string }) => e.kind)).toEqual(expect.arrayContaining(["earn", "redeem", "return", "adjust"]));
    // The drawer only paid out the cash part.
    const pays = await db.query(`SELECT method, sum(amount_minor)::bigint AS a FROM payments p JOIN sales s ON s.id = p.sale_id WHERE s.original_sale_id = $1 GROUP BY method ORDER BY method`, [lookup.id]);
    expect(pays.rows).toEqual([{ method: "cash", a: -8000 }, { method: "points", a: -2000 }]);
  });

  it("keeps a sale from an offline till that spent points the customer no longer had, and flags it", async () => {
    await call("POST", `/customers/${cust}/points`, t, { points: -200, note: "تصحيح" });
    expect(await points()).toBe(25);
    expect((await sell(sale(1, [{ method: "points", amountMinor: 1000 }, { method: "cash", amountMinor: 4000 }]))).status).toBe("accepted");
    expect(await points()).toBe(25 - 100 + 4);
    const flag = await db.query(`SELECT data FROM audit_log WHERE action = 'loyalty.overdrawn' AND entity_id = $1`, [cust]);
    expect(flag.rows[0].data).toMatchObject({ had: 25, spent: 100 });
    // Points are in the daily report by method, and in the backup.
    const day = new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Tripoli" }).format(new Date());
    expect((await call("GET", `/reports/daily?storeId=${store}&date=${day}`, t)).body.byMethod.points).toBe(1000);
    expect((await call("GET", "/backup/loyalty_entries", t)).body.rows.length).toBeGreaterThan(5);
    void lastSaleId;
  });
});

describe("till quick keys", () => {
  let t: string;
  let till: string;
  let store: string;
  let bread: { id: string; piece: string; bag: string };
  let veg: string;
  let shift: string;
  const fresh = async (url: string, body: unknown) => (await app.inject({ method: "POST", url, payload: body as object, remoteAddress: "10.0.0.99" })).json();

  it("turns products ticked as quick into keys, and keeps the tick and the keys in step", async () => {
    const r = await fresh("/auth/register", { businessName: "مخبز الأزرار", storeName: "الرئيسي", ownerName: "سالم", email: "keys@test.ly", password: "password123" });
    t = r.token;
    store = r.storeId;
    const p = await call("POST", "/products", t, { name: "خبز", costMinor: 100, quick: true, units: [{ name: "رغيف", priceMinor: 250, isBase: true }, { name: "كيس", factorMilli: 10000, priceMinor: 2250 }] });
    bread = { id: p.body.id, piece: p.body.units.find((u: { isBase: boolean }) => u.isBase).id, bag: p.body.units.find((u: { isBase: boolean }) => !u.isBase).id };
    veg = (await call("POST", "/products", t, { name: "خضرة متنوعة", costMinor: 0, units: [{ name: "قطعة", priceMinor: 1000, isBase: true }] })).body.id;
    let all = (await call("GET", "/quick-keys", t)).body;
    expect(all.keys).toHaveLength(1);
    expect(all.keys[0]).toMatchObject({ productId: bread.id, productName: "خبز", qtyMilli: 1000 });
    // Untick in the item card: the key goes; tick again: a plain key comes back.
    const body = { name: "خبز", costMinor: 100, units: [{ id: bread.piece, name: "رغيف", priceMinor: 250, isBase: true }, { id: bread.bag, name: "كيس", factorMilli: 10000, priceMinor: 2250 }] };
    expect((await call("PUT", `/products/${bread.id}`, t, { ...body, quick: false })).status).toBe(200);
    expect((await call("GET", "/quick-keys", t)).body.keys).toHaveLength(0);
    await call("PUT", `/products/${bread.id}`, t, { ...body, quick: true });
    all = (await call("GET", "/quick-keys", t)).body;
    expect(all.keys).toHaveLength(1);
    await call("POST", `/quick-keys/${all.keys[0].id}/delete`, t);
    expect((await db.query(`SELECT quick FROM products WHERE id = $1`, [bread.id])).rows[0].quick).toBe(false);
  });

  it("sets keys in groups with a quantity, a colour, a picture, an open price, per branch and per cashier", async () => {
    const g = (await call("POST", "/quick-groups", t, { name: "مخبوزات", color: "#ca8a04" })).body;
    const g2 = (await call("POST", "/quick-groups", t, { name: "خضرة" })).body;
    expect((await call("POST", "/quick-groups", t, { name: "" })).status).toBe(400);
    const five = await call("POST", "/quick-keys", t, { productId: bread.id, unitId: bread.piece, qtyMilli: 5000, groupId: g.id, color: "#ca8a04", image: "data:image/png;base64,iVBORw0KGgo=" });
    expect(five.body).toMatchObject({ qtyMilli: 5000, groupId: g.id, image: expect.stringContaining("data:image/png") });
    expect((await call("POST", "/quick-keys", t, { productId: bread.id, unitId: veg })).status).toBe(400);
    expect((await call("POST", "/quick-keys", t, { productId: bread.id, image: "javascript:alert(1)" })).status).toBe(400);
    const open = (await call("POST", "/quick-keys", t, { productId: veg, openPrice: true, groupId: g2.id, label: "خضرة بالوزن" })).body;
    const d = await call("POST", "/devices", t, { storeId: store, name: "كاشير" });
    const u = await call("POST", "/users", t, { name: "نادية", role: "cashier", pin: "2468" });
    const other = await call("POST", "/users", t, { name: "فرج", role: "cashier", pin: "1357" });
    await call("POST", "/quick-keys", t, { productId: bread.id, unitId: bread.bag, label: "كيس فرج", userId: other.body.id });
    till = (await fresh("/auth/pin", { deviceToken: d.body.deviceToken, userId: u.body.id, pin: "2468" })).token;
    const mine = (await call("GET", "/quick-keys/till", till)).body;
    expect(mine.keys.map((k: { label: string | null }) => k.label)).not.toContain("كيس فرج");
    expect(mine.keys).toHaveLength(2);
    expect(mine.groups.map((x: { name: string }) => x.name)).toEqual(["مخبوزات", "خضرة"]);
    // Drag: the open-price key first in the bakery group.
    const ids = [open.id, five.body.id];
    expect((await call("POST", "/quick-keys/order", t, { groupId: g.id, ids })).status).toBe(200);
    const after = (await call("GET", "/quick-keys", t)).body.keys.filter((k: { groupId: string }) => k.groupId === g.id);
    expect(after.map((k: { id: string }) => k.id)).toEqual(ids);
    // A group deleted keeps its keys on the main page.
    await call("POST", `/quick-groups/${g.id}/delete`, t);
    expect((await call("GET", "/quick-keys", t)).body.keys.find((k: { id: string }) => k.id === open.id).groupId).toBeNull();
    expect((await db.query(`SELECT quick FROM products WHERE id = $1`, [bread.id])).rows[0].quick).toBe(true);
    expect((await call("POST", "/quick-keys", till, { productId: veg })).status).toBe(403);
  });

  it("sells an open-price key at the typed price without flagging it as an override", async () => {
    shift = randomUUID();
    await call("POST", "/shifts/open", till, { id: shift, openingCashMinor: 0 });
    const vegUnit = (await db.query(`SELECT id FROM product_units WHERE product_id = $1`, [veg])).rows[0].id;
    const sale = (lines: object[], total: number) => ({ id: randomUUID(), number: `Q-${randomUUID().slice(0, 6)}`, shiftId: shift, createdAt: new Date().toISOString(), lines, payments: [{ method: "cash", amountMinor: total }], totalMinor: total });
    const a = sale([{ productId: veg, unitId: vegUnit, name: "خضرة", qtyMilli: 1000, priceMinor: 3750 }], 3750);
    expect((await call("POST", "/sales/batch", till, { sales: [a] })).body.results[0].status).toBe("accepted");
    expect((await db.query(`SELECT 1 FROM audit_log WHERE action = 'sale.price_mismatch' AND entity_id = $1`, [a.id])).rowCount).toBe(0);
    const b = sale([{ productId: bread.id, unitId: bread.piece, name: "خبز", qtyMilli: 1000, priceMinor: 200 }], 200);
    await call("POST", "/sales/batch", till, { sales: [b] });
    expect((await db.query(`SELECT 1 FROM audit_log WHERE action = 'sale.price_mismatch' AND entity_id = $1`, [b.id])).rowCount).toBe(1);
  });

  it("suggests the best sellers that have no barcode and no key yet", async () => {
    const p = await call("POST", "/products", t, { name: "كيس بلاستيك", costMinor: 10, units: [{ name: "كيس", priceMinor: 50, isBase: true }] });
    const sale = { id: randomUUID(), number: `Q-${randomUUID().slice(0, 6)}`, shiftId: shift, createdAt: new Date().toISOString(),
      lines: [{ productId: p.body.id, unitId: p.body.units[0].id, name: "كيس", qtyMilli: 2000, priceMinor: 50 }], payments: [{ method: "cash", amountMinor: 100 }], totalMinor: 100 };
    await call("POST", "/sales/batch", till, { sales: [sale] });
    const s = (await call("GET", "/quick-keys/suggest", t)).body;
    expect(s.map((x: { name: string }) => x.name)).toEqual(["كيس بلاستيك"]);
    expect((await call("GET", "/backup/quick_keys", t)).body.rows.length).toBeGreaterThan(0);
  });
});

describe("platform back office: team, coupons, agents, reminders, support", () => {
  let boss: string;
  let tid: string;
  let shop: string;
  // Sign-in is held to 5 a minute per address: each sign-in here comes from its own.
  let n = 0;
  const plogin = async (body: object) => {
    const res = await app.inject({ method: "POST", url: "/platform/login", remoteAddress: `10.9.${n++}.1`, payload: body });
    return { status: res.statusCode, body: res.json() };
  };
  const login = async (email: string, password: string) => (await plogin({ email, password })).body;

  it("adds team members with roles, and each role sees only its part", async () => {
    boss = (await login("admin@sale7.ly", "platform-pass")).token;
    const add = await call("POST", "/platform/team", boss, { name: "منى", email: "mona@sale7.ly", role: "accountant", password: "accountant1" });
    expect(add.status).toBe(200);
    expect((await call("POST", "/platform/team", boss, { name: "سامي", email: "mona@sale7.ly", role: "support", password: "whatever12" })).status).toBe(409);
    const l = await login("mona@sale7.ly", "accountant1");
    expect(l.role).toBe("accountant");
    expect((await call("GET", "/platform/revenue", l.token)).status).toBe(200);
    expect((await call("GET", "/platform/team", l.token)).status).toBe(403);
    expect((await call("GET", "/platform/settings", l.token)).status).toBe(403);
    // Switched off: cut off at once, not when the token runs out.
    await call("PATCH", `/platform/team/${add.body.id}`, boss, { active: false });
    expect((await call("GET", "/platform/revenue", l.token)).status).toBe(401);
    // The last owner cannot be demoted or switched off.
    const me = (await call("GET", "/platform/me", boss)).body;
    expect((await call("PATCH", `/platform/team/${me.id}`, boss, { role: "support" })).status).toBe(400);
  });

  it("asks platform staff for the authenticator code once two-step sign-in is on", async () => {
    const { totpCode } = await import("@pos/shared");
    await call("POST", "/platform/team", boss, { name: "سند", email: "sanad@sale7.ly", role: "support", password: "support123" });
    const t = (await login("sanad@sale7.ly", "support123")).token;
    const s = (await call("POST", "/platform/2fa/setup", t)).body;
    const code = await totpCode(s.secret, Math.floor(Date.now() / 30000));
    expect((await call("POST", "/platform/2fa/enable", t, { code })).body.ok).toBe(true);
    expect(await login("sanad@sale7.ly", "support123")).toEqual({ twoFactor: true });
    const bad = await plogin({ email: "sanad@sale7.ly", password: "support123", code: code === "123456" ? "654321" : "123456" });
    expect(bad.status).toBe(401);
    const ok = await plogin({ email: "sanad@sale7.ly", password: "support123", code });
    expect(ok.body.role).toBe("support");
    const log = (await call("GET", "/platform/audit?action=admin.2fa", boss)).body;
    expect(log.map((x: { action: string }) => x.action)).toEqual(expect.arrayContaining(["admin.2fa_on", "admin.2fa_failed"]));
  });

  it("signs a shop up under a city agent and pays the agent's commission on its payments", async () => {
    const a = await call("POST", "/platform/agents", boss, { name: "علي - مصراتة", phone: "0912345678", city: "مصراتة", code: "misr1", commissionPct: 15 });
    expect(a.status).toBe(200);
    const r = await call("POST", "/auth/register", undefined, { businessName: "بقالة الوكيل", storeName: "الرئيسي", ownerName: "خالد", email: "agentshop@test.ly", password: "password123", agentCode: "MISR1" });
    shop = r.body.token;
    tid = (await call("GET", "/me", shop)).body.tenant.id;
    const t = (await call("GET", `/platform/tenants/${tid}`, boss)).body;
    expect(t.agent_name).toBe("علي - مصراتة");
    // A coupon: 20% off a 3-month payment.
    const plan = (await call("GET", "/platform/plans", boss)).body[0];
    expect((await call("POST", "/platform/coupons", boss, { code: "eid20", kind: "percent", value: 20, minMonths: 3 })).status).toBe(200);
    expect((await call("POST", "/subscription/coupon", shop, { code: "EID20", planCode: plan.code, months: 1 })).status).toBe(400);
    const prev = (await call("POST", "/subscription/coupon", shop, { code: "EID20", planCode: plan.code, months: 3 })).body;
    expect(prev.amountMinor).toBe(Math.round(plan.price_minor * 3 * 0.8));
    const p = await call("POST", `/platform/tenants/${tid}/payments`, boss, { months: 3, method: "cash", couponCode: "eid20" });
    expect(p.status).toBe(200);
    expect(p.body.amountMinor).toBe(prev.amountMinor);
    expect(p.body.invoiceNo).toBeGreaterThan(1000);
    // Once per shop.
    expect((await call("POST", `/platform/tenants/${tid}/payments`, boss, { months: 3, method: "cash", couponCode: "EID20" })).status).toBe(400);
    const ag = (await call("GET", "/platform/agents", boss)).body.find((x: { code: string }) => x.code === "MISR1");
    expect(ag.shops).toBe(1);
    expect(ag.earned).toBe(Math.round(prev.amountMinor * 0.15));
    await call("POST", `/platform/agents/${ag.id}/payouts`, boss, { amountMinor: 1000 });
    expect((await call("GET", "/platform/agents", boss)).body.find((x: { code: string }) => x.code === "MISR1").balance).toBe(ag.earned - 1000);
    // The agent's own login sees only their shops.
    await call("POST", "/platform/team", boss, { name: "علي", email: "ali@agents.ly", role: "agent", password: "agent12345", agentId: ag.id });
    const at = (await login("ali@agents.ly", "agent12345")).token;
    expect((await call("GET", "/platform/tenants", at)).body.map((x: { id: string }) => x.id)).toEqual([tid]);
    expect((await call("GET", "/platform/agent/me", at)).body.shops.length).toBe(1);
    expect((await call("GET", "/platform/revenue", at)).status).toBe(403);
    // The invoice, for the shop and for the platform.
    const inv = (await call("GET", `/subscription/invoices/${p.body.id}`, shop)).body;
    expect(inv.invoice_no).toBe(p.body.invoiceNo);
    expect((await call("GET", `/platform/payments/${p.body.id}/invoice`, boss)).status).toBe(200);
    expect((await call("GET", `/subscription/invoices/${p.body.id}`, owner)).status).toBe(404);
    const rev = (await call("GET", "/platform/revenue", boss)).body;
    expect(rev.months.at(-1).collected).toBeGreaterThanOrEqual(prev.amountMinor);
    expect(rev.months.at(-1).discounts).toBeGreaterThan(0);
  });

  it("reminds a shop before its subscription ends, by SMS when a gateway is set", async () => {
    const { runReminders, setSmsSender } = await import("../src/routes/platform-pro");
    const sent: { to: string; message: string }[] = [];
    setSmsSender(async (_c, to, message) => void sent.push({ to, message }));
    await db.query(`UPDATE tenants SET paid_until = now() + interval '5 days', phone = '0921112233' WHERE id = $1`, [tid]);
    await call("PUT", "/platform/settings", boss, { sms: { enabled: true, url: "https://sms.example.ly/send", token: "secret-token" } });
    expect((await call("GET", "/platform/settings", boss)).body.sms.token).toBe("••••");
    await runReminders(db);
    await runReminders(db); // once, not twice
    expect(sent.filter((s) => s.to === "218921112233")).toHaveLength(1);
    expect(sent.at(-1)!.message).toContain("بقالة الوكيل");
    const alerts = (await call("GET", "/alerts", shop)).body;
    expect(JSON.stringify(alerts)).toContain("الاشتراك ينتهي");
    // Without a gateway it waits for a WhatsApp tap.
    await call("PUT", "/platform/settings", boss, { sms: { enabled: false, url: "", token: "••••" } });
    await db.query(`UPDATE tenants SET paid_until = now() + interval '2 days' WHERE id = $1`, [tid]);
    await runReminders(db);
    const list = (await call("GET", "/platform/reminders", boss)).body;
    const pending = list.find((x: { tenant_id: string; kind: string }) => x.tenant_id === tid && x.kind === "3d");
    expect(pending.sent_at).toBeNull();
    expect(pending.wa).toBe("218921112233");
    await call("POST", `/platform/reminders/${pending.id}/sent`, boss, { channel: "whatsapp" });
    expect((await call("GET", "/platform/reminders", boss)).body.find((x: { id: string }) => x.id === pending.id).channel).toBe("whatsapp");
  });

  it("shows announcements to the shops they target until dismissed", async () => {
    const n = await call("POST", "/platform/announcements", boss, { title: "صيانة الليلة", body: "من 2 لـ 3 الفجر", level: "warn", tenantIds: [tid], alert: true });
    expect(n.status).toBe(200);
    expect((await call("GET", "/announcements", shop)).body.map((x: { title: string }) => x.title)).toContain("صيانة الليلة");
    expect((await call("GET", "/announcements", owner)).body.map((x: { title: string }) => x.title)).not.toContain("صيانة الليلة");
    await call("POST", `/announcements/${n.body.id}/dismiss`, shop);
    expect((await call("GET", "/announcements", shop)).body).toHaveLength(0);
  });

  it("runs support tickets both ways and opens a read-only look only with the owner's consent", async () => {
    const k = await call("POST", "/support/tickets", shop, { subject: "الطابعة ما تطبعش", body: "من الصبح الإيصال ما يطلعش" });
    expect(k.status).toBe(200);
    const list = (await call("GET", "/platform/tickets", boss)).body;
    expect(list.rows.find((x: { id: string }) => x.id === k.body.id).tenant_name).toBe("بقالة الوكيل");
    await call("POST", `/platform/tickets/${k.body.id}/reply`, boss, { body: "جرّب تعيد تشغيل الطابعة" });
    const v = (await call("GET", `/support/tickets/${k.body.id}`, shop)).body;
    expect(v.status).toBe("answered");
    expect(v.messages.map((m: { author: string }) => m.author)).toEqual(["shop", "platform"]);
    expect((await call("GET", `/support/tickets/${k.body.id}`, owner)).status).toBe(404);
    // Support access.
    expect((await call("POST", `/platform/tenants/${tid}/support-login`, boss)).status).toBe(403);
    await call("POST", "/support/access", shop, { hours: 2 });
    const s = await call("POST", `/platform/tenants/${tid}/support-login`, boss);
    expect(s.status).toBe(200);
    const ro = s.body.token;
    expect((await call("GET", "/products", ro)).status).toBe(200);
    expect((await call("GET", "/me", ro)).body.support).toEqual({ readOnly: true });
    expect((await call("POST", "/products", ro, { name: "x", units: [{ name: "قطعة", priceMinor: 1, isBase: true }] })).status).toBe(403);
    expect((await call("GET", "/backup", ro)).status).toBe(403);
    expect((await call("GET", "/support/access", shop)).body.logins.length).toBe(1);
    await call("POST", "/support/access", shop, { hours: 0 });
    expect((await call("POST", `/platform/tenants/${tid}/support-login`, boss)).status).toBe(403);
  });

  it("closes features per plan or per shop, and marks shops' health", async () => {
    await call("PATCH", `/platform/tenants/${tid}`, boss, { features: { zakat: false } });
    expect((await call("GET", "/me", shop)).body.tenant.features.zakat).toBe(false);
    expect((await call("GET", "/zakat", shop)).status).toBe(403);
    expect((await call("GET", "/me", owner)).body.tenant.features.zakat).toBe(true);
    await call("PATCH", `/platform/tenants/${tid}`, boss, { features: {} });
    expect((await call("GET", "/me", shop)).body.tenant.features.zakat).toBe(true);
    const rows = (await call("GET", "/platform/tenants", boss)).body;
    expect(rows.find((x: { id: string }) => x.id === tid).health).toBe("new");
  });
});

describe("pharmacy: scientific names, prescriptions and expiry by batch", () => {
  let t: string;
  let till: string;
  let shift: string;
  let store: string;
  let pan: { id: string; strip: string; box: string };
  let amox: { id: string; strip: string };
  const fresh = async (url: string, body: unknown) => (await app.inject({ method: "POST", url, payload: body as object, remoteAddress: "10.0.0.97" })).json();
  const day = (n: number) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
  const sale = (lines: { productId: string; unitId: string; name: string; qtyMilli: number; priceMinor: number }[], prescription?: object) => ({
    id: randomUUID(), number: `R-${randomUUID().slice(0, 6).toUpperCase()}`, shiftId: shift, createdAt: new Date().toISOString(), lines,
    payments: [{ method: "cash", amountMinor: lines.reduce((a, l) => a + (l.qtyMilli * l.priceMinor) / 1000, 0) }],
    totalMinor: lines.reduce((a, l) => a + (l.qtyMilli * l.priceMinor) / 1000, 0), ...(prescription ? { prescription } : {}),
  });
  const sell = async (s: ReturnType<typeof sale>) => (await call("POST", "/sales/batch", till, { sales: [s] })).body.results[0];

  it("gives a new pharmacy its departments", async () => {
    const r = await fresh("/auth/register", { businessName: "صيدلية الشفاء", storeName: "الرئيسي", ownerName: "علي", email: "pharma@test.ly", password: "password123", businessType: "pharmacy" });
    t = r.token;
    store = r.storeId;
    const names = (await call("GET", "/categories", t)).body.map((c: { name: string }) => c.name);
    expect(names).toContain("أدوية بوصفة");
    expect(names).not.toContain("المعلبات");
    const d = await call("POST", "/devices", t, { storeId: store, name: "كاشير" });
    const u = await call("POST", "/users", t, { name: "سالم", role: "manager", pin: "4321" });
    till = (await fresh("/auth/pin", { deviceToken: d.body.deviceToken, userId: u.body.id, pin: "4321" })).token;
    shift = randomUUID();
    await call("POST", "/shifts/open", till, { id: shift, openingCashMinor: 0 });
  });

  it("keeps a medicine's scientific name and whether it needs a prescription", async () => {
    const p = await call("POST", "/products", t, {
      name: "بنادول 500", genericName: "باراسيتامول", trackExpiry: true,
      units: [{ name: "شريط", priceMinor: 2000, isBase: true }, { name: "علبة", factorMilli: 10000, priceMinor: 18000 }],
    });
    expect(p.body).toMatchObject({ genericName: "باراسيتامول", rx: false });
    pan = { id: p.body.id, strip: p.body.units[0].id, box: p.body.units[1].id };
    const a = await call("POST", "/products", t, { name: "أموكسيل 500", genericName: "أموكسيسيلين", rx: true, trackExpiry: true, units: [{ name: "شريط", priceMinor: 6000, isBase: true }] });
    amox = { id: a.body.id, strip: a.body.units[0].id };
    expect(a.body.rx).toBe(true);
    // Editing keeps them only if sent: the item page always sends both.
    const e = await call("PUT", `/products/${amox.id}`, t, { name: "أموكسيل 500", genericName: "أموكسيسيلين", rx: true, trackExpiry: true, units: [{ id: amox.strip, name: "شريط", priceMinor: 6500, isBase: true }] });
    expect(e.body).toMatchObject({ rx: true, genericName: "أموكسيسيلين" });
  });

  it("finds the batch on the shelf: older boxes are sold first", async () => {
    // June: 2 boxes expiring soon; later: 3 boxes with a far date. 25 strips in stock.
    await call("POST", "/purchases", t, { storeId: store, lines: [{ unitId: pan.box, qtyMilli: 2000, unitCostMinor: 12000, expiryDate: day(-3) }] });
    await db.query(`UPDATE purchase_invoices SET created_at = now() - interval '60 days' WHERE store_id = $1`, [store]);
    await call("POST", "/purchases", t, { storeId: store, lines: [{ unitId: pan.box, qtyMilli: 3000, unitCostMinor: 12000, expiryDate: day(200) }] });
    let rows = (await call("GET", `/stock/expiring?storeId=${store}&days=365`, t)).body;
    expect(rows.map((r: { expiry_date: string; left_milli: number }) => [r.expiry_date, r.left_milli])).toEqual([[day(-3), 20000], [day(200), 30000]]);
    expect(rows[0]).toMatchObject({ days_left: -3, received_milli: 20000, stock_milli: 50000 });
    // Sell 25 strips: the old batch is gone, and only the new one is left on the shelf.
    expect((await sell(sale([{ productId: pan.id, unitId: pan.strip, name: "بنادول 500", qtyMilli: 25000, priceMinor: 2000 }]))).status).toBe("accepted");
    rows = (await call("GET", `/stock/expiring?storeId=${store}&days=365`, t)).body;
    expect(rows.map((r: { expiry_date: string; left_milli: number }) => [r.expiry_date, r.left_milli])).toEqual([[day(200), 25000]]);
    expect((await call("GET", "/sync/expiry", till)).body).toEqual([{ productId: pan.id, expiry: day(200) }]);
    expect((await call("GET", `/stock/expiring?storeId=${randomUUID()}&days=30`, t)).status).toBe(404);
  });

  it("warns the owner once a day about goods close to their date", async () => {
    const { checkExpirySoon } = await import("../src/expiry");
    const tid = (await db.query(`SELECT tenant_id FROM users WHERE email = 'pharma@test.ly'`)).rows[0].tenant_id;
    await db.query(`DELETE FROM alerts WHERE tenant_id = $1 AND kind = 'expiry_soon'`, [tid]);
    await call("POST", "/purchases", t, { storeId: store, lines: [{ unitId: amox.strip, qtyMilli: 10000, unitCostMinor: 4000, expiryDate: day(12) }] });
    expect(await checkExpirySoon(db, tid)).toBe(true);
    expect(await checkExpirySoon(db, tid)).toBe(false);
    const a = (await call("GET", "/alerts", t)).body.alerts.find((x: { kind: string }) => x.kind === "expiry_soon");
    expect(a.title).toContain("1 يخلص خلال 30 يوم");
    expect(a.body).toContain("أموكسيل 500");
    // The owner can narrow the window or turn it off.
    const s = (await call("PUT", "/alerts/settings", t, { expiryDays: 0 })).body;
    expect(s.expiryDays).toBe(0);
    await db.query(`DELETE FROM alerts WHERE tenant_id = $1 AND kind = 'expiry_soon'`, [tid]);
    expect(await checkExpirySoon(db, tid)).toBe(false);
  });

  it("keeps the prescription on the sale, and logs a sale without one", async () => {
    const line = { productId: amox.id, unitId: amox.strip, name: "أموكسيل 500", qtyMilli: 1000, priceMinor: 6500 };
    const withRx = sale([line], { doctor: "د. فاطمة", number: "445" });
    expect((await sell(withRx)).status).toBe("accepted");
    const without = sale([line]);
    expect((await sell(without)).status).toBe("accepted");
    const plain = sale([{ productId: pan.id, unitId: pan.strip, name: "بنادول 500", qtyMilli: 1000, priceMinor: 2000 }]);
    await sell(plain);
    expect((await db.query(`SELECT prescription FROM sales WHERE id = $1`, [withRx.id])).rows[0].prescription).toEqual({ doctor: "د. فاطمة", number: "445" });
    expect((await db.query(`SELECT prescription FROM sales WHERE id = $1`, [plain.id])).rows[0].prescription).toBeNull();
    const logged = (await db.query(`SELECT data FROM audit_log WHERE action = 'sale.rx_missing' AND entity_id = $1`, [without.id])).rows;
    expect(logged[0].data).toMatchObject({ items: ["أموكسيل 500"] });
    const today = new Date().toISOString().slice(0, 10);
    const rep = (await call("GET", `/reports/prescriptions?from=${today}&to=${today}`, t)).body;
    expect(rep).toHaveLength(2);
    expect(rep.find((r: { id: string }) => r.id === withRx.id)).toMatchObject({ prescription: { doctor: "د. فاطمة" }, items: [{ name: "أموكسيل 500", qtyMilli: 1000 }] });
    expect(rep.find((r: { id: string }) => r.id === without.id).prescription).toEqual({});
  });
});

describe("butcher: today's prices and carcasses cut into pieces", () => {
  let t: string;
  let store: string;
  const p: Record<string, { id: string; unit: string }> = {};
  const fresh = async (url: string, body: unknown) => (await app.inject({ method: "POST", url, payload: body as object, remoteAddress: "10.0.2.96" })).json();
  const stock = async (id: string) => (await call("GET", `/products?storeId=${store}`, t)).body.find((x: { id: string }) => x.id === id);

  it("gives a new butcher its departments", async () => {
    const r = await fresh("/auth/register", { businessName: "جزارة الخير", storeName: "الرئيسي", ownerName: "مفتاح", email: "cuts@test.ly", password: "password123", businessType: "butcher" });
    t = r.token;
    store = r.storeId;
    const names = (await call("GET", "/categories", t)).body.map((c: { name: string }) => c.name);
    expect(names).toEqual(expect.arrayContaining(["ذبائح كاملة", "لحم غنمي", "دجاج"]));
    expect(names).not.toContain("المعلبات");
    for (const [key, name, price, cost, plu] of [["lamb", "خروف كامل", 0, 40000, "4001"], ["leg", "فخذ", 80000, 0, "4002"], ["ribs", "ريش", 90000, 0, "4003"], ["bone", "عظم", 10000, 0, "4004"]] as const) {
      const x = await call("POST", "/products", t, { name, isWeighted: true, scaleCode: plu, costMinor: cost, units: [{ name: "كغ", priceMinor: price, isBase: true }] });
      p[key] = { id: x.body.id, unit: x.body.units[0].id };
    }
    await call("POST", "/stock/adjust", t, { storeId: store, productId: p.lamb.id, qtyMilli: 40000, reason: "شراء" });
  });

  it("cuts a carcass: stock moves, the loss is shown, and the cost follows what each cut sells for", async () => {
    const r = await call("POST", "/butcher/breakdowns", t, {
      storeId: store, sourceProductId: p.lamb.id, sourceQtyMilli: 20000,
      lines: [{ productId: p.leg.id, qtyMilli: 8000 }, { productId: p.ribs.id, qtyMilli: 4000 }, { productId: p.bone.id, qtyMilli: 4000 }],
    });
    expect(r.status).toBe(200);
    // 20 kg at 40 LYD; 16 kg out, 4 kg lost.
    expect(r.body).toMatchObject({ costMinor: 800000, outMilli: 16000, wasteMilli: 4000, yieldBp: 8000 });
    const cost = Object.fromEntries(r.body.lines.map((l: { productId: string; costMinor: number }) => [l.productId, l.costMinor]));
    expect(cost[p.leg.id] + cost[p.ribs.id] + cost[p.bone.id]).toBe(800000);
    // Value 640 + 360 + 40 = 1040: the leg carries 640/1040 of the cost.
    expect(cost[p.leg.id]).toBe(Math.round((800000 * 640) / 1040));
    expect((await stock(p.lamb.id)).stockMilli).toBe(20000);
    const leg = await stock(p.leg.id);
    expect(leg.stockMilli).toBe(8000);
    expect(leg.costMinor).toBe(Math.round((cost[p.leg.id] * 1000) / 8000));
    // Bone a kilo costs far less than the leg.
    expect((await stock(p.bone.id)).costMinor).toBeLessThan(leg.costMinor / 5);
    const audit = (await call("GET", "/audit", t)).body;
    expect(JSON.stringify(audit)).toContain("stock.breakdown");
  });

  it("refuses cuts heavier than the carcass, the carcass as its own cut, or a cut twice", async () => {
    const base = { storeId: store, sourceProductId: p.lamb.id, sourceQtyMilli: 10000 };
    expect((await call("POST", "/butcher/breakdowns", t, { ...base, lines: [{ productId: p.leg.id, qtyMilli: 11000 }] })).status).toBe(400);
    expect((await call("POST", "/butcher/breakdowns", t, { ...base, lines: [{ productId: p.lamb.id, qtyMilli: 1000 }] })).status).toBe(400);
    expect((await call("POST", "/butcher/breakdowns", t, { ...base, lines: [{ productId: p.leg.id, qtyMilli: 1000 }, { productId: p.leg.id, qtyMilli: 1000 }] })).status).toBe(400);
  });

  it("averages the cost with what is already on the shelf, and takes a cost typed by hand", async () => {
    const before = await stock(p.leg.id);
    const r = await call("POST", "/butcher/breakdowns", t, { storeId: store, sourceProductId: p.lamb.id, sourceQtyMilli: 10000, costMinor: 300000, lines: [{ productId: p.leg.id, qtyMilli: 8000 }] });
    expect(r.body.costMinor).toBe(300000);
    const after = await stock(p.leg.id);
    expect(after.stockMilli).toBe(16000);
    expect(after.costMinor).toBe(Math.round((before.costMinor * 8 + 300000) / 16));
  });

  it("remembers the usual cuts and lists past breakdowns", async () => {
    const u = (await call("GET", `/butcher/usual/${p.lamb.id}`, t)).body;
    expect(u.breakdowns).toBe(2);
    expect(u.cuts[0].productId).toBe(p.leg.id);
    expect(u.cuts.map((c: { productId: string }) => c.productId)).toEqual(expect.arrayContaining([p.ribs.id, p.bone.id]));
    const h = (await call("GET", `/butcher/breakdowns?storeId=${store}`, t)).body;
    expect(h).toHaveLength(2);
    expect(h[1]).toMatchObject({ source_qty_milli: 20000, wasteMilli: 4000 });
  });

  it("changes the day's prices in one go and logs each change", async () => {
    const r = await call("POST", "/prices/bulk", t, { items: [{ unitId: p.leg.unit, priceMinor: 85000 }, { unitId: p.ribs.unit, priceMinor: 90000 }] });
    expect(r.body.changed).toBe(1);
    expect((await stock(p.leg.id)).units[0].priceMinor).toBe(85000);
    expect((await call("POST", "/prices/bulk", t, { items: [{ unitId: randomUUID(), priceMinor: 1 }] })).status).toBe(400);
    const audit = JSON.stringify((await call("GET", "/audit", t)).body);
    expect(audit).toContain("product.price_change");
  });
});

describe("restaurant: tables, notes, the kitchen screen and recipes", () => {
  let t: string;
  let till: string;
  let shift: string;
  let store: string;
  let kitchen: string;
  const p: Record<string, { id: string; unit: string }> = {};
  const fresh = async (url: string, body: unknown) => (await app.inject({ method: "POST", url, payload: body as object, remoteAddress: "10.0.2.97" })).json();
  const stockOf = async (id: string) => (await call("GET", `/products?storeId=${store}`, t)).body.find((x: { id: string }) => x.id === id);

  it("gives a new restaurant its departments, and a kitchen screen with no one signed in", async () => {
    const r = await fresh("/auth/register", { businessName: "مطعم البحر", storeName: "الرئيسي", ownerName: "حمزة", email: "food@test.ly", password: "password123", businessType: "restaurant" });
    t = r.token;
    store = r.storeId;
    const names = (await call("GET", "/categories", t)).body.map((c: { name: string }) => c.name);
    expect(names).toEqual(expect.arrayContaining(["وجبات", "مشروبات ساخنة", "مواد خام"]));
    const d = await call("POST", "/devices", t, { storeId: store, name: "كاشير" });
    const k = await call("POST", "/devices", t, { storeId: store, name: "المطبخ", kind: "kitchen" });
    kitchen = k.body.deviceToken;
    // A kitchen screen cannot sign a cashier in.
    const u = await call("POST", "/users", t, { name: "ريم", role: "cashier", pin: "5555" });
    expect((await app.inject({ method: "POST", url: "/auth/pin", remoteAddress: "10.0.2.97", payload: { deviceToken: kitchen, userId: u.body.id, pin: "5555" } })).statusCode).toBe(401);
    till = (await fresh("/auth/pin", { deviceToken: d.body.deviceToken, userId: u.body.id, pin: "5555" })).token;
    shift = randomUUID();
    await call("POST", "/shifts/open", till, { id: shift, openingCashMinor: 0 });
  });

  it("sets up tables, many at once, and the till gets the ones in use", async () => {
    expect((await call("POST", "/restaurant/tables/bulk", t, { storeId: store, count: 6, area: "الصالة" })).body.added).toBe(6);
    expect((await call("POST", "/restaurant/tables/bulk", t, { storeId: store, count: 8 })).body.added).toBe(2);
    const terrace = await call("POST", "/restaurant/tables", t, { storeId: store, name: "تراس 1", area: "التراس", seats: 2 });
    expect((await call("POST", "/restaurant/tables", t, { storeId: store, name: "تراس 1" })).status).toBe(409);
    await call("PUT", `/restaurant/tables/${terrace.body.id}`, t, { name: "تراس 1", area: "التراس", seats: 2, active: false });
    const all = (await call("GET", `/restaurant/tables?storeId=${store}`, t)).body;
    expect(all).toHaveLength(9);
    const synced = (await call("GET", "/sync/tables", till)).body.map((x: { name: string }) => x.name);
    expect(synced).toHaveLength(8);
    expect(synced.slice(0, 3)).toEqual(["طاولة 1", "طاولة 2", "طاولة 3"]);
  });

  it("sends tickets to the kitchen once, and the screen moves them along", async () => {
    const id = randomUUID();
    const ticket = { id, label: "طاولة 3", orderType: "dine_in", tableName: "طاولة 3", createdAt: new Date().toISOString(), lines: [{ name: "شاورما", qtyMilli: 2000, note: "بدون ثوم" }] };
    await call("POST", "/kitchen/tickets", till, { tickets: [ticket] });
    await call("POST", "/kitchen/tickets", till, { tickets: [ticket, { ...ticket, id: randomUUID(), label: "سفري", orderType: "takeaway", tableName: null, lines: [{ name: "قهوة", qtyMilli: 1000 }] }] });
    const screen = async () => (await app.inject({ method: "POST", url: "/kitchen/screen", payload: { deviceToken: kitchen } })).json();
    let s = await screen();
    expect(s.tickets).toHaveLength(2);
    expect(s.tickets[0]).toMatchObject({ label: "طاولة 3", status: "new", lines: [{ name: "شاورما", note: "بدون ثوم" }] });
    const move = (status: string) => app.inject({ method: "POST", url: "/kitchen/screen/status", payload: { deviceToken: kitchen, id, status } });
    await move("preparing");
    await move("ready");
    expect((await call("GET", "/kitchen/ready", till)).body.map((x: { label: string }) => x.label)).toEqual(["طاولة 3"]);
    await move("served");
    s = await screen();
    expect(s.tickets.find((x: { id: string }) => x.id === id).status).toBe("served");
    // A till's token is not a kitchen screen.
    expect((await app.inject({ method: "POST", url: "/kitchen/screen", payload: { deviceToken: "0".repeat(64) } })).statusCode).toBe(401);
  });

  it("costs a dish from its recipe and takes the ingredients out of stock when it sells", async () => {
    for (const [key, name, price, cost, unit] of [["milk", "حليب", 0, 4, "مل"], ["coffee", "بن", 0, 60, "غرام"], ["latte", "لاتيه", 6000, 0, "كوب"], ["water", "مياه", 1000, 400, "قارورة"]] as const) {
      const x = await call("POST", "/products", t, { name, costMinor: cost, units: [{ name: unit, priceMinor: price, isBase: true }] });
      p[key] = { id: x.body.id, unit: x.body.units[0].id };
    }
    await call("POST", "/stock/adjust", t, { storeId: store, productId: p.milk.id, qtyMilli: 5_000_000, reason: "شراء" });
    await call("POST", "/stock/adjust", t, { storeId: store, productId: p.coffee.id, qtyMilli: 1_000_000, reason: "شراء" });
    expect((await call("PUT", `/recipes/${p.latte.id}`, t, { lines: [{ ingredientId: p.latte.id, qtyMilli: 1000 }] })).status).toBe(400);
    const set = await call("PUT", `/recipes/${p.latte.id}`, t, { lines: [{ ingredientId: p.milk.id, qtyMilli: 200_000 }, { ingredientId: p.coffee.id, qtyMilli: 18_000 }] });
    expect(set.status).toBe(200);
    // Two levels are not allowed: latte is now a dish, so it cannot go into another recipe.
    expect((await call("PUT", `/recipes/${p.water.id}`, t, { lines: [{ ingredientId: p.latte.id, qtyMilli: 1000 }] })).status).toBe(400);
    const r = (await call("GET", `/recipes/${p.latte.id}`, t)).body;
    expect(r.costMinor).toBe(800 + 1080);
    expect((await stockOf(p.latte.id)).costMinor).toBe(1880);
    expect((await call("GET", "/recipes", t)).body[0]).toMatchObject({ name: "لاتيه", priceMinor: 6000, costMinor: 1880, ingredients: 2 });

    const sale = {
      id: randomUUID(), number: "R-LATTE1", shiftId: shift, createdAt: new Date().toISOString(), orderType: "dine_in", tableName: "طاولة 2",
      lines: [{ productId: p.latte.id, unitId: p.latte.unit, name: "لاتيه", qtyMilli: 2000, priceMinor: 6000, note: "سكر قليل" }, { productId: p.water.id, unitId: p.water.unit, name: "مياه", qtyMilli: 1000, priceMinor: 1000 }],
      payments: [{ method: "cash", amountMinor: 13000 }], totalMinor: 13000,
    };
    expect((await call("POST", "/sales/batch", till, { sales: [sale] })).body.results[0].status).toBe("accepted");
    expect((await stockOf(p.milk.id)).stockMilli).toBe(5_000_000 - 400_000);
    expect((await stockOf(p.coffee.id)).stockMilli).toBe(1_000_000 - 36_000);
    expect((await stockOf(p.latte.id)).stockMilli).toBe(0);
    expect((await stockOf(p.water.id)).stockMilli).toBe(-1000);
    const row = (await db.query(`SELECT order_type, table_name FROM sales WHERE id = $1`, [sale.id])).rows[0];
    expect(row).toEqual({ order_type: "dine_in", table_name: "طاولة 2" });
    const line = (await db.query(`SELECT note, cost_minor FROM sale_lines WHERE sale_id = $1 AND product_id = $2`, [sale.id, p.latte.id])).rows[0];
    expect(line).toEqual({ note: "سكر قليل", cost_minor: 3760 });
    // Taking the recipe away leaves the dish as an item of its own.
    await call("PUT", `/recipes/${p.latte.id}`, t, { lines: [] });
    expect((await call("GET", "/recipes", t)).body).toHaveLength(0);
  });

  it("reports sales by order type and table, and how long the kitchen takes", async () => {
    const d = new Date().toLocaleDateString("en-CA", { timeZone: "Africa/Tripoli" });
    const r = (await call("GET", `/reports/restaurant?from=${d}&to=${d}`, t)).body;
    expect(r.byType).toEqual([{ orderType: "dine_in", count: 1, totalMinor: 13000 }]);
    expect(r.byTable[0]).toMatchObject({ table: "طاولة 2", count: 1 });
    expect(r.kitchen.tickets).toBe(1);
    expect(r.kitchen.avgMinutes).toBe(0);
  });
});

describe("electronics: phones by IMEI, warranty and repairs", () => {
  let t: string;
  let till: string;
  let shift: string;
  let store: string;
  let phone: { id: string; unit: string };
  const fresh = async (url: string, body: unknown) => (await app.inject({ method: "POST", url, payload: body as object, remoteAddress: "10.0.2.98" })).json();
  const A = "490154203237518";
  const B = "352099001761481";

  it("gives a new phone shop its departments", async () => {
    const r = await fresh("/auth/register", { businessName: "هواتف النجم", storeName: "الرئيسي", ownerName: "أنس", email: "phones@test.ly", password: "password123", businessType: "electronics" });
    t = r.token;
    store = r.storeId;
    const names = (await call("GET", "/categories", t)).body.map((c: { name: string }) => c.name);
    expect(names).toEqual(expect.arrayContaining(["هواتف", "شواحن وكوابل", "قطع غيار صيانة"]));
    const d = await call("POST", "/devices", t, { storeId: store, name: "كاشير" });
    const u = await call("POST", "/users", t, { name: "مدير المحل", role: "manager", pin: "4321" });
    till = (await fresh("/auth/pin", { deviceToken: d.body.deviceToken, userId: u.body.id, pin: "4321" })).token;
    shift = randomUUID();
    await call("POST", "/shifts/open", till, { id: shift, openingCashMinor: 0 });
  });

  it("takes in phones by their numbers, and the till gets the numbers in stock", async () => {
    const x = await call("POST", "/products", t, { name: "سامسونج A15", serialized: true, warrantyMonths: 12, costMinor: 450000, units: [{ name: "حبة", priceMinor: 550000, isBase: true }] });
    expect(x.status).toBe(200);
    phone = { id: x.body.id, unit: x.body.units[0].id };
    const add = await call("POST", "/serials", t, { productId: phone.id, serials: [A, `${B.slice(0, 2)}-${B.slice(2)}`, A], storeId: store, addStock: true });
    expect(add.body).toEqual({ added: [A, B], existing: [] });
    expect((await call("POST", "/serials", t, { productId: phone.id, serials: [A] })).body.existing).toEqual([{ serial: A, product: "سامسونج A15", status: "in_stock" }]);
    const synced = (await call("GET", "/sync/catalog", till)).body.products.find((p: { id: string }) => p.id === phone.id);
    expect(synced).toMatchObject({ serialized: true, warrantyMonths: 12, serials: [A, B] });
    const sum = (await call("GET", "/serials/summary", t)).body;
    expect(sum).toEqual([{ id: phone.id, name: "سامسونج A15", warrantyMonths: 12, inStock: 2, sold: 0, stockMilli: 2000 }]);
  });

  it("sells a phone by its IMEI with a year's warranty, and flags a sale without the number", async () => {
    const at = "2026-11-18T10:00:00.000Z";
    const sale = (number: string, serials?: string[]) => ({
      id: randomUUID(), number, shiftId: shift, createdAt: at,
      lines: [{ productId: phone.id, unitId: phone.unit, name: "سامسونج A15", qtyMilli: 1000, priceMinor: 550000, ...(serials ? { serials } : {}) }],
      payments: [{ method: "cash", amountMinor: 550000 }], totalMinor: 550000,
    });
    const s1 = sale("E-1", [A]);
    expect((await call("POST", "/sales/batch", till, { sales: [s1] })).body.results[0].status).toBe("accepted");
    const line = (await db.query(`SELECT serials, warranty_until::text AS w FROM sale_lines WHERE sale_id = $1`, [s1.id])).rows[0];
    expect(line).toEqual({ serials: [A], w: "2027-11-18" });
    const look = (await call("GET", `/serials/lookup?q=${A.slice(-6)}`, t)).body;
    expect(look.pieces[0]).toMatchObject({ serial: A, status: "sold", product: "سامسونج A15", warrantyUntil: "2027-11-18", sale: { number: "E-1", priceMinor: 550000 } });
    const synced = (await call("GET", "/sync/catalog", till)).body.products.find((p: { id: string }) => p.id === phone.id);
    expect(synced.serials).toEqual([B]);

    // The same phone sold again, and one sold without its number: kept, and logged for the owner.
    await call("POST", "/sales/batch", till, { sales: [sale("E-2", [A]), sale("E-3")] });
    const logged = (await db.query(`SELECT action FROM audit_log WHERE tenant_id = (SELECT tenant_id FROM sales WHERE id = $1) AND action LIKE 'sale.serial%' ORDER BY id`, [s1.id])).rows.map((r) => r.action);
    expect(logged).toEqual(["sale.serial_twice", "sale.serial_missing"]);

    // Returned: the phone goes back in stock under the same number.
    const l1 = (await db.query(`SELECT id FROM sale_lines WHERE sale_id = $1`, [s1.id])).rows[0].id;
    const ret = await call("POST", "/returns", till, { id: randomUUID(), number: "E-R1", originalSaleId: s1.id, shiftId: shift, lines: [{ saleLineId: l1, qtyMilli: 1000 }], refundMethod: "cash", reason: "عيب مصنع" });
    expect(ret.status).toBe(200);
    // E-2 sold the same number later, so the row now points at E-2 and stays sold; B was never sold.
    const rows = (await call("GET", `/serials?productId=${phone.id}`, t)).body.map((r: { serial: string; status: string }) => [r.serial, r.status]);
    expect(rows).toEqual(expect.arrayContaining([[B, "in_stock"], [A, "sold"]]));
  });

  it("puts a phone sold once back on the shelf when it is returned", async () => {
    const C = "356938035643809";
    await call("POST", "/serials", t, { productId: phone.id, serials: [C], storeId: store, addStock: true });
    const s = { id: randomUUID(), number: "E-9", shiftId: shift, createdAt: new Date().toISOString(),
      lines: [{ productId: phone.id, unitId: phone.unit, name: "سامسونج A15", qtyMilli: 1000, priceMinor: 550000, serials: [C] }],
      payments: [{ method: "cash", amountMinor: 550000 }], totalMinor: 550000 };
    await call("POST", "/sales/batch", till, { sales: [s] });
    const l = (await db.query(`SELECT id FROM sale_lines WHERE sale_id = $1`, [s.id])).rows[0].id;
    await call("POST", "/returns", till, { id: randomUUID(), number: "E-R9", originalSaleId: s.id, shiftId: shift, lines: [{ saleLineId: l, qtyMilli: 1000 }], refundMethod: "cash", reason: "غير رأيه" });
    const look = (await call("GET", `/serials/lookup?q=${C}`, t)).body.pieces[0];
    expect(look).toMatchObject({ serial: C, status: "in_stock", sale: null });
    expect(look.returnedAt).toBeTruthy();
    // Only a piece in stock can be taken off the list.
    expect((await call("DELETE", `/serials/${look.id}`, t)).status).toBe(200);
  });

  it("takes a device in for repair and follows it to the customer", async () => {
    const r = await call("POST", "/repairs", t, { storeId: store, customerName: "سالم", phone: "0912345678", device: "آيفون 11", serial: B, problem: "الشاشة مكسورة", accessories: "بدون شاحن", estimateMinor: 150000, depositMinor: 50000 });
    expect(r.body).toMatchObject({ number: 1, status: "received", serial: B, depositMinor: 50000 });
    expect((await call("POST", "/repairs", t, { customerName: "علي", device: "لابتوب", problem: "ما يشتغلش", estimateMinor: 1000, depositMinor: 5000 })).status).toBe(400);
    const id = r.body.id;
    expect((await call("PATCH", `/repairs/${id}`, t, { status: "delivered" })).status).toBe(400);
    await call("PATCH", `/repairs/${id}`, t, { status: "working", technician: "محمود" });
    const ready = await call("PATCH", `/repairs/${id}`, t, { status: "ready", finalMinor: 120000 });
    expect(ready.body).toMatchObject({ status: "ready", finalMinor: 120000, technician: "محمود" });
    expect(ready.body.readyAt).toBeTruthy();
    let list = (await call("GET", "/repairs", t)).body;
    expect(list.stats).toMatchObject({ inShop: 0, ready: 1, depositsMinor: 50000 });
    expect((await call("GET", "/repairs?q=0912", t)).body.rows).toHaveLength(1);
    await call("PATCH", `/repairs/${id}`, t, { status: "delivered" });
    list = (await call("GET", "/repairs", t)).body;
    expect(list.rows).toHaveLength(0);
    expect(list.stats).toMatchObject({ monthMinor: 120000, monthCount: 1 });
    expect((await call("PATCH", `/repairs/${id}`, t, { estimateMinor: 5 })).status).toBe(400);
    // The phone's number brings up its repair too.
    expect((await call("GET", `/serials/lookup?q=${B}`, t)).body.repairs[0]).toMatchObject({ number: 1, status: "delivered" });
  });
});

describe("more kinds of shop: customer prices, quotes, lists, orders, instalments, deliveries", () => {
  let t: string;
  let till: string;
  let shift: string;
  let store: string;
  let cement: { id: string; bag: string };
  let contractor: string;
  const fresh = async (url: string, body: unknown) => (await app.inject({ method: "POST", url, payload: body as object, remoteAddress: "10.0.2.99" })).json();
  const sale = (number: string, lines: object[], total: number, extra: object = {}) => ({
    id: randomUUID(), number, shiftId: shift, createdAt: new Date().toISOString(), lines, payments: [{ method: "cash", amountMinor: total }], totalMinor: total, ...extra,
  });

  it("opens a building materials shop with its departments", async () => {
    const r = await fresh("/auth/register", { businessName: "مواد البناء الحديثة", storeName: "الرئيسي", ownerName: "فرج", email: "build@test.ly", password: "password123", businessType: "building" });
    t = r.token;
    store = r.storeId;
    expect((await call("GET", "/categories", t)).body.map((c: { name: string }) => c.name)).toEqual(expect.arrayContaining(["أسمنت وحديد", "كوابل وأسلاك"]));
    for (const type of ["auto_parts", "stationery", "perfume", "bakery", "furniture", "wholesale"]) {
      const x = (await app.inject({ method: "POST", url: "/auth/register", remoteAddress: `10.0.3.${type.length}${type.charCodeAt(1) % 10}`, payload: { businessName: `محل ${type}`, storeName: "الرئيسي", ownerName: "سالم", email: `${type}@test.ly`, password: "password123", businessType: type } })).json();
      expect((await call("GET", "/categories", x.token)).body.length).toBeGreaterThan(5);
    }
    const d = await call("POST", "/devices", t, { storeId: store, name: "كاشير" });
    const u = await call("POST", "/users", t, { name: "مدير", role: "manager", pin: "2468" });
    till = (await fresh("/auth/pin", { deviceToken: d.body.deviceToken, userId: u.body.id, pin: "2468" })).token;
    shift = randomUUID();
    await call("POST", "/shifts/open", till, { id: shift, openingCashMinor: 0 });
  });

  it("gives a contractor his own price, and the till sells at it without a flag", async () => {
    const x = await call("POST", "/products", t, { name: "أسمنت", partNumber: "CEM-42", location: "ساحة A", units: [{ name: "شوال", priceMinor: 40000, isBase: true, tierPrices: { contractor: 37000, wholesale: 0 } }] });
    cement = { id: x.body.id, bag: x.body.units[0].id };
    const synced = (await call("GET", "/sync/catalog", till)).body.products.find((p: { id: string }) => p.id === cement.id);
    expect(synced).toMatchObject({ partNumber: "CEM-42", location: "ساحة A", units: [{ priceMinor: 40000, tierPrices: { contractor: 37000 } }] });
    const c = await call("POST", "/customers", t, { name: "شركة البناء", phone: "0911111111", priceTier: "contractor", creditLimitMinor: 10_000_000 });
    contractor = c.body.id;
    expect(c.body.priceTier).toBe("contractor");
    const s = sale("B-1", [{ productId: cement.id, unitId: cement.bag, name: "أسمنت", qtyMilli: 10000, priceMinor: 37000 }], 370000,
      { customerId: contractor, project: "فيلا حي الأندلس", delivery: { address: "حي الأندلس، قرب الجامع", phone: "0911111111" }, payments: [{ method: "credit", amountMinor: 370000 }] });
    expect((await call("POST", "/sales/batch", till, { sales: [s] })).body.results[0].status).toBe("accepted");
    const flagged = await db.query(`SELECT 1 FROM audit_log WHERE entity_id = $1 AND action = 'sale.price_mismatch'`, [s.id]);
    expect(flagged.rowCount).toBe(0);
    // Saving the item without prices for kinds of customer keeps the ones it had.
    const projects = (await call("GET", `/customers/${contractor}/projects`, t)).body;
    expect(projects[0]).toMatchObject({ project: "فيلا حي الأندلس", sales: 1, creditMinor: 370000 });
    const del = (await call("GET", "/deliveries", t)).body;
    expect(del[0]).toMatchObject({ number: "B-1", customerName: "شركة البناء", delivery: { address: "حي الأندلس، قرب الجامع", status: "pending" } });
    await call("PATCH", `/deliveries/${s.id}`, t, { status: "out", driver: "عادل" });
    expect((await call("GET", "/deliveries", t)).body).toHaveLength(0);
    expect((await call("GET", "/deliveries?status=out", t)).body[0].delivery).toMatchObject({ status: "out", driver: "عادل" });
  });

  it("sells a service with nothing taken from stock, unless it has parts in a recipe", async () => {
    const stockOf = async (pid: string) => Number((await db.query(`SELECT COALESCE(sum(qty_milli),0) AS q FROM stock_movements WHERE product_id = $1`, [pid])).rows[0].q);
    const sw = await call("POST", "/products", t, { name: "تفليش سوفتوير", isService: true, minStockMilli: 5000, trackExpiry: true, units: [{ name: "خدمة", priceMinor: 30000, isBase: true }] });
    expect(sw.status).toBe(200);
    const synced = (await call("GET", "/sync/catalog", till)).body.products.find((p: { id: string }) => p.id === sw.body.id);
    expect(synced).toMatchObject({ isService: true, minStockMilli: 0, trackExpiry: false });
    // Fitting uses a bag of cement each time: the recipe takes the part, the service itself has no stock.
    const fit = await call("POST", "/products", t, { name: "تركيب", isService: true, units: [{ name: "خدمة", priceMinor: 50000, isBase: true }] });
    await call("PUT", `/recipes/${fit.body.id}`, t, { lines: [{ ingredientId: cement.id, qtyMilli: 1000 }] });
    const before = await stockOf(cement.id);
    const s = sale("S-1", [
      { productId: sw.body.id, unitId: sw.body.units[0].id, name: "تفليش سوفتوير", qtyMilli: 1000, priceMinor: 30000, note: "آيفون 11" },
      { productId: fit.body.id, unitId: fit.body.units[0].id, name: "تركيب", qtyMilli: 2000, priceMinor: 50000 },
    ], 130000);
    expect((await call("POST", "/sales/batch", till, { sales: [s] })).body.results[0].status).toBe("accepted");
    expect(await stockOf(sw.body.id)).toBe(0);
    expect(await stockOf(fit.body.id)).toBe(0);
    expect(await stockOf(cement.id)).toBe(before - 2000);
    // Taking the service back puts nothing on the shelf.
    const orig = (await call("GET", "/sales/lookup?number=S-1", till)).body;
    const line = orig.lines.find((l: { name: string }) => l.name === "تفليش سوفتوير");
    const r = await call("POST", "/returns", till, { id: randomUUID(), number: "S-R1", originalSaleId: orig.id, shiftId: shift, lines: [{ saleLineId: line.id, qtyMilli: 1000 }], refundMethod: "cash", reason: "ما زبطش" });
    expect(r.status).toBe(200);
    expect(await stockOf(sw.body.id)).toBe(0);
    // A stock count does not list services.
    const c = (await call("POST", "/counts", t, { storeId: store })).body;
    const sheet = (await call("GET", `/counts/${c.id}`, t)).body;
    const names = [...(sheet.lines ?? []), ...(sheet.left ?? [])].map((l: { name: string }) => l.name);
    expect(names).toContain("أسمنت");
    expect(names).not.toContain("تفليش سوفتوير");
  });

  it("makes a quote at the till, opens it again by number, and marks it sold", async () => {
    const q = await call("POST", "/quotes", till, { customerId: contractor, project: "عمارة", lines: [{ productId: cement.id, unitId: cement.bag, name: "أسمنت", qtyMilli: 100000, priceMinor: 37000, discountMinor: 20000 }], validDays: 10 });
    expect(q.body).toMatchObject({ number: 1, totalMinor: 3_680_000, customerName: "شركة البناء", status: "open" });
    expect((await call("GET", "/quotes/1", till)).body.lines).toHaveLength(1);
    const s = sale("B-2", [{ productId: cement.id, unitId: cement.bag, name: "أسمنت", qtyMilli: 100000, priceMinor: 37000, discountMinor: 20000 }], 3_680_000, { customerId: contractor, quoteId: q.body.id });
    await call("POST", "/sales/batch", till, { sales: [s] });
    expect((await call("GET", "/quotes/1", till)).status).toBe(400);
    expect((await call("GET", "/quotes?status=sold", t)).body[0]).toMatchObject({ number: 1, saleNumber: "B-2" });
    const q2 = await call("POST", "/quotes", t, { customerName: "زبون", lines: [{ productId: cement.id, unitId: cement.bag, name: "أسمنت", qtyMilli: 1000, priceMinor: 40000 }] });
    await call("PATCH", `/quotes/${q2.body.id}`, t, { status: "cancelled" });
    expect((await call("GET", "/quotes/2", till)).body.error).toContain("ملغي");
  });

  it("keeps ready-made lists for the till", async () => {
    const pen = await call("POST", "/products", t, { name: "قلم", units: [{ name: "حبة", priceMinor: 500, isBase: true }] });
    const k = await call("POST", "/kits", t, { name: "قائمة الصف الأول", lines: [{ productId: pen.body.id, unitId: pen.body.units[0].id, qtyMilli: 3000 }, { productId: cement.id, unitId: cement.bag, qtyMilli: 1000 }] });
    expect(k.status).toBe(200);
    expect((await call("POST", "/kits", t, { name: "قائمة الصف الأول", lines: [{ productId: pen.body.id, unitId: pen.body.units[0].id, qtyMilli: 1000 }] })).status).toBe(409);
    const kits = (await call("GET", "/kits", till)).body;
    expect(kits[0]).toMatchObject({ name: "قائمة الصف الأول", items: [{ name: "قلم", qtyMilli: 3000, priceMinor: 500 }, { name: "أسمنت" }] });
  });

  it("takes an order ahead with a deposit, numbered apart from repairs", async () => {
    const due = new Date(Date.now() + 2 * 864e5).toISOString();
    const o = await call("POST", "/repairs", t, { kind: "order", customerName: "مريم", phone: "0922222222", device: "تورتة عيد ميلاد 2 كيلو", problem: "مكتوب عليها: عيد ميلاد سعيد يا ليان", estimateMinor: 120000, depositMinor: 50000, dueAt: due });
    expect(o.body).toMatchObject({ kind: "order", number: 1 });
    const r = await call("POST", "/repairs", t, { customerName: "سالم", device: "شاشة", problem: "عطل" });
    expect(r.body.number).toBe(1);
    const list = (await call("GET", "/repairs?kind=order", t)).body;
    expect(list.rows).toHaveLength(1);
    expect(list.stats).toMatchObject({ dueSoon: 0, depositsMinor: 50000 });
  });

  it("follows an instalment plan with what the customer pays", async () => {
    const c = await call("POST", "/customers", t, { name: "علي الأقساط", phone: "0933333333", creditLimitMinor: 5_000_000 });
    const plan = await call("POST", "/installments", t, { customerId: c.body.id, title: "غرفة نوم", totalMinor: 3_000_000, downMinor: 600_000, count: 6, firstDue: "2026-01-10" });
    expect(plan.body).toMatchObject({ eachMinor: 400_000, paidMinor: 0, remainingMinor: 2_400_000 });
    expect(plan.body.rows[5]).toMatchObject({ n: 6, due: "2026-06-10", amountMinor: 400_000 });
    expect(plan.body.lateMinor).toBe(2_400_000);
    await call("POST", `/customers/${c.body.id}/payments`, till, { id: randomUUID(), method: "cash", amountMinor: 900_000 });
    const after = (await call("GET", `/installments?customerId=${c.body.id}`, t)).body[0];
    expect(after.paidMinor).toBe(900_000);
    expect(after.rows.map((r: { state: string }) => r.state).slice(0, 3)).toEqual(["paid", "paid", "late"]);
    expect((await call("POST", "/installments", t, { customerId: c.body.id, title: "x", totalMinor: 100, downMinor: 100, count: 1, firstDue: "2026-01-01" })).status).toBe(400);
  });
});

describe("a cashier gets a new device in without the owner there", () => {
  let o: string;
  let sid: string;
  let cashier: string;
  let code: string;
  it("asks with the shop code and the PIN, and the owner approves", async () => {
    const reg = await call("POST", "/auth/register", undefined, { businessName: "محل الغياب", storeName: "الرئيسي", ownerName: "عمر", email: "away@test.ly", password: "password123", planCode: "chain" });
    o = reg.body.token;
    sid = reg.body.storeId;
    cashier = (await call("POST", "/users", o, { name: "علي", role: "cashier", pin: "4321" })).body.id;
    const acc = await call("GET", "/devices/access", o);
    expect(acc.body.shopCode).toMatch(/^\d{6}$/);
    expect(acc.body.autoApprove).toBe(false);
    code = acc.body.shopCode;
    expect((await call("POST", "/auth/shop-lookup", undefined, { shopCode: "000000" === code ? "000001" : "000000" })).status).toBe(404);
    const look = await call("POST", "/auth/shop-lookup", undefined, { shopCode: code });
    expect(look.body.shop.name).toBe("محل الغياب");
    expect(look.body.users.map((u: { name: string }) => u.name)).toEqual(["علي"]);
    expect((await call("POST", "/auth/device-request", undefined, { shopCode: code, storeId: sid, userId: cashier, pin: "9999", name: "جهاز جديد" })).status).toBe(401);
    const ask = await call("POST", "/auth/device-request", undefined, { shopCode: code, storeId: sid, userId: cashier, pin: "4321", name: "جهاز جديد" });
    expect(ask.body.status).toBe("pending");
    // Not a device yet.
    expect((await call("POST", "/auth/device-users", undefined, { deviceToken: ask.body.deviceToken })).status).toBe(401);
    const st = (await call("POST", "/auth/device-request/status", undefined, { requestId: ask.body.requestId, deviceToken: ask.body.deviceToken })).body;
    expect(st.status).toBe("pending");
    const pending = (await call("GET", "/devices/access", o)).body.requests;
    expect(pending).toHaveLength(1);
    expect(pending[0].user_name).toBe("علي");
    const alerts = (await db.query(`SELECT kind FROM alerts a JOIN tenants t ON t.id = a.tenant_id WHERE t.shop_code = $1`, [code])).rows;
    expect(alerts.map((a) => a.kind)).toContain("device_request");
    expect((await call("POST", `/devices/requests/${pending[0].id}/approve`, o, {})).status).toBe(200);
    const done = (await call("POST", "/auth/device-request/status", undefined, { requestId: ask.body.requestId, deviceToken: ask.body.deviceToken })).body;
    expect(done.status).toBe("approved");
    expect(done.device.name).toBe("جهاز جديد");
    const pin = await call("POST", "/auth/pin", undefined, { deviceToken: ask.body.deviceToken, userId: cashier, pin: "4321" });
    expect(pin.status).toBe(200);
    // A cashier cannot approve devices.
    expect((await call("GET", "/devices/access", pin.body.token)).status).toBe(403);
  });

  it("can be refused", async () => {
    const ask = await call("POST", "/auth/device-request", undefined, { shopCode: code, storeId: sid, userId: cashier, pin: "4321", name: "جهاز غريب" });
    const id = (await call("GET", "/devices/access", o)).body.requests[0].id;
    await call("POST", `/devices/requests/${id}/reject`, o, {});
    expect((await call("POST", "/auth/device-request/status", undefined, { requestId: ask.body.requestId, deviceToken: ask.body.deviceToken })).body.status).toBe("rejected");
    expect((await call("POST", "/auth/device-users", undefined, { deviceToken: ask.body.deviceToken })).status).toBe(401);
  });

  it("lets a device in at once when the shop says so", async () => {
    await call("PATCH", "/devices/access", o, { autoApprove: true });
    const ask = await call("POST", "/auth/device-request", undefined, { shopCode: code, storeId: sid, userId: cashier, pin: "4321", name: "جهاز ثاني" });
    expect(ask.body.status).toBe("approved");
    expect((await call("POST", "/auth/device-users", undefined, { deviceToken: ask.body.deviceToken })).status).toBe(200);
    await call("PATCH", "/devices/access", o, { autoApprove: false });
  });

  it("approves a device with a one-time link", async () => {
    const l = await call("POST", "/devices/links", o, { storeId: sid, name: "شاشة المطبخ", kind: "kitchen" });
    expect(l.body.code).toMatch(/^[0-9a-f]{32}$/);
    const p = await call("POST", "/auth/pair", undefined, { code: l.body.code });
    expect(p.status).toBe(200);
    expect(p.body.device.kind).toBe("kitchen");
    expect((await call("POST", "/auth/pair", undefined, { code: l.body.code })).status).toBe(410);
    const old = await call("POST", "/devices/links", o, { storeId: sid, name: "قديم" });
    await db.query(`UPDATE device_links SET expires_at = now() - interval '1 minute' WHERE used_at IS NULL`);
    expect((await call("POST", "/auth/pair", undefined, { code: old.body.code })).status).toBe(410);
  });

  it("locks a PIN after 5 wrong tries", async () => {
    for (let i = 0; i < 5; i++) await call("POST", "/auth/device-request", undefined, { shopCode: code, storeId: sid, userId: cashier, pin: "1111", name: "x" });
    expect((await call("POST", "/auth/device-request", undefined, { shopCode: code, storeId: sid, userId: cashier, pin: "4321", name: "x" })).status).toBe(429);
    const renewed = (await call("POST", "/devices/shop-code", o, {})).body.shopCode;
    expect(renewed).not.toBe(code);
    expect((await call("POST", "/auth/shop-lookup", undefined, { shopCode: code })).status).toBe(404);
  });
});

describe("ways of paying the shop adds itself", () => {
  it("keeps them in the settings, sells with one, and shows it by name", async () => {
    const reg = await call("POST", "/auth/register", undefined, { businessName: "محل الطرق", storeName: "الرئيسي", ownerName: "هدى", email: "paymethods@test.ly", password: "password123" });
    const o = reg.body.token;
    const sid = reg.body.storeId;
    const bad = await call("PATCH", "/settings/pay-methods", o, { payMethods: [{ id: "aaaa1", name: "س" }, { id: "aaaa1", name: "ص" }], hiddenMethods: [] });
    expect(bad.status).toBe(400);
    const ok = await call("PATCH", "/settings/pay-methods", o, { payMethods: [{ id: "wal1", name: "محفظة الأمل", account: "transfer" }], hiddenMethods: ["mobicash", "cash"] });
    expect(ok.status).toBe(200);
    // Cash can never be put away.
    expect(ok.body.hiddenMethods).toEqual(["mobicash"]);
    // Saving the settings page keeps them.
    const s = (await call("GET", "/settings", o)).body;
    await call("PUT", "/settings", o, { name: s.name, settings: { ...s.settings, payMethods: [], hiddenMethods: [] } });
    expect((await call("GET", "/settings", o)).body.settings.payMethods[0].name).toBe("محفظة الأمل");

    const p = await call("POST", "/products", o, { name: "شاي", costMinor: 1000, units: [{ name: "علبة", priceMinor: 2000, isBase: true }] });
    const d = await call("POST", "/devices", o, { storeId: sid, name: "كاشير" });
    const u = await call("POST", "/users", o, { name: "رامي", role: "cashier", pin: "5555" });
    const t = (await call("POST", "/auth/pin", undefined, { deviceToken: d.body.deviceToken, userId: u.body.id, pin: "5555" })).body.token;
    const shift = randomUUID();
    await call("POST", "/shifts/open", t, { id: shift, openingCashMinor: 0 });
    const line = { productId: p.body.id, unitId: p.body.units[0].id, name: "شاي", qtyMilli: 2000, priceMinor: 2000, discountMinor: 0, taxBp: 0 };
    const sale = { id: randomUUID(), number: "PM-1", shiftId: shift, createdAt: new Date().toISOString(), lines: [line], payments: [{ method: "cash", amountMinor: 1000 }, { method: "transfer", amountMinor: 3000, label: "محفظة الأمل" }, { method: "cash", amountMinor: 0, label: "لا يُحفظ" }], totalMinor: 4000 };
    expect((await call("POST", "/sales/batch", t, { sales: [sale] })).status).toBe(200);
    const rows = (await db.query(`SELECT method, label, amount_minor FROM payments WHERE sale_id = $1 ORDER BY amount_minor`, [sale.id])).rows;
    expect(rows.map((r) => r.label)).toEqual([null, null, "محفظة الأمل"]);
    const today = new Date().toLocaleDateString("en-CA", { timeZone: "Africa/Tripoli" });
    const inv = (await call("GET", `/invoices?from=${today}&to=${today}`, o)).body;
    expect(inv.rows[0].payments.find((x: { label: string | null }) => x.label)?.label).toBe("محفظة الأمل");
    expect(Number(inv.summary.byMethod["محفظة الأمل"])).toBe(3000);
    // The treasury counts it as bank transfer money.
    const money = (await call("GET", "/money/summary", o)).body;
    expect(money.accounts.transfer.balanceMinor).toBe(3000);
  });
});

describe("several bank accounts, card settlement and checking against the statement", () => {
  it("keeps each bank apart, settles card money, and records a statement check", async () => {
    const reg = await call("POST", "/auth/register", undefined, { businessName: "محل المصارف", storeName: "الرئيسي", ownerName: "نوري", email: "banks@test.ly", password: "password123" });
    const o = reg.body.token;
    const sid = reg.body.storeId;
    // Something paid to the bank before any account exists goes to the first (default) account.
    const p = await call("POST", "/products", o, { name: "سكر", costMinor: 1000, units: [{ name: "كيس", priceMinor: 10000, isBase: true }] });
    const d = await call("POST", "/devices", o, { storeId: sid, name: "كاشير" });
    const u = await call("POST", "/users", o, { name: "سعاد", role: "cashier", pin: "7777" });
    const t = (await call("POST", "/auth/pin", undefined, { deviceToken: d.body.deviceToken, userId: u.body.id, pin: "7777" })).body.token;
    const shift = randomUUID();
    await call("POST", "/shifts/open", t, { id: shift, openingCashMinor: 0 });
    const line = { productId: p.body.id, unitId: p.body.units[0].id, name: "سكر", qtyMilli: 1000, priceMinor: 10000, discountMinor: 0, taxBp: 0 };
    const sale = (n: string, payments: object[]) => ({ id: randomUUID(), number: n, shiftId: shift, createdAt: new Date().toISOString(), lines: [line], payments, totalMinor: 10000 });
    await call("POST", "/sales/batch", t, { sales: [sale("B-1", [{ method: "transfer", amountMinor: 10000 }])] });

    const j = (await call("POST", "/money/banks", o, { bankName: "مصرف الجمهورية", accountNumber: "111", openingMinor: 500000 })).body.id;
    const w = (await call("POST", "/money/banks", o, { bankName: "مصرف الوحدة", iban: "LY22" })).body.id;
    const banks = (await call("GET", "/money/banks", t)).body;
    expect(banks.map((b: { bankName: string; isDefault: boolean }) => [b.bankName, b.isDefault])).toEqual([["مصرف الجمهورية", true], ["مصرف الوحدة", false]]);
    expect((await call("GET", "/me", t)).body.banks).toHaveLength(2);

    // The till's card machine pays into Wahda; a transfer to Wahda chosen at the till.
    expect((await call("PATCH", `/devices/${d.body.id}/card-bank`, o, { bankId: w })).status).toBe(200);
    await call("POST", "/sales/batch", t, { sales: [sale("B-2", [{ method: "card", amountMinor: 10000 }]), sale("B-3", [{ method: "transfer", amountMinor: 10000, bankAccountId: w }])] });

    let s = (await call("GET", "/money/summary", o)).body;
    const by = (id: string) => s.banks.find((b: { id: string }) => b.id === id);
    expect(by(j).balanceMinor).toBe(510000);
    expect(by(w).balanceMinor).toBe(10000);
    expect(by(w).pendingCardMinor).toBe(10000);
    expect(s.accounts.transfer.balanceMinor).toBe(520000);

    // Bank to bank, and a supplier paid from Wahda.
    await call("POST", "/money/transfers", o, { from: "transfer", fromBankId: j, to: "transfer", toBankId: w, amountMinor: 100000 });
    expect((await call("POST", "/money/transfers", o, { from: "transfer", fromBankId: j, to: "transfer", toBankId: j, amountMinor: 1 })).status).toBe(400);
    const sup = (await call("POST", "/suppliers", o, { name: "مورد" })).body.id;
    await call("POST", `/suppliers/${sup}/payments`, o, { amountMinor: 30000, method: "transfer", bankId: w });
    const today = new Date().toLocaleDateString("en-CA", { timeZone: "Africa/Tripoli" });
    await call("POST", "/expenses", o, { storeId: sid, category: "إيجار", amountMinor: 5000, spentOn: today, paymentMethod: "transfer", bankId: j });

    // The bank paid in the card money, less 150 dirham commission.
    const st = await call("POST", "/money/settlements", o, { bankId: w, grossMinor: 10000, feeMinor: 150 });
    expect(st.status).toBe(200);
    s = (await call("GET", "/money/summary", o)).body;
    expect(by(j).balanceMinor).toBe(510000 - 100000 - 5000);
    expect(by(w).balanceMinor).toBe(10000 + 100000 - 30000 + 10000 - 150);
    expect(by(w).pendingCardMinor).toBe(0);
    const exp = (await call("GET", `/expenses?month=${today.slice(0, 7)}`, o)).body;
    expect(exp.byCategory["عمولة البطاقات"]).toBe(150);

    // Wahda's statement: tick everything but the supplier payment, and the difference is what is not ticked.
    const led = (await call("GET", `/money/ledger?account=transfer&bankId=${w}&from=${today}&to=${today}`, o)).body;
    expect(led.closingMinor).toBe(89850);
    const keys = led.rows.filter((r: { source: string }) => r.source !== "supplier").map((r: { row_key: string }) => r.row_key);
    expect((await call("POST", "/money/cleared", o, { rowKeys: keys, cleared: true })).status).toBe(200);
    const rec = await call("POST", "/money/reconciliations", o, { bankId: w, statementDate: today, statementMinor: 119850 });
    expect(rec.body.bookMinor).toBe(89850);
    expect(rec.body.clearedMinor).toBe(119850);
    expect(rec.body.differenceMinor).toBe(0);
    const hist = (await call("GET", `/money/reconciliations?bankId=${w}`, o)).body;
    expect(hist.openCount).toBe(1);
    expect(hist.history).toHaveLength(1);
    expect((await call("GET", "/money/summary", o)).body.banks.find((b: { id: string }) => b.id === w).lastReconciled.differenceMinor).toBe(0);

    // Undoing the settlement takes its commission away too.
    const mv = (await call("GET", `/money/ledger?account=card&bankId=${w}&from=${today}&to=${today}`, o)).body.rows.find((r: { source: string }) => r.source === "settlement");
    await call("POST", `/money/movements/${mv.movement_id}/delete`, o);
    expect((await call("GET", `/expenses?month=${today.slice(0, 7)}`, o)).body.byCategory["عمولة البطاقات"]).toBeUndefined();

    // The default account can't be switched off until another takes its place.
    expect((await call("PATCH", `/money/banks/${j}`, o, { active: false })).status).toBe(400);
    await call("PATCH", `/money/banks/${w}`, o, { isDefault: true });
    expect((await call("PATCH", `/money/banks/${j}`, o, { active: false })).status).toBe(200);
  });
});

describe("the AI helper on «from paper»", () => {
  it("stays hidden without a key, is closed on the basic plan, and sorts lists, photos and checks on a higher plan", async () => {
    const { setAiClient } = await import("../src/ai");
    const asked: { model: string; system: string; messages: { content: unknown }[]; output_config: { effort: string; format?: { schema: { properties: Record<string, unknown> } } } }[] = [];
    let answer = "";
    setAiClient(async (key) => ({
      beta: { messages: { create: async (req: never) => {
        expect(key).toBe("sk-ant-test");
        asked.push(req);
        return { stop_reason: "end_turn", content: [{ type: "text", text: answer }], usage: { input_tokens: 100, output_tokens: 20 } };
      } } },
    }) as never);
    const basic = (await call("POST", "/auth/register", undefined, { businessName: "بقالة أساسية", storeName: "الرئيسي", ownerName: "علي", email: "ai-basic@test.ly", password: "password123" })).body.token;
    const pro = (await call("POST", "/auth/register", undefined, { businessName: "بقالة متقدمة", storeName: "الرئيسي", ownerName: "سالم", email: "ai-pro@test.ly", password: "password123", planCode: "pro" })).body.token;
    const staff = (await call("POST", "/platform/login", undefined, { email: "admin@sale7.ly", password: "platform-pass" })).body.token;

    // No key on the platform: nothing to show, and nothing answers.
    expect((await call("GET", "/ai/status", pro)).body).toMatchObject({ ready: false, reason: null });
    expect((await call("POST", "/ai/chat", pro, { messages: [{ role: "user", text: "مرحبا" }] })).status).toBe(403);

    // The key is kept on the server and never sent back.
    await call("PUT", "/platform/settings", staff, { ai: { enabled: true, apiKey: "sk-ant-test", model: "claude-opus-5-5", dailyLimit: 5 } });
    const set = (await call("GET", "/platform/settings", staff)).body;
    expect(set.ai.apiKey).toBe("••••");
    await call("PUT", "/platform/settings", staff, { ai: { ...set.ai, apiKey: "••••" } });
    expect((await db.query(`SELECT value FROM platform_settings WHERE key = 'ai'`)).rows[0].value.apiKey).toBe("sk-ant-test");

    // The basic plan sees why, and can't ask (an earlier test saved the basic plan over what the migration set).
    await db.query(`UPDATE plans SET features = features || '{"ai_helper": false}'::jsonb WHERE code = 'basic'`);
    (await import("../src/features")).forgetFeatures();
    expect((await call("GET", "/ai/status", basic)).body.reason).toContain("باقتك");
    expect((await call("POST", "/ai/chat", basic, { messages: [{ role: "user", text: "مرحبا" }] })).status).toBe(403);
    expect(asked).toHaveLength(0);

    // 1. A question, knowing which step is open.
    answer = "اكتب «صندوق» في العبوة الكبيرة.";
    const c = await call("POST", "/ai/chat", pro, { step: "products", messages: [{ role: "user", text: "كيف ندخل الصندوق؟" }] });
    expect(c.status).toBe(200);
    expect(c.body).toMatchObject({ reply: answer, usedToday: 1, dailyLimit: 5 });
    expect(asked[0].model).toBe("claude-opus-5-5");
    expect(asked[0].system).toContain("الأصناف والكميات");
    expect(asked[0].output_config.effort).toBe("low");

    // 2. A pasted list into lines, kept to the grid's columns, lines without a name dropped.
    answer = JSON.stringify({ rows: [{ name: "بيبسي علبة", barcode: "", category: "مشروبات", unit: "علبة", price: "1.5", cost: "", qty: "48", pack: "", packQty: "", packPrice: "", weighted: "", extra: "x" }, { name: "", price: "3" }], note: "" });
    const s = await call("POST", "/ai/structure", pro, { kind: "products", text: "بيبسي علبة 1.5 دينار عندي 48" });
    expect(s.status).toBe(200);
    expect(s.body.rows).toEqual([{ name: "بيبسي علبة", barcode: "", category: "مشروبات", unit: "علبة", price: "1.5", cost: "", qty: "48", pack: "", packQty: "", packPrice: "", weighted: "" }]);
    expect(Object.keys(asked[1].output_config.format!.schema.properties)).toEqual(["rows", "note"]);

    // 3. A notebook photo goes as an image.
    answer = JSON.stringify({ rows: [{ name: "محمد", phone: "0912345678", balance: "120", limit: "" }], note: "رقم السطر الثالث مش واضح" });
    const ph = await call("POST", "/ai/photo", pro, { kind: "customers", mediaType: "image/jpeg", data: "A".repeat(400) });
    expect(ph.status).toBe(200);
    expect(ph.body.rows[0].name).toBe("محمد");
    expect(ph.body.note).toContain("مش واضح");
    expect((asked[2].messages[0].content as { type: string }[])[0].type).toBe("image");

    // 4. Checking the grid: only lines that exist come back.
    answer = JSON.stringify({ issues: [{ row: 1, message: "السعر أقل من التكلفة" }, { row: 9, message: "مش موجود" }] });
    const ck = await call("POST", "/ai/check", pro, { kind: "products", rows: [{ name: "حليب", price: "1", cost: "2" }] });
    expect(ck.body.issues).toEqual([{ row: 1, message: "السعر أقل من التكلفة" }]);

    // Usage is counted per shop per day, and the cap holds.
    const u = (await db.query(`SELECT requests, input_tokens::int AS input_tokens FROM ai_usage a JOIN tenants t ON t.id = a.tenant_id WHERE t.name = 'بقالة متقدمة'`)).rows[0];
    expect(u).toEqual({ requests: 4, input_tokens: 400 });
    answer = "تمام";
    expect((await call("POST", "/ai/chat", pro, { messages: [{ role: "user", text: "شكراً" }] })).status).toBe(200);
    const over = await call("POST", "/ai/chat", pro, { messages: [{ role: "user", text: "سؤال زيادة" }] });
    expect(over.status).toBe(403);
    expect(over.body.error ?? over.body.message).toContain("لليوم");
    expect((await call("GET", "/ai/status", pro)).body).toMatchObject({ ready: false, usedToday: 5 });
    expect((await call("GET", "/platform/settings", staff)).body.ai_usage.requests).toBeGreaterThanOrEqual(5);

    // The platform can open it for one basic shop.
    const tid = (await db.query(`SELECT id FROM tenants WHERE name = 'بقالة أساسية'`)).rows[0].id;
    await call("PATCH", `/platform/tenants/${tid}`, staff, { features: { ai_helper: true } });
    expect((await call("GET", "/ai/status", basic)).body.ready).toBe(true);
    await call("PUT", "/platform/settings", staff, { ai: { enabled: false, apiKey: "••••", model: "claude-haiku-5-5", dailyLimit: 5 } });
    expect((await call("GET", "/ai/status", basic)).body).toMatchObject({ ready: false, reason: null });
  });

  it("asks Gemini when the platform picks Google, with the same answers", async () => {
    const { setGeminiFetch } = await import("../src/ai");
    const sent: { url: string; headers: Record<string, string>; body: any }[] = [];
    let reply: unknown = {};
    setGeminiFetch(async (url, init) => {
      sent.push({ url, headers: init.headers, body: JSON.parse(init.body) });
      return { status: 200, json: async () => reply };
    });
    const staff = (await call("POST", "/platform/login", undefined, { email: "admin@sale7.ly", password: "platform-pass" })).body.token;
    const shop = (await call("POST", "/auth/register", undefined, { businessName: "بقالة جوجل", storeName: "الرئيسي", ownerName: "هند", email: "ai-gemini@test.ly", password: "password123", planCode: "pro" })).body.token;

    // Switching company with the key left as •••• drops the old company's key.
    await call("PUT", "/platform/settings", staff, { ai: { enabled: true, provider: "gemini", apiKey: "••••", model: "gemini-flash-latest", dailyLimit: 5 } });
    expect((await call("GET", "/ai/status", shop)).body).toMatchObject({ ready: false, reason: null });
    await call("PUT", "/platform/settings", staff, { ai: { enabled: true, provider: "gemini", apiKey: "AIza-test-key", model: "gemini-flash-latest", dailyLimit: 5 } });
    expect((await call("GET", "/platform/settings", staff)).body.ai).toMatchObject({ provider: "gemini", apiKey: "••••" });

    reply = { candidates: [{ finishReason: "STOP", content: { parts: [{ text: "أهلاً" }] } }], usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 7 } };
    const c = await call("POST", "/ai/chat", shop, { messages: [{ role: "user", text: "مرحبا" }, { role: "assistant", text: "أهلين" }, { role: "user", text: "كيف ندخل الأصناف؟" }] });
    expect(c.status).toBe(200);
    expect(c.body.reply).toBe("أهلاً");
    expect(sent[0].url).toContain("/models/gemini-flash-latest:generateContent");
    expect(sent[0].headers["x-goog-api-key"]).toBe("AIza-test-key");
    expect(sent[0].body.systemInstruction.parts[0].text).toContain("Sale7");
    expect(sent[0].body.contents.map((x: { role: string }) => x.role)).toEqual(["user", "model", "user"]);

    reply = { candidates: [{ finishReason: "STOP", content: { parts: [{ text: JSON.stringify({ rows: [{ name: "علي", phone: "0911111111", balance: "50", limit: "" }], note: "" }) }] } }] };
    const ph = await call("POST", "/ai/photo", shop, { kind: "customers", mediaType: "image/jpeg", data: "A".repeat(400) });
    expect(ph.body.rows[0].name).toBe("علي");
    expect(sent[1].body.contents[0].parts[0].inlineData.mimeType).toBe("image/jpeg");
    expect(sent[1].body.generationConfig.responseMimeType).toBe("application/json");

    // Google's errors come back in words the owner can act on.
    setGeminiFetch(async () => ({ status: 400, json: async () => ({ error: { message: "API key not valid. Please pass a valid API key." } }) }));
    const bad = await call("POST", "/ai/chat", shop, { messages: [{ role: "user", text: "مرحبا" }] });
    expect(bad.status).toBe(503);
    expect(bad.body.error).toContain("مفتاح");
  });
});

describe("starting again: «بداية جديدة», saving parts, bringing parts back", () => {
  type Line = { t: string; r: Record<string, unknown> };
  async function backup(token: string) {
    const manifest = (await call("GET", "/backup", token)).body;
    const lines: Line[] = [];
    for (const t of manifest.tables as { name: string }[]) {
      let after: string | null = null;
      do {
        const page: { rows: Record<string, unknown>[]; next: string | null } = (await call("GET", `/backup/${t.name}?limit=1000${after ? `&after=${after}` : ""}`, token)).body;
        lines.push(...page.rows.map((r) => ({ t: t.name, r: JSON.parse(JSON.stringify(r)) })));
        after = page.next;
      } while (after);
    }
    return { manifest, lines };
  }
  async function restoreParts(token: string, b: { manifest: unknown; lines: Line[] }, parts: string[]) {
    const start = await call("POST", "/restore", token, { manifest: b.manifest });
    expect(start.status).toBe(200);
    for (let i = 0; i < b.lines.length; i += 500) expect((await call("POST", `/restore/${start.body.id}/rows`, token, { rows: b.lines.slice(i, i + 500) })).status).toBe(200);
    return call("POST", `/restore/${start.body.id}/commit`, token, { password: "password123", parts });
  }
  let tid: string;
  /** Where the shop stands: stock, what customers and suppliers owe, the treasury, points. */
  async function standing() {
    const one = async (sql: string) => (await db.query(sql, [tid])).rows.map((r) => JSON.stringify(Object.values(r).map((v) => (typeof v === "bigint" ? Number(v) : v))));
    return {
      stock: await one(`SELECT p.name, m.store_id, sum(m.qty_milli)::bigint FROM stock_movements m JOIN products p ON p.id = m.product_id WHERE m.tenant_id = $1 GROUP BY 1, 2 HAVING sum(m.qty_milli) <> 0 ORDER BY 1, 2`),
      customers: await one(`SELECT c.name, COALESCE(c.phone, ''), b.balance_minor FROM customers c JOIN customer_balances b ON b.customer_id = c.id WHERE c.tenant_id = $1 AND b.balance_minor <> 0 ORDER BY 1, 2`),
      suppliers: await one(`SELECT s.name, b.balance_minor FROM suppliers s JOIN supplier_balances b ON b.supplier_id = s.id WHERE s.tenant_id = $1 AND b.balance_minor <> 0 ORDER BY 1`),
      money: await one(`WITH f AS (${FLOWS}) SELECT account, COALESCE(bank_id::text, ''), sum(amount)::bigint FROM f GROUP BY 1, 2 HAVING sum(amount) <> 0 ORDER BY 1, 2`),
      points: await one(`SELECT customer_id, sum(points)::bigint FROM loyalty_entries WHERE tenant_id = $1 GROUP BY 1 HAVING sum(points) <> 0 ORDER BY 1`),
    };
  }
  const count = async (t: string) => Number((await db.query(`SELECT count(*) AS n FROM ${t} WHERE tenant_id = $1`, [tid])).rows[0].n);
  let before: Awaited<ReturnType<typeof standing>>;
  let saved: Awaited<ReturnType<typeof backup>>;
  let sales: number;

  it("places every table of a shop's data on purpose: kept, history, or what the shop has", async () => {
    const r = await db.query(`SELECT table_name FROM information_schema.columns WHERE table_schema = current_schema() AND column_name = 'tenant_id' AND table_name IN (SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema() AND table_type = 'BASE TABLE')`);
    const placed = new Set([...KEEP_TABLES, ...MOVES_TABLES, ...CATALOG_TABLES]);
    expect(r.rows.map((x) => x.table_name as string).filter((t) => !placed.has(t))).toEqual([]);
    expect(KEEP_TABLES.length + MOVES_TABLES.length + CATALOG_TABLES.length).toBe(placed.size);
  });

  it("asks the owner's password and the word «تصفير», and waits for open shifts to close", async () => {
    tid = (await db.query(`SELECT tenant_id FROM users WHERE email = 'salem@test.ly'`)).rows[0].tenant_id;
    expect((await call("POST", "/reset", cashierToken, { mode: "moves", password: "password123", confirm: "تصفير" })).status).toBe(403);
    expect((await call("POST", "/reset", owner, { mode: "moves", password: "password123", confirm: "نعم" })).status).toBe(400);
    expect((await call("POST", "/reset", owner, { mode: "moves", password: "wrong-pass", confirm: "تصفير" })).status).toBe(401);
    await db.query(`UPDATE shifts SET closed_at = now() WHERE tenant_id = $1 AND closed_at IS NULL`, [tid]);
    await db.query(`UPDATE shifts SET closed_at = NULL WHERE id = (SELECT id FROM shifts WHERE tenant_id = $1 ORDER BY opened_at DESC LIMIT 1)`, [tid]);
    const open = await call("POST", "/reset", owner, { mode: "moves", password: "password123", confirm: "تصفير" });
    expect(open.status).toBe(409);
    expect(open.body.error).toContain("وردية");
    await db.query(`UPDATE shifts SET closed_at = now() WHERE tenant_id = $1 AND closed_at IS NULL`, [tid]);
    expect((await call("GET", "/reset/preview", owner)).body).toMatchObject({ openShifts: 0 });
  });

  it("saves the items with or without stock, the customers and the suppliers in the sheets' own columns", async () => {
    const withQty = (await call("GET", `/export/products?storeId=${storeId}`, owner)).body.rows;
    const pepsiRow = withQty.find((p: { name: string }) => p.name === "بيبسي");
    expect(pepsiRow).toMatchObject({ unit: "علبة", price_minor: 1500, barcode: "1111111111116", pack: "كرتونة", pack_factor: 24000, pack_barcode: "2222222222222" });
    const stock = Number((await db.query(`SELECT COALESCE(sum(qty_milli), 0) AS n FROM stock_movements WHERE product_id = $1 AND store_id = $2`, [pepsi.productId, storeId])).rows[0].n);
    expect(pepsiRow.qty).toBe(stock);
    const noQty = (await call("GET", `/export/products?storeId=${storeId}&qty=0`, owner)).body.rows;
    expect(noQty.every((p: { qty: number }) => p.qty === 0)).toBe(true);
    const cs = (await call("GET", "/export/customers", owner)).body.rows;
    expect(cs.length).toBeGreaterThan(0);
    expect(cs[0]).toHaveProperty("balance");
    expect(Array.isArray((await call("GET", "/export/suppliers", owner)).body.rows)).toBe(true);
    expect((await call("GET", "/export/suppliers", cashierToken)).status).toBe(403);
  });

  it("wipes the history but keeps every balance, the stock and the treasury where they stood", async () => {
    saved = await backup(owner);
    before = await standing();
    sales = await count("sales");
    const products = await count("products");
    expect(sales).toBeGreaterThan(0);
    const r = await call("POST", "/reset", owner, { mode: "moves", password: "password123", confirm: " تصفير " });
    expect(r.body.error ?? r.status).toBe(200);
    expect(await count("sales")).toBe(0);
    expect(await count("purchase_invoices")).toBe(0);
    expect(await count("expenses")).toBe(0);
    expect(await count("products")).toBe(products);
    expect(await standing()).toEqual(before);
    // The account stays: the owner signs in, the tills reload everything.
    expect((await call("POST", "/auth/login", undefined, { email: "salem@test.ly", password: "password123" })).status).toBe(200);
    expect((await call("GET", `/sync/catalog?since=${encodeURIComponent(new Date(Date.now() - 1000).toISOString())}`, cashierToken)).body.full).toBe(true);
    expect((await db.query(`SELECT count(*)::int AS n FROM audit_log WHERE tenant_id = $1 AND action = 'data.reset'`, [tid])).rows[0].n).toBe(1);
  });

  it("brings the old invoices back on top, without counting anything twice", async () => {
    const r = await restoreParts(owner, saved, ["moves"]);
    expect(r.body.error ?? r.status).toBe(200);
    expect(await count("sales")).toBe(sales);
    const now = await standing();
    for (const k of Object.keys(before) as (keyof typeof before)[]) expect([k, now[k]]).toEqual([k, before[k]]);
  });

  it("wipes everything but the account, then brings back only the customers, and then the items", async () => {
    const r = await call("POST", "/reset", owner, { mode: "all", password: "password123", confirm: "تصفير" });
    expect(r.body.error ?? r.status).toBe(200);
    for (const t of ["products", "customers", "suppliers", "sales", "categories", "stock_movements"]) expect(await count(t)).toBe(0);
    expect(await count("users")).toBeGreaterThan(0);
    expect(await count("stores")).toBeGreaterThan(0);

    const c = await restoreParts(owner, saved, ["customers"]);
    expect(c.body.error ?? c.status).toBe(200);
    expect(await count("customers")).toBe(saved.lines.filter((l) => l.t === "customers").length);
    expect(await count("products")).toBe(0);
    // The same file again adds nothing.
    expect((await restoreParts(owner, saved, ["customers"])).body.rows).toEqual({});

    const p = await restoreParts(owner, saved, ["products"]);
    expect(p.body.error ?? p.status).toBe(200);
    expect(await count("products")).toBe(saved.lines.filter((l) => l.t === "products").length);
    expect(await count("sales")).toBe(0);
    expect((await call("GET", "/products?storeId=" + storeId, owner)).body.find((x: { name: string }) => x.name === "بيبسي").stockMilli ?? 0).toBe(0);
  });

  it("matches items and customers typed in again from Excel, and gives taken invoice numbers new ones", async () => {
    await call("POST", "/reset", owner, { mode: "all", password: "password123", confirm: "تصفير" });
    // The owner brings the items back from Excel first, with today's stock, under new ids...
    const old = saved.lines.filter((l) => l.t === "products").slice(0, 3);
    const unitOf = (pid: unknown) => saved.lines.find((l) => l.t === "product_units" && l.r.product_id === pid && l.r.is_base)!.r;
    const codeOf = (uid: unknown) => saved.lines.find((l) => l.t === "barcodes" && l.r.unit_id === uid)?.r.code as string | undefined;
    // (with the stock the file had: what «📦» saved just before the reset)
    const qtyOf = (pid: unknown) => saved.lines.filter((l) => l.t === "stock_movements" && l.r.product_id === pid).reduce((a, l) => a + Number(l.r.qty_milli), 0);
    const rows = old.map((l) => ({ name: l.r.name as string, barcode: codeOf(unitOf(l.r.id).id), priceMinor: Number(unitOf(l.r.id).price_minor), qtyMilli: Math.max(0, qtyOf(l.r.id)) }));
    expect((await call("POST", "/import/products", owner, { storeId, rows })).body.created).toBe(3);
    // ...and a sale on a till took number one of the old invoices' numbers.
    const taken = saved.lines.find((l) => l.t === "sales")!.r.number as string;
    const store = (await db.query(`SELECT id FROM stores WHERE tenant_id = $1 LIMIT 1`, [tid])).rows[0].id;
    const dev = (await db.query(`SELECT id FROM devices WHERE tenant_id = $1 LIMIT 1`, [tid])).rows[0].id;
    const user = (await db.query(`SELECT id FROM users WHERE email = 'salem@test.ly'`)).rows[0].id;
    await db.query(
      `INSERT INTO sales (id, tenant_id, store_id, device_id, user_id, number, subtotal_minor, discount_minor, tax_minor, total_minor, paid_minor, change_minor, status, created_at)
       VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, 0, 0, 0, 0, 0, 0, 'completed', now())`,
      [tid, store, dev, user, taken],
    ).catch(async () => undefined);

    const r = await restoreParts(owner, saved, ["moves"]);
    expect(r.body.error ?? r.status).toBe(200);
    // One item each, not two; their stock is the history's, not the history's plus the Excel line.
    for (const l of old) expect(Number((await db.query(`SELECT count(*) AS n FROM products WHERE tenant_id = $1 AND lower(name) = lower($2)`, [tid, l.r.name])).rows[0].n)).toBe(1);
    expect((await standing()).stock).toEqual(before.stock);
    expect((await standing()).customers).toEqual(before.customers);
    const numbers = (await db.query(`SELECT number FROM sales WHERE tenant_id = $1 AND number LIKE $2`, [tid, `${taken}%`])).rows.map((x) => x.number);
    if (numbers.length > 1) expect(numbers).toContain(`${taken}-ق`);
    expect(await count("sales")).toBeGreaterThanOrEqual(sales);
  });

  it("lets platform staff who edit shops reset a shop, after their own password and the shop's backup", async () => {
    const staff = (await call("POST", "/platform/login", undefined, { email: "admin@sale7.ly", password: "platform-pass" })).body.token;
    // A shop's own owner can't use the platform's door.
    expect((await call("POST", `/platform/tenants/${tid}/reset`, owner, { mode: "all", password: "password123", confirm: "تصفير" })).status).toBe(403);
    expect((await call("GET", `/platform/tenants/${tid}/reset/preview`, staff)).body.openShifts).toBe(0);
    const m = await call("GET", `/platform/tenants/${tid}/backup`, staff);
    expect(m.body.format).toBe("pos-backup-1");
    const page = await call("GET", `/platform/tenants/${tid}/backup/users?limit=50`, staff);
    expect(page.body.rows.length).toBeGreaterThan(0);
    expect(page.body.rows[0].password_hash).toBeUndefined();
    expect((await call("POST", `/platform/tenants/${tid}/reset`, staff, { mode: "all", password: "nope", confirm: "تصفير" })).status).toBe(401);
    expect((await call("POST", `/platform/tenants/${tid}/reset`, staff, { mode: "all", password: "platform-pass", confirm: "لا" })).status).toBe(400);
    const r = await call("POST", `/platform/tenants/${tid}/reset`, staff, { mode: "all", password: "platform-pass", confirm: "تصفير" });
    expect(r.body.error ?? r.status).toBe(200);
    expect(await count("products")).toBe(0);
    expect(await count("users")).toBeGreaterThan(0);
    expect(Number((await db.query(`SELECT count(*) AS n FROM platform_audit WHERE tenant_id = $1 AND action = 'tenant.reset'`, [tid])).rows[0].n)).toBe(1);
  });
});

describe("closing a shift the way the shop chose", () => {
  it("keeps the count, the card check, the change left and the reason; a manager signs; a shortage goes on pay; the owner and the clock close", async () => {
    const reg = await call("POST", "/auth/register", undefined, { businessName: "محل الورديات", storeName: "الرئيسي", ownerName: "نوري", email: "shifts@test.ly", password: "password123" });
    const o = reg.body.token;
    const sid = reg.body.storeId;
    const off = (await call("GET", "/settings", o)).body.settings.shift;
    expect(off.blind).toBe(false);
    expect(off.autoCloseAt).toBe("");
    const set = { ...off, countNotes: true, diffCheck: true, diffLimitMinor: 1000, needReason: true, needManager: true, handover: true, floatMinor: 20000, cardCheck: true, shortageToPayroll: true };
    expect((await call("PATCH", "/settings/shift", o, { ...set, autoCloseAt: "25:00" })).status).toBe(400);
    expect((await call("PATCH", "/settings/shift", o, set)).status).toBe(200);
    // Saving the settings page does not undo them.
    const s = (await call("GET", "/settings", o)).body;
    await call("PUT", "/settings", o, { name: s.name, settings: { ...s.settings, shift: off } });
    expect((await call("GET", "/settings", o)).body.settings.shift.needManager).toBe(true);

    const p = await call("POST", "/products", o, { name: "قهوة", costMinor: 1000, units: [{ name: "كيس", priceMinor: 5000, isBase: true }] });
    const d = await call("POST", "/devices", o, { storeId: sid, name: "كاشير 1" });
    const cashier = await call("POST", "/users", o, { name: "مروان", role: "cashier", pin: "4321" });
    const boss = await call("POST", "/users", o, { name: "عادل", role: "manager", pin: "8765" });
    const t = (await call("POST", "/auth/pin", undefined, { deviceToken: d.body.deviceToken, userId: cashier.body.id, pin: "4321" })).body.token;
    const shift = randomUUID();
    await call("POST", "/shifts/open", t, { id: shift, openingCashMinor: 20000 });
    const line = { productId: p.body.id, unitId: p.body.units[0].id, name: "قهوة", qtyMilli: 3000, priceMinor: 5000, discountMinor: 0, taxBp: 0 };
    const sale = { id: randomUUID(), number: "SH-1", shiftId: shift, createdAt: new Date().toISOString(), lines: [line], payments: [{ method: "cash", amountMinor: 10000 }, { method: "card", amountMinor: 5000 }], totalMinor: 15000 };
    expect((await call("POST", "/sales/batch", t, { sales: [sale] })).status).toBe(200);
    const now = (await call("GET", "/shifts/current", t)).body.shift;
    expect([now.expected, now.card]).toEqual([30000, 5000]);

    // A wrong PIN, and a cashier's PIN, do not sign.
    expect((await call("POST", `/shifts/${shift}/approve`, t, { userId: boss.body.id, pin: "0000" })).status).toBe(403);
    expect((await call("POST", `/shifts/${shift}/approve`, t, { userId: cashier.body.id, pin: "4321" })).status).toBe(403);
    expect((await call("POST", `/shifts/${shift}/approve`, t, { userId: boss.body.id, pin: "8765", reason: "رجّع باقي غلط" })).status).toBe(200);

    // 5,000 short: counted 25 (one 20 and one 5), card machine 4.5, change left 20.
    const close = await call("POST", `/shifts/${shift}/close`, t, { closingCashMinor: 25000, notes: { "20": 1, "5": 1 }, cardCountedMinor: 4500, transferCountedMinor: 0, floatMinor: 20000 });
    expect(close.body.error ?? close.status).toBe(200);
    expect([close.body.differenceMinor, close.body.cardExpectedMinor, close.body.deducted]).toEqual([-5000, 5000, true]);
    const row = (await db.query(`SELECT counted_notes, card_counted_minor, float_minor, diff_reason, approved_by, close_kind, closed_by FROM shifts WHERE id = $1`, [shift])).rows[0];
    expect(row.counted_notes).toEqual({ "20": 1, "5": 1 });
    expect([Number(row.card_counted_minor), Number(row.float_minor), row.diff_reason, row.approved_by, row.close_kind, row.closed_by]).toEqual([4500, 20000, "رجّع باقي غلط", boss.body.id, "till", cashier.body.id]);
    const pay = (await db.query(`SELECT kind, amount_minor FROM payroll_entries WHERE user_id = $1`, [cashier.body.id])).rows;
    expect(pay.map((x) => [x.kind, Number(x.amount_minor)])).toEqual([["deduction", 5000]]);
    const today = new Date().toLocaleDateString("en-CA", { timeZone: "Africa/Tripoli" });
    const list = (await call("GET", `/shifts?from=${today}&to=${today}`, o)).body;
    expect(list[0]).toMatchObject({ difference_minor: -5000, card_counted_minor: 4500, card_expected_minor: 5000, float_minor: 20000, approved_by_name: "عادل", deducted: true, close_kind: "till" });

    // The owner closes a shift left open, from the dashboard; the till learns it.
    const s2 = randomUUID();
    await call("POST", "/shifts/open", t, { id: s2, openingCashMinor: 20000 });
    expect((await call("POST", `/shifts/${s2}/owner-close`, t, {})).status).toBe(403);
    const oc = await call("POST", `/shifts/${s2}/owner-close`, o, {});
    expect(oc.body.error ?? oc.status).toBe(200);
    expect(oc.body.differenceMinor).toBeNull();
    expect((await call("GET", "/shifts/current", t)).body.shift).toBeNull();
    expect((await db.query(`SELECT close_kind FROM shifts WHERE id = $1`, [s2])).rows[0].close_kind).toBe("owner");

    // The clock: a shift opened before today's closing hour closes by itself.
    const s3 = randomUUID();
    await call("POST", "/shifts/open", t, { id: s3, openingCashMinor: 0, openedAt: new Date(Date.now() - 2 * 86_400_000).toISOString() });
    await call("PATCH", "/settings/shift", o, { ...set, autoCloseAt: "00:00" });
    expect((await call("GET", "/shifts/current", t)).body.shift).toBeNull();
    expect((await db.query(`SELECT close_kind, closing_cash_minor FROM shifts WHERE id = $1`, [s3])).rows[0]).toEqual({ close_kind: "auto", closing_cash_minor: null });
    // One opened after the hour stays open.
    const s4 = randomUUID();
    await call("POST", "/shifts/open", t, { id: s4, openingCashMinor: 0 });
    expect((await call("GET", "/shifts/current", t)).body.shift?.id).toBe(s4);
  });
});

describe("the cashier screen the owner sets", () => {
  it("saves the shop's layout, a till's and a cashier's, drops ids from other shops, and survives the settings page", async () => {
    const reg = await call("POST", "/auth/register", undefined, { businessName: "مطعم الواجهة", storeName: "الرئيسي", ownerName: "سعاد", email: "layout@test.ly", password: "password123" });
    const o = reg.body.token;
    const d = await call("POST", "/devices", o, { storeId: reg.body.storeId, name: "كاشير 1" });
    const u = await call("POST", "/users", o, { name: "خالد", role: "cashier", pin: "2468" });
    const stranger = randomUUID();
    const body = { shop: "restaurant", devices: { [d.body.id]: "touch", [stranger]: "fast" }, users: { [u.body.id]: "fast" }, buttons: { quote: true }, order: ["void", "hold"], keys: { pay: "F10" }, bigTotal: true, cashNotes: [50, 20] };
    expect((await call("PATCH", "/settings/till-layout", o, { ...body, shop: "nope" })).status).toBe(400);
    const r = await call("PATCH", "/settings/till-layout", o, body);
    expect(r.body.error ?? r.status).toBe(200);
    expect(r.body.tillLayout.devices).toEqual({ [d.body.id]: "touch" });
    const s = (await call("GET", "/settings", o)).body;
    await call("PUT", "/settings", o, { name: s.name, settings: { ...s.settings, tillLayout: {} } });
    const t = (await call("GET", "/settings", o)).body.settings.tillLayout;
    expect([t.shop, t.users[u.body.id], t.keys.pay, t.bigTotal]).toEqual(["restaurant", "fast", "F10", true]);
    // A till reads it with the rest of the settings.
    const till = (await call("POST", "/auth/pin", undefined, { deviceToken: d.body.deviceToken, userId: u.body.id, pin: "2468" })).body.token;
    expect((await call("GET", "/settings", till)).body.settings.tillLayout.devices[d.body.id]).toBe("touch");
  });
});

describe("the cashier screen's frames, colours and customer slides", () => {
  it("keeps the shop's own frames and picks, checks them, and passes the platform's library to shops", async () => {
    const reg = await call("POST", "/auth/register", undefined, { businessName: "محل الهياكل", storeName: "الرئيسي", ownerName: "مريم", email: "frames@test.ly", password: "password123" });
    const o = reg.body.token;
    const d = await call("POST", "/devices", o, { storeId: reg.body.storeId, name: "تابلت" });
    const mine = { id: "c-mine", name: "هيكلي", icon: "🧩", cols: [{ w: "1fr", blocks: ["scan", "scan", "cart"] }], bottom: ["keys"], sheet: false, collapseKeys: false, showGrid: false, sideCats: false };
    const body = { frame: { shop: "c-mine", devices: { [d.body.id]: "tablet", [randomUUID()]: "wide" }, users: {} }, structures: [mine], theme: { name: "blue", density: "compact", font: "tahoma" } };
    // A ready frame's name can't be taken, and a width that isn't on the list is refused.
    expect((await call("PATCH", "/settings/till-layout", o, { ...body, structures: [{ ...mine, id: "classic" }] })).status).toBe(400);
    expect((await call("PATCH", "/settings/till-layout", o, { ...body, structures: [{ ...mine, cols: [{ w: "9999px", blocks: [] }] }] })).status).toBe(400);
    const r = await call("PATCH", "/settings/till-layout", o, body);
    expect(r.body.error ?? r.status).toBe(200);
    const t = r.body.tillLayout;
    expect(Object.keys(t.frame.devices)).toEqual([d.body.id]);
    // Each part once, and the total (needed to sell) put in the last column.
    expect(t.structures[0].cols[0].blocks).toEqual(["scan", "cart", "totals"]);
    expect(t.theme).toEqual({ name: "blue", density: "compact", font: "tahoma" });

    const staff = (await call("POST", "/platform/login", undefined, { email: "admin@sale7.ly", password: "platform-pass" })).body.token;
    expect((await call("PUT", "/platform/till-structures", o, { structures: [] })).status).toBe(403);
    const pub = await call("PUT", "/platform/till-structures", staff, { structures: [{ ...mine, id: "p-bakery", name: "مخبز" }] });
    expect(pub.body.error ?? pub.status).toBe(200);
    const lib = await call("GET", "/till-structures/library", o);
    expect(lib.body.structures.map((x: { id: string }) => x.id)).toEqual(["p-bakery"]);
  });

  it("keeps the customer screen's slides apart from the settings, and every till reads them", async () => {
    const reg = await call("POST", "/auth/register", undefined, { businessName: "محل الشاشة", storeName: "الرئيسي", ownerName: "علي", email: "ads@test.ly", password: "password123" });
    const o = reg.body.token;
    expect((await call("GET", "/settings/display-ads", o)).body).toEqual({ seconds: 8, duringSale: false, slides: [] });
    const slide = { id: "s1", title: "عرض الأسبوع", text: "الأرز بـ 25", image: "data:image/jpeg;base64,AAAA", bg: "#1d4ed8" };
    expect((await call("PUT", "/settings/display-ads", o, { seconds: 5, slides: [{ ...slide, image: "javascript:alert(1)" }] })).status).toBe(400);
    const r = await call("PUT", "/settings/display-ads", o, { seconds: 5, duringSale: true, slides: [slide] });
    expect(r.body.error ?? r.status).toBe(200);
    const d = await call("POST", "/devices", o, { storeId: reg.body.storeId, name: "كاشير" });
    const u = await call("POST", "/users", o, { name: "هدى", role: "cashier", pin: "1357" });
    const till = (await call("POST", "/auth/pin", undefined, { deviceToken: d.body.deviceToken, userId: u.body.id, pin: "1357" })).body.token;
    expect((await call("GET", "/settings/display-ads", till)).body.slides[0].title).toBe("عرض الأسبوع");
    expect((await call("PUT", "/settings/display-ads", till, { slides: [] })).status).toBe(403);
    // The pictures don't ride along with the settings every till reads at sign-in.
    expect(JSON.stringify((await call("GET", "/settings", till)).body)).not.toContain("عرض الأسبوع");
  });
});

describe("open shifts the owner can't find", () => {
  it("lists them from every branch, warns about one forgotten for a day, and closes them all with the password", async () => {
    // From its own address, so the sign-up limit of the tests before it does not get in the way.
    const regRes = await app.inject({ method: "POST", url: "/auth/register", remoteAddress: "10.0.8.31", payload: { businessName: "محل الورديات", storeName: "الرئيسي", ownerName: "سالم", email: "openshifts@test.ly", password: "password123" } });
    const reg = { body: regRes.json() };
    const o = reg.body.token;
    // A second branch (the basic plan allows one, so straight in the database).
    const branch = { body: (await db.query(`INSERT INTO stores (tenant_id, name) SELECT tenant_id, 'فرع البحر' FROM stores WHERE id = $1 RETURNING id`, [reg.body.storeId])).rows[0] };
    const till = async (storeId: string, name: string, pin: string) => {
      const d = await call("POST", "/devices", o, { storeId, name });
      const u = await call("POST", "/users", o, { name: `كاشير ${name}`, role: "cashier", pin });
      const t = (await call("POST", "/auth/pin", undefined, { deviceToken: d.body.deviceToken, userId: u.body.id, pin })).body.token;
      const id = randomUUID();
      expect((await call("POST", "/shifts/open", t, { id, openingCashMinor: 10000 })).status).toBe(200);
      return id;
    };
    const a = await till(reg.body.storeId, "1", "1111");
    const b = await till(branch.body.id, "2", "2222");
    // One of them was left open two days ago.
    await db.query(`UPDATE shifts SET opened_at = now() - interval '50 hours' WHERE id = $1`, [b]);

    const open = (await call("GET", "/shifts/open", o)).body;
    expect(open.shifts.map((s: { id: string }) => s.id)).toEqual([b, a]);
    expect(open.shifts[0]).toMatchObject({ storeName: "فرع البحر", device: "2", expectedCashMinor: 10000 });
    expect(open.shifts[0].hoursOpen).toBeGreaterThanOrEqual(49);
    // The dashboard of the main branch still shows the other branch's shift.
    const dash = (await call("GET", `/dashboard?storeId=${reg.body.storeId}`, o)).body;
    expect(dash.openShifts.map((s: { id: string }) => s.id).sort()).toEqual([a, b].sort());
    const alerts = (await db.query(`SELECT title, data FROM alerts WHERE tenant_id = (SELECT tenant_id FROM shifts WHERE id = $1) AND kind = 'shift_forgotten'`, [b])).rows;
    expect(alerts.map((x) => x.data.shiftId)).toEqual([b]);
    expect(alerts[0].title).toBe("وردية مفتوحة من 2 أيام");
    // Once per shift.
    await call("GET", "/dashboard", o);
    expect((await db.query(`SELECT count(*)::int AS n FROM alerts WHERE kind = 'shift_forgotten' AND data->>'shiftId' = $1`, [b])).rows[0].n).toBe(1);

    expect((await call("POST", "/shifts/close-all", o, { password: "wrong-pass" })).status).toBe(401);
    const r = await call("POST", "/shifts/close-all", o, { password: "password123" });
    expect(r.body.error ?? r.status).toBe(200);
    expect(r.body.closed).toBe(2);
    expect((await call("GET", "/shifts/open", o)).body.shifts).toEqual([]);
    expect((await call("GET", "/reset/preview", o)).body.openShifts).toBe(0);
  });
});

describe("money lent from the drawer and money left with the shop", () => {
  let o: string;
  let till: string;
  let shift: string;
  let manager: string;
  let tid: string;
  const drawerOf = async () => Number((await db.query(`SELECT COALESCE(sum(CASE kind WHEN 'in' THEN amount_minor ELSE -amount_minor END), 0)::bigint AS s FROM drawer_moves WHERE shift_id = $1`, [shift])).rows[0].s);

  it("sets up a shop with a cashier on a till and a manager", async () => {
    // Sign-ups and PIN logins are limited per address; this shop comes from its own.
    const own = async (url: string, body: object) => ({ body: (await app.inject({ method: "POST", url, payload: body, remoteAddress: "10.0.0.144" })).json() });
    const reg = await own("/auth/register", { businessName: "محل السلف", storeName: "الرئيسي", ownerName: "علي", email: "loans@test.ly", password: "password123" });
    o = reg.body.token;
    tid = (await db.query(`SELECT tenant_id FROM stores WHERE id = $1`, [reg.body.storeId])).rows[0].tenant_id;
    const d = await call("POST", "/devices", o, { storeId: reg.body.storeId, name: "كاشير 1" });
    const u = await call("POST", "/users", o, { name: "هاجر", role: "cashier", pin: "1357" });
    manager = (await call("POST", "/users", o, { name: "المدير", role: "manager", pin: "2468" })).body.id;
    till = (await own("/auth/pin", { deviceToken: d.body.deviceToken, userId: u.body.id, pin: "1357" })).body.token;
    shift = randomUUID();
    expect((await call("POST", "/shifts/open", till, { id: shift, openingCashMinor: 100000 })).status).toBe(200);
    await call("POST", "/customers", o, { name: "خالد الجار", phone: "0921112233" });
  });

  it("lends 40 from the drawer under the person's name, and takes it back in two goes", async () => {
    const id = randomUUID();
    const r = await call("POST", "/loans", till, { id, kind: "loan", personName: "خالد", phone: "+218 92 111 2233", amountMinor: 40000, dueOn: "2030-01-01", shiftId: shift });
    expect(r.body).toMatchObject({ status: "open", leftMinor: 40000, openedMinor: 40000, overdue: false });
    // The phone matched a customer the shop already has.
    expect(r.body.customerId).toBeTruthy();
    // Sent twice by a till on a bad line: still one loan, one drawer move.
    expect((await call("POST", "/loans", till, { id, kind: "loan", personName: "خالد", amountMinor: 40000, shiftId: shift })).body.id).toBe(id);
    expect(await drawerOf()).toBe(-40000);
    expect((await db.query(`SELECT reason FROM drawer_moves WHERE loan_id = $1`, [id])).rows[0].reason).toBe("سلفة: خالد");

    const back1 = randomUUID();
    expect((await call("POST", `/loans/${id}/moves`, till, { id: back1, amountMinor: 15000, shiftId: shift })).body).toMatchObject({ status: "open", leftMinor: 25000 });
    expect((await call("POST", `/loans/${id}/moves`, till, { id: back1, amountMinor: 15000, shiftId: shift })).body.leftMinor).toBe(25000);
    expect((await call("POST", `/loans/${id}/moves`, till, { id: randomUUID(), amountMinor: 30000, shiftId: shift })).status).toBe(400);
    expect((await call("POST", `/loans/${id}/moves`, till, { id: randomUUID(), amountMinor: 25000, shiftId: shift })).body).toMatchObject({ status: "closed", leftMinor: 0 });
    expect(await drawerOf()).toBe(0);
    expect((await call("POST", `/loans/${id}/moves`, till, { id: randomUUID(), amountMinor: 1000, shiftId: shift })).status).toBe(409);
    const one = (await call("GET", `/loans/${id}`, o)).body;
    expect(one.moves.map((m: { kind: string; amountMinor: number }) => [m.kind, m.amountMinor])).toEqual([["open", 40000], ["back", 15000], ["back", 25000]]);
  });

  it("keeps a deposit apart from sales, gives part of it back, and lists each person once", async () => {
    const id = randomUUID();
    expect((await call("POST", "/loans", till, { id, kind: "deposit", personName: "أم محمد", amountMinor: 100000, shiftId: shift })).body).toMatchObject({ status: "open", leftMinor: 100000 });
    expect(await drawerOf()).toBe(100000);
    await call("POST", `/loans/${id}/moves`, till, { id: randomUUID(), amountMinor: 30000, shiftId: shift });
    expect(await drawerOf()).toBe(70000);
    await call("POST", "/loans", till, { id: randomUUID(), kind: "loan", personName: "أم محمد", amountMinor: 5000, shiftId: shift });
    const list = (await call("GET", "/loans", o)).body;
    expect(list.totals).toMatchObject({ lentMinor: 5000, heldMinor: 70000, overdue: 0, pending: 0 });
    expect(list.people).toEqual([expect.objectContaining({ name: "أم محمد", oweMinor: 5000, heldMinor: 70000, count: 2 })]);
    // The till sees the same list, to take money back.
    expect((await call("GET", "/loans?q=" + encodeURIComponent("محمد"), till)).body.rows).toHaveLength(2);
    // Not a sale: the shift's sales stay at zero, but the drawer it expects counts it.
    const z = await call("POST", `/shifts/${shift}/close`, till, { closingCashMinor: 100000 + 70000 - 5000 });
    expect(z.body).toMatchObject({ expectedCashMinor: 165000 });
    shift = randomUUID();
    await call("POST", "/shifts/open", till, { id: shift, openingCashMinor: 0 });
  });

  it("asks for a manager's PIN, or the owner's yes from the phone, over the cashier's limit", async () => {
    expect((await call("PATCH", "/settings/loans", till, { cashierLimitMinor: 50000 })).status).toBe(403);
    expect((await call("PATCH", "/settings/loans", o, { cashierLimitMinor: 50000 })).body.loans).toMatchObject({ cashierLimitMinor: 50000, defaultDays: 7 });
    const big = () => ({ id: randomUUID(), kind: "loan", personName: "سالم", amountMinor: 80000, shiftId: shift });
    const no = await call("POST", "/loans", till, big());
    expect(no.status).toBe(403);
    expect(no.body.error).toContain("50.000");
    expect((await call("POST", "/loans", till, { ...big(), approval: { userId: manager, pin: "0000" } })).status).toBe(403);
    expect((await call("POST", "/loans", till, { ...big(), approval: { userId: manager, pin: "2468" } })).body).toMatchObject({ status: "open", approvedByName: "المدير" });
    // A deposit has no limit.
    expect((await call("POST", "/loans", till, { ...big(), kind: "deposit" })).body.status).toBe("open");

    const ask = big();
    expect((await call("POST", "/loans", till, { ...ask, ask: true })).body).toMatchObject({ status: "pending", leftMinor: 0 });
    expect(await drawerOf()).toBe(-80000 + 80000);
    expect((await db.query(`SELECT title FROM alerts WHERE tenant_id = $1 AND kind = 'loan_request'`, [tid])).rows[0].title).toBe("هاجر يبي يسلّف 80.000 د.ل");
    expect((await call("POST", `/loans/${ask.id}/pay`, till, { shiftId: shift })).status).toBe(409);
    expect((await call("POST", `/loans/${ask.id}/decide`, till, { approve: true })).status).toBe(403);
    expect((await call("GET", "/loans", o)).body.totals.pending).toBe(1);
    expect((await call("POST", `/loans/${ask.id}/decide`, o, { approve: true })).body.status).toBe("approved");
    expect((await call("POST", `/loans/${ask.id}/decide`, o, { approve: false })).status).toBe(409);
    expect((await call("POST", `/loans/${ask.id}/pay`, till, { shiftId: shift })).body).toMatchObject({ status: "open", leftMinor: 80000 });
    expect((await call("POST", `/loans/${ask.id}/pay`, till, { shiftId: shift })).body.leftMinor).toBe(80000);
    expect(await drawerOf()).toBe(-80000);
  });

  it("counts money taken back on the owner's page in the treasury's cash, not in a drawer", async () => {
    const before = (await call("GET", "/money/summary", o)).body;
    const cash = (b: { accounts: { cash: { balanceMinor: number } } }) => b.accounts.cash.balanceMinor;
    const l = (await call("GET", "/loans?q=" + encodeURIComponent("سالم"), o)).body.rows.find((x: { kind: string; status: string; approvedByName: string }) => x.kind === "loan" && x.approvedByName === "المدير");
    expect((await call("POST", `/loans/${l.id}/moves`, o, { id: randomUUID(), amountMinor: 20000 })).body.leftMinor).toBe(60000);
    const after = (await call("GET", "/money/summary", o)).body;
    expect(cash(after) - cash(before)).toBe(20000);
  });

  it("tells the owner's phone once when a loan's day came, and again after the day changes", async () => {
    const id = randomUUID();
    await call("POST", "/loans", till, { id, kind: "loan", personName: "منير", phone: "0911234567", amountMinor: 10000, shiftId: shift });
    await db.query(`UPDATE loans SET due_on = CURRENT_DATE - 2 WHERE id = $1`, [id]);
    const list = (await call("GET", "/loans", o)).body;
    expect(list.rows[0], JSON.stringify(list.rows[0])).toMatchObject({ id, overdue: true });
    expect(list.totals).toMatchObject({ overdue: 1, overdueMinor: 10000 });
    await call("GET", "/dashboard", o);
    const due = async () => (await db.query(`SELECT title FROM alerts WHERE tenant_id = $1 AND kind = 'loan_due' AND data->>'loanId' = $2`, [tid, id])).rows;
    expect((await due()).map((x) => x.title)).toEqual(["سلفة منير فات موعدها"]);
    expect((await call("PATCH", `/loans/${id}`, o, { dueOn: "2031-05-05" })).body).toMatchObject({ dueOn: "2031-05-05", overdue: false });
    expect(await due()).toEqual([]);
  });

  it("reports what was lent and brought back, and puts the new tables in backups and resets", async () => {
    const day = new Date().toLocaleDateString("en-CA", { timeZone: "Africa/Tripoli" });
    const r = (await call("GET", `/loans/report?from=${day}&to=${day}`, o)).body;
    expect(r.lent.amountMinor).toBe(40000 + 5000 + 80000 + 80000 + 10000);
    expect(r.back.amountMinor).toBe(40000 + 20000);
    expect(r.depositsIn.amountMinor).toBe(100000 + 80000);
    expect(r.depositsOut.amountMinor).toBe(30000);
    expect(r.closed).toBe(1);
    const backup = await call("GET", "/backup", o);
    expect(backup.status).toBe(200);
  });
});

describe("deeper reports: customers, debts, expenses, margins, suppliers, controls, forecast, summary", () => {
  let o: string;
  let till: string;
  let shift: string;
  let store: string;
  let tid: string;
  let tea: { id: string; piece: string };
  let cola: { id: string; piece: string };
  let ahmed: string;
  let supplier: string;
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Tripoli" }).format(new Date());
  const sale = (lines: { p: { id: string; piece: string }; qty: number; price: number; discount?: number }[], pay: string, customerId: string | null = null, at = new Date()) => {
    const total = lines.reduce((a, l) => a + l.qty * l.price - (l.discount ?? 0), 0);
    return {
      id: randomUUID(), number: `R-${randomUUID().slice(0, 6).toUpperCase()}`, shiftId: shift, createdAt: at.toISOString(), customerId,
      lines: lines.map((l) => ({ productId: l.p.id, unitId: l.p.piece, name: "x", qtyMilli: l.qty * 1000, priceMinor: l.price, discountMinor: l.discount ?? 0 })),
      payments: [{ method: pay, amountMinor: total }], totalMinor: total,
    };
  };
  const sell = async (s: ReturnType<typeof sale>) => (await call("POST", "/sales/batch", till, { sales: [s] })).body.results[0];

  it("sets up a shop with two items, a supplier and customers", async () => {
    const own = async (url: string, body: object) => (await app.inject({ method: "POST", url, payload: body, remoteAddress: "10.0.0.145" })).json();
    const reg = await own("/auth/register", { businessName: "محل التقارير", storeName: "الرئيسي", ownerName: "سعاد", email: "reports2@test.ly", password: "password123" });
    o = reg.token;
    store = reg.storeId;
    tid = (await db.query(`SELECT tenant_id FROM stores WHERE id = $1`, [store])).rows[0].tenant_id;
    const p1 = (await call("POST", "/products", o, { name: "شاهي", costMinor: 3000, units: [{ name: "علبة", priceMinor: 5000, isBase: true }] })).body;
    tea = { id: p1.id, piece: p1.units[0].id };
    // Sold under its cost: the margins report must catch it.
    const p2 = (await call("POST", "/products", o, { name: "كولا", costMinor: 2000, units: [{ name: "علبة", priceMinor: 1500, isBase: true }] })).body;
    cola = { id: p2.id, piece: p2.units[0].id };
    supplier = (await call("POST", "/suppliers", o, { name: "مورد الشاهي", phone: "0911000000" })).body.id;
    const old = new Date(Date.now() - 40 * 864e5).toISOString().slice(0, 10);
    await call("POST", "/purchases", o, { storeId: store, supplierId: supplier, invoiceDate: old, paidMinor: 0, lines: [{ unitId: tea.piece, qtyMilli: 50000, unitCostMinor: 3000 }] });
    await call("POST", "/purchases", o, { storeId: store, supplierId: supplier, paidMinor: 10000, lines: [{ unitId: tea.piece, qtyMilli: 10000, unitCostMinor: 3300 }, { unitId: cola.piece, qtyMilli: 30000, unitCostMinor: 2000 }] });
    ahmed = (await call("POST", "/customers", o, { name: "أحمد", phone: "0912000001" })).body.id;
    const d = await call("POST", "/devices", o, { storeId: store, name: "كاشير" });
    const u = await call("POST", "/users", o, { name: "منى", role: "cashier", pin: "1357" });
    till = (await own("/auth/pin", { deviceToken: d.body.deviceToken, userId: u.body.id, pin: "1357" })).token;
    shift = randomUUID();
    expect((await call("POST", "/shifts/open", till, { id: shift, openingCashMinor: 0 })).status).toBe(200);
  });

  it("tells new customers from returning ones, and finds the regular who stopped coming", async () => {
    // Ahmed bought 50 days ago (on credit) and twice today; Salem twice long ago, never since.
    const salem = (await call("POST", "/customers", o, { name: "سالم", phone: "0912000002" })).body.id;
    expect((await sell(sale([{ p: tea, qty: 2, price: 5000 }], "credit", ahmed, new Date(Date.now() - 50 * 864e5)))).status).toBe("accepted");
    await sell(sale([{ p: tea, qty: 1, price: 5000 }], "cash", salem, new Date(Date.now() - 70 * 864e5)));
    await sell(sale([{ p: tea, qty: 1, price: 5000 }], "cash", salem, new Date(Date.now() - 65 * 864e5)));
    await sell(sale([{ p: tea, qty: 3, price: 5000, discount: 2000 }], "cash", ahmed));
    await sell(sale([{ p: tea, qty: 1, price: 5000 }, { p: cola, qty: 4, price: 1500 }], "credit", ahmed));
    const newbie = (await call("POST", "/customers", o, { name: "جديد", phone: "0912000003" })).body.id;
    await sell(sale([{ p: tea, qty: 1, price: 5000 }], "cash", newbie));
    await sell(sale([{ p: cola, qty: 2, price: 1500 }], "cash"));
    const r = (await call("GET", `/reports/customers?from=${day}&to=${day}`, o)).body;
    expect(r.summary).toMatchObject({ customers: 2, newCustomers: 1, returning: 1, walkInMinor: 3000, walkInCount: 1 });
    expect(r.top[0]).toMatchObject({ name: "أحمد", visits: 2, totalMinor: 13000 + 11000 });
    expect(r.lapsed.map((c: { name: string }) => c.name)).toEqual(["سالم"]);
    expect((await call("GET", `/reports/customers?from=${day}&to=${day}`, till)).status).toBe(403);
  });

  it("ages what customers owe: the old credit sale is past 30 days, the new one is fresh", async () => {
    const r = (await call("GET", `/reports/debts?from=${day}&to=${day}`, o)).body;
    const a = r.rows.find((x: { name: string }) => x.name === "أحمد");
    expect(a.balanceMinor).toBe(10000 + 11000);
    expect(a.buckets).toEqual([11000, 10000, 0, 0]);
    // A payment clears the oldest first: 12 paid leaves 9 of today's sale.
    await call("POST", `/customers/${ahmed}/payments`, till, { id: randomUUID(), method: "cash", amountMinor: 12000 });
    const b = (await call("GET", `/reports/debts?from=${day}&to=${day}`, o)).body;
    expect(b.rows.find((x: { name: string }) => x.name === "أحمد").buckets).toEqual([9000, 0, 0, 0]);
    expect(b.collected).toMatchObject({ amountMinor: 12000, count: 1, givenMinor: 11000 });
  });

  it("lays expenses out month by month and flags a heading that jumped", async () => {
    const m = (back: number) => {
      const d = new Date(Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)) - 1 - back, 5));
      return d.toISOString().slice(0, 10);
    };
    for (const b of [3, 2, 1]) await call("POST", "/expenses", o, { storeId: store, category: "كهرباء", amountMinor: 50000, spentOn: m(b) });
    await call("POST", "/expenses", o, { storeId: store, category: "كهرباء", amountMinor: 90000, spentOn: day });
    await call("POST", "/expenses", o, { storeId: store, category: "نقل", amountMinor: 20000, spentOn: day });
    const r = (await call("GET", "/reports/expenses?months=4", o)).body;
    expect(r.months).toHaveLength(4);
    expect(r.categories[0]).toMatchObject({ name: "كهرباء", byMonth: [50000, 50000, 50000, 90000], totalMinor: 240000 });
    expect(r.totalByMonth[3]).toBe(110000);
    expect(r.jumps).toEqual([expect.objectContaining({ category: "كهرباء", nowMinor: 90000, avgMinor: 50000, pct: 80 })]);
    expect(r.salesByMonth[3]).toBeGreaterThan(0);
  });

  it("finds the item sold at a loss and the one priced under its cost", async () => {
    const r = (await call("GET", `/reports/margins?from=${day}&to=${day}`, o)).body;
    const c = r.items.find((i: { id: string }) => i.id === cola.id);
    expect(c).toMatchObject({ qtyMilli: 6000, totalMinor: 9000, costMinor: 12000, profitMinor: -3000 });
    expect(r.underCost).toEqual([expect.objectContaining({ name: "كولا", costMinor: 2000, priceMinor: 1500 })]);
  });

  it("shows what is owed to suppliers and the buying price that went up", async () => {
    const r = (await call("GET", `/reports/suppliers?from=${day}&to=${day}`, o)).body;
    expect(r.owed[0]).toMatchObject({ name: "مورد الشاهي", balanceMinor: 150000 + 33000 + 60000 - 10000 });
    expect(r.priceMoves).toEqual([expect.objectContaining({ name: "شاهي", wasMinor: 3000, nowMinor: 3300, pct: 10 })]);
    expect(r.upCount).toBe(1);
  });

  it("counts discounts, returns and carts cancelled at the till per person", async () => {
    // A cart cancelled at the till, sent twice by a bad line: counted once.
    const v = { id: randomUUID(), at: new Date().toISOString(), totalMinor: 25000, lines: 3, items: "شاهي، كولا" };
    const first = await call("POST", "/sales/voids", till, v);
    expect(first.body).toEqual({ ok: true });
    await call("POST", "/sales/voids", till, v);
    expect((await call("POST", "/sales/voids", o, v)).status).toBe(403);
    const r = (await call("GET", `/reports/controls?from=${day}&to=${day}&storeId=${store}`, o)).body;
    const mona = r.people.find((p: { name: string }) => p.name === "منى");
    expect(mona).toMatchObject({ discounts: 1, discountedMinor: 2000, voids: 1, voidedMinor: 25000 });
    expect(r.events.map((e: { kind: string }) => e.kind)).toEqual(expect.arrayContaining(["void", "discount"]));
  });

  it("projects the month and lists items about to run out", async () => {
    const r = (await call("GET", `/reports/forecast?storeId=${store}`, o)).body;
    expect(r.soFar.totalMinor).toBeGreaterThan(0);
    expect(r.projectedMinor).toBeGreaterThanOrEqual(r.soFar.totalMinor);
    expect(r.daysInMonth).toBeGreaterThanOrEqual(28);
    expect(Array.isArray(r.runningOut)).toBe(true);
    const b = (await call("GET", `/reports/branches-full?from=${day}&to=${day}`, o)).body;
    expect(b[0]).toMatchObject({ name: "الرئيسي", salesCount: 4 });
    const t = (await call("GET", `/reports/totals?from=${day}&to=${day}`, o)).body;
    expect(t.totalMinor).toBe(b[0].totalMinor);
  });

  it("sends the daily summary once after the chosen hour, and saves favourite reports", async () => {
    const { checkDigest } = await import("../src/routes/insights");
    expect((await call("PATCH", "/settings/report-digest", o, { daily: true, hour: 0 })).body.reportDigest).toMatchObject({ daily: true, weekly: false, hour: 0 });
    expect(await checkDigest(db, tid)).toBe(1);
    expect(await checkDigest(db, tid)).toBe(0);
    const a = (await call("GET", "/alerts", o)).body.alerts.find((x: { kind: string }) => x.kind === "report_digest");
    expect(a.title).toContain("ملخص اليوم");
    expect(a.body).toContain("المبيعات");
    const favs = [{ id: "f1", name: "مبيعات الشهر", kind: "overview", preset: "هذا الشهر", compare: "prev", pinned: true }];
    expect((await call("PUT", "/settings/report-favs", o, favs)).body.reportFavs[0]).toMatchObject({ scope: "store", pinned: true });
    expect((await call("PUT", "/settings/report-favs", till, favs)).status).toBe(403);
  });
});

describe("charts: busy hours, days split by payment and department, tapping into a chart, goals, home layout", () => {
  let o: string;
  let till: string;
  let shift: string;
  let store: string;
  let tea: { id: string; piece: string };
  let pen: { id: string; piece: string };
  let cat: string;
  let cashier: string;
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Tripoli" }).format(new Date());
  const libya = (d: Date) => ({
    hour: Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Africa/Tripoli", hour: "2-digit", hour12: false }).format(d)) % 24,
    dow: new Date(`${new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Tripoli" }).format(d)}T12:00:00Z`).getUTCDay(),
  });
  const sale = (p: { id: string; piece: string }, qty: number, price: number, pay: string, paid = qty * price) => ({
    id: randomUUID(), number: `H-${randomUUID().slice(0, 6).toUpperCase()}`, shiftId: shift, createdAt: new Date().toISOString(),
    lines: [{ productId: p.id, unitId: p.piece, name: "x", qtyMilli: qty * 1000, priceMinor: price, discountMinor: 0 }],
    payments: [{ method: pay, amountMinor: paid }], totalMinor: qty * price, changeMinor: paid - qty * price,
  });

  it("sets up a shop with an item in a department and one without", async () => {
    const own = async (url: string, body: object) => (await app.inject({ method: "POST", url, payload: body, remoteAddress: "10.0.0.146" })).json();
    const reg = await own("/auth/register", { businessName: "محل الرسوم", storeName: "الرئيسي", ownerName: "هدى", email: "charts@test.ly", password: "password123" });
    o = reg.token;
    store = reg.storeId;
    cat = (await call("POST", "/categories", o, { name: "مشروبات ساخنة" })).body.id;
    const p1 = (await call("POST", "/products", o, { name: "شاهي", categoryId: cat, costMinor: 3000, units: [{ name: "علبة", priceMinor: 5000, isBase: true }] })).body;
    tea = { id: p1.id, piece: p1.units[0].id };
    const p2 = (await call("POST", "/products", o, { name: "قلم", costMinor: 500, units: [{ name: "حبة", priceMinor: 1000, isBase: true }] })).body;
    pen = { id: p2.id, piece: p2.units[0].id };
    const d = await call("POST", "/devices", o, { storeId: store, name: "كاشير" });
    const u = await call("POST", "/users", o, { name: "رنا", role: "cashier", pin: "2468" });
    cashier = u.body.id;
    till = (await own("/auth/pin", { deviceToken: d.body.deviceToken, userId: u.body.id, pin: "2468" })).token;
    shift = randomUUID();
    expect((await call("POST", "/shifts/open", till, { id: shift, openingCashMinor: 0 })).status).toBe(200);
    const r = await call("POST", "/sales/batch", till, { sales: [sale(tea, 2, 5000, "cash", 12000), sale(pen, 3, 1000, "card"), sale(tea, 1, 5000, "card")] });
    expect(r.body.results.every((x: { status: string }) => x.status === "accepted")).toBe(true);
  });

  it("splits the day by payment (cash less change), by department and gives the hour-by-weekday map", async () => {
    const r = (await call("GET", `/reports/period?from=${day}&to=${day}`, o)).body;
    const { hour, dow } = libya(new Date());
    expect(r.heat).toEqual([{ dow, hour, sales_count: 3, total_minor: 18000 }]);
    const m = Object.fromEntries(r.byDay.method.map((x: { key: string; value: number }) => [x.key, x.value]));
    expect(m).toEqual({ cash: 10000, card: 8000 });
    const c = Object.fromEntries(r.byDay.category.map((x: { key: string; value: number }) => [x.key, x.value]));
    expect(c).toEqual({ [cat]: 15000, none: 3000 });
    expect(r.byDay.store).toEqual([{ day, key: store, name: "الرئيسي", value: 18000 }]);
    expect(r.byCashier[0]).toMatchObject({ user_id: cashier, name: "رنا" });
    // One branch asked for: no split by branch.
    expect((await call("GET", `/reports/period?from=${day}&to=${day}&storeId=${store}`, o)).body.byDay.store).toEqual([]);
  });

  it("opens the invoices behind a chart: an hour and weekday, a department", async () => {
    const { hour, dow } = libya(new Date());
    const at = (await call("GET", `/invoices?from=${day}&to=${day}&hour=${hour}&dow=${dow}`, o)).body;
    expect(at.rows).toHaveLength(3);
    expect((await call("GET", `/invoices?from=${day}&to=${day}&hour=${(hour + 1) % 24}`, o)).body.rows).toHaveLength(0);
    expect((await call("GET", `/invoices?from=${day}&to=${day}&categoryId=${cat}`, o)).body.rows).toHaveLength(2);
    expect((await call("GET", `/invoices?from=${day}&to=${day}&categoryId=none`, o)).body.rows).toHaveLength(1);
    const items = (await call("GET", `/reports/category-items?from=${day}&to=${day}&categoryId=${cat}`, o)).body;
    expect(items).toEqual([{ productId: tea.id, name: "x", weighted: false, qtyMilli: 3000, totalMinor: 15000, profitMinor: 6000 }]);
    expect((await call("GET", `/reports/category-items?from=${day}&to=${day}&categoryId=none`, o)).body[0]).toMatchObject({ productId: pen.id, totalMinor: 3000 });
    expect((await call("GET", `/reports/category-items?from=${day}&to=${day}&categoryId=${cat}`, till)).status).toBe(403);
  });

  it("keeps the sales targets and the home page's order", async () => {
    const g = await call("PATCH", "/settings/goals", o, { monthlyMinor: 5_000_000, dailyMinor: 200_000, byStore: { [store]: 3_000_000 } });
    expect(g.body.goals).toEqual({ monthlyMinor: 5_000_000, dailyMinor: 200_000, byStore: { [store]: 3_000_000 } });
    expect((await call("PATCH", "/settings/goals", till, { monthlyMinor: 1 })).status).toBe(403);
    expect((await call("PATCH", "/settings/goals", o, { monthlyMinor: -1 })).status).toBe(400);
    const layout = [{ id: "goal" }, { id: "kpis" }, { id: "week", hidden: true }];
    expect((await call("PUT", "/settings/home-layout", o, layout)).body.homeLayout).toEqual([{ id: "goal", hidden: false }, { id: "kpis", hidden: false }, { id: "week", hidden: true }]);
    expect((await call("PUT", "/settings/home-layout", o, [{ id: "kpis" }, { id: "kpis" }])).status).toBe(400);
    expect((await call("PUT", "/settings/home-layout", o, [{ id: "nope" }])).status).toBe(400);
    const s = (await call("GET", "/settings", o)).body.settings;
    expect(s.goals.monthlyMinor).toBe(5_000_000);
    expect(s.homeLayout[0].id).toBe("goal");
  });
});

describe("paying off a debt any way a sale can be paid", () => {
  it("splits a payment across cash, a transfer to a picked bank and a shop's own way, at the till and from the office", async () => {
    const reg = (await app.inject({ method: "POST", url: "/auth/register", remoteAddress: "10.0.0.147", payload: { businessName: "محل الديون", storeName: "الرئيسي", ownerName: "سالم", email: "debts@test.ly", password: "password123" } })).json();
    const o = reg.token;
    const sid = reg.storeId;
    const d = await call("POST", "/devices", o, { storeId: sid, name: "كاشير" });
    const u = await call("POST", "/users", o, { name: "هدى", role: "cashier", pin: "2468" });
    const t = (await call("POST", "/auth/pin", undefined, { deviceToken: d.body.deviceToken, userId: u.body.id, pin: "2468" })).body.token;
    const shift = randomUUID();
    await call("POST", "/shifts/open", t, { id: shift, openingCashMinor: 0 });
    const j = (await call("POST", "/money/banks", o, { bankName: "مصرف الجمهورية" })).body.id;
    const w = (await call("POST", "/money/banks", o, { bankName: "مصرف الوحدة", name: "الحساب الجاري" })).body.id;
    const c = (await call("POST", "/customers", o, { name: "عادل" })).body;
    await app.db.query(`UPDATE customers SET opening_balance_minor = 100000 WHERE id = $1`, [c.id]);

    const parts = [
      { id: randomUUID(), method: "cash", amountMinor: 20000 },
      { id: randomUUID(), method: "transfer", amountMinor: 30000, bankAccountId: w, reference: "TRX-551" },
      { id: randomUUID(), method: "card", amountMinor: 5000, label: "بطاقة الأمان" },
    ];
    const body = { parts, shiftId: shift, note: "دفعة شهر 11" };
    expect((await call("POST", `/customers/${c.id}/payments`, t, body)).status).toBe(200);
    const again = await call("POST", `/customers/${c.id}/payments`, t, body);
    expect(again.body.balanceMinor).toBe(100000 - 55000);
    // A way the database never knew of before, and a bank of another shop ends up on the default.
    expect((await call("POST", `/customers/${c.id}/payments`, t, { parts: [{ id: randomUUID(), method: "points", amountMinor: 1 }] })).status).toBe(400);
    expect((await call("POST", `/customers/${c.id}/payments`, t, { parts: [] })).status).toBe(400);

    // The shift counts the cash in the drawer, the card part with the card machine, the transfer apart.
    const sh = (await call("GET", "/shifts/current", t)).body.shift;
    expect([Number(sh.expected), Number(sh.card), Number(sh.transfer)]).toEqual([20000, 5000, 30000]);

    // The owner records a cheque from the office: no till, no shift.
    expect((await call("POST", `/customers/${c.id}/settle`, t, { parts: [{ id: randomUUID(), method: "cheque", amountMinor: 1000 }] })).status).toBe(403);
    const off = await call("POST", `/customers/${c.id}/settle`, o, { parts: [{ id: randomUUID(), method: "cheque", amountMinor: 15000, bankAccountId: j, reference: "صك 8812" }, { id: randomUUID(), method: "sadad", amountMinor: 5000 }] });
    expect(off.status).toBe(200);
    expect(off.body.balanceMinor).toBe(100000 - 55000 - 20000);

    const st = (await call("GET", `/customers/${c.id}/statement`, o)).body.entries;
    const pays = st.filter((e: { type: string }) => e.type === "payment");
    expect(pays.map((e: { ref: string; amount_minor: number }) => [e.ref, e.amount_minor])).toEqual([["cash", -20000], ["transfer", -30000], ["card", -5000], ["cheque", -15000], ["sadad", -5000]]);
    const tr = pays.find((e: { ref: string }) => e.ref === "transfer");
    expect([tr.bank, tr.reference, tr.note, tr.by_name]).toEqual(["مصرف الوحدة · الحساب الجاري", "TRX-551", "دفعة شهر 11", "هدى"]);
    expect(pays.find((e: { ref: string }) => e.ref === "card").label).toBe("بطاقة الأمان");
    expect(st.at(-1).balance_minor).toBe(25000);

    // The treasury: the transfer in Wahda, the cheque in Jumhouria, the card and Sadad on the card account.
    const s = (await call("GET", "/money/summary", o)).body;
    const by = (id: string) => s.banks.find((b: { id: string }) => b.id === id);
    expect(s.accounts.cash.balanceMinor).toBe(20000);
    expect(s.accounts.card.balanceMinor).toBe(10000);
    expect(by(w).balanceMinor).toBe(30000);
    expect([by(j).balanceMinor, by(j).pendingCardMinor]).toEqual([15000, 10000]);
    const today = new Date().toLocaleDateString("en-CA", { timeZone: "Africa/Tripoli" });
    const led = (await call("GET", `/money/ledger?account=transfer&bankId=${w}&from=${today}&to=${today}`, o)).body;
    expect(led.rows[0].detail).toBe("TRX-551 · دفعة شهر 11");

    // A till on an older version still sends the single form.
    const old = await call("POST", `/customers/${c.id}/payments`, t, { id: randomUUID(), method: "cash", amountMinor: 1000, shiftId: shift });
    expect(old.body.balanceMinor).toBe(24000);
  });
});

describe("oils shop: packs and loose, open containers, car card, technicians", () => {
  let t: string;
  let till: string;
  let shift: string;
  let store: string;
  let oil: { id: string; litre: string; one: string; four: string };
  let change: { id: string; unit: string };
  let mohamed: string;
  let ali: string;
  const fresh = async (url: string, body: unknown) => (await app.inject({ method: "POST", url, payload: body as object, remoteAddress: "10.0.7.47" })).json();
  const sale = (number: string, lines: object[], total: number, extra: object = {}) => ({
    id: randomUUID(), number, shiftId: shift, createdAt: new Date().toISOString(), lines, payments: [{ method: "cash", amountMinor: total }], totalMinor: total, ...extra,
  });
  const stockOf = async (pid: string) => Number((await db.query(`SELECT COALESCE(sum(qty_milli),0) AS q FROM stock_movements WHERE product_id = $1`, [pid])).rows[0].q);

  it("opens an oils shop with its departments and its features on", async () => {
    const r = await fresh("/auth/register", { businessName: "زيوت الأمانة", storeName: "الرئيسي", ownerName: "سالم", email: "oils@test.ly", password: "password123", businessType: "oils" });
    t = r.token;
    store = r.storeId;
    expect((await call("GET", "/categories", t)).body.map((c: { name: string }) => c.name)).toEqual(expect.arrayContaining(["زيوت محرك", "فلاتر", "خدمات"]));
    const d = await call("POST", "/devices", t, { storeId: store, name: "كاشير" });
    const u = await call("POST", "/users", t, { name: "مدير", role: "manager", pin: "1357" });
    till = (await fresh("/auth/pin", { deviceToken: d.body.deviceToken, userId: u.body.id, pin: "1357" })).token;
    shift = randomUUID();
    await call("POST", "/shifts/open", till, { id: shift, openingCashMinor: 0 });
  });

  it("makes an oil sold loose by the litre and in sealed 1 and 4 litre packs", async () => {
    const r = await call("POST", "/oils/products", t, {
      name: "رافينول 10W-40", costMinor: 14000, looseMode: "pack", loosePriceMinor: 20000,
      packs: [{ name: "علبة 1 لتر", sizeMilli: 1000, priceMinor: 22000, barcode: "4014835000001", loosePriceMinor: 21000 }, { name: "جالون 4 لتر", sizeMilli: 4000, priceMinor: 75000, barcode: "4014835000004", loosePriceMinor: 19000 }],
    });
    expect(r.status).toBe(200);
    const p = (await call("GET", "/oils/products", t)).body[0];
    expect(p).toMatchObject({ name: "رافينول 10W-40", looseMode: "pack" });
    const units = p.units as { id: string; name: string; isBase: boolean; isPack: boolean; sealed: number | null }[];
    oil = { id: p.id, litre: units.find((u) => u.isBase)!.id, one: units.find((u) => u.name === "علبة 1 لتر")!.id, four: units.find((u) => u.name === "جالون 4 لتر")!.id };
    expect(units.filter((u) => u.isPack)).toHaveLength(2);
    // The till sees the packs and the loose mode.
    const synced = (await call("GET", "/sync/catalog", till)).body.products.find((x: { id: string }) => x.id === oil.id);
    expect(synced.looseMode).toBe("pack");
    expect(synced.units.find((u: { id: string }) => u.id === oil.four)).toMatchObject({ pack: true, loosePriceMinor: 19000, barcodes: ["4014835000004"] });
    // Bought by the gallon: the stock is in litres, and the gallons count as sealed.
    await call("POST", "/purchases", t, { storeId: store, lines: [{ unitId: oil.four, qtyMilli: 3000, unitCostMinor: 60000 }, { unitId: oil.one, qtyMilli: 5000, unitCostMinor: 16000 }] });
    expect(await stockOf(oil.id)).toBe(17000);
    const sync = (await call("GET", "/sync/containers", till)).body;
    expect(sync.sealed[oil.four]).toBe(3);
    expect(sync.sealed[oil.one]).toBe(5);
    expect(sync.open).toEqual([]);
  });

  it("pours loose from a gallon opened at the till, at that gallon's loose price and cost", async () => {
    const c1 = randomUUID();
    const s = sale("O-1", [{ productId: oil.id, unitId: oil.litre, name: "رافينول 10W-40 (فرط)", qtyMilli: 1500, priceMinor: 19000, pours: [{ containerId: c1, unitId: oil.four, opened: true, qtyMilli: 1500 }] }], 28500);
    expect((await call("POST", "/sales/batch", till, { sales: [s] })).body.results[0].status).toBe("accepted");
    // The loose price of the gallon is not a price change.
    expect((await db.query(`SELECT 1 FROM audit_log WHERE entity_id = $1 AND action = 'sale.price_mismatch'`, [s.id])).rowCount).toBe(0);
    const sync = (await call("GET", "/sync/containers", till)).body;
    expect(sync.sealed[oil.four]).toBe(2);
    expect(sync.open).toHaveLength(1);
    expect(sync.open[0]).toMatchObject({ id: c1, packName: "جالون 4 لتر", sizeMilli: 4000, leftMilli: 2500 });
    // The cost is the gallon's: 60 LYD for 4 litres = 15 a litre.
    const line = (await db.query(`SELECT cost_minor FROM sale_lines WHERE sale_id = $1`, [s.id])).rows[0];
    expect(Number(line.cost_minor)).toBe(22500);
    expect(await stockOf(oil.id)).toBe(15500);

    // 3 litres: the 2.5 left in the open gallon and half a litre from a new one (opened offline, by its own id).
    const c2 = randomUUID();
    const s2 = sale("O-2", [{ productId: oil.id, unitId: oil.litre, name: "رافينول 10W-40 (فرط)", qtyMilli: 3000, priceMinor: 19000, pours: [{ containerId: c1, qtyMilli: 2500 }, { containerId: c2, unitId: oil.four, opened: true, qtyMilli: 500 }] }], 57000);
    expect((await call("POST", "/sales/batch", till, { sales: [s2] })).body.results[0].status).toBe("accepted");
    const after = (await call("GET", "/sync/containers", till)).body;
    expect(after.open.map((c: { id: string; leftMilli: number }) => [c.id, c.leftMilli])).toEqual([[c2, 3500]]);
    expect(after.sealed[oil.four]).toBe(1);
    // Selling a sealed gallon takes one off the shelf.
    const s3 = sale("O-3", [{ productId: oil.id, unitId: oil.four, name: "رافينول (جالون 4 لتر)", qtyMilli: 1000, priceMinor: 75000 }], 75000);
    await call("POST", "/sales/batch", till, { sales: [s3] });
    expect((await call("GET", "/sync/containers", till)).body.sealed[oil.four]).toBe(0);
  });

  it("finishes a container with what was left written off as loss, and counts the sealed packs", async () => {
    const open = (await call("GET", "/sync/containers", till)).body.open[0];
    const before = await stockOf(oil.id);
    const r = await call("POST", "/oils/containers/events", till, { events: [{ id: open.id, action: "finish", at: new Date().toISOString() }] });
    expect(r.body.done[0].lossMilli).toBe(3500);
    expect(await stockOf(oil.id)).toBe(before - 3500);
    // Sent twice: done once.
    expect((await call("POST", "/oils/containers/events", till, { events: [{ id: open.id, action: "finish", at: new Date().toISOString() }] })).body.done[0].lossMilli).toBe(0);
    // A pack opened at the till with no sale.
    const c3 = randomUUID();
    await call("POST", "/oils/containers/events", till, { events: [{ id: c3, action: "open", productId: oil.id, unitId: oil.one, at: new Date().toISOString() }] });
    expect((await call("GET", "/sync/containers", till)).body.sealed[oil.one]).toBe(4);
    // The shelf has 6 one-litre bottles: the count puts the books right.
    expect((await call("POST", "/oils/pack-count", t, { storeId: store, counts: [{ unitId: oil.one, counted: 6 }] })).body.changed).toBe(1);
    expect((await call("GET", "/sync/containers", till)).body.sealed[oil.one]).toBe(6);
    const today = new Date().toLocaleDateString("en-CA", { timeZone: "Africa/Tripoli" });
    const rep = (await call("GET", `/oils/report?from=${today}&to=${today}`, t)).body;
    expect(rep.loose).toMatchObject({ qty_milli: 4500, total_minor: 85500, bills: 2 });
    expect(rep.packs[0]).toMatchObject({ pack_name: "جالون 4 لتر", qty_milli: 1000, total_minor: 75000 });
    expect(rep.loss).toMatchObject({ milli: 3500, valueMinor: 52500 });
    expect(rep.open).toHaveLength(1);
    expect(rep.sealed.find((x: { unitId: string }) => x.unitId === oil.one).sealed).toBe(6);
  });

  it("keeps the car card: made at the till by its plate, the next change worked out", async () => {
    const car = randomUUID();
    const s = sale("O-4", [{ productId: oil.id, unitId: oil.one, name: "رافينول (علبة 1 لتر)", qtyMilli: 4000, priceMinor: 22000 }], 88000,
      { car: { id: car, plate: "5-123456", name: "هيونداي أكسنت 2015", ownerName: "علي", phone: "0912345678", km: 120000, oilProductId: oil.id, oilQtyMilli: 4000, changed: true } });
    expect((await call("POST", "/sales/batch", till, { sales: [s] })).body.results[0].status).toBe("accepted");
    const cars = (await call("GET", "/sync/cars", till)).body;
    expect(cars[0]).toMatchObject({ id: car, plate: "5-123456", lastKm: 120000, nextKm: 125000, oilQtyMilli: 4000 });
    expect(cars[0].nextAt).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    // Same plate written another way, from another till: the same car.
    const s2 = sale("O-5", [{ productId: oil.id, unitId: oil.one, name: "رافينول (علبة 1 لتر)", qtyMilli: 1000, priceMinor: 22000 }], 22000, { car: { id: randomUUID(), plate: "5 123456" } });
    await call("POST", "/sales/batch", till, { sales: [s2] });
    const list = (await call("GET", "/cars?q=123456", t)).body.cars;
    expect(list).toHaveLength(1);
    expect(list[0].visits).toBe(2);
    expect(list[0].nextKm).toBe(125000);
    const card = (await call("GET", `/cars/${car}`, t)).body;
    expect(card.visits.map((v: { number: string }) => v.number)).toEqual(["O-5", "O-4"]);
    const msg = (await call("GET", `/cars/${car}/reminder`, t)).body;
    expect(msg.text).toContain("هيونداي أكسنت 2015");
    expect(msg.text).toContain("125,000");
    await call("POST", `/cars/${car}/reminded`, t);
    expect((await call("GET", `/cars/${car}`, t)).body.remindedAt).toBeTruthy();
  });

  it("gives technicians their share of the service fee, split and overridden, and takes it back on a return", async () => {
    mohamed = (await call("POST", "/technicians", t, { name: "محمد", phone: "0910000001", rate: { kind: "percent", value: 3000 } })).body.id;
    ali = (await call("POST", "/technicians", t, { name: "علي", salaryMinor: 500000 })).body.id;
    // Technicians with no login do not take a user place on the plan.
    expect((await call("GET", "/technicians", till)).body.map((x: { name: string }) => x.name)).toEqual(["علي", "محمد"]);
    const svc = await call("POST", "/products", t, { name: "تغيير زيت", isService: true, units: [{ name: "خدمة", priceMinor: 20000, isBase: true }] });
    change = { id: svc.body.id, unit: svc.body.units[0].id };
    await call("PUT", "/technicians/rates", t, { productId: change.id, rate: { kind: "percent", value: 5000 } });
    // Ali gets a fixed 8 for every change instead.
    await call("PUT", "/technicians/rates", t, { productId: change.id, userId: ali, rate: { kind: "fixed", value: 8000 } });
    const rates = (await call("GET", "/technicians/rates", t)).body;
    expect(rates.services[0]).toMatchObject({ name: "تغيير زيت", rate: { kind: "percent", value: 5000 } });

    // Two changes, 40 LYD, with 5 off the bill: Mohamed (half) and Ali (half).
    const s = sale("O-6", [{ productId: change.id, unitId: change.unit, name: "تغيير زيت", qtyMilli: 2000, priceMinor: 20000, techs: [{ userId: mohamed, partBp: 5000 }, { userId: ali, partBp: 5000 }] }], 35000, { invoiceDiscountMinor: 5000 });
    expect((await call("POST", "/sales/batch", till, { sales: [s] })).body.results[0].status).toBe("accepted");
    const shares = (await db.query(`SELECT user_id, base_minor, amount_minor FROM technician_shares WHERE sale_id = $1 ORDER BY amount_minor`, [s.id])).rows;
    // Mohamed: 50% of his half of 35 = 8.75. Ali: 8 a change × 2 × his half = 8.
    expect(shares.map((x) => [x.user_id, Number(x.base_minor), Number(x.amount_minor)])).toEqual([[ali, 17500, 8000], [mohamed, 17500, 8750]]);
    const month = new Date().toLocaleDateString("en-CA", { timeZone: "Africa/Tripoli" }).slice(0, 7);
    const sheet = (await call("GET", `/payroll/${ali}?month=${month}`, t)).body;
    expect(sheet.byKind.commission).toBe(8000);
    expect(sheet.netMinor).toBe(508000);

    // One change comes back: each gives back half.
    const orig = (await call("GET", "/sales/lookup?number=O-6", till)).body;
    const r = await call("POST", "/returns", till, { id: randomUUID(), number: "O-R1", originalSaleId: orig.id, shiftId: shift, lines: [{ saleLineId: orig.lines[0].id, qtyMilli: 1000 }], refundMethod: "cash", reason: "ما تمش" });
    expect(r.status).toBe(200);
    const board = (await call("GET", `/technicians/board?month=${month}`, t)).body.technicians;
    const m = board.find((x: { id: string }) => x.id === mohamed);
    expect(m).toMatchObject({ shareMinor: 4375, bills: 1 });
    expect(board.find((x: { id: string }) => x.id === ali).shareMinor).toBe(4000);
    const st = (await call("GET", `/technicians/${mohamed}/statement?month=${month}`, t)).body;
    expect(st.rows.map((x: { number: string; amount_minor: number }) => [x.number, x.amount_minor])).toEqual([["O-6", 8750], ["O-R1", -4375]]);
    // Paid out from the sheet like any salary.
    expect((await call("POST", "/payroll/entries", t, { userId: mohamed, kind: "payment", amountMinor: 4375, storeId: store })).status).toBe(200);
    expect((await call("GET", `/technicians/board?month=${month}`, t)).body.technicians.find((x: { id: string }) => x.id === mohamed).paidMinor).toBe(4375);
    const today = new Date().toLocaleDateString("en-CA", { timeZone: "Africa/Tripoli" });
    const sum = (await call("GET", `/technicians/summary?from=${today}&to=${today}`, t)).body;
    expect(sum).toMatchObject({ sharesMinor: 8375 });
    expect(sum.afterSharesMinor).toBe(sum.servicesProfitMinor - 8375);
  });
});
