// One purchase invoice: what came in, at what cost and selling price, when it expires, and what was paid.
import { useEffect, useState } from "react";
import { formatMoney, formatQty } from "@pos/shared";
import { Modal } from "../pos/dialogs";
import type { Call } from "./Admin";

const INVOICE_METHOD: Record<string, string> = { credit: "آجل", cash: "نقدي", card: "بطاقة مصرفية", transfer: "تحويل مصرفي", cheque: "صك" };
const PAY_METHOD: Record<string, string> = { cash: "نقدي", bank: "تحويل مصرفي", transfer: "تحويل مصرفي", cheque: "صك", card: "بطاقة مصرفية", other: "أخرى" };
const date = (d: string) => new Date(d).toLocaleDateString("en-GB");

export interface PurchaseFull {
  id: string; supplier_name: string | null; supplier_ref: string | null; invoice_date: string; total_minor: number; payment_method: string; note: string | null; store_name: string;
  lines: { name: string; unit_name: string; qty_milli: number; unit_cost_minor: number; total_minor: number; sell_price_minor: number | null; sell_unit_name: string | null; expiry_date: string | null }[];
  payments: { amount_minor: number; method: string; created_at: string }[];
}

/** Shows an invoice already fetched (`data`) or fetches it by `id`. */
export function PurchaseDetail({ call, id, data, onClose }: { call: Call; id?: string; data?: PurchaseFull; onClose: () => void }) {
  const [open, setOpen] = useState<PurchaseFull | null>(data ?? null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!data && id) call<PurchaseFull>(`/purchases/${id}`).then(setOpen).catch((e) => setError((e as Error).message));
  }, [call, id, data]);
  const paid = open?.payments.reduce((a, p) => a + p.amount_minor, 0) ?? 0;
  return (
    <Modal title={open ? `فاتورة شراء ${open.supplier_name ?? ""} ${open.supplier_ref ?? ""}` : "فاتورة شراء"} onClose={onClose}>
      {error && <div className="error">{error}</div>}
      {!open && !error && <div className="muted">جاري التحميل…</div>}
      {open && (
        <>
          <div className="muted">التاريخ: <span className="num">{date(open.invoice_date)}</span> · الفرع: {open.store_name}{open.note ? ` · ${open.note}` : ""}</div>
          <div className="table-wrap">
            <table>
              <thead><tr><th>الصنف</th><th>الكمية</th><th>سعر الشراء</th><th>سعر البيع</th><th>الصلاحية</th><th>الإجمالي</th></tr></thead>
              <tbody>
                {open.lines.map((l, k) => (
                  <tr key={k}>
                    <td style={{ minWidth: 140 }}>{l.name}</td><td><span className="num">{formatQty(l.qty_milli, false)}</span> {l.unit_name}</td><td className="num">{formatMoney(l.unit_cost_minor)}</td>
                    <td>{l.sell_price_minor === null ? "—" : <><span className="num">{formatMoney(l.sell_price_minor)}</span>{l.sell_unit_name && l.sell_unit_name !== l.unit_name ? ` / ${l.sell_unit_name}` : ""}</>}</td>
                    <td className="num">{l.expiry_date ? date(l.expiry_date) : "—"}</td>
                    <td className="num">{formatMoney(l.total_minor)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {open.payments.length > 0 && (
            <div className="stack">
              {open.payments.map((p, i) => <div key={i} className="row"><span>دفعنا مع الفاتورة · {PAY_METHOD[p.method] ?? p.method}</span><span className="spacer" /><span className="num">{formatMoney(p.amount_minor)}</span></div>)}
            </div>
          )}
          <div className="row"><span className="muted">الدفع: {INVOICE_METHOD[open.payment_method] ?? "—"}{paid > 0 && paid < open.total_minor ? ` · الباقي آجل ${formatMoney(open.total_minor - paid)}` : ""}</span><span className="spacer" /><b>الإجمالي</b><b className="num">{formatMoney(open.total_minor)}</b></div>
          <div className="row"><span className="spacer" /><button onClick={onClose}>إغلاق</button></div>
        </>
      )}
    </Modal>
  );
}
