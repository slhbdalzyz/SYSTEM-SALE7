// Invoices on ordinary office paper (A4 or A5), for shops that print on a normal printer instead
// of a thermal roll. A sale gets a proper invoice: the shop and the invoice at the top, the
// customer, the items table with the columns the shop chose, the totals, the amount in words,
// the terms, and room for the stamp and the signature, in one of three looks and the shop's colour.
// Anything else (a return, a debt payment, the shift report, a kitchen slip) prints the same lines
// as the roll, centred on the page.
import { METHOD_LABELS, ORDER_TYPE_LABELS, computeLine, computeTotals, formatMoney, formatQty, warrantyLabel, warrantyUntil, type InvoiceTemplate } from "@pos/shared";
import type { ReceiptData, StatementRow } from "../pos/Receipt";
import { receiptRows } from "./receiptImage";
import { debtLines, invoiceLook, lineName, payState, qrLink, saleTitle, words } from "./invoiceParts";
import { qrDataUrl } from "../invoiceLink";

export type PageSize = "A4" | "A5";

const esc = (s: string | number | null | undefined) =>
  String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const when = (iso: string) => new Date(iso).toLocaleString("en-GB", { dateStyle: "short", timeStyle: "short" });
const qty = (m: number) => formatQty(m, m % 1000 !== 0);

export interface PageLook {
  size: PageSize;
  /** 1 = normal. */
  textScale: number;
  /** Extra blank edge, in millimetres, on top of the page's own. */
  marginMm: number;
}

/** The page's blank edge in millimetres. */
export const pageEdgeMm = (look: PageLook) => (look.size === "A5" ? 7 : 10) + (look.marginMm || 0);

/** The three looks: lines and greys, the shop's colour, or almost nothing. */
function templateCss(t: InvoiceTemplate) {
  if (t === "modern") {
    return `
    .head { background: var(--c); color: #fff; border-radius: 3mm; padding: 4mm 5mm; border: 0; }
    .head .muted, .head .doc td { color: rgba(255,255,255,.85); }
    .head .doc h2 { color: #fff; }
    .head .shop img { background: #fff; border-radius: 2mm; padding: 1mm; }
    .state { background: #fff; color: var(--c); }
    .box { border: 0; background: var(--soft); border-inline-start: 1.2mm solid var(--c); }
    table.items th { background: var(--c); color: #fff; border: 0; }
    table.items td { border: 0; border-bottom: 1px solid #e5e5e5; }
    table.items tbody tr:nth-child(even) td { background: var(--soft); }
    .totals tr.grand td { background: var(--c); color: #fff; border: 0; }
    .totals tr.grand td:first-child { border-radius: 0 2mm 2mm 0; }
    .totals tr.grand td:last-child { border-radius: 2mm 0 0 2mm; }
    .words { background: var(--soft); border-radius: 2mm; }`;
  }
  if (t === "simple") {
    return `
    .head { border-bottom: 1px solid #000; }
    .box { border: 0; padding: 0; }
    table.items th { background: none; border: 0; border-bottom: 2px solid #000; }
    table.items td { border: 0; border-bottom: 1px solid #ddd; }
    .totals tr.grand td { border-top: 2px solid #000; border-bottom: 0; }
    .words { border: 0; padding: 0; }`;
  }
  return `
    .head { border-bottom: 2px solid #000; }
    .doc h2 { color: var(--c); }
    table.items th { background: #eee; }
    table.items th, table.items td { border: 1px solid #999; }
    .totals tr.grand td { border-top: 2px solid #000; border-bottom: 2px solid #000; }`;
}

