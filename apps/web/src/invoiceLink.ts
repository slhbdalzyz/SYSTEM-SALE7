// The address a customer opens to see an invoice, and its QR code. A link only works when this
// app is on the internet: on the shop's own computer (the offline edition) nobody outside can open it.
import qrcode from "qrcode-generator";
import type { InvoiceSize } from "@pos/shared";

/** True when an invoice link would open for a customer: the app runs on a real https address. */
export function linkable(): boolean {
  if (typeof location === "undefined" || location.protocol !== "https:") return false;
  return !/^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(location.hostname) && !location.hostname.endsWith(".localhost");
}

/** The invoice's own page: this app with ?r=<invoice id>, and the size to show it in. */
export function invoiceLink(saleId: string, size: InvoiceSize = "roll"): string {
  const base = typeof location === "undefined" ? "" : `${location.origin}${location.pathname}`;
  return `${base}?r=${saleId}${size !== "roll" ? `&s=${size}` : ""}`;
}

/** The modules of a QR code for some text: dark squares by row and column. */
export function qrMatrix(text: string): boolean[][] {
  const q = qrcode(0, "M");
  q.addData(text);
  q.make();
  const n = q.getModuleCount();
  return Array.from({ length: n }, (_, r) => Array.from({ length: n }, (_, c) => q.isDark(r, c)));
}

/** A QR code as an SVG picture (a data: URL), for paper and pages. */
export function qrDataUrl(text: string): string {
  const q = qrcode(0, "M");
  q.addData(text);
  q.make();
  const svg = q.createSvgTag({ cellSize: 4, margin: 2, scalable: true });
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}
