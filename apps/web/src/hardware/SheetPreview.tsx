// An A4/A5 invoice drawn small on screen, from the very document that prints: laid out at the
// page's real width and scaled down to fit, as tall as its content (at least one page).
import { useMemo, useState } from "react";
import type { ReceiptData } from "../pos/Receipt";
import { pageHtml, type PageSize } from "./pageInvoice";

export function SheetPreview({ data, size, width, textScale = 1, marginMm = 0 }: { data: ReceiptData; size: PageSize; width: number; textScale?: number; marginMm?: number }) {
  const [wMm, hMm] = size === "A5" ? [148, 210] : [210, 297];
  const html = useMemo(() => pageHtml(data, { size, textScale, marginMm }), [data, size, textScale, marginMm]);
  const pageW = Math.round((wMm / 25.4) * 96);
  const pageH = Math.round((hMm / 25.4) * 96);
  const [h, setH] = useState(pageH);
  const k = width / pageW;
  return (
    <div className="page-preview" style={{ width, height: Math.round(h * k) }}>
      <iframe title={`معاينة ${size}`} srcDoc={html} style={{ width: pageW, height: h, transform: `scale(${k})` }} tabIndex={-1}
        onLoad={(e) => {
          const doc = e.currentTarget.contentDocument;
          if (doc) setH(Math.max(pageH, doc.documentElement.scrollHeight));
        }} />
    </div>
  );
}
