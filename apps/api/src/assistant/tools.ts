// What an assistant can ask the shop's system: reports and lookups (this file), and changes the
// owner confirms in the chat (writes.ts). Each tool calls the API's own routes as the owner, so it
// follows the same rules, checks and audit as the owner's own screens.
import type { FastifyInstance } from "fastify";
import { z, type ZodTypeAny } from "zod";
import { ASSISTANT_TOOLS, type AssistantScope, type AssistantTool, type ModuleKey, type Modules } from "@pos/shared";
import type { Caller } from "./core";
import { NORM_SQL, firstN, lyd, norm, qs, shape } from "./shape";

export class ToolError extends Error {}

export interface ToolCtx {
  app: FastifyInstance;
  caller: Caller;
  /** One of the API's own routes, called as the shop's owner. A refusal comes back as a ToolError with the route's own words. */
  api<T = any>(method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", url: string, body?: unknown): Promise<T>; // eslint-disable-line @typescript-eslint/no-explicit-any
  /** Today in the shop's time, YYYY-MM-DD. */
  today: string;
  modules: Modules;
  stores: { id: string; name: string }[];
}

/** A change the assistant prepared: what the owner reads before saying yes, and the steps to make it. */
export interface Prepared {
  summary: string;
  details: unknown[];
  warnings?: string[];
  ops: unknown[];
}

export interface ToolDef<S extends ZodTypeAny = ZodTypeAny> {
  name: AssistantTool;
  description: string;
  input: S;
  /** Only for shops with this feature on (oils, cars…). */
  module?: ModuleKey;
  run(ctx: ToolCtx, args: z.infer<S>): Promise<unknown>;
}

export const kindOf = (name: AssistantTool): AssistantScope => ASSISTANT_TOOLS[name].kind;

export function defineTool<S extends ZodTypeAny>(t: ToolDef<S>): ToolDef {
  return t as unknown as ToolDef;
}

// ── Inputs used again and again ────────────────────────────────────────────────────
export const uuid = z.string().uuid();
export const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
export const storeArg = uuid.optional().describe("One branch (its id from shop_overview); leave out for the whole shop");

/** A branch the tool works in: the one asked for, or the shop's first branch. */
export function storeOf(ctx: ToolCtx, id?: string) {
  if (id) {
    const s = ctx.stores.find((x) => x.id === id);
    if (!s) throw new ToolError("الفرع غير موجود. خوذ رقم الفرع من shop_overview.");
    return s;
  }
  if (!ctx.stores.length) throw new ToolError("المحل ما فيهش فروع.");
  return ctx.stores[0];
}

function period(ctx: ToolCtx, a: { from?: string; to?: string }) {
  const to = a.to ?? ctx.today;
  const from = a.from ?? to;
  if (from > to) throw new ToolError("بداية الفترة بعد نهايتها.");
  return { from, to };
}

const methodNames = (m: Record<string, number> | undefined) => Object.fromEntries(Object.entries(m ?? {}).map(([k, v]) => [k, lyd(v)]));

// ── Reading ────────────────────────────────────────────────────────────────────────
export const READ_TOOLS: ToolDef[] = [
  defineTool({
    name: "shop_overview",
    description:
      "Start here. The shop's name and kind, today's date in the shop's time (use it for every date you send), its branches with their ids, " +
      "today's and this month's sales, profit and expenses, the last 7 days, items at or under their alert level, open till shifts, " +
      "what customers owe the shop and what the shop owes suppliers, and unread alerts.",
    input: z.object({ storeId: storeArg }),
    async run(ctx, a) {
      const d = await ctx.api("GET", `/dashboard${qs({ storeId: a.storeId })}`);
      const t = (await ctx.app.db.query(`SELECT name, business_type FROM tenants WHERE id = $1`, [ctx.caller.tenantId])).rows[0];
      return {
        shop: t?.name, kind: t?.business_type, today: d.date, currency: "LYD (Libyan dinar)",
        branches: ctx.stores,
        ...(shape({ todaySales: d.today, thisMonth: d.month, last7Days: d.week, byBranchToday: d.stores.length > 1 ? d.stores : undefined, lowStock: d.lowStock, openShifts: d.openShifts, customersOweMinor: d.customersOweMinor, weOweSuppliersMinor: d.weOweMinor }) as object),
        unreadAlerts: d.unreadAlerts,
      };
    },
  }),

  defineTool({
    name: "sales_report",
    description:
      "Sales for a day or a period (up to a year): totals, returns, discounts, cost, gross and net profit after expenses, payment methods, " +
      "sales per day (per month for long periods), per department, best-selling items, per cashier, per hour and weekday, expenses, purchases and credit given/collected.",
    input: z.object({
      from: day.optional().describe("First day, YYYY-MM-DD in shop time. Default: same as `to`"),
      to: day.optional().describe("Last day, YYYY-MM-DD. Default: today"),
      storeId: storeArg,
    }),
    async run(ctx, a) {
      const p = period(ctx, a);
      const r = await ctx.api("GET", `/reports/period${qs({ ...p, storeId: a.storeId })}`);
      type Day = { day: string; totalMinor: number; profitMinor: number; salesCount: number };
      let days = (r.series as Day[]).filter((d) => d.salesCount || d.totalMinor);
      let perMonth: Day[] | undefined;
      if (r.series.length > 62) {
        const m = new Map<string, Day>();
        for (const d of days) {
          const k = d.day.slice(0, 7);
          const x = m.get(k) ?? { day: k, totalMinor: 0, profitMinor: 0, salesCount: 0 };
          x.totalMinor += d.totalMinor;
          x.profitMinor += d.profitMinor;
          x.salesCount += d.salesCount;
          m.set(k, x);
        }
        perMonth = [...m.values()].map((x) => ({ ...x, month: x.day, day: undefined }) as unknown as Day);
        days = [];
      }
      return {
        ...p,
        summary: shape(r.summary),
        byPaymentMethod: methodNames(r.byMethod),
        ...(perMonth ? { byMonth: shape(perMonth) } : days.length > 1 ? { byDay: shape(days) } : {}),
        byDepartment: shape(r.byCategory.slice(0, 30)),
        topItems: shape(r.topProducts.slice(0, 20)),
        byCashier: shape(r.byCashier),
        byHour: shape(r.byHour),
        byWeekday: shape(r.byWeekday),
        expenses: shape(r.expenses),
        purchases: shape(r.purchases),
        credit: shape(r.credit),
      };
    },
  }),

  defineTool({
    name: "product_profits",
    description: "Profit per item in a period: sales, cost, profit and margin %, with the items selling under cost. Sort to find the best or the weakest.",
    input: z.object({
      from: day.optional().describe("YYYY-MM-DD. Default: same as `to`"),
      to: day.optional().describe("YYYY-MM-DD. Default: today"),
      storeId: storeArg,
      sort: z.enum(["profit", "sales", "margin", "lowest_margin", "lowest_profit"]).default("profit"),
      limit: z.number().int().min(1).max(100).default(30),
    }),
    async run(ctx, a) {
      const p = period(ctx, a);
      const r = await ctx.api("GET", `/reports/margins${qs({ ...p, storeId: a.storeId })}`);
      type It = { totalMinor: number; profitMinor: number; marginPct: number };
      const key: Record<string, (x: It) => number> = {
        profit: (x) => -x.profitMinor, sales: (x) => -x.totalMinor, margin: (x) => -x.marginPct, lowest_margin: (x) => x.marginPct, lowest_profit: (x) => x.profitMinor,
      };
      const items = [...(r.items as It[])].sort((x, y) => key[a.sort](x) - key[a.sort](y));
      const f = firstN(items, a.limit);
      return { ...p, total: lyd(r.totalMinor), profit: lyd(r.profitMinor), marginPercent: r.marginPct, items: shape(f.rows), moreItems: f.more, sellingUnderCost: shape(r.underCost) };
    },
  }),

  defineTool({
    name: "find_products",
    description:
      "Find items by name (any words, any order), barcode, code or part number, or list a department or what is low. " +
      "Gives each item's id, department, cost, units with price and barcodes, stock and alert level. Stock is the whole shop's unless storeId is given.",
    input: z.object({
      query: z.string().max(100).optional().describe("Words of the name, or a barcode. Leave out to list"),
      categoryId: uuid.optional().describe("Only this department (ids from shop_setup)"),
      lowStockOnly: z.boolean().default(false).describe("Only items at or under their alert level"),
      includeStopped: z.boolean().default(false).describe("Also items that were stopped"),
      storeId: storeArg,
      limit: z.number().int().min(1).max(100).default(25),
    }),
    async run(ctx, a) {
      const words = (a.query ?? "").split(/\s+/).map(norm).filter(Boolean).slice(0, 6);
      const hay = NORM_SQL(`p.name || ' ' || COALESCE(p.sku, '') || ' ' || COALESCE(p.part_number, '') || ' ' || COALESCE(p.generic_name, '')`);
      const r = await ctx.app.db.query(
        `WITH found AS (
           SELECT p.id, p.name, p.active, p.is_service, p.is_weighted, p.cost_minor, p.min_stock_milli, p.location, c.name AS category,
                  COALESCE((SELECT sum(m.qty_milli) FROM stock_movements m WHERE m.product_id = p.id AND ($3::uuid IS NULL OR m.store_id = $3)), 0)::bigint AS stock_milli
             FROM products p LEFT JOIN categories c ON c.id = p.category_id
            WHERE p.tenant_id = $1 AND (p.active OR $5)
              AND ($4::uuid IS NULL OR p.category_id = $4)
              AND (cardinality($2::text[]) = 0
                   OR NOT EXISTS (SELECT 1 FROM unnest($2::text[]) w WHERE strpos(${hay}, w) = 0)
                   OR EXISTS (SELECT 1 FROM barcodes b JOIN product_units u ON u.id = b.unit_id WHERE u.product_id = p.id AND b.code = $6))
         )
         SELECT f.*, (SELECT json_agg(json_build_object('id', u.id, 'name', u.name, 'factorMilli', u.factor_milli, 'priceMinor', u.price_minor, 'isBase', u.is_base,
                        'barcodes', (SELECT json_agg(b.code ORDER BY b.code) FROM barcodes b WHERE b.unit_id = u.id)) ORDER BY u.is_base DESC, u.factor_milli)
                   FROM product_units u WHERE u.product_id = f.id) AS units,
                count(*) OVER () AS total
           FROM found f
          WHERE NOT $7 OR (f.min_stock_milli > 0 AND f.stock_milli <= f.min_stock_milli AND NOT f.is_service)
          ORDER BY ${a.lowStockOnly ? "f.stock_milli - f.min_stock_milli," : ""} f.name
          LIMIT $8`,
        [ctx.caller.tenantId, words, a.storeId ?? null, a.categoryId ?? null, a.includeStopped, (a.query ?? "").trim(), a.lowStockOnly, a.limit],
      );
      const total = Number(r.rows[0]?.total ?? 0);
      return {
        found: total,
        ...(total > r.rows.length ? { shown: r.rows.length, note: "More match: narrow the search or raise the limit." } : {}),
        items: r.rows.map((p) => shape({
          id: p.id, name: p.name, category: p.category, active: p.active ? undefined : false, service: p.is_service, weighted: p.is_weighted, location: p.location,
          costMinor: p.cost_minor, ...(p.is_service ? {} : { stockMilli: p.stock_milli, alertAtMilli: p.min_stock_milli || null }),
          units: (p.units ?? []).map((u: { id: string; name: string; factorMilli: number; priceMinor: number; isBase: boolean; barcodes: string[] | null }) => ({
            id: u.id, name: u.name, priceMinor: u.priceMinor, ...(u.isBase ? { base: true } : { piecesMilli: u.factorMilli }), barcodes: u.barcodes ?? [],
          })),
        })),
      };
    },
  }),

  defineTool({
    name: "stock_report",
    description:
      "Stock reports. reorder: items at or under their alert level, with a suggested quantity, last supplier and last cost. " +
      "expiring: batches expiring within `days` (or already expired). value: stock value at cost and at selling price per department, out-of-stock count, and slow movers. " +
      "running_out: items that will run out within 3 weeks at the last 30 days' pace.",
    input: z.object({
      kind: z.enum(["reorder", "expiring", "value", "running_out"]),
      storeId: storeArg,
      days: z.number().int().min(0).max(365).default(30).describe("expiring: how many days ahead"),
    }),
    async run(ctx, a) {
      if (a.kind === "value") return shape(await ctx.api("GET", `/reports/inventory${qs({ storeId: a.storeId })}`));
      if (a.kind === "running_out") {
        const r = await ctx.api("GET", `/reports/forecast${qs({ storeId: a.storeId })}`);
        return { items: shape(r.runningOut) };
      }
      const stores = a.storeId ? [storeOf(ctx, a.storeId)] : ctx.stores;
      const out = [];
      for (const s of stores) {
        const rows = a.kind === "reorder"
          ? await ctx.api("GET", `/stock/reorder${qs({ storeId: s.id })}`)
          : await ctx.api("GET", `/stock/expiring${qs({ storeId: s.id, days: a.days })}`);
        const f = firstN(rows as unknown[], 100);
        out.push({ branch: s.name, items: shape(f.rows), more: f.more });
      }
      return stores.length === 1 ? out[0] : { branches: out };
    },
  }),

  defineTool({
    name: "find_customers",
    description: "Find customers by name or phone, or list who owes the shop the most. Gives id, phone, balance owed (positive = owes the shop), credit limit, price tier and points.",
    input: z.object({
      query: z.string().max(60).optional().describe("Part of the name or phone"),
      owingOnly: z.boolean().default(false).describe("Only customers who owe, biggest debt first"),
      limit: z.number().int().min(1).max(100).default(25),
    }),
    async run(ctx, a) {
      const words = (a.query ?? "").split(/\s+/).map(norm).filter(Boolean).slice(0, 5);
      const digits = (a.query ?? "").replace(/\D/g, "");
      const r = await ctx.app.db.query(
        `SELECT c.id, c.name, c.phone, c.active, c.price_tier, c.credit_limit_minor, b.balance_minor, count(*) OVER () AS total
           FROM customers c JOIN customer_balances b ON b.customer_id = c.id
          WHERE c.tenant_id = $1
            AND (cardinality($2::text[]) = 0 OR NOT EXISTS (SELECT 1 FROM unnest($2::text[]) w WHERE strpos(${NORM_SQL("c.name")}, w) = 0)
                 OR (length($3) >= 4 AND regexp_replace(COALESCE(c.phone, ''), '\\D', '', 'g') LIKE '%' || $3 || '%'))
            AND (NOT $4 OR b.balance_minor > 0)
          ORDER BY ${a.owingOnly ? "b.balance_minor DESC," : ""} c.name LIMIT $5`,
        [ctx.caller.tenantId, words, digits, a.owingOnly, a.limit],
      );
      return {
        found: Number(r.rows[0]?.total ?? 0),
        customers: r.rows.map((c) => shape({ id: c.id, name: c.name, phone: c.phone, active: c.active ? undefined : false, priceTier: c.price_tier === "retail" ? undefined : c.price_tier, balanceMinor: c.balance_minor, creditLimitMinor: c.credit_limit_minor })),
      };
    },
  }),

  defineTool({
    name: "customer_account",
    description: "One customer's account: balance, the invoices still due (oldest debt is paid first), and the latest statement lines (credit sales, payments) with the running balance.",
    input: z.object({ customerId: uuid, lines: z.number().int().min(1).max(200).default(30).describe("How many of the latest statement lines") }),
    async run(ctx, a) {
      const st = await ctx.api("GET", `/customers/${a.customerId}/statement`);
      const inv = await ctx.api("GET", `/customers/${a.customerId}/invoices`);
      const entries = st.entries as unknown[];
      return {
        customer: shape(st.customer),
        dueInvoices: shape((inv.invoices as { status: string }[]).filter((i) => i.status === "due" || i.status === "partial").slice(0, 50)),
        ...(inv.opening?.dueMinor ? { openingBalanceDue: lyd(inv.opening.dueMinor) } : {}),
        statement: shape(entries.slice(-a.lines)),
        ...(entries.length > a.lines ? { olderLines: entries.length - a.lines } : {}),
      };
    },
  }),

  defineTool({
    name: "debts_report",
    description: "What customers owe, by how old the debt is (0-30, 31-60, 61-90, 90+ days), per customer, with last payment. With from/to it also gives what was collected and given on credit in that period.",
    input: z.object({ from: day.optional(), to: day.optional(), limit: z.number().int().min(1).max(200).default(50) }),
    async run(ctx, a) {
      const r = await ctx.api("GET", `/reports/debts${qs({ from: a.from, to: a.from ? a.to ?? ctx.today : undefined })}`);
      const buckets = r.buckets as string[];
      const byAge = (v: number[]) => Object.fromEntries(buckets.map((b, i) => [`${b} days`, lyd(v[i])]));
      const rows = (r.rows as { balanceMinor: number; buckets: number[] }[]).sort((x, y) => y.balanceMinor - x.balanceMinor);
      const f = firstN(rows, a.limit);
      return {
        total: lyd(r.totalMinor), customers: r.customers, byAge: byAge(r.totals),
        rows: f.rows.map((c) => ({ ...(shape({ ...c, buckets: undefined }) as object), byAge: byAge(c.buckets) })),
        more: f.more,
        ...(r.collected ? { inPeriod: shape(r.collected) } : {}),
      };
    },
  }),

  defineTool({
    name: "customers_report",
    description: "Customers in a period: how many, new vs returning, named vs walk-in sales, visits, the best customers, and regulars who stopped coming (lapsed).",
    input: z.object({ from: day.optional(), to: day.optional(), storeId: storeArg, lapsedDays: z.number().int().min(7).max(365).default(30) }),
    async run(ctx, a) {
      const to = a.to ?? ctx.today;
      const from = a.from ?? `${to.slice(0, 7)}-01`;
      const r = await ctx.api("GET", `/reports/customers${qs({ from, to, storeId: a.storeId, lapsedDays: a.lapsedDays })}`);
      return { from, to, summary: shape(r.summary), top: shape(r.top.slice(0, 30)), lapsed: shape(r.lapsed.slice(0, 30)) };
    },
  }),

  defineTool({
    name: "find_invoices",
    description:
      "Sales invoices in a period, newest first, with totals and payment methods. Search by invoice number (full or just the count), customer name or phone, an item on it, or the cashier. " +
      "Filter by sale/return, payment method or amount.",
    input: z.object({
      from: day.optional().describe("Default: same as `to`"),
      to: day.optional().describe("Default: today"),
      query: z.string().max(60).optional(),
      kind: z.enum(["sale", "return"]).optional(),
      method: z.enum(["cash", "card", "credit", "sadad", "edfali", "mobicash", "transfer", "cheque", "points", "payroll"]).optional(),
      minAmount: z.number().min(0).optional().describe("LYD"),
      maxAmount: z.number().min(0).optional().describe("LYD"),
      storeId: storeArg,
      limit: z.number().int().min(1).max(100).default(20),
    }),
    async run(ctx, a) {
      const p = period(ctx, a);
      const r = await ctx.api("GET", `/invoices${qs({
        ...p, q: a.query, kind: a.kind, method: a.method, storeId: a.storeId, limit: a.limit,
        minMinor: a.minAmount !== undefined ? Math.round(a.minAmount * 1000) : undefined, maxMinor: a.maxAmount !== undefined ? Math.round(a.maxAmount * 1000) : undefined,
      })}`);
      return {
        ...p,
        summary: { ...(shape({ ...r.summary, byMethod: undefined }) as object), byPaymentMethod: methodNames(r.summary.byMethod) },
        invoices: (r.rows as Record<string, unknown>[]).map((s) => ({
          ...(shape({ ...s, payments: undefined, shift_id: undefined, shift_opened_at: undefined, shift_closed_at: undefined, original_sale_id: undefined }) as object),
          payments: (s.payments as { method: string; label: string | null; amount: number }[]).map((x) => ({ method: x.label ?? x.method, amount: lyd(x.amount) })),
        })),
      };
    },
  }),

  defineTool({
    name: "invoice_details",
    description: "One sales invoice in full: lines, discounts, payments, cashier, customer, and any returns against it.",
    input: z.object({ invoiceId: uuid }),
    async run(ctx, a) {
      const r = await ctx.api("GET", `/invoices/${a.invoiceId}`);
      return shape({ ...r, receipt_footer: undefined, lines: (r.lines as Record<string, unknown>[]).map((l) => ({ ...l, id: undefined, unit_id: undefined, offer_id: undefined })) });
    },
  }),

  defineTool({
    name: "expenses_report",
    description: "Expenses of one month, line by line with totals per heading. Or, with `months`, the monthly totals per heading over the last months, with their share of sales.",
    input: z.object({
      month: z.string().regex(/^\d{4}-\d{2}$/).optional().describe("YYYY-MM. Default: this month"),
      months: z.number().int().min(2).max(24).optional().describe("Instead: the trend over this many months up to `month`"),
      storeId: storeArg,
    }),
    async run(ctx, a) {
      const month = a.month ?? ctx.today.slice(0, 7);
      if (a.months) return shape(await ctx.api("GET", `/reports/expenses${qs({ months: a.months, to: month, storeId: a.storeId })}`));
      const r = await ctx.api("GET", `/expenses${qs({ month, storeId: a.storeId })}`);
      const f = firstN(r.expenses as unknown[], 150);
      return { month, total: lyd(r.totalMinor), byHeading: methodNames(r.byCategory), expenses: shape(f.rows), more: f.more };
    },
  }),

  defineTool({
    name: "money_balances",
    description: "Money now: cash, card (on its way to the bank), and bank balances, with today's and this month's money in and out by source, and each bank account's balance and last reconciliation.",
    input: z.object({}),
    async run(ctx) {
      const r = await ctx.api("GET", "/money/summary");
      return shape({ totalMinor: r.totalMinor, accounts: r.accounts, banks: r.banks });
    },
  }),

  defineTool({
    name: "find_suppliers",
    description: "Find suppliers by name or phone, or list who the shop owes the most. Gives id, phone and balance (positive = the shop owes them).",
    input: z.object({ query: z.string().max(60).optional(), owedOnly: z.boolean().default(false), limit: z.number().int().min(1).max(100).default(25) }),
    async run(ctx, a) {
      const words = (a.query ?? "").split(/\s+/).map(norm).filter(Boolean).slice(0, 5);
      const r = await ctx.app.db.query(
        `SELECT s.id, s.name, s.phone, s.note, s.active, b.balance_minor, count(*) OVER () AS total
           FROM suppliers s JOIN supplier_balances b ON b.supplier_id = s.id
          WHERE s.tenant_id = $1
            AND (cardinality($2::text[]) = 0 OR NOT EXISTS (SELECT 1 FROM unnest($2::text[]) w WHERE strpos(${NORM_SQL("s.name")} || ' ' || COALESCE(s.phone, ''), w) = 0))
            AND (NOT $3 OR b.balance_minor > 0)
          ORDER BY ${a.owedOnly ? "b.balance_minor DESC," : ""} s.active DESC, s.name LIMIT $4`,
        [ctx.caller.tenantId, words, a.owedOnly, a.limit],
      );
      return { found: Number(r.rows[0]?.total ?? 0), suppliers: r.rows.map((s) => shape({ ...s, total: undefined })) };
    },
  }),

  defineTool({
    name: "supplier_account",
    description: "One supplier's account: balance and the latest invoices and payments with the running balance.",
    input: z.object({ supplierId: uuid, lines: z.number().int().min(1).max(200).default(30) }),
    async run(ctx, a) {
      const r = await ctx.api("GET", `/suppliers/${a.supplierId}/statement`);
      const entries = r.entries as unknown[];
      return { supplier: shape(r.supplier), statement: shape(entries.slice(-a.lines)), ...(entries.length > a.lines ? { olderLines: entries.length - a.lines } : {}) };
    },
  }),

  defineTool({
    name: "purchase_invoices",
    description: "Supply (purchase) invoices: a list for a supplier or period, or one invoice in full with its lines and payments.",
    input: z.object({
      invoiceId: uuid.optional().describe("One invoice in full"),
      supplierId: uuid.optional(),
      from: day.optional(),
      to: day.optional(),
      limit: z.number().int().min(1).max(100).default(20),
    }),
    async run(ctx, a) {
      if (a.invoiceId) return shape(await ctx.api("GET", `/purchases/${a.invoiceId}`));
      const rows = await ctx.api("GET", `/purchases${qs({ supplierId: a.supplierId, from: a.from, to: a.to })}`);
      const f = firstN(rows as unknown[], a.limit);
      return { invoices: shape(f.rows), more: f.more };
    },
  }),

  defineTool({
    name: "shifts_report",
    description: "Till shifts in a period: who worked which till, when, sales, and how the drawer came out (expected vs counted cash, the difference).",
    input: z.object({ from: day.optional(), to: day.optional(), storeId: storeArg }),
    async run(ctx, a) {
      const p = period(ctx, a);
      const r = await ctx.api("GET", `/shifts${qs({ ...p, storeId: a.storeId })}`);
      const rows = Array.isArray(r) ? r : (r.rows ?? r.shifts ?? []);
      const f = firstN(rows as unknown[], 60);
      return { ...p, shifts: shape(f.rows), more: f.more };
    },
  }),

  defineTool({
    name: "alerts",
    description: "The shop's latest alerts: low stock, expiry, forgotten shifts, big discounts, loans due, summaries…",
    input: z.object({ limit: z.number().int().min(1).max(100).default(30) }),
    async run(ctx, a) {
      const r = await ctx.api("GET", `/alerts${qs({ limit: a.limit })}`);
      return { alerts: shape(Array.isArray(r) ? r : (r.rows ?? r.alerts ?? r)) };
    },
  }),

  defineTool({
    name: "shop_setup",
    description: "The shop's branches, departments (categories) with how many items each, bank accounts, staff (names and roles), and the expense headings it uses. The ids other tools need.",
    input: z.object({}),
    async run(ctx) {
      const tid = ctx.caller.tenantId;
      const [cats, banks, staff, heads] = await Promise.all([
        ctx.api("GET", "/categories"),
        ctx.app.db.query(`SELECT id, bank_name, name, is_default FROM bank_accounts WHERE tenant_id = $1 AND active ORDER BY is_default DESC, bank_name`, [tid]).then((r) => r.rows).catch(() => []),
        ctx.app.db.query(`SELECT name, role, job_title, technician FROM users WHERE tenant_id = $1 AND active ORDER BY role = 'owner' DESC, name`, [tid]).then((r) => r.rows),
        ctx.app.db.query(`SELECT category, count(*)::int AS times FROM expenses WHERE tenant_id = $1 GROUP BY category ORDER BY count(*) DESC LIMIT 30`, [tid]).then((r) => r.rows),
      ]);
      return {
        branches: ctx.stores,
        departments: shape((cats as Record<string, unknown>[]).map((c) => ({ id: c.id, name: c.name, items: c.products }))),
        bankAccounts: shape(banks),
        staff: shape(staff),
        expenseHeadings: heads,
      };
    },
  }),

  defineTool({
    name: "activity_log",
    description: "What was done in the system lately and by whom: price changes, stock corrections, deletions, sign-ins, settings… (newest first).",
    input: z.object({ limit: z.number().int().min(1).max(200).default(50) }),
    async run(ctx, a) {
      const r = await ctx.api("GET", `/audit${qs({ limit: a.limit })}`);
      return { log: shape(Array.isArray(r) ? r : (r.rows ?? r)) };
    },
  }),

  defineTool({
    name: "cars_due",
    module: "cars",
    description: "Cars on file (oil shops): plate, owner, the oil they take, last and next oil change by date and odometer. Filter by due soon or late, or search a plate or name.",
    input: z.object({ due: z.enum(["all", "soon", "late"]).default("soon"), query: z.string().max(60).optional(), limit: z.number().int().min(1).max(100).default(40) }),
    async run(ctx, a) {
      const r = await ctx.api("GET", `/cars${qs({ due: a.due, q: a.query })}`);
      const f = firstN(r.cars as unknown[], a.limit);
      return { today: r.today, remindDays: r.remindDays, cars: shape(f.rows), more: f.more };
    },
  }),

  defineTool({
    name: "technicians_report",
    module: "technicians",
    description: "Each technician's month: bills, cars, what their services brought in, their share, what was paid and advanced.",
    input: z.object({ month: z.string().regex(/^\d{4}-\d{2}$/).optional().describe("YYYY-MM. Default: this month") }),
    async run(ctx, a) {
      return shape(await ctx.api("GET", `/technicians/board${qs({ month: a.month })}`));
    },
  }),

  defineTool({
    name: "oils_report",
    module: "oils",
    description: "Oils (sold sealed or loose): litres sold loose and in packs, loss and spill, open containers and what is left in each, sealed packs in stock.",
    input: z.object({ from: day.optional(), to: day.optional(), storeId: storeArg }),
    async run(ctx, a) {
      const p = period(ctx, a);
      return { ...p, ...(shape(await ctx.api("GET", `/oils/report${qs({ ...p, storeId: a.storeId })}`)) as object) };
    },
  }),
];
