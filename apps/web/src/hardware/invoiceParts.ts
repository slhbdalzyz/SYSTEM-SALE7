// What every size of invoice says the same way: the title, a line's name and unit, whether it is
// paid, the amount in words, and the QR that opens it. The roll, the A4/A5 page and the PDF use these.
import { amountInWords, formatMoney, readShopSettings, type SaleInput } from "@pos/shared";
import type { ReceiptData } from "../pos/Receipt";
import { invoiceLink, linkable } from "../invoiceLink";

type Line = SaleInput["lines"][number];

/** The shop's invoice settings, with defaults when the paper has no shop (a test, an old copy). */
export const invoiceLook = (d: ReceiptData) => (d.shop?.settings ?? readShopSettings({})).receipt;

/** The paper's title: the shop's own («فاتورة ضريبية»…) or the usual one. */
export const saleTitle = (d: ReceiptData, fallback = "فاتورة مبيعات") => invoiceLook(d).title || fallback;

/**
 * A line's name for the paper. With the unit in its own column, the "(كرتونة)" the till adds to an
 * item sold in another packing comes off the name, so it does not say it twice.
 */
export function lineName(l: Pick<Line, "name"> & { unitName?: string | null }, unitColumn: boolean): string {
  if (!unitColumn || !l.unitName) return l.name;
  const tail = ` (${l.unitName})`;
  return l.name.endsWith(tail) ? l.name.slice(0, -tail.length) : l.name;
}

/** How much of the bill is on the customer's account, and how the paper says it. */
export function payState(s: SaleInput): { label: string; creditMinor: number } | null {
  const credit = s.payments.filter((p) => p.method === "credit").reduce((a, p) => a + p.amountMinor, 0);
  if (!credit) return { label: "مدفوعة", creditMinor: 0 };
  if (credit >= s.totalMinor) return { label: "آجل", creditMinor: credit };
  return { label: "جزء منها آجل", creditMinor: credit };
}

/** «فقط … لا غير», when the shop wants it. */
export const words = (d: ReceiptData, minor: number) => (invoiceLook(d).amountInWords ? amountInWords(minor) : null);

/** The link the QR opens, when the shop wants a QR and a customer could open the link. */
export function qrLink(d: ReceiptData): string | null {
  if (!d.sale || d.kitchen || !invoiceLook(d).qr || !linkable()) return null;
  return invoiceLink(d.sale.id);
}

/**
 * The customer's debt under the totals: what is still owed on this invoice (when part of it went
 * on his account) and all he owes the shop. Nothing when he owes nothing or the shop hides it.
 */
export function debtLines(d: ReceiptData): { label: string; value: string; bold?: boolean }[] {
  const x = d.debt;
  if (!x || !d.sale || invoiceLook(d).showDebt === false) return [];
  if (x.creditMinor <= 0 && x.balanceMinor <= 0) return [];
  return [
    ...(x.creditMinor > 0 ? [{ label: "المتبقي من الفاتورة", value: formatMoney(Math.max(0, x.leftMinor)) }] : []),
    { label: x.balanceMinor < 0 ? "رصيدك عندنا" : "إجمالي الدين عليك", value: formatMoney(Math.abs(x.balanceMinor)), bold: true },
  ];
}
