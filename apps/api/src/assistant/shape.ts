// The API keeps money in dirhams (1 LYD = 1000) and quantities in thousandths, and times in UTC.
// An assistant reads plain dinars, plain quantities and the shop's own clock.

const LIBYA = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Africa/Tripoli", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/;

export function localTime(iso: string | Date): string {
  const d = iso instanceof Date ? iso : new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  const p = Object.fromEntries(LIBYA.formatToParts(d).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
}

/** Dirhams to dinars. */
export const lyd = (m: unknown): number | null => (m === null || m === undefined || m === "" ? null : Math.round(Number(m)) / 1000);
/** Thousandths to a plain quantity. */
export const qty = (m: unknown): number | null => (m === null || m === undefined || m === "" ? null : Number(m) / 1000);
/** Dinars typed by the assistant to dirhams. */
export const toMinor = (v: number) => Math.round(v * 1000);
export const toMilli = (v: number) => Math.round(v * 1000);

/** Fields nobody asks about, that only cost the assistant reading time. */
const DROP = new Set(["tenant_id", "tenantId", "updated_at", "updatedAt", "icon", "token_hash", "password_hash", "pin_hash", "totp_secret"]);
const KEEP_FALSE = new Set(["active", "ok", "paid"]);

function put(o: Record<string, unknown>, k: string, v: unknown) {
  o[k in o ? `${k}_` : k] = v;
}

/**
 * Any API answer made readable: `…_minor` / `…Minor` become dinars, `…_milli` / `…Milli` plain
 * quantities, `…_bp` percents, times the shop's local time. Empty values and false flags are left out.
 */
export function shape(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(shape);
  if (v instanceof Date) return localTime(v);
  if (typeof v === "string") return ISO.test(v) ? localTime(v) : v;
  if (!v || typeof v !== "object") return v;
  const out: Record<string, unknown> = {};
  for (const [k, raw] of Object.entries(v as Record<string, unknown>)) {
    if (raw === null || raw === undefined || raw === "" || DROP.has(k)) continue;
    if (raw === false && !KEEP_FALSE.has(k)) continue;
    if (Array.isArray(raw) && !raw.length) continue;
    const num = typeof raw === "number" || (typeof raw === "string" && /^-?\d+$/.test(raw));
    let m: RegExpExecArray | null;
    if (num && (m = /^(.+?)(_minor|Minor)$/.exec(k))) put(out, m[1], lyd(raw));
    else if (num && k === "minor") put(out, "amount", lyd(raw));
    else if (num && (m = /^(.+?)(_milli|Milli)$/.exec(k))) put(out, m[1], qty(raw));
    else if (num && k === "milli") put(out, "qty", qty(raw));
    else if (num && (m = /^(.+?)(_bp|Bp)$/.exec(k))) put(out, `${m[1]}Percent`, Number(raw) / 100);
    else put(out, k, shape(raw));
  }
  return out;
}

/** The first n, and how many more there were. */
export function firstN<T>(rows: T[], n: number): { rows: T[]; more?: number } {
  return rows.length > n ? { rows: rows.slice(0, n), more: rows.length - n } : { rows };
}

export const qs = (p: Record<string, string | number | boolean | null | undefined>) => {
  const u = new URLSearchParams();
  for (const [k, v] of Object.entries(p)) if (v !== undefined && v !== null && v !== "") u.set(k, String(v));
  const s = u.toString();
  return s ? `?${s}` : "";
};

/** Arabic letters written several ways (أ إ آ ا، ة ه، ى ي) match each other in searches. */
export const NORM_SQL = (col: string) => `lower(translate(${col}, 'أإآىةـ', 'ااايه'))`;
export const norm = (s: string) => s.toLowerCase().replace(/[أإآ]/g, "ا").replace(/ى/g, "ي").replace(/ة/g, "ه").replace(/ـ/g, "").trim();
