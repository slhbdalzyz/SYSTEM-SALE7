// Sending an invoice on WhatsApp: to which number, in which size (80 mm, A5, A4), and as a link
// the customer opens or as the PDF file itself.
import { useEffect, useState } from "react";
import { INVOICE_SIZES, INVOICE_SIZE_LABELS, waLink, type InvoiceSize, type ShopSettings } from "@pos/shared";
import { Modal } from "./dialogs";
import { Receipt, type ReceiptData } from "./Receipt";
import { SheetPreview } from "../hardware/SheetPreview";
import { invoicePdf, shareFile } from "../hardware/invoicePdf";
import { linkable } from "../invoiceLink";
import { invoiceText } from "../whatsapp";

export function SendInvoiceDialog({ receipt, shopName, settings, initialPhone = "", onClose }: {
  receipt: ReceiptData; shopName: string; settings?: ShopSettings | null; initialPhone?: string; onClose: () => void;
}) {
  const sale = receipt.sale!;
  const canLink = linkable();
  const [phone, setPhone] = useState(initialPhone);
  const [size, setSize] = useState<InvoiceSize>(settings?.receipt.whatsappSize ?? "roll");
  const [as, setAs] = useState<"link" | "pdf">(canLink ? settings?.receipt.whatsappAs ?? "link" : "pdf");
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const base = { shopName, settings, saleId: sale.id, number: sale.number, totalMinor: Math.abs(sale.totalMinor) };

  // The file is made as soon as the size is picked, so the share sheet opens right on the tap.
  useEffect(() => {
    if (as !== "pdf") return;
    let live = true;
    setFile(null);
    setError(null);
    invoicePdf(receipt, size).then((f) => live && setFile(f)).catch((e) => live && setError(`ما قدرناش نجهز الملف: ${(e as Error).message}`));
    return () => {
      live = false;
    };
  }, [as, size, receipt]);

  async function send() {
    if (as === "link") {
      window.open(waLink(phone, invoiceText({ ...base, size })), "_blank", "noopener");
      return onClose();
    }
    if (!file) return;
    setBusy(true);
    try {
      const r = await shareFile(file, invoiceText({ ...base, link: false }));
      if (r === "saved") {
        // The file is in Downloads: open the chat so the cashier drops it in.
        window.open(waLink(phone, invoiceText({ ...base, link: false })), "_blank", "noopener");
        setSaved(true);
      } else if (r === "shared") onClose();
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal title="📲 إرسال الفاتورة على الواتساب" onClose={onClose}>
      <label>
        رقم واتساب الزبون
        <input className="num" inputMode="tel" value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="09xxxxxxxx" autoFocus />
      </label>
      <div className="send-opts">
        <span className="muted">المقاس</span>
        <div className="seg" role="group" aria-label="مقاس الفاتورة">
          {INVOICE_SIZES.map((z) => <button key={z} type="button" className={size === z ? "active" : ""} onClick={() => setSize(z)}>{INVOICE_SIZE_LABELS[z]}</button>)}
        </div>
        <span className="muted">تنبعت</span>
        <div className="seg" role="group" aria-label="كيف تنبعت">
          {canLink && <button type="button" className={as === "link" ? "active" : ""} onClick={() => setAs("link")}>🔗 رابط</button>}
          <button type="button" className={as === "pdf" ? "active" : ""} onClick={() => setAs("pdf")}>📄 ملف PDF</button>
        </div>
      </div>
      <div className="send-preview">{size === "roll" ? <Receipt data={receipt} preview /> : <SheetPreview data={receipt} size={size} width={230} />}</div>
      <div className="muted small">
        {as === "link"
          ? "الواتساب يفتح والرسالة فيها رابط الفاتورة بالمقاس هذا، والزبون يقدر يطبعها أو يحفظها PDF."
          : canLink
            ? "تنفتح قائمة المشاركة وتختار الواتساب. لو الجهاز ما يدعمهاش، الملف يتحفظ في التنزيلات وتسحبه للمحادثة."
            : "على هذا الجهاز الرابط ما يفتحش عند الزبون، فالفاتورة تنبعت ملف: يتحفظ في التنزيلات والواتساب ينفتح، وتسحب الملف للمحادثة."}
      </div>
      {saved && <div className="notice">✓ الملف «{file?.name}» اتحفظ في التنزيلات. اسحبه لمحادثة الزبون في الواتساب.</div>}
      {error && <div className="error">{error}</div>}
      <div className="row">
        <span className="spacer" />
        <button onClick={onClose}>{saved ? "تمام" : "إلغاء"}</button>
        {!saved && <button className="primary" disabled={busy || (as === "pdf" && !file)} onClick={() => void send()}>{as === "pdf" && !file && !error ? "جاري تجهيز الملف…" : as === "link" ? "فتح الواتساب" : "إرسال الملف"}</button>}
      </div>
    </Modal>
  );
}
