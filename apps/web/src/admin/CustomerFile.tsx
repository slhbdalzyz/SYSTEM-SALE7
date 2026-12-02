// A customer's file: the statement (what is owed invoice by invoice, or all the movement, with
// each invoice's items when asked) to print or send, every invoice they ever took (due or paid,
// each one opens), and every item they bought: how often, when, at what price, on which invoice.
import { useEffect, useMemo, useState } from "react";
import { formatMoney, formatQty, waLink, type CatalogCustomer, type ShopSettings } from "@pos/shared";
import { Modal } from "../pos/dialogs";
import type { ReceiptData, StatementDoc, StatementLine, StatementRow } from "../pos/Receipt";
import type { Call } from "./Admin";
import { InvoiceDetail } from "./Invoices";
import { PurchaseDetail } from "./PurchaseDetail";
import { partDetail, partName } from "../pos/settleText";
import { SheetPreview } from "../hardware/SheetPreview";
import { printPage, type PageSize } from "../hardware/pageInvoice";
import { invoicePdf, saveFile, shareFile } from "../hardware/invoicePdf";
import { lineName } from "../hardware/invoiceParts";

interface Entry {
  at: string; type: "sale" | "return" | "payment" | "opening"; ref: string; amount_minor: number; balance_minor: number; sale_id?: string | null;
  label?: string | null; bank?: string | null; reference?: string | null; note?: string | null; by_name?: string | null;
}
const TYPE = { sale: "فاتورة آجل", return: "مرتجع", payment: "تسديد", opening: "رصيد سابق" } as const;

export interface FileInvoice {
  id: string; number: string; kind: "sale" | "return"; at: string; totalMinor: number; creditMinor: number; dueMinor: number;
  status: "paid" | "settled" | "partial" | "due" | "return"; lines: number; storeName: string | null; cashier: string | null;
}
interface Files { customer: CatalogCustomer; invoices: FileInvoice[]; opening: { at: string; amountMinor: number; dueMinor: number } | null }
export interface BoughtItem { productId: string; name: string; times: number; qtyMilli: number; unit: string | null; totalMinor: number; firstAt: string; lastAt: string; lastPriceMinor: number | null; lastUnit: string | null }
export interface ItemBuy { saleId: string; number: string; kind: string; at: string; name: string; unitName: string | null; qtyMilli: number; priceMinor: number; discountMinor: number; totalMinor: number }

export const STATUS: Record<FileInvoice["status"], { text: string; cls: string }> = {
  paid: { text: "خالصة", cls: "ok" },
  settled: { text: "آجل وتسددت", cls: "ok" },
  partial: { text: "جزء منها باقي", cls: "warn" },
  due: { text: "آجل", cls: "bad" },
  return: { text: "مرتجع", cls: "" },
};

export type Party = "customer" | "supplier";
/** The words that differ between a customer's file and a supplier's. */
const WORDS = {
  customer: { owes: "عليه", due: "المستحق عليه", none: "ما عليه حتى فاتورة مستحقة ✓", items: "🛒 الأصناف اللي خذاها", ask: "خذاه قبل؟", yes: "خذا", no: "ما خذاش", noneItems: "ما خذا حتى صنف لين توا", price: "آخر سعر", who: "العميل", from: "من عندك" },
  supplier: { owes: "علينا له", due: "المستحق له", none: "ما عندهش علينا حتى فاتورة ✓", items: "📦 الأصناف اللي جبتها منه", ask: "جبته منه قبل؟", yes: "جبت", no: "ما جبتش", noneItems: "ما جبت منه حتى صنف لين توا", price: "آخر تكلفة", who: "المورد", from: "منه" },
} as const;
const base = (party: Party, id: string) => `/${party === "supplier" ? "suppliers" : "customers"}/${id}`;
/** A supplier's statement rows, in the customer's shape. */
function supplierEntries(rows: { at: string; type: string; ref_id: string | null; ref: string; amount_minor: number; balance_minor: number }[]): Entry[] {
  const METHOD: Record<string, string> = { cash: "cash", bank: "transfer", cheque: "cheque", other: "other", transfer: "transfer" };
  return rows.map((e) => ({
    at: e.at, type: e.type === "invoice" ? "sale" : (e.type as Entry["type"]), ref: e.type === "payment" ? METHOD[e.ref] ?? e.ref : e.ref,
    amount_minor: e.amount_minor, balance_minor: e.balance_minor, sale_id: e.type === "invoice" ? e.ref_id : null,
  }));
}

