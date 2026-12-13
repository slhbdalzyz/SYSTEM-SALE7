/**
 * Connecting Claude, ChatGPT and other AI assistants to a shop (over MCP): the platform's settings,
 * what the owner's page shows, and each tool's name in the shop's own words.
 */

export interface AssistantConfig {
  /** The platform's switch: off, no assistant can do anything for any shop. */
  enabled: boolean;
  /** The add-on's price per month, for a shop whose plan doesn't include the assistant. */
  priceMinor: number;
  /** How many requests a shop without it may make, to try it. */
  freeCalls: number;
  /** Requests per shop per day, so one shop can't load the server. */
  dailyLimit: number;
  /** The sites an assistant may send the owner back to after they allow it (Claude's, ChatGPT's…). */
  redirectHosts: string[];
}

export const ASSISTANT_DEFAULTS: AssistantConfig = {
  enabled: true,
  priceMinor: 50_000,
  freeCalls: 100,
  dailyLimit: 500,
  redirectHosts: ["claude.ai", "claude.com", "chatgpt.com", "openai.com", "localhost", "127.0.0.1"],
};

/** Reads the saved settings over the defaults, ignoring anything of the wrong shape. */
export function readAssistantConfig(v: unknown): AssistantConfig {
  const o = (v && typeof v === "object" ? v : {}) as Partial<Record<keyof AssistantConfig, unknown>>;
  const int = (x: unknown, d: number, min: number, max: number) => (typeof x === "number" && Number.isInteger(x) && x >= min && x <= max ? x : d);
  const hosts = Array.isArray(o.redirectHosts) ? o.redirectHosts.filter((h): h is string => typeof h === "string" && /^[a-z0-9.-]{3,100}$/.test(h)) : null;
  return {
    enabled: typeof o.enabled === "boolean" ? o.enabled : ASSISTANT_DEFAULTS.enabled,
    priceMinor: int(o.priceMinor, ASSISTANT_DEFAULTS.priceMinor, 0, 100_000_000),
    freeCalls: int(o.freeCalls, ASSISTANT_DEFAULTS.freeCalls, 0, 10_000),
    dailyLimit: int(o.dailyLimit, ASSISTANT_DEFAULTS.dailyLimit, 1, 100_000),
    redirectHosts: hosts?.length ? hosts : ASSISTANT_DEFAULTS.redirectHosts,
  };
}

/** May an assistant send the owner back to this address? Its site must be on the list (or a part of one). */
export function redirectAllowed(uri: string, hosts: readonly string[]): boolean {
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return false;
  }
  if (u.hash || u.username || u.password) return false;
  const local = u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "[::1]";
  // Only an app on the owner's own computer may come back over plain http.
  if (u.protocol !== "https:" && !(u.protocol === "http:" && local)) return false;
  return hosts.some((h) => u.hostname === h || u.hostname.endsWith(`.${h}`));
}

/**
 * Why the assistant works for this shop, or why not:
 * plan = its plan includes it; addon = it paid for it on its own; trial = free tries left;
 * ended = free tries used up; blocked = the platform closed it for this shop; off = the platform switched it off.
 */
export type AssistantAccess = "plan" | "addon" | "trial" | "ended" | "blocked" | "off";
export const ASSISTANT_ACCESS_LABELS: Record<AssistantAccess, string> = {
  plan: "ضمن باقتك",
  addon: "إضافة مدفوعة",
  trial: "تجربة مجانية",
  ended: "خلصت التجربة المجانية",
  blocked: "مقفول لمحلك",
  off: "متوقف حالياً",
};

/** How the add-on reads on a subscription invoice and in the shop's payments. */
export const ASSISTANT_ADDON_NAME = "إضافة: ربط Claude و ChatGPT";

/** What the assistant may do. Reading is always on; changing and deleting are the owner's choice per connection. */
export type AssistantScope = "read" | "write" | "delete";