function style(look: PageLook, d: ReceiptData) {
  const a5 = look.size === "A5";
  const base = (a5 ? 9.5 : 11) * (look.textScale || 1);
  const edge = pageEdgeMm(look);
  const r = invoiceLook(d);
  return `
  @page { size: ${look.size}; margin: ${edge}mm ${edge}mm ${edge + 4}mm;
    @bottom-center { content: "صفحة " counter(page) " من " counter(pages); font-family: "Cairo", "Segoe UI", Tahoma, sans-serif; font-size: 8pt; color: #555; } }
  @media screen { body { padding: ${edge}mm; } }
  :root { --c: ${r.color}; --soft: color-mix(in srgb, ${r.color} 9%, #fff); }
  * { box-sizing: border-box; }
  html, body { margin: 0; background: #fff; color: #000; }
  body { font-family: "Cairo", "Segoe UI", Tahoma, Arial, sans-serif; font-size: ${base}pt; line-height: 1.45; }
  .num { font-variant-numeric: tabular-nums; direction: ltr; unicode-bidi: embed; }
  .head { display: flex; justify-content: space-between; align-items: flex-start; gap: 6mm; padding-bottom: 3mm; }
  .shop h1 { margin: 0; font-size: 1.6em; line-height: 1.25; }
  .shop img { max-height: ${a5 ? 15 : 20}mm; max-width: 42mm; display: block; margin-bottom: 1.5mm; }
  .muted { color: #444; }
  .doc { min-width: 38%; }
  .doc h2 { margin: 0 0 1mm; font-size: 1.4em; }
  .doc table { border-collapse: collapse; width: 100%; }
  .doc td { padding: .3mm 0; border: 0; }
  .doc td:last-child { text-align: left; font-weight: 700; }
  .state { display: inline-block; border: 1px solid currentColor; border-radius: 10mm; padding: 0 3mm; font-size: .85em; font-weight: 700; margin-top: 1mm; }
  .copy { text-align: center; font-weight: 800; letter-spacing: .2em; margin-top: 2mm; }
  .parties { display: flex; gap: 4mm; margin: 4mm 0 3mm; }
  .box { flex: 1; border: 1px solid #999; border-radius: 2mm; padding: 2mm 3mm; }
  .box small { display: block; color: #555; font-size: .8em; }
  table.items { width: 100%; border-collapse: collapse; }
  table.items thead { display: table-header-group; }
  table.items tr { break-inside: avoid; }
  table.items th, table.items td { padding: 1.4mm 2mm; text-align: right; vertical-align: top; }
  table.items th { font-weight: 700; font-size: .9em; }
  td.n, th.n { text-align: center; white-space: nowrap; }
  td.m, th.m { text-align: left; white-space: nowrap; }
  td small { color: #444; display: block; font-size: .85em; }
  .bottom { display: flex; justify-content: space-between; gap: 6mm; margin-top: 4mm; align-items: flex-start; break-inside: avoid; }
  .notes { flex: 1; display: flex; flex-direction: column; gap: 3mm; }
  .totals { min-width: 46%; border-collapse: collapse; }
  .totals td { border: 0; border-bottom: 1px solid #ddd; padding: 1.2mm 2.5mm; }
  .totals td:last-child { text-align: left; white-space: nowrap; }
  .totals tr.grand td { font-size: 1.25em; font-weight: 800; }
  .totals tr.debt td { font-weight: 800; color: #b91c1c; }
  .words { margin-top: 3mm; border: 1px solid #bbb; border-radius: 2mm; padding: 1.5mm 3mm; font-weight: 700; break-inside: avoid; }
  .bank { border: 1px solid #999; padding: 2mm 3mm; border-radius: 2mm; }
  .terms { font-size: .85em; color: #333; white-space: pre-line; border-top: 1px dashed #999; padding-top: 2mm; }
  .sign { display: flex; justify-content: space-between; align-items: flex-end; gap: 6mm; margin-top: ${a5 ? 6 : 10}mm; break-inside: avoid; }
  .sign > div { flex: 1; text-align: center; }
  .sign img.mark { max-height: ${a5 ? 18 : 24}mm; max-width: 45mm; display: block; margin: 0 auto 1mm; }
  .sign .line { border-top: 1px solid #000; padding-top: 1mm; margin: 0 4mm; font-size: .85em; }
  .sign img.qr { width: ${a5 ? 18 : 22}mm; height: ${a5 ? 18 : 22}mm; display: block; margin: 0 auto 1mm; }
  .foot { margin-top: 5mm; text-align: center; color: #333; }
  .rows { max-width: ${a5 ? 110 : 130}mm; margin: 0 auto; }
  .rows .pair { display: flex; justify-content: space-between; gap: 4mm; }
  .rows hr { border: 0; border-top: 1px dashed #000; margin: 2mm 0; }
  .page + .page { break-before: page; }
  table.statement tr.sub td { padding-top: 0; }
  table.lines { width: 100%; border-collapse: collapse; font-size: .85em; color: #333; }
  table.lines td { padding: .4mm 2mm; border: 0 !important; background: none !important; }
  ${templateCss(r.template)}`;
}