const day = (iso: string) => new Date(iso).toLocaleDateString("en-GB");
const qty = (m: number) => formatQty(Math.abs(m), m % 1000 !== 0);
const isoDay = (iso: string) => iso.slice(0, 10);

export function CustomerFile({ call, customer, shop, onClose, tab: firstTab = "statement", party = "customer" }: {
  call: Call; customer: CatalogCustomer; shop: { name: string; settings: ShopSettings } | null; onClose: () => void; tab?: "statement" | "invoices" | "items"; party?: Party;
}) {
  const w = WORDS[party];
  const [tab, setTab] = useState(firstTab);
  const [open, setOpen] = useState<string | null>(null);
  const [files, setFiles] = useState<Files | null>(null);
  const [entries, setEntries] = useState<Entry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    call<Files>(`${base(party, customer.id)}/invoices`).then(setFiles).catch((e) => setError((e as Error).message));
    call<{ entries: never[] }>(`${base(party, customer.id)}/statement`).then((r) => setEntries(party === "supplier" ? supplierEntries(r.entries) : r.entries)).catch((e) => setError((e as Error).message));
  }, [call, customer.id, party]);

  // An invoice opens over the file; closing it comes back to where you were.
  if (open) return party === "supplier" ? <PurchaseDetail call={call} id={open} onClose={() => setOpen(null)} /> : <InvoiceDetail call={call} id={open} onClose={() => setOpen(null)} onOpen={setOpen} />;
  const c = files?.customer ?? customer;
  return (
    <Modal title={`📒 ${c.name}`} onClose={onClose} wide>
      <div className="row file-head">
        {c.phone && <span className="num muted">{c.phone}</span>}
        <span>{w.owes}: <b className={`num ${c.balanceMinor > 0 ? "danger-text" : ""}`}>{formatMoney(c.balanceMinor)}</b></span>
        <span className="spacer" />
        <div className="tabs">
          <button className={tab === "statement" ? "active" : ""} onClick={() => setTab("statement")}>🧾 كشف الحساب</button>
          <button className={tab === "invoices" ? "active" : ""} onClick={() => setTab("invoices")}>📂 الفواتير</button>
          <button className={tab === "items" ? "active" : ""} onClick={() => setTab("items")}>{w.items}</button>
        </div>
      </div>
      {error && <div className="error">{error}</div>}
      {tab === "statement" && (files && entries ? <Statement call={call} customer={c} shop={shop} files={files} entries={entries} onOpen={setOpen} party={party} /> : <div className="muted">جاري التحميل…</div>)}
      {tab === "invoices" && (files ? <InvoicesTab files={files} onOpen={setOpen} party={party} /> : <div className="muted">جاري التحميل…</div>)}
      {tab === "items" && <ItemsTab call={call} customerId={c.id} onOpen={setOpen} party={party} />}
    </Modal>
  );
}

// ── The statement ───────────────────────────────────────────────────────────────

