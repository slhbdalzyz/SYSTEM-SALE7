// An invoice as a PDF file, in the size the shop picked: the 80 mm roll (the same picture the
// thermal printer gets) or an A4/A5 page (the printed page, cut into pages between rows).
import type { InvoiceSize } from "@pos/shared";
import type { ReceiptData } from "../pos/Receipt";
import { drawReceipt, loadReceiptImages, receiptRows } from "./receiptImage";
import { pageEdgeMm, pageHtml, type PageSize } from "./pageInvoice";
import { jpegOf, makePdf, type PdfPage } from "./pdf";

const PX_PER_MM = 96 / 25.4;
const SHEETS: Record<PageSize, [number, number]> = { A4: [210, 297], A5: [148, 210] };

/** The 80 mm roll: one long page as wide as the paper. */
async function rollPdf(d: ReceiptData): Promise<Blob> {
  await document.fonts?.ready;
  const rows = receiptRows(d);
  const canvas = drawReceipt(rows, 576, await loadReceiptImages(rows), 1, 24);
  const widthMm = 80;
  return makePdf([{ jpeg: await jpegOf(canvas), widthPx: canvas.width, heightPx: canvas.height, widthMm, heightMm: (canvas.height / canvas.width) * widthMm }]);
}

/** Lays the page out in a hidden frame at its real width, to measure it and draw it. */
async function layout(html: string, widthPx: number): Promise<{ doc: Document; frame: HTMLIFrameElement }> {
  const frame = document.createElement("iframe");
  frame.setAttribute("aria-hidden", "true");
  frame.style.cssText = `position:fixed;top:0;inset-inline-start:-10000px;width:${widthPx}px;height:200px;border:0;visibility:hidden`;
  document.body.appendChild(frame);
  await new Promise<void>((ok) => {
    frame.onload = () => ok();
    frame.srcdoc = html;
  });
  const doc = frame.contentDocument!;
  await doc.fonts?.ready;
  await Promise.all(Array.from(doc.images).map((img) => img.decode().catch(() => undefined)));
  return { doc, frame };
}

/** Draws a laid-out document as a picture (through an SVG), `scale` pixels to each CSS pixel. */
async function picture(doc: Document, widthPx: number, heightPx: number, scale: number): Promise<HTMLCanvasElement> {
  const xml = new XMLSerializer().serializeToString(doc.documentElement);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${widthPx}" height="${heightPx}"><foreignObject width="100%" height="100%">${xml}</foreignObject></svg>`;
  const img = new Image();
  img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  await img.decode();
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(widthPx * scale);
  canvas.height = Math.round(heightPx * scale);
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  return canvas;
}

/**
 * Where a page may end: under a row of the items table or under a block, never through a line of
 * text. Picks the lowest such place that still fits; a block taller than a page is cut where it must.
 */
export function pageBreaks(safe: number[], total: number, perPage: number): number[] {
  const marks = [...new Set(safe.filter((y) => y > 0 && y < total))].sort((a, b) => a - b);
  const out: number[] = [];
  let start = 0;
  while (total - start > perPage) {
    const fit = marks.filter((y) => y > start && y <= start + perPage);
    const end = fit.length ? fit[fit.length - 1] : start + perPage;
    out.push(end);
    start = end;
  }
  return out;
}

/** An A4/A5 invoice: the page's content cut between rows, each part on its own page, numbered. */
async function sheetPdf(d: ReceiptData, size: PageSize): Promise<Blob> {
  const [wMm, hMm] = SHEETS[size];
  const edge = pageEdgeMm({ size, textScale: 1, marginMm: 0 });
  const contentW = Math.round((wMm - 2 * edge) * PX_PER_MM);
  const contentH = Math.round((hMm - 2 * edge - 6) * PX_PER_MM);
  // On screen the page pads itself; here the content is drawn bare and placed inside the edges.
  const html = pageHtml(d, { size, textScale: 1, marginMm: 0 }).replace("</style>", "@media screen { body { padding: 0 !important; } }</style>");
  const { doc, frame } = await layout(html, contentW);
  try {
    const total = Math.ceil(doc.documentElement.scrollHeight);
    const top = doc.body.getBoundingClientRect().top;
    const safe = Array.from(doc.querySelectorAll("table.items tr, .page > *, .bottom, .words, .sign, .foot"))
      .map((el) => Math.floor(el.getBoundingClientRect().bottom - top));
    const breaks = pageBreaks(safe, total, contentH);
    const scale = 2;
    const whole = await picture(doc, contentW, total, scale);
    const cuts = [0, ...breaks, total];
    const pages: PdfPage[] = [];
    const pageW = Math.round(wMm * PX_PER_MM * scale);
    const pageH = Math.round(hMm * PX_PER_MM * scale);
    const pad = Math.round(edge * PX_PER_MM * scale);
    for (let i = 0; i < cuts.length - 1; i++) {
      const c = document.createElement("canvas");
      c.width = pageW;
      c.height = pageH;
      const ctx = c.getContext("2d")!;
      ctx.fillStyle = "#fff";
      ctx.fillRect(0, 0, pageW, pageH);
      const y0 = Math.round(cuts[i] * scale);
      const h = Math.round((cuts[i + 1] - cuts[i]) * scale);
      ctx.drawImage(whole, 0, y0, whole.width, h, pad, pad, whole.width, h);
      if (cuts.length > 2) {
        ctx.fillStyle = "#555";
        ctx.font = `${Math.round(9 * scale * 1.33)}px "Cairo", "Segoe UI", Tahoma, sans-serif`;
        ctx.textAlign = "center";
        ctx.direction = "rtl";
        ctx.fillText(`صفحة ${i + 1} من ${cuts.length - 1}`, pageW / 2, pageH - pad / 2);
      }
      pages.push({ jpeg: await jpegOf(c), widthPx: pageW, heightPx: pageH, widthMm: wMm, heightMm: hMm });
    }
    return makePdf(pages);
  } finally {
    frame.remove();
  }
}

/** The invoice as a PDF file in this size. */
export async function invoicePdf(d: ReceiptData, size: InvoiceSize): Promise<File> {
  const blob = size === "roll" && !d.statement ? await rollPdf(d) : await sheetPdf(d, size === "roll" ? "A4" : size);
  const name = `${d.statement ? `كشف حساب ${d.statement.customerName}` : d.sale ? `فاتورة ${d.sale.number}` : "مستند"}${d.shop?.name ? ` - ${d.shop.name}` : ""}.pdf`.replace(/[\\/:*?"<>|]/g, "-");
  return new File([blob], name, { type: "application/pdf" });
}

/**
 * Hands the file to WhatsApp: the phone's or the browser's share sheet when it can carry files,
 * otherwise the file is saved (Downloads) for the cashier to drop into the chat.
 */
export async function shareFile(file: File, text: string): Promise<"shared" | "saved" | "cancelled"> {
  const nav = navigator as Navigator & { canShare?: (d: ShareData) => boolean };
  if (nav.share && nav.canShare?.({ files: [file] })) {
    try {
      await nav.share({ files: [file], text });
      return "shared";
    } catch (e) {
      if ((e as Error).name === "AbortError") return "cancelled";
    }
  }
  saveFile(file);
  return "saved";
}

/** Saves a file to the computer (the browser's Downloads). */
export function saveFile(file: File) {
  const url = URL.createObjectURL(file);
  const a = document.createElement("a");
  a.href = url;
  a.download = file.name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}