/** What goes under the logo: name, branch, address, phone, tax number, as the shop chose for receipts. */
function shopBlock(d: ReceiptData) {
  const set = d.shop?.settings;
  const r = set?.receipt;
  const lines = [
    d.shop && r?.showBranch && d.storeName !== d.shop.name ? d.storeName : null,
    r?.header,
    r?.showAddress ? [set?.address, set?.city].filter(Boolean).join("، ") : null,
    r?.showPhone ? [set?.phone, set?.phone2].filter(Boolean).join(" · ") : null,
    set?.email && r?.showPhone ? set.email : null,
    r?.showTaxNumber && set?.taxNumber ? `الرقم الضريبي: ${set.taxNumber}` : null,
    r?.showTaxNumber && set?.commercialReg ? `السجل التجاري: ${set.commercialReg}` : null,
  ].filter(Boolean);
  return `<div class="shop">
    ${r?.showLogo && set?.logo ? `<img src="${esc(set.logo)}" alt="">` : ""}
    <h1>${esc(d.shop?.name ?? d.storeName)}</h1>
    ${lines.map((l) => `<div class="muted">${esc(l)}</div>`).join("")}
  </div>`;
}

function bankBlock(d: ReceiptData) {
  const set = d.shop?.settings;
  const bank = set?.bank;
  if (!set?.receipt.showBank || !bank || !(bank.accountNumber || bank.iban)) return "";
  return `<div class="bank"><b>${esc([bank.name, bank.branch].filter(Boolean).join(" - ") || "الحساب المصرفي")}</b>
    ${bank.accountName ? `<div>${esc(bank.accountName)}</div>` : ""}
    ${bank.accountNumber ? `<div>رقم الحساب: <span class="num">${esc(bank.accountNumber)}</span></div>` : ""}
    ${bank.iban ? `<div>IBAN: <span class="num">${esc(bank.iban)}</span></div>` : ""}</div>`;
}

