import { useEffect, useState, type ReactNode } from "react";
import { INVOICE_SIZES, INVOICE_SIZE_LABELS, INVOICE_TEMPLATES, INVOICE_TEMPLATE_LABELS, fillTemplate, formatMoney, readShopSettings, type InvoiceSize, type SaleInput, type ShopSettings as Settings } from "@pos/shared";
import type { Call } from "./Admin";
import { Receipt, type ReceiptData } from "../pos/Receipt";
import { PrinterSetup } from "../hardware/PrinterDialog";
import { SheetPreview } from "../hardware/SheetPreview";

/** Shrinks a picked image (a logo, a stamp, a signature) to at most 360 px wide, as a data: URL. */
async function toLogo(file: File): Promise<string> {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const k = Math.min(1, 360 / img.width, 200 / img.height);
    const c = document.createElement("canvas");
    c.width = Math.max(1, Math.round(img.width * k));
    c.height = Math.max(1, Math.round(img.height * k));
    const ctx = c.getContext("2d")!;
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.drawImage(img, 0, 0, c.width, c.height);
    let out = c.toDataURL("image/png");
    if (out.length > 190_000) out = c.toDataURL("image/jpeg", 0.8);
    if (out.length > 190_000) throw new Error("الصورة كبيرة، اختار صورة أصغر");
    return out;
  } finally {
    URL.revokeObjectURL(url);
  }
}

const SAMPLE_ID = "00000000-0000-4000-8000-000000000000";
const sample = (): SaleInput => ({
  id: SAMPLE_ID, number: "A-000123", createdAt: new Date().toISOString(), invoiceDiscountMinor: 0, totalMinor: 14500,
  lines: [
    { productId: SAMPLE_ID, unitId: SAMPLE_ID, name: "بيبسي علبة", unitName: "علبة", code: "6281234567890", qtyMilli: 3000, priceMinor: 1500, discountMinor: 0, promoMinor: 500, offerName: "عرض الصيف", taxBp: 0 },
    { productId: SAMPLE_ID, unitId: SAMPLE_ID, name: "رز بسمتي 5 كيلو", unitName: "كيس", code: "6289876543210", qtyMilli: 2000, priceMinor: 5500, discountMinor: 500, promoMinor: 0, taxBp: 0 },
  ],
  payments: [{ method: "cash", amountMinor: 20000 }],
});

function Check({ on, set, children }: { on: boolean; set: (v: boolean) => void; children: ReactNode }) {
  return (
    <label className="check">
      <input type="checkbox" checked={on} onChange={(e) => set(e.target.checked)} />
      <span>{children}</span>
    </label>
  );
}

/**
 * The shop's settings: its name and contact details (printed on every receipt), its bank
 * account, what the receipt shows, how the till behaves, and this device's printers.
 */