function Statement({ call, customer, shop, files, entries, onOpen, party }: {
  call: Call; customer: CatalogCustomer; shop: { name: string; settings: ShopSettings } | null; files: Files; entries: Entry[]; onOpen: (id: string) => void; party: Party;
}) {
  const w = WORDS[party];
  const [mode, setMode] = useState<"due" | "all">(customer.balanceMinor > 0 ? "due" : "all");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [detail, setDetail] = useState(false);
  const [lines, setLines] = useState<Record<string, StatementLine[]>>({});
  const [size, setSize] = useState<PageSize>("A4");
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);

  // Which invoices are on the paper, oldest first.
  const dueList = useMemo(() => files.invoices.filter((i) => i.dueMinor > 0).reverse(), [files]);
  const inRange = (at: string) => (!from || isoDay(at) >= from) && (!to || isoDay(at) <= to);
  const shown = useMemo(() => entries.filter((e) => inRange(e.at)), [entries, from, to]); // eslint-disable-line react-hooks/exhaustive-deps
  const carried = useMemo(() => {
    if (!from) return 0;
    const before = entries.filter((e) => isoDay(e.at) < from);
    return before.length ? before[before.length - 1].balance_minor : 0;
  }, [entries, from]);
  const saleIds = mode === "due" ? dueList.map((i) => i.id) : shown.filter((e) => e.sale_id).map((e) => e.sale_id!);

  // The items of each invoice, fetched once when "detailed" is ticked.
  useEffect(() => {
    if (!detail) return;
    const need = saleIds.filter((id) => !lines[id]);
    if (!need.length) return;
    void call<Record<string, StatementLine[]>>(`${base(party, customer.id)}/invoice-lines?ids=${need.join(",")}`).then((r) => setLines((l) => ({ ...l, ...Object.fromEntries(need.map((id) => [id, r[id] ?? []])) })));
  }, [detail, saleIds.join(",")]); // eslint-disable-line react-hooks/exhaustive-deps

  const doc: StatementDoc = useMemo(() => {
    const withLines = (id?: string | null) => (detail && id ? lines[id] : undefined);
    if (mode === "due") {
      const rows: StatementRow[] = [
        ...(files.opening && files.opening.dueMinor > 0 ? [{ at: files.opening.at, label: "رصيد سابق", amountMinor: files.opening.amountMinor, balanceMinor: files.opening.dueMinor }] : []),
        ...dueList.map((i) => ({ at: i.at, label: party === "supplier" ? "فاتورة شراء" : "فاتورة", ref: i.number, totalMinor: i.totalMinor, amountMinor: i.creditMinor, balanceMinor: i.dueMinor, lines: withLines(i.id) })),
      ];
      return { party, customerName: customer.name, customerPhone: customer.phone, mode, rows, balanceMinor: customer.balanceMinor };
    }
    const rows: StatementRow[] = shown.map((e) => ({
      at: e.at,
      label: party === "supplier" && e.type === "sale" ? "فاتورة شراء" : TYPE[e.type],
      ref: e.type === "payment" ? partName({ method: e.ref, label: e.label }) : e.ref || null,
      note: e.type === "payment" ? [partDetail(e), e.note].filter(Boolean).join(" · ") || null : null,
      amountMinor: e.amount_minor,
      balanceMinor: e.balance_minor,
      lines: withLines(e.sale_id),
    }));
    const end = rows.length ? rows[rows.length - 1].balanceMinor : carried;
    return { party, customerName: customer.name, customerPhone: customer.phone, mode, from: from || null, to: to || null, carriedMinor: carried, rows, balanceMinor: to ? end : customer.balanceMinor };
  }, [mode, files, dueList, shown, carried, detail, lines, customer, from, to, party]);

  const paper: ReceiptData = useMemo(() => ({ storeName: shop?.name ?? "", deviceName: "", cashierName: "", shop, statement: doc }), [shop, doc]);
  const waiting = detail && saleIds.some((id) => !lines[id]);
  const text = `${shop?.name ?? ""}\nكشف حساب ${customer.name}\nالرصيد: ${formatMoney(doc.balanceMinor)}`;

  async function pdf(action: "send" | "save") {
    setBusy(action);
    setNote(null);
    try {
      const file = await invoicePdf(paper, size);
      if (action === "save") return saveFile(file);
      const r = await shareFile(file, text);
      if (r === "saved") {
        window.open(waLink(customer.phone, text), "_blank", "noopener");
        setNote(`✓ الملف «${file.name}» اتحفظ في التنزيلات. اسحبه لمحادثة ${w.who} في الواتساب.`);
      }
    } catch (e) {
      setNote(`ما قدرناش نجهز الملف: ${(e as Error).message}`);
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="statement-grid">
      <div className="stack">
        <div className="row wrap">
          <div className="seg" role="group" aria-label="شن يطلع في الكشف">
            <button type="button" className={mode === "due" ? "active" : ""} onClick={() => setMode("due")}>المستحقة بس ({dueList.length})</button>
            <button type="button" className={mode === "all" ? "active" : ""} onClick={() => setMode("all")}>كل الحركة</button>
          </div>
          {mode === "all" && (
            <>
              <label className="row inline">من <input type="date" className="num" value={from} onChange={(e) => setFrom(e.target.value)} /></label>
              <label className="row inline">لين <input type="date" className="num" value={to} onChange={(e) => setTo(e.target.value)} /></label>
              {(from || to) && <button onClick={() => { setFrom(""); setTo(""); }}>كل التواريخ</button>}
            </>
          )}
          <label className="check"><input type="checkbox" checked={detail} onChange={(e) => setDetail(e.target.checked)} /><span>بالتفصيل (أصناف كل فاتورة)</span></label>
        </div>
        <div className="table-wrap">
          <table className="file-table">
            <thead>{mode === "due"
              ? <tr><th>التاريخ</th><th>البيان</th><th>قيمة الفاتورة</th><th>على الحساب</th><th>الباقي</th></tr>
              : <tr><th>التاريخ</th><th>البيان</th><th>{party === "supplier" ? "فواتير" : "مدين"}</th><th>{party === "supplier" ? "تسديدات" : "دائن"}</th><th>الرصيد</th></tr>}
            </thead>
            <tbody>
              {mode === "all" && carried !== 0 && <tr><td /><td><b>رصيد سابق للفترة</b></td><td /><td /><td className="num"><b>{formatMoney(carried)}</b></td></tr>}
              {doc.rows.map((r, i) => {
                const id = mode === "due" ? (r.ref ? dueList.find((x) => x.number === r.ref)?.id : undefined) : shown[i]?.sale_id;
                return [
                  <tr key={i}>
                    <td className="num">{day(r.at)}</td>
                    <td>{r.label} {r.ref && (id ? <a href="#" className="num" onClick={(e) => { e.preventDefault(); onOpen(id); }}>{r.ref}</a> : <span className="muted">{r.ref}</span>)}
                      {r.note && <div className="muted small">{r.note}</div>}</td>
                    {mode === "due"
                      ? <><td className="num">{r.totalMinor !== undefined ? formatMoney(r.totalMinor) : ""}</td><td className="num">{formatMoney(r.amountMinor)}</td><td className="num"><b>{formatMoney(r.balanceMinor)}</b></td></>
                      : <><td className="num">{r.amountMinor > 0 ? formatMoney(r.amountMinor) : ""}</td><td className="num">{r.amountMinor < 0 ? formatMoney(-r.amountMinor) : ""}</td><td className="num">{formatMoney(r.balanceMinor)}</td></>}
                  </tr>,
                  r.lines?.length ? (
                    <tr key={`${i}-l`} className="file-lines"><td /><td colSpan={4}>
                      {r.lines.map((l, j) => <div key={j} className="file-line"><span>{lineName(l, true)}</span><span><span className="num">{qty(l.qtyMilli)}</span> {l.unitName ?? ""}</span><span className="num">× {formatMoney(l.priceMinor, "")}</span><span className="num">{formatMoney(Math.abs(l.totalMinor), "")}</span></div>)}
                    </td></tr>
                  ) : null,
                ];
              })}
            </tbody>
          </table>
          {doc.rows.length === 0 && <div className="muted" style={{ padding: 10 }}>{mode === "due" ? w.none : "ما فيش حركات في الفترة هذي"}</div>}
        </div>
        <div className="row"><b>{mode === "due" ? w.due : "الرصيد"}</b><span className="spacer" /><b className="num">{formatMoney(doc.balanceMinor)}</b></div>
        <div className="row wrap">
          <div className="seg" role="group" aria-label="مقاس الكشف">
            {(["A4", "A5"] as const).map((z) => <button key={z} type="button" className={size === z ? "active" : ""} onClick={() => setSize(z)}>{z}</button>)}
          </div>
          <span className="spacer" />
          <button disabled={!!busy || waiting} onClick={() => void pdf("save")}>{busy === "save" ? "جاري…" : "⬇️ PDF"}</button>
          <button disabled={!!busy || waiting} onClick={() => void printPage(paper, { size, textScale: 1, marginMm: 0 })}>🖨️ طباعة</button>
          <button className="primary" disabled={!!busy || waiting} onClick={() => void pdf("send")}>{busy === "send" ? "جاري تجهيز الملف…" : "📲 ابعته على الواتساب"}</button>
        </div>
        {note && <div className="notice">{note}</div>}
      </div>
      <div className="receipt-preview" aria-label="معاينة الكشف">
        <small className="muted">معاينة</small>
        <SheetPreview data={paper} size={size} width={280} />
      </div>
    </div>
  );
}

