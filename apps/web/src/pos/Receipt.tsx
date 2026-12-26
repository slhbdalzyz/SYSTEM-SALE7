import type { SaleInput, ShopSettings } from "@pos/shared";
import type { KitchenLine, OrderType } from "@pos/shared";
import { receiptRows } from "../hardware/receiptImage";
import { qrDataUrl } from "../invoiceLink";
import type { ReturnDone } from "./ReturnDialog";
import type { ShiftReport } from "./shiftReport";

export interface LoanSlip {
  kind: "loan" | "deposit";
  /** The money handed over first, or a payment back / a withdrawal. */
  move: "open" | "back";
  personName: string;
  phone?: string | null;
  amountMinor: number;
  leftMinor: number;
  dueOn?: string | null;
  note?: string | null;
  at: string;
  /** Leave a line for the person to sign. */
  sign: boolean;
}

export interface ReceiptData {
  /** The branch's name (the shop's own name comes from `shop` when known). */
  storeName: string;
  /** The branch's own thank-you line, over the shop's. */
  footer?: string | null;
  deviceName: string;
  cashierName: string;
  /** The shop's name and settings: logo, address, phone, bank account, what to show. */
  shop?: { name: string; settings: ShopSettings } | null;
  /** Printed again later: marked as a copy. */
  copy?: boolean;
  sale?: SaleInput;
  changeMinor?: number;
  customerName?: string | null;
  /** Not printed: where the till offers to send the invoice on WhatsApp. */
  customerPhone?: string | null;
  employeeName?: string | null;
  ret?: ReturnDone;
  /** A payment on a customer's balance: each way it was paid, and what is left. */
  payment?: {
    customerName: string; amountMinor: number; balanceMinor: number; at: string;
    /** Some of it was cash: the drawer opens. */
    cash: boolean;
    parts: { method: string; label?: string; amountMinor: number; bank?: string; reference?: string }[];
    note?: string;
  };
  /**
   * The customer's debt, for a sale to a known customer: the part of this invoice put on his
   * account, what of it is still owed, and all he owes the shop.
   */
  debt?: { creditMinor: number; leftMinor: number; balanceMinor: number };
  /** Loyalty points on this sale, worked out on the till. */
  points?: { earned: number; spent: number; balance: number };
  /** The shift-close (Z) report. */
  shift?: ShiftReport;
  /** A loan or deposit slip, or money back on one: signed by the person when it is big. */
  loan?: LoanSlip;
  /** A slip for the kitchen: what to make, with no prices. */
  kitchen?: { label: string; orderType: OrderType; at: string; lines: KitchenLine[] };
  /** A customer's statement (A4/A5 only): what is owed invoice by invoice, or all the movement. */
  statement?: StatementDoc;
}

export interface StatementLine { name: string; unitName?: string | null; qtyMilli: number; priceMinor: number; totalMinor: number }
export interface StatementRow {
  at: string;
  /** «فاتورة», «مرتجع», «تسديد», «رصيد سابق»… */
  label: string;
  ref?: string | null;
  note?: string | null;
  /** + owed by the customer, − paid by him. */
  amountMinor: number;
  /** "all": the running balance; "due": what is still owed on this invoice. */
  balanceMinor: number;
  totalMinor?: number;
  lines?: StatementLine[];
}
export interface StatementDoc {
  /** Whose statement: a customer's (he owes us) or a supplier's (we owe him). */
  party?: "customer" | "supplier";
  customerName: string;
  customerPhone?: string | null;
  mode: "due" | "all";
  from?: string | null;
  to?: string | null;
  /** "all" from a date: the balance carried in. */
  carriedMinor?: number;
  rows: StatementRow[];
  balanceMinor: number;
}

/**
 * The receipt as the browser prints it. Drawn from the same rows as the thermal printer's
 * picture, so both papers always say the same thing.
 */
export function Receipt({ data, preview }: { data: ReceiptData | null; preview?: boolean }) {
  // The preview is a picture of the paper on screen; only the plain one goes to the printer.
  const cls = preview ? "receipt-paper" : "receipt";
  if (!data) return <div className={cls} />;
  return (
    <div className={cls}>
      {receiptRows(data).map((r, i) => {
        if (r.kind === "image") return <div key={i} style={{ textAlign: "center" }}><img src={r.src} alt="" style={{ maxWidth: "50%", maxHeight: 60 }} /></div>;
        if (r.kind === "rule") return <hr key={i} />;
        if (r.kind === "qr") return <div key={i} style={{ textAlign: "center" }}><img src={qrDataUrl(r.text)} alt="" style={{ width: "38%", maxWidth: 130 }} /></div>;
        if (r.kind === "cols") {
          return (
            <div key={i} className={`r-cols${r.head ? " head" : ""}`}>
              <span>{r.cells[0]}{r.sub?.map((x, k) => <small key={k}>{x}</small>)}</span>
              {r.cells.slice(1).map((c, k) => <span key={k} className="num">{c}</span>)}
            </div>
          );
        }
        if (r.kind === "space") return <div key={i} style={{ height: r.h / 3 }} />;
        if (r.kind === "center") return <div key={i} style={{ textAlign: "center", fontWeight: r.bold ? 700 : 400, fontSize: r.size ? `${Math.round(r.size / 2)}px` : undefined }}>{r.text}</div>;
        if (r.kind === "pair") {
          return (
            <div key={i} style={{ display: "flex", justifyContent: "space-between", gap: 8, fontWeight: r.bold ? 700 : 400, fontSize: r.size ? `${Math.round(r.size / 2)}px` : undefined }}>
              <span>{r.right}</span><span className="num">{r.left}</span>
            </div>
          );
        }
        return (
          <div key={i} style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
            <div><div>{r.name}</div><div className="num">{r.detail}</div></div>
            <span className="num" style={{ alignSelf: "end" }}>{r.amount}</span>
          </div>
        );
      })}
    </div>
  );
}