function salePage(d: ReceiptData) {
  const s = d.sale!;
  const r = invoiceLook(d);
  const col = r.columns;
  const t = computeTotals(s.lines, s.invoiceDiscountMinor);
  const promo = s.lines.reduce((a, l) => a + (l.promoMinor ?? 0), 0);
  const anyTax = s.lines.some((l) => (l.taxBp ?? 0) > 0);
  const showTax = col.tax && anyTax;
  const showDiscount = col.lineDiscount && s.lines.some((l) => l.discountMinor > 0);
  const showCode = col.code && s.lines.some((l) => l.code);
  const showUnit = col.unit && s.lines.some((l) => l.unitName);
  const head = [
    col.lineNo ? `<th class="n">#</th>` : "",
    `<th>الصنف</th>`,
    showCode ? `<th class="n">الكود</th>` : "",
    showUnit ? `<th class="n">الوحدة</th>` : "",
    `<th class="n">الكمية</th>`,
    `<th class="m">السعر</th>`,
    showDiscount ? `<th class="m">الخصم</th>` : "",
    showTax ? `<th class="m">الضريبة</th>` : "",
    `<th class="m">الإجمالي</th>`,
  ].join("");
  const rows = s.lines.map((l, i) => {
    const c = computeLine(l);
    const notes = [
      l.note ? `«${esc(l.note)}»` : "",
      !showDiscount && l.discountMinor ? `خصم ${formatMoney(l.discountMinor, "")}` : "",
      l.promoMinor ? `${esc(l.offerName ?? "عرض")} −${formatMoney(l.promoMinor, "")}` : "",
      ...(l.serials ?? []).map((sn) => `IMEI / S.N: <span class="num">${esc(sn)}</span>`),
      l.warrantyMonths ? `${esc(warrantyLabel(l.warrantyMonths))} حتى ${(warrantyUntil(s.createdAt, l.warrantyMonths) ?? "").split("-").reverse().join("/")}` : "",
    ].filter(Boolean);
    return `<tr>
      ${col.lineNo ? `<td class="n">${i + 1}</td>` : ""}
      <td>${esc(lineName(l, showUnit))}${notes.map((n) => `<small>${n}</small>`).join("")}</td>
      ${showCode ? `<td class="n num">${esc(l.code ?? "")}</td>` : ""}
      ${showUnit ? `<td class="n">${esc(l.unitName ?? "")}</td>` : ""}
      <td class="n num">${qty(l.qtyMilli)}</td>
      <td class="m num">${formatMoney(l.priceMinor, "")}</td>
      ${showDiscount ? `<td class="m num">${l.discountMinor ? formatMoney(l.discountMinor, "") : "—"}</td>` : ""}
      ${showTax ? `<td class="m num">${c.tax ? formatMoney(c.tax, "") : "—"}</td>` : ""}
      <td class="m num">${formatMoney(c.total, "")}</td></tr>`;
  }).join("");
  const tr = (label: string, v: string, cls = "") => `<tr class="${cls}"><td>${label}</td><td class="num">${v}</td></tr>`;
  const totals = [
    t.discount > 0 ? tr("المجموع", formatMoney(t.subtotal)) : "",
    t.discount - promo > 0 ? tr("الخصم", `−${formatMoney(t.discount - promo)}`) : "",
    r.showSavings !== false && promo > 0 ? tr("وفّرت من العروض", `−${formatMoney(promo)}`) : "",
    t.tax > 0 ? tr("منها ضريبة", formatMoney(t.tax)) : "",
    tr("الإجمالي", formatMoney(t.total), "grand"),
    ...s.payments.map((p) => tr(esc(p.label ?? METHOD_LABELS[p.method]), formatMoney(p.amountMinor))),
    (d.changeMinor ?? 0) > 0 ? tr("الباقي", formatMoney(d.changeMinor ?? 0)) : "",
    ...debtLines(d).map((x) => tr(x.label, x.value, x.bold ? "debt" : "")),
    d.points?.spent ? tr("نقاط مصروفة", String(d.points.spent)) : "",
    d.points?.earned ? tr("نقاط كسبتها", `+${d.points.earned}`) : "",
    d.points ? tr("رصيد النقاط", String(d.points.balance)) : "",
  ].join("");
  const pay = payState(s);
  const meta = [
    ["الرقم", `<span class="num">${esc(s.number)}</span>`],
    ["التاريخ", `<span class="num">${when(s.createdAt)}</span>`],
    [r.showCashier === false ? "الجهاز" : "الكاشير", esc(r.showCashier === false ? d.deviceName : d.cashierName || d.deviceName)],
  ];
  const customer = d.customerName
    ? `<div class="box"><small>العميل</small><b>${esc(d.customerName)}</b>${d.customerPhone ? `<div class="num">${esc(d.customerPhone)}</div>` : ""}</div>`
    : "";
  const extra = [
    d.employeeName ? `على راتب: <b>${esc(d.employeeName)}</b>` : "",
    s.orderType ? `${esc(ORDER_TYPE_LABELS[s.orderType])}${s.tableName ? ` · ${esc(s.tableName)}` : ""}` : "",
    pay && pay.creditMinor > 0 ? `على الحساب: <b class="num">${formatMoney(pay.creditMinor)}</b>` : "",
  ].filter(Boolean);
  const inWords = words(d, t.total);
  const qr = qrLink(d);
  const stamp = r.stamp ? `<img class="mark" src="${esc(r.stamp)}" alt="">` : "";
  const signature = r.signature ? `<img class="mark" src="${esc(r.signature)}" alt="">` : "";
  return `
    <div class="head">${shopBlock(d)}
      <div class="doc"><h2>${esc(saleTitle(d))}</h2>
        <table>${meta.map(([k, v]) => `<tr><td>${k}</td><td>${v}</td></tr>`).join("")}</table>
        ${pay ? `<span class="state">${pay.label}</span>` : ""}
      </div>
    </div>
    ${d.copy ? `<div class="copy">*** نسخة ***</div>` : ""}
    ${customer || extra.length ? `<div class="parties">${customer}${extra.length ? `<div class="box">${extra.map((x) => `<div>${x}</div>`).join("")}</div>` : ""}</div>` : `<div style="height:3mm"></div>`}
    <table class="items"><thead><tr>${head}</tr></thead><tbody>${rows}</tbody></table>
    <div class="bottom">
      <div class="notes">${bankBlock(d)}${r.terms ? `<div class="terms">${esc(r.terms)}</div>` : ""}</div>
      <table class="totals">${totals}</table>
    </div>
    ${inWords ? `<div class="words">${esc(inWords)}</div>` : ""}
    <div class="sign">
      <div>${stamp}<div class="line">ختم المحل</div></div>
      <div>${signature}<div class="line">التوقيع</div></div>
      ${d.customerName ? `<div><div class="line">توقيع المستلم</div></div>` : ""}
      ${qr ? `<div style="flex:0 0 auto"><img class="qr" src="${qrDataUrl(qr)}" alt=""><small class="muted">امسح لعرض الفاتورة</small></div>` : ""}
    </div>
    <div class="foot">${esc(d.footer || r.footer || "شكراً لزيارتكم")}</div>`;
}

