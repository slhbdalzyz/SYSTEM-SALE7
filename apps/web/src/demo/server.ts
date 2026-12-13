// The whole API running inside the browser for the demo: the same route code as the server,
// on PGlite (PostgreSQL compiled to WebAssembly) instead of a real database.
import { PGlite } from "@electric-sql/pglite";
import m001 from "../../../api/migrations/001_init.sql?raw";
import m002 from "../../../api/migrations/002_customers_returns.sql?raw";
import m003 from "../../../api/migrations/003_device_kinds.sql?raw";
import m004 from "../../../api/migrations/004_saas.sql?raw";
import m005 from "../../../api/migrations/005_purchasing.sql?raw";
import m006 from "../../../api/migrations/006_branches.sql?raw";
import m007 from "../../../api/migrations/007_offers.sql?raw";
import m008 from "../../../api/migrations/008_online_payments.sql?raw";
import m009 from "../../../api/migrations/009_owner.sql?raw";
import m010 from "../../../api/migrations/010_restore.sql?raw";
import m011 from "../../../api/migrations/011_loyalty.sql?raw";
import m012 from "../../../api/migrations/012_departments_purchases.sql?raw";
import m013 from "../../../api/migrations/013_loyalty_cleanup.sql?raw";
import m014 from "../../../api/migrations/014_payroll_permissions.sql?raw";
import m015 from "../../../api/migrations/015_money.sql?raw";
import m016 from "../../../api/migrations/016_item_card.sql?raw";
import m017 from "../../../api/migrations/017_settings.sql?raw";
import m018 from "../../../api/migrations/018_pro.sql?raw";
import m019 from "../../../api/migrations/019_opening.sql?raw";
import m020 from "../../../api/migrations/020_zakat.sql?raw";
import m021 from "../../../api/migrations/021_till.sql?raw";
import m022 from "../../../api/migrations/022_loyalty.sql?raw";
import m023 from "../../../api/migrations/023_quick_keys.sql?raw";
import m024 from "../../../api/migrations/024_platform.sql?raw";
import m025 from "../../../api/migrations/025_pharmacy.sql?raw";
import m026 from "../../../api/migrations/026_butcher.sql?raw";
import m027 from "../../../api/migrations/027_restaurant.sql?raw";
import m028 from "../../../api/migrations/028_electronics.sql?raw";
import m029 from "../../../api/migrations/029_business_pack.sql?raw";
import m030 from "../../../api/migrations/030_services.sql?raw";
import m034 from "../../../api/migrations/034_device_requests.sql?raw";
import m035 from "../../../api/migrations/035_payment_labels.sql?raw";
import m036 from "../../../api/migrations/036_bank_accounts.sql?raw";
import m037 from "../../../api/migrations/037_ai_helper.sql?raw";
import m038 from "../../../api/migrations/038_barcode_unit_index.sql?raw";
import m039 from "../../../api/migrations/039_device_heartbeat.sql?raw";
import m040 from "../../../api/migrations/040_shift_close.sql?raw";
import m042 from "../../../api/migrations/042_display_ads.sql?raw";
import m043 from "../../../api/migrations/043_shift_forgotten.sql?raw";
import m044 from "../../../api/migrations/044_loans.sql?raw";
import m045 from "../../../api/migrations/045_reports.sql?raw";
import m046 from "../../../api/migrations/046_customer_payment_methods.sql?raw";
import m047 from "../../../api/migrations/047_oils.sql?raw";
import m048 from "../../../api/migrations/048_count_entries.sql?raw";
import m049 from "../../../api/migrations/049_assistant.sql?raw";
import { setGateway } from "../../../api/src/payments/gateway";
import { fakeGateway } from "../../../api/src/payments/fake";
import { authRoutes } from "../../../api/src/routes/auth";
import { adminRoutes } from "../../../api/src/routes/admin";
import { catalogRoutes } from "../../../api/src/routes/catalog";
import { salesRoutes } from "../../../api/src/routes/sales";
import { shiftRoutes } from "../../../api/src/routes/shifts";
import { stockRoutes } from "../../../api/src/routes/stock";
import { reportRoutes } from "../../../api/src/routes/reports";
import { customerRoutes } from "../../../api/src/routes/customers";
import { returnRoutes } from "../../../api/src/routes/returns";
import { deviceRoutes } from "../../../api/src/routes/devices";
import { platformRoutes } from "../../../api/src/routes/platform";
import { subscriptionRoutes } from "../../../api/src/routes/subscription";
import { purchasingRoutes } from "../../../api/src/routes/purchasing";
import { branchRoutes } from "../../../api/src/routes/branches";
import { offerRoutes } from "../../../api/src/routes/offers";
import { ownerRoutes } from "../../../api/src/routes/owner";
import { payrollRoutes } from "../../../api/src/routes/payroll";
import { moneyRoutes } from "../../../api/src/routes/money";
import { settingsRoutes } from "../../../api/src/routes/settings";
import { invoiceRoutes } from "../../../api/src/routes/invoices";
import { restoreRoutes } from "../../../api/src/routes/restore";
import { resetRoutes } from "../../../api/src/routes/reset";
import { loanRoutes } from "../../../api/src/routes/loans";
import { insightRoutes } from "../../../api/src/routes/insights";
import { oilRoutes } from "../../../api/src/routes/oils";
import { countRoutes } from "../../../api/src/routes/counts";
import { zakatRoutes } from "../../../api/src/routes/zakat";
import { loyaltyRoutes } from "../../../api/src/routes/loyalty";
import { quickRoutes } from "../../../api/src/routes/quick";
import { platformProRoutes, runReminders } from "../../../api/src/routes/platform-pro";
import { supportRoutes } from "../../../api/src/routes/support";
import { butcherRoutes } from "../../../api/src/routes/butcher";
import { electronicsRoutes } from "../../../api/src/routes/electronics";
import { businessRoutes } from "../../../api/src/routes/business";
import { restaurantRoutes } from "../../../api/src/routes/restaurant";
import { checkTokenRules } from "../../../api/src/features";
import { importRoutes } from "../../../api/src/routes/import";
import { seedDemo } from "./seed";
import { PgliteDb } from "../../../api/src/pglite-db";
import { checkSubscription } from "../../../api/src/billing";
// Type-only: brings in the server's Fastify type additions (app.db, req.user) for the route files.
import type {} from "../../../api/src/app";