// ── Every invoice: due or paid ──────────────────────────────────────────────────

function InvoicesTab({ files, onOpen, party }: { files: Files; onOpen: (id: string) => void; party: Party }) {
  const w = WORDS[party];
  const [view, setView] = useState<"due" | "paid" | "all">(files.invoices.some((i) => i.dueMinor > 0) ? "due" : "paid");
  const [q, setQ] = useState("");
  const due = files.invoices.filter((i) => i.dueMinor > 0);
  const paid = files.invoices.filter((i) => i.dueMinor === 0);
  const base = view === "due" ? due : view === "paid" ? paid : files.invoices;
  const needle = q.trim().replace(/[٠-٩]/g, (d) => String("٠١٢٣٤٥٦٧٨٩".indexOf(d)));
  const list = !needle ? base : base.filter((i) => {
    const amount = Number(needle.replace(",", "."));
    return i.number.toLowerCase().includes(needle.toLowerCase()) || day(i.at).includes(needle) || isoDay(i.at).includes(needle)
      || (Number.isFinite(amount) && amount > 0 && Math.abs(Math.abs(i.totalMinor) - Math.round(amount * 1000)) < 1);
  });
  return (
    <div className="stack">
      <div className="row wrap">
        <div className="seg" role="group" aria-label="أي فواتير">
          <button type="button" className={view === "due" ? "active" : ""} onClick={() => setView("due")}>مستحقة ({due.length})</button>
          <button type="button" className={view === "paid" ? "active" : ""} onClick={() => setView("paid")}>خالصة · الأرشيف ({paid.length})</button>
          <button type="button" className={view === "all" ? "active" : ""} onClick={() => setView("all")}>الكل ({files.invoices.length})</button>
        </div>
        <input placeholder="بحث: رقم الفاتورة، التاريخ، أو المبلغ" value={q} onChange={(e) => setQ(e.target.value)} style={{ maxWidth: 300 }} />
      </div>
      {view === "due" && files.opening && files.opening.dueMinor > 0 && <div className="notice">رصيد سابق (من الدفتر): <b className="num">{formatMoney(files.opening.dueMinor)}</b> باقي من <span className="num">{formatMoney(files.opening.amountMinor)}</span></div>}
      <div className="table-wrap">
        <table className="file-table">
          <thead><tr><th>التاريخ</th><th>الفاتورة</th><th>الإجمالي</th><th>على الحساب</th><th>الباقي</th><th>الحالة</th></tr></thead>
          <tbody>
            {list.map((i) => (
              <tr key={i.id} className="clickable" onClick={() => onOpen(i.id)}>
                <td className="num">{day(i.at)}</td>
                <td><a href="#" className="num" onClick={(e) => e.preventDefault()}>{i.number}</a> <small className="muted">{i.lines} صنف</small></td>
                <td className="num">{formatMoney(Math.abs(i.totalMinor))}</td>
                <td className="num">{i.creditMinor ? formatMoney(i.creditMinor) : "—"}</td>
                <td className="num">{i.dueMinor ? <b>{formatMoney(i.dueMinor)}</b> : "—"}</td>
                <td><span className={`badge ${STATUS[i.status].cls}`}>{STATUS[i.status].text}</span></td>
              </tr>
            ))}
          </tbody>
        </table>
        {list.length === 0 && <div className="muted" style={{ padding: 10 }}>{q ? "ما فيش فاتورة تطابق البحث" : view === "due" ? w.none : "ما فيش فواتير"}</div>}
      </div>
      <span className="muted small">التسديدات تنحسب على أقدم دين أول، فالفواتير الجديدة هي اللي تبقى مستحقة.</span>
    </div>
  );
}