const day = (iso: string) => new Date(iso).toLocaleDateString("en-GB");

/** A customer's statement: the shop at the top, the customer, each row (with its items when asked), the balance. */
function statementPage(d: ReceiptData) {
  const st = d.statement!;
  const r = invoiceLook(d);
  const sup = st.party === "supplier";
  const due = st.mode === "due";
  const detailed = st.rows.some((x) => x.lines?.length);
  const period = st.from || st.to ? `${st.from ? day(st.from) : "البداية"} ← ${st.to ? day(st.to) : day(new Date().toISOString())}` : null;
  const meta = [
    ["التاريخ", `<span class="num">${day(new Date().toISOString())}</span>`],
    period ? ["الفترة", `<span class="num">${period}</span>`] : null,
    ["الرصيد", `<span class="num">${formatMoney(st.balanceMinor)}</span>`],
  ].filter(Boolean) as string[][];
  const head = due
    ? `<th class="n">التاريخ</th><th>البيان</th><th class="m">قيمة الفاتورة</th><th class="m">على الحساب</th><th class="m">الباقي</th>`
    : `<th class="n">التاريخ</th><th>البيان</th><th class="m">${sup ? "فواتير" : "مدين"}</th><th class="m">${sup ? "تسديدات" : "دائن"}</th><th class="m">الرصيد</th>`;
  const lines = (x: StatementRow) => !x.lines?.length ? "" : `<tr class="sub"><td></td><td colspan="4"><table class="lines">${x.lines.map((l) =>
    `<tr><td>${esc(lineName(l, true))}</td><td class="n"><span class="num">${qty(Math.abs(l.qtyMilli))}</span>${l.unitName ? ` ${esc(l.unitName)}` : ""}</td><td class="m num">${formatMoney(l.priceMinor, "")}</td><td class="m num">${formatMoney(Math.abs(l.totalMinor), "")}</td></tr>`).join("")}</table></td></tr>`;
  const rows = [
    !due && st.carriedMinor ? `<tr><td class="n"></td><td><b>رصيد سابق للفترة</b></td><td class="m"></td><td class="m"></td><td class="m num"><b>${formatMoney(st.carriedMinor, "")}</b></td></tr>` : "",
    ...st.rows.map((x) => `<tr>
      <td class="n num">${day(x.at)}</td>
      <td>${esc(x.label)} ${x.ref ? `<span class="num">${esc(x.ref)}</span>` : ""}${x.note ? `<small>${esc(x.note)}</small>` : ""}</td>
      ${due
        ? `<td class="m num">${x.totalMinor !== undefined ? formatMoney(x.totalMinor, "") : ""}</td><td class="m num">${formatMoney(x.amountMinor, "")}</td><td class="m num"><b>${formatMoney(x.balanceMinor, "")}</b></td>`
        : `<td class="m num">${x.amountMinor > 0 ? formatMoney(x.amountMinor, "") : ""}</td><td class="m num">${x.amountMinor < 0 ? formatMoney(-x.amountMinor, "") : ""}</td><td class="m num">${formatMoney(x.balanceMinor, "")}</td>`}
    </tr>${lines(x)}`),
  ].join("");
  const debit = st.rows.reduce((a, x) => a + Math.max(0, x.amountMinor), 0);
  const credit = st.rows.reduce((a, x) => a + Math.max(0, -x.amountMinor), 0);
  const tr = (label: string, v: string, cls = "") => `<tr class="${cls}"><td>${label}</td><td class="num">${v}</td></tr>`;
  const totals = due
    ? [tr("عدد الفواتير", String(st.rows.length)), tr(sup ? "المستحق له" : "المستحق عليه", formatMoney(st.balanceMinor), "grand")].join("")
    : [st.carriedMinor ? tr("رصيد سابق", formatMoney(st.carriedMinor)) : "", tr(sup ? "مجموع الفواتير" : "مجموع المدين", formatMoney(debit)), tr(sup ? "مجموع التسديدات" : "مجموع الدائن", formatMoney(credit)), tr("الرصيد", formatMoney(st.balanceMinor), "grand")].join("");
  const inWords = st.balanceMinor > 0 && r.amountInWords ? words(d, st.balanceMinor) : null;
  const stamp = r.stamp ? `<img class="mark" src="${esc(r.stamp)}" alt="">` : "";
  const signature = r.signature ? `<img class="mark" src="${esc(r.signature)}" alt="">` : "";
  return `
    <div class="head">${shopBlock(d)}
      <div class="doc"><h2>${due ? (sup ? "كشف فواتير التوريد المستحقة" : "كشف الفواتير المستحقة") : sup ? "كشف حساب مورد" : "كشف حساب"}${detailed ? " مفصّل" : ""}</h2>
        <table>${meta.map(([k, v]) => `<tr><td>${k}</td><td>${v}</td></tr>`).join("")}</table>
      </div>
    </div>
    <div class="parties"><div class="box"><small>${sup ? "المورد" : "العميل"}</small><b>${esc(st.customerName)}</b>${st.customerPhone ? `<div class="num">${esc(st.customerPhone)}</div>` : ""}</div></div>
    <table class="items statement"><thead><tr>${head}</tr></thead><tbody>${rows || `<tr><td colspan="5" class="n">ما فيش حركات</td></tr>`}</tbody></table>
    <div class="bottom">
      <div class="notes">${bankBlock(d)}</div>
      <table class="totals">${totals}</table>
    </div>
    ${inWords ? `<div class="words">${esc(inWords)}</div>` : ""}
    <div class="sign">
      <div>${stamp}<div class="line">ختم المحل</div></div>
      <div>${signature}<div class="line">التوقيع</div></div>
      <div><div class="line">${sup ? "توقيع المورد" : "توقيع العميل"}</div></div>
    </div>
    <div class="foot">${esc(r.footer || "شكراً لتعاملكم")}</div>`;
}

