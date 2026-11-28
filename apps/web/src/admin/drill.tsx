// What a tap on a chart opens: the invoices behind a day, an hour, a cashier or a way of paying,
// or the items of a department, in a window over the report.
import { useEffect, useState } from "react";
import { METHOD_LABELS, PAYMENT_METHODS, formatMoney, formatQty } from "@pos/shared";
import type { Call } from "./Admin";
import { Modal } from "../pos/dialogs";
import { RankBars, downloadCsv } from "./charts";
import { dinars, pct } from "./reportKit";

export type Drill =
  | { kind: "invoices"; title: string; from: string; to: string; storeId?: string; params?: Record<string, string | number | undefined> }
  | { kind: "items"; title: string; from: string; to: string; storeId?: string; categoryId: string };

/** A way of paying the invoices list can filter on (a shop's own named methods can't be). */
export const pickableMethod = (m: string) => (PAYMENT_METHODS as readonly string[]).includes(m);

interface InvoiceList {
  rows: { id: string; number: string; kind: "sale" | "return"; created_at: string; total_minor: number; cashier: string; customer_name: string | null; lines: number }[];
  summary: { sales: number; returns: number; salesMinor: number; returnsMinor: number; netMinor: number };
}
interface Item { productId: string; name: string; weighted: boolean; qtyMilli: number; totalMinor: number; profitMinor: number }
const at = new Intl.DateTimeFormat("en-GB", { timeZone: "Africa/Tripoli", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false });

export function DrillDialog({ d, call, onClose }: { d: Drill; call: Call; onClose: () => void }) {
  return (
    <Modal title={d.title} onClose={onClose} wide>
      {d.kind === "invoices" ? <Invoices d={d} call={call} /> : <Items d={d} call={call} />}
      <div className="row" style={{ justifyContent: "flex-end" }}><button onClick={onClose}>قفل</button></div>
    </Modal>
  );
}

function Invoices({ d, call }: { d: Extract<Drill, { kind: "invoices" }>; call: Call }) {
  const [r, setR] = useState<InvoiceList | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const p = new URLSearchParams({ from: d.from, to: d.to, limit: "300" });
    if (d.storeId) p.set("storeId", d.storeId);
    for (const [k, v] of Object.entries(d.params ?? {})) if (v !== undefined && v !== "") p.set(k, String(v));
    call<InvoiceList>(`/invoices?${p}`).then(setR).catch((e) => setError((e as Error).message));
  }, [d, call]);
  if (error) return <div className="error">{error}</div>;
  if (!r) return <div className="skel skel-chart" style={{ height: 160 }} />;
  return (
    <div className="stack">
      <div className="kpis">
        <div className="kpi"><span className="muted">الفواتير</span><b className="num">{r.summary.sales}</b></div>
        <div className="kpi"><span className="muted">المبيعات</span><b className="num">{formatMoney(r.summary.salesMinor)}</b></div>
        {r.summary.returns > 0 && <div className="kpi"><span className="muted">مرتجعات</span><b className="num bad">{formatMoney(r.summary.returnsMinor)}</b><small className="muted">{r.summary.returns} مرتجع</small></div>}
        <div className="kpi"><span className="muted">متوسط الفاتورة</span><b className="num">{formatMoney(r.summary.sales ? Math.round(r.summary.salesMinor / r.summary.sales) : 0)}</b></div>
      </div>
      <div className="row">
        <span className="muted">{r.rows.length >= 300 ? "أول 300 فاتورة" : `${r.rows.length} فاتورة`}</span>
        <span className="spacer" />
        <button className="ghost" onClick={() => downloadCsv(d.title, ["الرقم", "الوقت", "الكاشير", "الزبون", "الأصناف", "المبلغ"], r.rows.map((x) => [x.number, at.format(new Date(x.created_at)), x.cashier, x.customer_name ?? "", x.lines, dinars(x.total_minor)]))}>⬇ Excel</button>
      </div>
      <div className="chart-table" style={{ maxHeight: "50vh" }}>
        <table>
          <thead><tr><th>الرقم</th><th>الوقت</th><th>الكاشير</th><th>الزبون</th><th>أصناف</th><th>المبلغ</th></tr></thead>
          <tbody>{r.rows.map((x) => (
            <tr key={x.id}>
              <td className="num">{x.number}{x.kind === "return" && <span className="badge bad"> مرتجع</span>}</td>
              <td className="num">{at.format(new Date(x.created_at))}</td><td>{x.cashier}</td><td>{x.customer_name ?? <span className="muted">—</span>}</td>
              <td className="num">{x.lines}</td><td className={`num ${x.total_minor < 0 ? "bad" : ""}`}>{formatMoney(x.total_minor)}</td>
            </tr>
          ))}</tbody>
        </table>
        {r.rows.length === 0 && <div className="muted">ما فيش فواتير</div>}
      </div>
    </div>
  );
}

function Items({ d, call }: { d: Extract<Drill, { kind: "items" }>; call: Call }) {
  const [rows, setRows] = useState<Item[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    call<Item[]>(`/reports/category-items?from=${d.from}&to=${d.to}&categoryId=${d.categoryId}${d.storeId ? `&storeId=${d.storeId}` : ""}`).then(setRows).catch((e) => setError((e as Error).message));
  }, [d, call]);
  if (error) return <div className="error">{error}</div>;
  if (!rows) return <div className="skel skel-chart" style={{ height: 160 }} />;
  const total = rows.reduce((a, r) => a + r.totalMinor, 0);
  return (
    <div className="stack">
      <RankBars name="أصناف القسم" rows={rows.slice(0, 10).map((r) => ({ key: r.productId, label: r.name, value: r.totalMinor, note: `${formatQty(r.qtyMilli, r.weighted)} ${r.weighted ? "كغ" : "قطعة"} · ربح ${formatMoney(r.profitMinor)} (${pct(r.profitMinor, r.totalMinor)})` }))} fmt={formatMoney} />
      {rows.length > 10 && (
        <div className="chart-table" style={{ maxHeight: "40vh" }}>
          <table>
            <thead><tr><th>الصنف</th><th>الكمية</th><th>المبيعات</th><th>النسبة</th><th>الربح</th></tr></thead>
            <tbody>{rows.map((r) => <tr key={r.productId}><td>{r.name}</td><td className="num">{formatQty(r.qtyMilli, r.weighted)}</td><td className="num">{formatMoney(r.totalMinor)}</td><td className="num">{pct(r.totalMinor, total)}</td><td className="num">{formatMoney(r.profitMinor)}</td></tr>)}</tbody>
          </table>
        </div>
      )}
    </div>
  );
}

export const METHOD_NAME = (m: string) => (METHOD_LABELS as Record<string, string>)[m] ?? (m === "cash" ? "نقدي" : m);