type Req = {
  method: string;
  body: unknown;
  query: Record<string, string>;
  params: Record<string, string>;
  headers: Record<string, string>;
  user: any; // eslint-disable-line @typescript-eslint/no-explicit-any
  jwtVerify: () => Promise<any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  log: Console;
  server: any; // eslint-disable-line @typescript-eslint/no-explicit-any
};
type Fn = (req: Req, reply: unknown) => unknown;
interface Route { method: string; parts: string[]; pre: Fn[]; handler: Fn }

/** One connection, used by one caller at a time, like a pool of size one. */
const Db = PgliteDb;
type Db = PgliteDb;

const b64 = (o: unknown) => btoa(unescape(encodeURIComponent(JSON.stringify(o)))).replace(/=+$/, "");

class MiniApp {
  routes: Route[] = [];
  constructor(public db: Db) {}
  // Demo tokens are not signed: everything runs in this one browser anyway.
  jwt = {
    sign: (p: object, o: { expiresIn: string | number }) => {
      const secs = typeof o.expiresIn === "number" ? o.expiresIn : (Number(o.expiresIn.replace("h", "")) || 12) * 3600;
      return `demo.${b64({ ...p, exp: Math.floor(Date.now() / 1000) + secs })}.demo`;
    },
  };
  private add(method: string, path: string, a: unknown, b?: unknown) {
    const handler = (b ?? a) as Fn;
    const opts = (b ? a : {}) as { preHandler?: Fn | Fn[] };
    const pre = opts.preHandler ? ([] as Fn[]).concat(opts.preHandler) : [];
    this.routes.push({ method, parts: path.split("/").filter(Boolean), pre, handler });
  }
  get = (p: string, a: unknown, b?: unknown) => this.add("GET", p, a, b);
  post = (p: string, a: unknown, b?: unknown) => this.add("POST", p, a, b);
  put = (p: string, a: unknown, b?: unknown) => this.add("PUT", p, a, b);
  patch = (p: string, a: unknown, b?: unknown) => this.add("PATCH", p, a, b);
  delete = (p: string, a: unknown, b?: unknown) => this.add("DELETE", p, a, b);
  async register(fn: (app: any) => Promise<void>) { // eslint-disable-line @typescript-eslint/no-explicit-any
    await fn(this);
  }
  match(method: string, path: string) {
    const parts = path.split("/").filter(Boolean);
    for (const r of this.routes) {
      if (r.method !== method || r.parts.length !== parts.length) continue;
      const params: Record<string, string> = {};
      if (r.parts.every((p, i) => (p.startsWith(":") ? ((params[p.slice(1)] = decodeURIComponent(parts[i])), true) : p === parts[i]))) {
        return { route: r, params };
      }
    }
    return null;
  }
}

let ready: Promise<MiniApp> | null = null;

