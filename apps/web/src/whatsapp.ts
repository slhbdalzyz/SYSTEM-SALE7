import { fillTemplate, formatMoney, readShopSettings, waLink, type InvoiceSize, type ShopSettings } from "@pos/shared";
import { invoiceLink } from "./invoiceLink";

/** The address a customer opens to see an invoice: this app with ?r=<invoice id>. */
export const receiptUrl = (saleId: string, size: InvoiceSize = "roll") => invoiceLink(saleId, size);

/** The invoice message, with the link in the size picked (no link when the invoice goes as a file). */
export function invoiceText(o: { shopName: string; settings?: ShopSettings | null; saleId: string; number: string; totalMinor: number; size?: InvoiceSize; link?: boolean }) {
  const s = o.settings ?? readShopSettings({});
  // Sent as a file: the line that carries the link goes, the rest of the shop's wording stays.
  const template = o.link === false ? s.whatsapp.invoiceMessage.split("\n").filter((l) => !l.includes("{link}")).join("\n") : s.whatsapp.invoiceMessage;
  return fillTemplate(template, { shop: o.shopName, number: o.number, total: formatMoney(o.totalMinor), link: o.link === false ? "" : receiptUrl(o.saleId, o.size) });
}

/** Opens WhatsApp on the customer's chat with the invoice message ready to send. */
export function sendInvoice(o: { shopName: string; settings?: ShopSettings | null; saleId: string; number: string; totalMinor: number; phone?: string | null; size?: InvoiceSize }) {
  window.open(waLink(o.phone, invoiceText(o)), "_blank", "noopener");
}

/** Opens WhatsApp with a reminder of what the customer owes. */
export function sendDebtReminder(o: { shopName: string; settings?: ShopSettings | null; name: string; balanceMinor: number; phone?: string | null }) {
  const s = o.settings ?? readShopSettings({});
  const text = fillTemplate(s.whatsapp.debtMessage, { shop: o.shopName, name: o.name, balance: formatMoney(o.balanceMinor) });
  window.open(waLink(o.phone, text), "_blank", "noopener");
}

/** Opens WhatsApp on the supplier's chat with an order for what is running out. */
export function sendSupplierOrder(o: { shopName: string; supplierName?: string | null; phone?: string | null; lines: { name: string; qty: string; unit: string }[] }) {
  const text = [
    `السلام عليكم${o.supplierName ? ` ${o.supplierName}` : ""}،`,
    `معاك ${o.shopName}. نبو نطلبو:`,
    ...o.lines.map((l, i) => `${i + 1}. ${l.name}: ${l.qty} ${l.unit}`),
    "",
    "ياريت تأكدلنا الأسعار وموعد التوصيل. شكراً",
  ].join("\n");
  window.open(waLink(o.phone, text), "_blank", "noopener");
}

/** Opens WhatsApp with any ready message (a quote, an instalment reminder, an order that is ready). */
export function sendText(phone: string | null | undefined, text: string) {
  window.open(waLink(phone, text), "_blank", "noopener");
}