/** Anything that is not a sale: the roll's own lines, centred. */
function rowsPage(d: ReceiptData) {
  return `<div class="rows">${receiptRows(d).map((r) => {
    if (r.kind === "image") return `<div style="text-align:center"><img src="${esc(r.src)}" alt="" style="max-height:20mm;max-width:45mm"></div>`;
    if (r.kind === "qr") return `<div style="text-align:center"><img src="${qrDataUrl(r.text)}" alt="" style="width:24mm;height:24mm"></div>`;
    if (r.kind === "rule") return "<hr>";
    if (r.kind === "space") return `<div style="height:${r.h / 4}mm"></div>`;
    const fs = "size" in r && r.size ? `font-size:${(r.size / 22).toFixed(2)}em;` : "";
    const fw = "bold" in r && r.bold ? "font-weight:700;" : "";
    if (r.kind === "center") return `<div style="text-align:center;${fs}${fw}">${esc(r.text)}</div>`;
    if (r.kind === "pair") return `<div class="pair" style="${fs}${fw}"><span>${esc(r.right)}</span><span class="num">${esc(r.left)}</span></div>`;
    if (r.kind === "cols") {
      const w = r.head ? "font-weight:700;" : "";
      return `<div class="pair" style="${w}"><span style="flex:1">${esc(r.cells[0])}${(r.sub ?? []).map((x) => `<div class="muted" style="font-size:.85em">${esc(x)}</div>`).join("")}</span>${r.cells.slice(1).map((c) => `<span class="num" style="min-width:16mm;text-align:left">${esc(c)}</span>`).join("")}</div>`;
    }
    return `<div class="pair"><div><div>${esc(r.name)}</div><div class="num muted">${esc(r.detail)}</div></div><span class="num" style="align-self:end">${esc(r.amount)}</span></div>`;
  }).join("")}</div>`;
}