export const ASSISTANT_TOOLS = {
  shop_overview: { label: "نظرة على المحل", kind: "read" },
  sales_report: { label: "تقرير المبيعات", kind: "read" },
  product_profits: { label: "أرباح الأصناف", kind: "read" },
  find_products: { label: "بحث في الأصناف", kind: "read" },
  stock_report: { label: "تقرير المخزون", kind: "read" },
  find_customers: { label: "بحث في العملاء", kind: "read" },
  customer_account: { label: "كشف حساب عميل", kind: "read" },
  debts_report: { label: "تقرير الديون", kind: "read" },
  customers_report: { label: "تقرير العملاء", kind: "read" },
  find_invoices: { label: "بحث في الفواتير", kind: "read" },
  invoice_details: { label: "تفاصيل فاتورة", kind: "read" },
  expenses_report: { label: "المصروفات", kind: "read" },
  money_balances: { label: "الخزينة والمصارف", kind: "read" },
  find_suppliers: { label: "بحث في الموردين", kind: "read" },
  supplier_account: { label: "كشف حساب مورد", kind: "read" },
  purchase_invoices: { label: "فواتير التوريد", kind: "read" },
  shifts_report: { label: "الورديات", kind: "read" },
  alerts: { label: "التنبيهات", kind: "read" },
  shop_setup: { label: "الفروع والأقسام والمصارف", kind: "read" },
  activity_log: { label: "سجل العمليات", kind: "read" },
  cars_due: { label: "السيارات وتغيير الزيت", kind: "read" },
  technicians_report: { label: "حصص الفنيين", kind: "read" },
  oils_report: { label: "تقرير الزيوت", kind: "read" },
  add_products: { label: "إضافة أصناف", kind: "write" },
  update_products: { label: "تعديل أصناف", kind: "write" },
  adjust_stock: { label: "تعديل كمية المخزون", kind: "write" },
  add_category: { label: "إضافة قسم", kind: "write" },
  save_customer: { label: "إضافة أو تعديل عميل", kind: "write" },
  record_customer_payment: { label: "تسجيل دفعة عميل", kind: "write" },
  save_supplier: { label: "إضافة أو تعديل مورد", kind: "write" },
  pay_supplier: { label: "دفعة لمورد", kind: "write" },
  add_expense: { label: "إضافة مصروف", kind: "write" },
  add_purchase_invoice: { label: "فاتورة توريد", kind: "write" },
  stop_products: { label: "إيقاف أصناف", kind: "delete" },
  delete_expense: { label: "حذف مصروف", kind: "delete" },
  delete_category: { label: "حذف قسم", kind: "delete" },
  confirm_change: { label: "تأكيد تغيير", kind: "write" },
} as const satisfies Record<string, { label: string; kind: AssistantScope }>;
export type AssistantTool = keyof typeof ASSISTANT_TOOLS;

export interface AssistantGrant {
  id: string;
  /** The app's own name, as it introduced itself (Claude, ChatGPT…). */
  client: string;
  /** Where it sends the owner back to: the real site behind the name. */
  site: string;
  write: boolean;
  delete: boolean;
  createdAt: string;
  lastUsedAt: string | null;
  calls30: number;
}

export interface AssistantCall {
  at: string;
  tool: string;
  client: string | null;
  ok: boolean;
  note: string | null;
}

/** The owner's page «🔌 ربط Claude و ChatGPT». */
export interface AssistantStatus {
  /** Where the system runs: only the cloud edition can be reached by an assistant for now. */
  edition: "cloud" | "local" | "demo";
  access: AssistantAccess;
  planName: string;
  addonUntil: string | null;
  priceMinor: number;
  trial: { free: number; used: number };
  today: { calls: number; limit: number };
  /** The address the owner pastes in Claude or ChatGPT. */
  mcpUrl: string;
  /** The platform's phone, for asking to add it (WhatsApp). */
  supportPhone: string | null;
  grants: AssistantGrant[];
  recent: AssistantCall[];
}