export function ShopSettings({ call, storeName, onSaved, openAlerts }: { call: Call; storeName: string; onSaved: () => void; openAlerts: () => void }) {
  const [name, setName] = useState("");
  const [s, setS] = useState<Settings | null>(null);
  const [saved, setSaved] = useState("");
  const [msg, setMsg] = useState<{ text: string; bad?: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [previewSize, setPreviewSize] = useState<InvoiceSize>("roll");

  useEffect(() => {
    call<{ name: string; settings: Settings }>("/settings")
      .then((r) => {
        setName(r.name);
        setS(readShopSettings(r.settings));
        setSaved(JSON.stringify([r.name, readShopSettings(r.settings)]));
      })
      .catch((e) => setMsg({ text: (e as Error).message, bad: true }));
  }, [call]);

  if (!s) return msg ? <div className="error">{msg.text}</div> : <div className="muted">جاري التحميل…</div>;
  const dirty = JSON.stringify([name, s]) !== saved;
  const up = (patch: Partial<Settings>) => setS({ ...s, ...patch });
  const bank = (patch: Partial<Settings["bank"]>) => up({ bank: { ...s.bank, ...patch } });
  const rc = (patch: Partial<Settings["receipt"]>) => up({ receipt: { ...s.receipt, ...patch } });
  const till = (patch: Partial<Settings["till"]>) => up({ till: { ...s.till, ...patch } });
  const menu = (patch: Partial<Settings["menu"]>) => up({ menu: { ...s.menu, ...patch } });
  const wa = (patch: Partial<Settings["whatsapp"]>) => up({ whatsapp: { ...s.whatsapp, ...patch } });
  const field = (label: string, value: string, set: (v: string) => void, extra: { max?: number; ph?: string; wide?: boolean; num?: boolean } = {}) => (
    <label style={extra.wide ? { gridColumn: "1 / -1" } : undefined}>
      {label}
      <input className={extra.num ? "num" : undefined} value={value} onChange={(e) => set(e.target.value)} maxLength={extra.max ?? 80} placeholder={extra.ph} />
    </label>
  );

  async function save() {
    setBusy(true);
    setMsg(null);
    try {
      const r = await call<{ name: string; settings: Settings }>("/settings", { method: "PUT", body: { name: name.trim(), settings: s } });
      setSaved(JSON.stringify([r.name, readShopSettings(r.settings)]));
      setMsg({ text: "تم حفظ الإعدادات. الكاشير ياخذها أول ما يدخل أو يتزامن." });
      onSaved();
    } catch (e) {
      setMsg({ text: (e as Error).message, bad: true });
    } finally {
      setBusy(false);
    }
  }

  async function pickLogo(f: File | undefined) {
    if (!f) return;
    try {
      up({ logo: await toLogo(f) });
    } catch (e) {
      setMsg({ text: (e as Error).message, bad: true });
    }
  }

  async function pickImage(key: "stamp" | "signature", f: File | undefined) {
    if (!f) return;
    try {
      rc({ [key]: await toLogo(f) });
    } catch (e) {
      setMsg({ text: (e as Error).message, bad: true });
    }
  }

  const preview: ReceiptData = { storeName, deviceName: "كاشير 1", cashierName: "أحمد", customerName: "محمد علي", shop: { name: name || storeName, settings: s }, sale: sample(), changeMinor: 5500 };
  const cols = (patch: Partial<Settings["receipt"]["columns"]>) => rc({ columns: { ...s.receipt.columns, ...patch } });
  const sizeSeg = (value: InvoiceSize, set: (v: InvoiceSize) => void, label: string) => (
    <div className="seg" role="group" aria-label={label}>
      {INVOICE_SIZES.map((z) => <button key={z} type="button" className={value === z ? "active" : ""} onClick={() => set(z)}>{INVOICE_SIZE_LABELS[z]}</button>)}
    </div>
  );
  const imageBox = (key: "stamp" | "signature", label: string) => (
    <div className="row logo-row">
      <div className="logo-box">{s.receipt[key] ? <img src={s.receipt[key]} alt={label} /> : <span className="muted">بدون {label}</span>}</div>
      <label className="button">
        {key === "stamp" ? "🔵" : "✍️"} {s.receipt[key] ? `تغيير ${label}` : `رفع ${label}`}
        <input type="file" accept="image/png,image/jpeg,image/webp" hidden onChange={(e) => void pickImage(key, e.target.files?.[0])} />
      </label>
      {s.receipt[key] && <button className="danger" onClick={() => rc({ [key]: "" })}>شيل {label}</button>}
    </div>
  );

  return (
    <div className="stack settings-page">
      <section className="card stack">
        <b>🏪 بيانات المحل</b>
        <div className="form-grid">
          {field("اسم المحل", name, setName, { max: 120 })}
          {field("رقم الهاتف", s.phone, (v) => up({ phone: v }), { max: 40, num: true, ph: "09x-xxxxxxx" })}
          {field("هاتف آخر", s.phone2, (v) => up({ phone2: v }), { max: 40, num: true, ph: "اختياري" })}
          {field("البريد الإلكتروني", s.email, (v) => up({ email: v }), { max: 120, ph: "اختياري" })}
          {field("المدينة", s.city, (v) => up({ city: v }))}
          {field("العنوان", s.address, (v) => up({ address: v }), { max: 200, wide: true, ph: "الشارع، المنطقة، أقرب معلم" })}
          {field("الرقم الضريبي", s.taxNumber, (v) => up({ taxNumber: v }), { max: 60, num: true, ph: "اختياري" })}
          {field("السجل التجاري", s.commercialReg, (v) => up({ commercialReg: v }), { max: 60, num: true, ph: "اختياري" })}
        </div>
        <div className="row logo-row">
          <div className="logo-box">{s.logo ? <img src={s.logo} alt="شعار المحل" /> : <span className="muted">بدون شعار</span>}</div>
          <label className="button">
            🖼️ {s.logo ? "تغيير الشعار" : "رفع شعار"}
            <input type="file" accept="image/png,image/jpeg,image/webp" hidden onChange={(e) => void pickLogo(e.target.files?.[0])} />
          </label>
          {s.logo && <button className="danger" onClick={() => up({ logo: "" })}>شيل الشعار</button>}
          <span className="muted">يتصغّر تلقائياً، والأفضل صورة بخلفية بيضاء.</span>
        </div>
      </section>

      <section className="card stack">
        <b>🏦 الحساب المصرفي</b>
        <div className="muted">يطلع في الفاتورة لو فعّلت «الحساب المصرفي» تحت، عشان الزبون أو الشركات يحولولك.</div>
        <div className="form-grid">
          {field("المصرف", s.bank.name, (v) => bank({ name: v }), { ph: "مثلاً مصرف الجمهورية" })}
          {field("الفرع", s.bank.branch, (v) => bank({ branch: v }))}
          {field("اسم صاحب الحساب", s.bank.accountName, (v) => bank({ accountName: v }), { max: 120 })}
          {field("رقم الحساب", s.bank.accountNumber, (v) => bank({ accountNumber: v.replace(/\s/g, "") }), { max: 60, num: true })}
          {field("IBAN", s.bank.iban, (v) => bank({ iban: v.replace(/\s/g, "").toUpperCase() }), { max: 60, num: true, ph: "LY..", wide: true })}
        </div>
      </section>

      <section className="card settings-receipt">
        <div className="stack">
          <b>🧾 الفاتورة المطبوعة</b>
          <div className="form-grid">
            {field("سطر تحت اسم المحل", s.receipt.header, (v) => rc({ header: v }), { max: 120, ph: "مثلاً: مفتوح من 8 الصبح لـ 12 الليل", wide: true })}
            {field("رسالة آخر الفاتورة", s.receipt.footer, (v) => rc({ footer: v }), { max: 200, ph: "شكراً لزيارتكم", wide: true })}
          </div>
          <div className="checks">
            <Check on={s.receipt.showLogo} set={(v) => rc({ showLogo: v })}>الشعار</Check>
            <Check on={s.receipt.showBranch} set={(v) => rc({ showBranch: v })}>اسم الفرع</Check>
            <Check on={s.receipt.showAddress} set={(v) => rc({ showAddress: v })}>العنوان</Check>
            <Check on={s.receipt.showPhone} set={(v) => rc({ showPhone: v })}>الهاتف</Check>
            <Check on={s.receipt.showTaxNumber} set={(v) => rc({ showTaxNumber: v })}>الرقم الضريبي والسجل</Check>
            <Check on={s.receipt.showBank} set={(v) => rc({ showBank: v })}>الحساب المصرفي</Check>
            <Check on={s.receipt.showCashier} set={(v) => rc({ showCashier: v })}>اسم الكاشير</Check>
            <Check on={s.receipt.showSavings} set={(v) => rc({ showSavings: v })}>«وفّرت من العروض»</Check>
            <Check on={s.receipt.showDebt} set={(v) => rc({ showDebt: v })}>دين الزبون (المتبقي من الفاتورة وإجمالي دينه)</Check>
          </div>
          <label className="row" style={{ color: "var(--ink)" }}>
            عدد النسخ لكل فاتورة
            <div className="seg">
              {[1, 2, 3].map((n) => <button key={n} type="button" className={s.receipt.copies === n ? "active" : ""} onClick={() => rc({ copies: n })}>{n}</button>)}
            </div>
          </label>
          {s.receipt.copies > 1 && <div className="hint">النسخ بعد الأولى يتكتب فوقها «نسخة»، والدرج يفتح مرة وحدة بس.</div>}
          {s.receipt.showBank && !s.bank.accountNumber && !s.bank.iban && <div className="notice">عبّي رقم الحساب أو الـIBAN فوق عشان يطلع في الفاتورة.</div>}

          <b className="sub-head">📝 العنوان والشروط</b>
          <div className="form-grid">
            {field("عنوان الفاتورة", s.receipt.title, (v) => rc({ title: v }), { max: 40, ph: "فاتورة (مثلاً: فاتورة مبيعات، فاتورة ضريبية)" })}
            <label style={{ gridColumn: "1 / -1" }}>
              الشروط أو سياسة الاسترجاع
              <textarea rows={3} value={s.receipt.terms} maxLength={400} onChange={(e) => rc({ terms: e.target.value })} placeholder="مثلاً: البضاعة المباعة ترجع خلال 3 أيام بالفاتورة وبحالتها" />
            </label>
          </div>

          <b className="sub-head">📋 أعمدة الأصناف</b>
          <div className="checks">
            <Check on={s.receipt.columns.lineNo} set={(v) => cols({ lineNo: v })}>رقم السطر</Check>
            <Check on={s.receipt.columns.unit} set={(v) => cols({ unit: v })}>الوحدة</Check>
            <Check on={s.receipt.columns.code} set={(v) => cols({ code: v })}>الكود / الباركود</Check>
            <Check on={s.receipt.columns.lineDiscount} set={(v) => cols({ lineDiscount: v })}>خصم الصنف</Check>
            <Check on={s.receipt.columns.tax} set={(v) => cols({ tax: v })}>الضريبة</Check>
            <Check on={s.receipt.amountInWords} set={(v) => rc({ amountInWords: v })}>المبلغ بالحروف</Check>
            <Check on={s.receipt.qr} set={(v) => rc({ qr: v })}>رمز QR يفتح الفاتورة</Check>
          </div>

          <b className="sub-head">🎨 شكل A4 و A5</b>
          <label className="row" style={{ color: "var(--ink)" }}>
            القالب
            <div className="seg" role="group" aria-label="القالب">
              {INVOICE_TEMPLATES.map((k) => <button key={k} type="button" className={s.receipt.template === k ? "active" : ""} onClick={() => rc({ template: k })}>{INVOICE_TEMPLATE_LABELS[k]}</button>)}
            </div>
          </label>
          <label className="row" style={{ color: "var(--ink)" }}>
            لون المحل
            <input type="color" value={s.receipt.color} onChange={(e) => rc({ color: e.target.value })} aria-label="لون المحل" style={{ width: 56, padding: 2 }} />
            {["#0f766e", "#1d4ed8", "#7c3aed", "#b91c1c", "#c2410c", "#334155"].map((c) => (
              <button key={c} type="button" className="swatch" style={{ background: c }} aria-label={c} onClick={() => rc({ color: c })} />
            ))}
          </label>
          {imageBox("stamp", "الختم")}
          {imageBox("signature", "التوقيع")}
          <span className="muted small">الختم والتوقيع يطلعوا تحت فواتير A4 و A5. الأفضل صورة بخلفية بيضاء أو شفافة.</span>

          <b className="sub-head">📐 المقاس الافتراضي</b>
          <div className="size-defaults">
            <span>الواتساب</span>{sizeSeg(s.receipt.whatsappSize, (v) => rc({ whatsappSize: v }), "مقاس الواتساب")}
            <span>تنبعت</span>
            <div className="seg" role="group" aria-label="كيف تنبعت">
              <button type="button" className={s.receipt.whatsappAs === "link" ? "active" : ""} onClick={() => rc({ whatsappAs: "link" })}>🔗 رابط</button>
              <button type="button" className={s.receipt.whatsappAs === "pdf" ? "active" : ""} onClick={() => rc({ whatsappAs: "pdf" })}>📄 ملف PDF</button>
            </div>
            <span>طباعة المكتب</span>{sizeSeg(s.receipt.officeSize, (v) => rc({ officeSize: v }), "مقاس طباعة المكتب")}
          </div>
          <span className="muted small">طباعة الكاشير تمشي على طابعة كل جهاز (من «🖨️ الطابعات» تحت). والكاشير يقدر يغيّر المقاس وقت الإرسال.</span>
        </div>
        <div className="receipt-preview" aria-label="معاينة الفاتورة">
          <div className="seg" role="group" aria-label="مقاس المعاينة">
            {INVOICE_SIZES.map((z) => <button key={z} type="button" className={previewSize === z ? "active" : ""} onClick={() => setPreviewSize(z)}>{INVOICE_SIZE_LABELS[z]}</button>)}
          </div>
          {previewSize === "roll" ? <Receipt data={preview} preview /> : <SheetPreview data={preview} size={previewSize} width={300} />}
        </div>
      </section>

      <section className="card stack">
        <b>🛒 الكاشير</b>
        <div className="checks col">
          <Check on={s.till.autoPrint} set={(v) => till({ autoPrint: v })}>اطبع الفاتورة تلقائياً بعد كل بيعة <small className="muted">(لو مقفولة: الدرج يفتح، والطباعة بزر «إعادة طباعة» أو F7)</small></Check>
          <Check on={s.till.confirmClear} set={(v) => till({ confirmClear: v })}>اسأل قبل إلغاء فاتورة فيها أصناف</Check>
          <Check on={s.till.askPriceWhenZero} set={(v) => till({ askPriceWhenZero: v })}>صنف بدون سعر: اسأل الكاشير على السعر <small className="muted">(لو مقفولة: يرفض بيعه)</small></Check>
          <Check on={s.till.cashierPriceChange} set={(v) => till({ cashierPriceChange: v })}>الكاشير يقدر يعدّل سعر الصنف <small className="muted">(المالك والمدير دايماً يقدروا)</small></Check>
        </div>
        <label className="row" style={{ color: "var(--ink)" }}>
          أقصى خصم يعطيه الكاشير على الفاتورة
          <input className="num" type="number" min={0} max={100} value={s.till.cashierMaxDiscountPct} style={{ width: 80 }}
            onChange={(e) => till({ cashierMaxDiscountPct: Math.max(0, Math.min(100, Math.round(Number(e.target.value) || 0))) })} aria-label="أقصى خصم" />
          %
          <span className="muted">{s.till.cashierMaxDiscountPct === 0 ? "ما يقدرش يعطي خصم" : ""}</span>
        </label>
      </section>

      <section className="card stack">
        <b>📋 القائمة</b>
        <div className="checks col">
          <Check on={!s.menu.hidePaper} set={(v) => menu({ hidePaper: !v })}>اعرض «📒 من الدفتر للنظام» في القائمة <small className="muted">(اخفيها لما تخلص نقل الدفتر)</small></Check>
        </div>
      </section>

      <section className="card stack">
        <b>📲 رسائل الواتساب</b>
        <div className="muted">الكاشير يبعت الفاتورة للزبون، وانت تذكّر العملاء بديونهم من صفحة العملاء. الكلمات بين القوسين تتعبى تلقائياً: {"{shop}"} اسم المحل، {"{number}"} رقم الفاتورة، {"{total}"} المبلغ، {"{link}"} رابط الفاتورة، {"{name}"} اسم العميل، {"{balance}"} الدين.</div>
        <div className="wa-grid">
          <label>رسالة الفاتورة
            <textarea rows={4} value={s.whatsapp.invoiceMessage} maxLength={600} onChange={(e) => wa({ invoiceMessage: e.target.value })} />
            <span className="wa-bubble">{fillTemplate(s.whatsapp.invoiceMessage, { shop: name, number: "A-000123", total: formatMoney(9500), link: `${location.origin}/?r=…` })}</span>
          </label>
          <label>رسالة تذكير الدين
            <textarea rows={4} value={s.whatsapp.debtMessage} maxLength={600} onChange={(e) => wa({ debtMessage: e.target.value })} />
            <span className="wa-bubble">{fillTemplate(s.whatsapp.debtMessage, { shop: name, name: "محمد", balance: formatMoney(45000) })}</span>
          </label>
        </div>
        <Check on={s.whatsapp.offerAfterSale} set={(v) => wa({ offerAfterSale: v })}>بعد كل بيعة يطلع للكاشير زر «أرسل الفاتورة على الواتساب»</Check>
      </section>

      <section className="card stack" id="printers">
        <b>🖨️ الطابعات على هذا الجهاز</b>
        <div className="muted">كل جهاز كاشير عنده طابعاته، فاضبطها من جهاز الكاشير نفسه. التعديلات هنا تتحفظ بزرها تحت، مش بزر «حفظ الإعدادات».</div>
        <PrinterSetup />
      </section>

      <section className="card row">
        <span>🔔 تنبيهات التلفون (نقص المخزون، الصلاحية، فرق الدرج…)</span>
        <span className="spacer" />
        <button onClick={openAlerts}>إعدادات التنبيهات</button>
      </section>

      <div className="save-bar">
        {msg && <span className={msg.bad ? "error" : "badge ok"}>{msg.text}</span>}
        <span className="spacer" />
        {dirty && <span className="muted">فيه تعديلات ما تحفظتش</span>}
        <button className="primary" disabled={!dirty || busy || name.trim().length < 2} onClick={save}>💾 حفظ الإعدادات</button>
      </div>

    </div>
  );
}