/** The whole printable document, every copy on its own page. */
export function pageHtml(d: ReceiptData, look: PageLook, copies = 1): string {
  const pages = Array.from({ length: Math.max(1, copies) }, (_, i) => {
    const doc = i ? { ...d, copy: true } : d;
    return `<section class="page">${doc.statement ? statementPage(doc) : doc.sale && !doc.kitchen ? salePage(doc) : rowsPage(doc)}</section>`;
  }).join("");
  return `<!doctype html><html dir="rtl" lang="ar"><head><meta charset="utf-8"><title>${esc(d.statement ? `كشف حساب ${d.statement.customerName}` : d.sale?.number ?? "طباعة")}</title><style>${style(look, d)}</style></head><body>${pages}</body></html>`;
}

/** Prints on A4/A5 through the browser's print dialog, from a hidden frame (no pop-up to block). */
export async function printPage(d: ReceiptData, look: PageLook, copies = 1): Promise<void> {
  const frame = document.createElement("iframe");
  frame.setAttribute("aria-hidden", "true");
  frame.style.cssText = "position:fixed;width:0;height:0;border:0;inset-inline-start:-9999px";
  document.body.appendChild(frame);
  try {
    await new Promise<void>((ok) => {
      frame.onload = () => ok();
      frame.srcdoc = pageHtml(d, look, copies);
    });
    const w = frame.contentWindow!;
    await w.document.fonts?.ready;
    await Promise.all(Array.from(w.document.images).map((img) => img.decode().catch(() => undefined)));
    w.focus();
    w.print();
  } finally {
    // Some browsers return from print() before the dialog closes; give it time before removing the frame.
    setTimeout(() => frame.remove(), 60_000);
  }
}
