// How a payment on a balance reads on the receipt, the statement and the phone.
import { METHOD_LABELS, formatMoney } from "@pos/shared";

/** What a part is called on the receipt and the statement. */
export const partName = (p: { method: string; label?: string | null }) => p.label || (p.method === "cash" ? "كاش" : (METHOD_LABELS as Record<string, string>)[p.method] ?? p.method);
export const partDetail = (p: { bank?: string | null; reference?: string | null }) => [p.bank, p.reference].filter(Boolean).join(" · ");
/** A one-line summary of how a payment was made: «كاش 20 + تحويل مصرفي 30». */
export const partsSummary = (parts: { method: string; label?: string | null; amountMinor: number }[]) =>
  parts.length === 1 ? partName(parts[0]) : parts.map((p) => `${partName(p)} ${formatMoney(p.amountMinor)}`).join(" + ");
