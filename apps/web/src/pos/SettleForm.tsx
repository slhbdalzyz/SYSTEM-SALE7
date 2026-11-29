// Taking money on a customer's balance, at the till, in the office or on the phone: cash, card,
// a bank transfer to the bank the customer sent it to, a cheque, Sadad, Edfali, MobiCash or one
// of the shop's own ways, and split across several of them.
import { useState } from "react";
import { METHOD_LABELS, OTHER_METHODS, formatMoney, toMinor, type PayMethod } from "@pos/shared";
import type { TillBank } from "./dialogs";
export { partDetail, partName, partsSummary } from "./settleText";

export type SettleMethod = "cash" | (typeof OTHER_METHODS)[number];
export interface SettlePart { id: string; method: SettleMethod; amountMinor: number; label?: string; bankAccountId?: string; reference?: string }
/** A way on the form: a built-in one, or one the shop added ("c:<id>"). */
type Way = SettleMethod | `c:${string}`;
interface Row { way: Way; amount: string; bank: string; reference: string }

const bankName = (b: TillBank) => (b.name ? `${b.bankName} · ${b.name}` : b.bankName);
export function SettleForm({ balanceMinor, shopMethods = [], hidden = [], banks = [], busy, error, submitLabel = "تسجيل التسديد", onSubmit, onBack }: {
  balanceMinor: number; shopMethods?: PayMethod[]; hidden?: string[]; banks?: TillBank[];
  busy?: boolean; error?: string | null; submitLabel?: string;
  onSubmit: (parts: SettlePart[], note: string, bankNames: Record<string, string>) => void; onBack?: () => void;
}) {
  const own = shopMethods.filter((m) => m.active);
  const ways: Way[] = ["cash", ...OTHER_METHODS.filter((m) => !hidden.includes(m)), ...own.map((m) => `c:${m.id}` as const)];
  const ownOf = (w: Way) => (w.startsWith("c:") ? own.find((m) => `c:${m.id}` === w) : undefined);
  const nameOf = (w: Way) => ownOf(w)?.name ?? (w === "cash" ? "كاش" : METHOD_LABELS[w as SettleMethod]);
  const methodOf = (w: Way): SettleMethod => ownOf(w)?.account ?? (w as SettleMethod);
  /** A transfer or a cheque lands in one of the shop's banks; the customer says which. */
  const toBank = (w: Way) => methodOf(w) === "transfer" || methodOf(w) === "cheque";
  const defaultBank = (w: Way) => ownOf(w)?.bankId ?? banks[0]?.id ?? "";
  const din = (m: number) => String(Math.max(0, m) / 1000);
  const num = (v: string) => toMinor(Number(v.replace(",", ".")) || 0);

  const [rows, setRows] = useState<Row[]>([{ way: "cash", amount: din(balanceMinor), bank: "", reference: "" }]);
  const [note, setNote] = useState("");
  const total = rows.reduce((a, r) => a + num(r.amount), 0);
  const after = balanceMinor - total;
  const valid = total > 0 && rows.every((r) => num(r.amount) > 0);

  function add(w: Way) {
    if (rows.some((r) => r.way === w)) return;
    // The new way takes what is left; when the cash still holds the whole debt, it takes it all.
    const fresh = rows.length === 1 && rows[0].way === "cash" && num(rows[0].amount) === balanceMinor;
    const base = fresh ? [] : rows;
    const left = balanceMinor - base.reduce((a, r) => a + num(r.amount), 0);
    setRows([...base, { way: w, amount: din(left), bank: toBank(w) ? defaultBank(w) : "", reference: "" }]);
  }
  const set = (i: number, p: Partial<Row>) => setRows(rows.map((r, j) => (j === i ? { ...r, ...p } : r)));

  function submit() {
    if (!valid || busy) return;
    const names: Record<string, string> = Object.fromEntries(banks.map((b) => [b.id, bankName(b)]));
    onSubmit(rows.map((r) => {
      const mine = ownOf(r.way);
      const bank = toBank(r.way) ? r.bank || undefined : mine?.bankId ?? undefined;
      return {
        id: crypto.randomUUID(), method: methodOf(r.way), amountMinor: num(r.amount),
        ...(mine ? { label: mine.name } : {}), ...(bank ? { bankAccountId: bank } : {}), ...(r.reference.trim() ? { reference: r.reference.trim() } : {}),
      };
    }), note.trim(), names);
  }

  return (
    <div className="stack settle">
      <div className="row"><span>الدين الحالي</span><span className="spacer" /><b className="num">{formatMoney(balanceMinor)}</b></div>
      <div className="pay-methods" role="group" aria-label="طريقة الدفع">
        {ways.map((w) => <button key={w} type="button" className={rows.some((r) => r.way === w) ? "active" : ""} onClick={() => add(w)}>{nameOf(w)}</button>)}
      </div>
      {rows.map((r, i) => (
        <div className="pay-row" key={r.way}>
          <span>{nameOf(r.way)}</span>
          <input className="num" inputMode="decimal" aria-label={`مبلغ ${nameOf(r.way)}`} value={r.amount} autoFocus={i === rows.length - 1}
            onFocus={(e) => e.target.select()} onChange={(e) => set(i, { amount: e.target.value })} onKeyDown={(e) => e.key === "Enter" && submit()} />
          {rows.length > 1 ? <button type="button" className="ghost" aria-label="شيل" onClick={() => setRows(rows.filter((_, j) => j !== i))}>✕</button> : <span />}
          {toBank(r.way) && (
            <div className="settle-extra">
              {banks.length > 1 && (
                <div className="pay-methods">
                  {banks.map((b) => <button key={b.id} type="button" className={r.bank === b.id ? "active" : ""} onClick={() => set(i, { bank: b.id })}>🏦 {bankName(b)}</button>)}
                </div>
              )}
              {banks.length === 1 && <small className="muted">🏦 يدخل في {bankName(banks[0])}</small>}
              <input placeholder={methodOf(r.way) === "cheque" ? "رقم الصك (اختياري)" : "رقم الحوالة أو المرجع (اختياري)"} value={r.reference} maxLength={60} onChange={(e) => set(i, { reference: e.target.value })} />
            </div>
          )}
        </div>
      ))}
      <input placeholder="ملاحظة (اختياري)" value={note} maxLength={200} onChange={(e) => setNote(e.target.value)} />
      <div className={`pay-change ${after >= 0 ? "ok" : "short"}`}>
        <span>{after > 0 ? "يبقى عليه" : after === 0 ? "يتسكر الدين" : "زيادة تتسجل له"}</span>
        <b className="num">{formatMoney(Math.abs(after))}</b>
      </div>
      {rows.length > 1 && <div className="muted small">المجموع <span className="num">{formatMoney(total)}</span></div>}
      {error && <div className="error">{error}</div>}
      <div className="row">
        <span className="spacer" />
        {onBack && <button type="button" onClick={onBack}>رجوع</button>}
        <button type="button" className="primary" disabled={!valid || busy} onClick={submit}>{busy ? "جاري التسجيل…" : submitLabel}</button>
      </div>
    </div>
  );
}