async function boot(): Promise<MiniApp> {
  let pg: PGlite;
  const parsers = { 20: (v: string) => Number(v), 1700: (v: string) => Number(v) };
  try {
    pg = await PGlite.create("idb://pos-demo", { parsers });
  } catch {
    pg = await PGlite.create({ parsers }); // storage blocked: keep data for this visit only
  }
  await pg.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY)`);
  const done = new Set((await pg.query<{ name: string }>(`SELECT name FROM schema_migrations`)).rows.map((r) => r.name));
  for (const [name, sql] of [["001_init.sql", m001], ["002_customers_returns.sql", m002], ["003_device_kinds.sql", m003], ["004_saas.sql", m004], ["005_purchasing.sql", m005], ["006_branches.sql", m006], ["007_offers.sql", m007], ["008_online_payments.sql", m008], ["009_owner.sql", m009], ["010_restore.sql", m010], ["011_loyalty.sql", m011], ["012_departments_purchases.sql", m012], ["013_loyalty_cleanup.sql", m013], ["014_payroll_permissions.sql", m014], ["015_money.sql", m015], ["016_item_card.sql", m016], ["017_settings.sql", m017], ["018_pro.sql", m018], ["019_opening.sql", m019], ["020_zakat.sql", m020], ["021_till.sql", m021], ["022_loyalty.sql", m022], ["023_quick_keys.sql", m023], ["024_platform.sql", m024], ["025_pharmacy.sql", m025], ["026_butcher.sql", m026], ["027_restaurant.sql", m027], ["028_electronics.sql", m028], ["029_business_pack.sql", m029], ["030_services.sql", m030], ["034_device_requests.sql", m034], ["035_payment_labels.sql", m035], ["036_bank_accounts.sql", m036], ["037_ai_helper.sql", m037], ["038_barcode_unit_index.sql", m038], ["039_device_heartbeat.sql", m039], ["040_shift_close.sql", m040], ["042_display_ads.sql", m042], ["043_shift_forgotten.sql", m043], ["044_loans.sql", m044], ["045_reports.sql", m045], ["046_customer_payment_methods.sql", m046], ["047_oils.sql", m047], ["048_count_entries.sql", m048], ["049_assistant.sql", m049]] as const) {
    if (done.has(name)) continue;
    await pg.exec(sql);
    await pg.query(`INSERT INTO schema_migrations (name) VALUES ($1)`, [name]);
  }
  const db = new Db(pg);
  const app = new MiniApp(db);
  setGateway(fakeGateway()); // Sadad and Edfali that accept the sandbox codes, no money involved
  for (const r of [authRoutes, adminRoutes, catalogRoutes, salesRoutes, shiftRoutes, stockRoutes, reportRoutes, customerRoutes, returnRoutes, deviceRoutes, platformRoutes, subscriptionRoutes, purchasingRoutes, branchRoutes, offerRoutes, ownerRoutes, restoreRoutes, resetRoutes, payrollRoutes, moneyRoutes, settingsRoutes, invoiceRoutes, countRoutes, importRoutes, zakatRoutes, loyaltyRoutes, quickRoutes, platformProRoutes, supportRoutes, butcherRoutes, restaurantRoutes, electronicsRoutes, businessRoutes, loanRoutes, insightRoutes, oilRoutes]) {
    await app.register(r);
  }
  await seedDemo(db);
  await runReminders(db as never).catch((e) => console.error(e));
  return app;
}

export function startDemo() {
  ready ??= boot();
  return ready;
}

/** The demo bar's switch: try the same shop as a restaurant, or back as a supermarket. */
export async function setDemoBusiness(type: "grocery" | "restaurant" | "electronics" | "building" | "oils") {
  const app = await startDemo();
  await app.db.query(`UPDATE tenants SET business_type = $1`, [type]);
}

export async function resetDemo() {
  const app = await startDemo();
  await app.db.query(`DROP SCHEMA public CASCADE`);
  await app.db.query(`CREATE SCHEMA public`);
}

/** Answers a request the way the HTTP server would: status and JSON body. */
export async function handle(method: string, url: string, token: string | null | undefined, body: unknown): Promise<{ status: number; data: unknown }> {
  const app = await startDemo();
  const u = new URL(url, "http://demo");
  const m = app.match(method, u.pathname);
  if (!m) return { status: 404, data: { error: "غير موجود" } };
  const req: Req = {
    method,
    body: body === undefined ? undefined : JSON.parse(JSON.stringify(body)),
    query: Object.fromEntries(u.searchParams),
    params: m.params,
    headers: token ? { authorization: `Bearer ${token}` } : {},
    user: undefined,
    log: console,
    server: app,
    jwtVerify: async () => {
      const t = token?.split(".")[1];
      if (!t) throw new Error("no token");
      const p = JSON.parse(decodeURIComponent(escape(atob(t))));
      if (p.exp * 1000 < Date.now()) throw new Error("expired");
      req.user = p;
      return p;
    },
  };
  try {
    // The server runs this as a hook before every route; so does the demo.
    await checkSubscription(app.db as never, method, u.pathname, token ? () => req.jwtVerify() : null);
    if (token) await checkTokenRules(app.db as never, method, u.pathname, () => req.jwtVerify());
    for (const p of m.route.pre) await p(req, {});
    return { status: 200, data: await m.route.handler(req, {}) };
  } catch (e) {
    const err = e as { name?: string; issues?: { path: (string | number)[]; message: string }[]; statusCode?: number; message: string };
    if (err.name === "ZodError" && err.issues) return { status: 400, data: { error: "بيانات غير صحيحة", issues: err.issues.map((i) => ({ path: i.path.join("."), message: i.message })) } };
    if (err.statusCode && err.statusCode < 500) return { status: err.statusCode, data: { error: err.message } };
    console.error(e);
    return { status: 500, data: { error: "خطأ في السيرفر" } };
  }
}
