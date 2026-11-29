// The owner or a manager takes a payment on a customer's balance away from the till: a transfer
// that showed up in the bank, a cheque handed over in the office. Then a receipt on WhatsApp.
import { useEffect, useState } from "react";
import { formatMoney, type CatalogCustomer, type ShopSettings } from "@pos/shared";
import type { Call } from "./Admin";
import { Modal, type TillBank } from "../pos/dialogs";
import { SettleForm, partsSummary, type SettlePart } from "../pos/SettleForm";
import { sendText } from "../whatsapp";

export function OfficeSettle({ call, customer, shop, storeId, onDone, onClose }: {
  call: Call; customer: CatalogCustomer; shop: { name: string; settings: ShopSettings } | null; storeId?: string | null;
  onDone: (c: CatalogCustomer) => void; onClose: () => void;
}) {
  const [banks, setBanks] = useState<TillBank[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<{ c: CatalogCustomer; parts: SettlePart[] } | null>(null);
  useEffect(() => void call<(TillBank & { active: boolean })[]>("/money/banks").then((b) => setBanks(b.filter((x) => x.active))).catch(() => setBanks([])), [call]);

  async function submit(parts: SettlePart[], note: string) {
    setBusy(true);
    setError(null);
    try {
      const c = await call<CatalogCustomer>(`/customers/${customer.id}/settle`, { body: { parts, ...(note ? { note } : {}), ...(storeId ? { storeId } : {}) } });
      setDone({ c, parts });
      onDone(c);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  if (done) {
    const paid = done.parts.reduce((a, p) => a + p.amountMinor, 0);
    const text = [
      `${shop?.name ?? ""}: وصلنا منك ${formatMoney(paid)} د.ل (${partsSummary(done.parts)}).`,
      done.c.balanceMinor > 0 ? `الباقي عليك: ${formatMoney(done.c.balanceMinor)} د.ل.` : "حسابك مسكّر، شكراً ليك.",
    ].join("\n");
    return (
      <Modal title={`تسديد: ${customer.name}`} onClose={onClose}>
        <div className="notice">✓ تسجّل <b className="num">{formatMoney(paid)}</b> ({partsSummary(done.parts)})</div>
        <div className="row"><span>الباقي عليه</span><span className="spacer" /><b className="num">{formatMoney(done.c.balanceMinor)}</b></div>
        <div className="row">
          <span className="spacer" />
          <button onClick={() => sendText(customer.phone, text)}>📲 إيصال على الواتساب</button>
          <button className="primary" onClick={onClose}>تمام</button>
        </div>
      </Modal>
    );
  }
  return (
    <Modal title={`تسديد: ${customer.name}`} onClose={onClose}>
      {banks === null ? <div className="skel" style={{ height: 120 }} /> : (
        <SettleForm balanceMinor={customer.balanceMinor} shopMethods={shop?.settings.payMethods} hidden={shop?.settings.hiddenMethods} banks={banks}
          busy={busy} error={error} onSubmit={submit} onBack={onClose} />
      )}
      <small className="muted">من هنا ما يدخلش في درج أي كاشير: الكاش يمشي للخزنة، والتحويل والصك للمصرف اللي تختاره.</small>
    </Modal>
  );
}
