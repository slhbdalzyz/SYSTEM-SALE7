import { useEffect, useRef, useState } from "react";
import { INVOICE_SIZES, INVOICE_SIZE_LABELS, formatMoney, readShopSettings, waLink, type InvoiceSize, type ShopSettings } from "@pos/shared";
import { SheetPreview } from "../hardware/SheetPreview";
import { printPage } from "../hardware/pageInvoice";
import { invoicePdf, saveFile } from "../hardware/invoicePdf";
import { api } from "../api";
import { Receipt, type ReceiptData } from "../pos/Receipt";
import { receiptFromDetail } from "../admin/Invoices";

type Detail = Parameters<typeof receiptFromDetail>[0] & { shop: { name: string; settings: Partial<ShopSettings> } };

/** The invoice a customer opens from the WhatsApp message: the receipt itself, to keep or print. */
export function PublicReceipt({ id }: { id: string }) {
  const [data, setData] = useState<{ r: ReceiptData; d: Detail; settings: ShopSettings } | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The size the shop sent it in (?s=A4 / A5); the customer can switch.
  const [size, setSize] = useState<InvoiceSize>(() => {
    const s = new URLSearchParams(location.search).get("s");
    return s === "A4" || s === "A5" ? s : "roll";
  });
  const [busy, setBusy] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(360);
  useEffect(() => {
    const fit = () => setWidth(Math.min(820, (box.current?.parentElement?.clientWidth ?? 380) - 8));
    fit();
    window.addEventListener("resize", fit);
    return () => window.removeEventListener("resize", fit);
  }, [data]);
  useEffect(() => {
    api<Detail>(`/public/receipts/${id}`)
      .then((d) => {
        const settings = readShopSettings(d.shop.settings);
        const r = { ...receiptFromDetail(d, { name: d.shop.name, settings }), copy: false };
        setData({ r, d, settings });
        document.title = `فاتورة ${d.number} · ${d.shop.name}`;
      })
      .catch((e) => setError((e as Error).message));
  }, [id]);

  if (error) {
    return (
      <div className="center">
        <div className="card stack" style={{ maxWidth: 420, textAlign: "center" }}>
          <b>ما لقيناش الفاتورة</b>
          <span className="muted">لو الفاتورة توها تعملت، ممكن الكاشير لسه ما تزامنش. جرب بعد شوية.</span>
          <button onClick={() => location.reload()}>إعادة المحاولة</button>
        </div>
      </div>
    );
  }
  if (!data) return <div className="center muted">جاري التحميل…</div>;
  const { r, d, settings } = data;
  const phone = settings.phone || settings.phone2;
  return (
    <div className="public-receipt">
      <div className="public-head">
        <b>{d.shop.name}</b>
        <span className="muted">{d.kind === "return" ? "مرتجع" : "فاتورة"} {d.number} · <span className="num">{formatMoney(Math.abs(d.total_minor))}</span></span>
      </div>
      {d.kind !== "return" && (
        <div className="seg" role="group" aria-label="مقاس الفاتورة">
          {INVOICE_SIZES.map((z) => <button key={z} className={size === z ? "active" : ""} onClick={() => setSize(z)}>{INVOICE_SIZE_LABELS[z]}</button>)}
        </div>
      )}
      <div ref={box}>{size === "roll" || d.kind === "return" ? <Receipt data={r} preview /> : <SheetPreview data={r} size={size} width={width} />}</div>
      <div className="row public-actions">
        <button className="primary" onClick={() => (size === "roll" || d.kind === "return" ? window.print() : void printPage(r, { size, textScale: 1, marginMm: 0 }))}>🖨️ طباعة</button>
        <button disabled={busy} onClick={async () => {
          setBusy(true);
          try {
            saveFile(await invoicePdf(r, d.kind === "return" ? "roll" : size));
          } finally {
            setBusy(false);
          }
        }}>{busy ? "جاري التجهيز…" : "⬇️ تحميل PDF"}</button>
        {phone && <a className="button" href={`tel:${phone}`}>📞 اتصل بالمحل</a>}
        {phone && <a className="button" href={waLink(phone, `بخصوص الفاتورة ${d.number}`)} target="_blank" rel="noopener">💬 واتساب المحل</a>}
      </div>
      <Receipt data={r} />
    </div>
  );
}