// ── Every item bought ───────────────────────────────────────────────────────────

/** The items a customer bought, with a search ("did he take this before?") and each time he took one. */
export function ItemsTab({ call, customerId, onOpen, autoFocus, party = "customer" }: { call: Call; customerId: string; onOpen?: (id: string) => void; autoFocus?: boolean; party?: Party }) {
  const w = WORDS[party];
  const [q, setQ] = useState("");
  const [items, setItems] = useState<BoughtItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [openItem, setOpenItem] = useState<string | null>(null);
  const [history, setHistory] = useState<Record<string, ItemBuy[]>>({});
  useEffect(() => {
    const t = setTimeout(() => {
      call<BoughtItem[]>(`${base(party, customerId)}/items${q.trim() ? `?q=${encodeURIComponent(q.trim())}` : ""}`).then((r) => {
        setItems(r);
        setError(null);
        // One match: show each time straight away.
        if (q.trim() && r.length === 1) setOpenItem(r[0].productId);
      }).catch((e) => setError((e as Error).message));
    }, q ? 250 : 0);
    return () => clearTimeout(t);
  }, [call, customerId, q, party]);
  useEffect(() => {
    if (!openItem || history[openItem]) return;
    void call<ItemBuy[]>(`${base(party, customerId)}/items/${openItem}`).then((r) => setHistory((h) => ({ ...h, [openItem]: r })));
  }, [call, customerId, openItem]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className="stack">
      <input placeholder={`🔎 اكتب اسم الصنف أو امسح الباركود: ${w.ask}`} value={q} onChange={(e) => setQ(e.target.value)} autoFocus={autoFocus} />
      {error && <div className="error">{error}</div>}
      {items && q.trim() && (
        <div className={items.length ? "notice ok-notice" : "notice"}>
          {items.length ? `✓ ${w.yes} ${items.length === 1 ? `«${items[0].name}» ${items[0].times} مرة، آخرها ${day(items[0].lastAt)}` : `${items.length} أصناف تطابق «${q.trim()}»`}` : `✗ ${w.no} «${q.trim()}» ${w.from} قبل`}
        </div>
      )}
      <div className="table-wrap">
        <table className="file-table">
          <thead><tr><th>الصنف</th><th>كم مرة</th><th>الكمية كلها</th><th>{w.price}</th><th>أول مرة</th><th>آخر مرة</th></tr></thead>
          <tbody>
            {(items ?? []).map((it) => [
              <tr key={it.productId} className="clickable" onClick={() => setOpenItem(openItem === it.productId ? null : it.productId)}>
                <td>{openItem === it.productId ? "▾" : "◂"} {it.name}</td>
                <td className="num">{it.times}</td>
                <td><span className="num">{qty(it.qtyMilli)}</span> <small>{it.unit ?? ""}</small></td>
                <td className="num">{it.lastPriceMinor === null ? "—" : formatMoney(it.lastPriceMinor)}{it.lastUnit && it.lastUnit !== it.unit ? <small> / {it.lastUnit}</small> : null}</td>
                <td className="num">{day(it.firstAt)}</td>
                <td className="num">{day(it.lastAt)}</td>
              </tr>,
              openItem === it.productId ? (
                <tr key={`${it.productId}-h`} className="file-lines"><td colSpan={6}>
                  {!history[it.productId] ? <span className="muted">جاري التحميل…</span> : history[it.productId].map((h, i) => (
                    <div key={i} className="file-line buy">
                      <span className="num">{day(h.at)}</span>
                      {onOpen ? <a href="#" className="num" onClick={(e) => { e.preventDefault(); onOpen(h.saleId); }}>{h.number}</a> : <b className="num">{h.number}</b>}
                      <span>{h.kind === "return" ? <span className="badge">مرتجع</span> : lineName(h, true)}</span>
                      <span><span className="num">{qty(h.qtyMilli)}</span> {h.unitName ?? ""}</span>
                      <span className="num">× {formatMoney(h.priceMinor, "")}</span>
                      <span className="num">{formatMoney(Math.abs(h.totalMinor))}</span>
                    </div>
                  ))}
                </td></tr>
              ) : null,
            ])}
          </tbody>
        </table>
        {items && items.length === 0 && !q && <div className="muted" style={{ padding: 10 }}>{w.noneItems}</div>}
      </div>
    </div>
  );
}
