// On the owner's phone: a customer says "I sent you the transfer". Find them, record it, send a receipt.
import { useEffect, useState } from "react";
import { formatMoney, readShopSettings, type CatalogCustomer, type ShopSettings } from "@pos/shared";
import type { Call } from "../admin/Admin";
import { OfficeSettle } from "../admin/OfficeSettle";

export function PhoneSettle({ call, shopName, storeId }: { call: Call; shopName: string; storeId: string | null }) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const [list, setList] = useState<CatalogCustomer[]>([]);
  const [pick, setPick] = useState<CatalogCustomer | null>(null);
  const [settings, setSettings] = useState<ShopSettings | null>(null);
  useEffect(() => {
    if (!open) return;
    const t = setTimeout(() => void call<CatalogCustomer[]>(`/customers${q.trim() ? `?q=${encodeURIComponent(q.trim())}` : ""}`).then(setList).catch(() => setList([])), 250);
    return () => clearTimeout(t);
  }, [open, q, call]);
  useEffect(() => {
    if (open && !settings) void call<{ settings: unknown }>("/settings").then((r) => setSettings(readShopSettings(r.settings))).catch(() => undefined);
  }, [open, settings, call]);

  const owing = list.filter((c) => c.balanceMinor > 0).sort((a, b) => b.balanceMinor - a.balanceMinor).slice(0, 8);
  if (!open) return <button className="card phone-settle-open" onClick={() => setOpen(true)}>💵 سجّل تسديد دين (تحويل، صك، كاش…)</button>;
  return (
    <div className="card stack">
      <div className="panel-head"><b>💵 تسديد دين</b><span className="spacer" /><button className="ghost small" onClick={() => setOpen(false)}>✕</button></div>
      <input placeholder="اسم العميل أو رقمه" value={q} onChange={(e) => setQ(e.target.value)} autoFocus />
      {owing.map((c) => (
        <button key={c.id} className="row phone-settle-row" onClick={() => setPick(c)}>
          <span>{c.name}</span><span className="spacer" /><b className="num">{formatMoney(c.balanceMinor)}</b>
        </button>
      ))}
      {owing.length === 0 && <span className="muted">{q ? "ما فيش عميل عليه دين بهذا الاسم" : "ما فيش ديون على العملاء"}</span>}
      {pick && (
        <OfficeSettle call={call} customer={pick} shop={settings ? { name: shopName, settings } : null} storeId={storeId}
          onDone={(c) => setList((l) => l.map((x) => (x.id === c.id ? c : x)))} onClose={() => setPick(null)} />
      )}
    </div>
  );
}
