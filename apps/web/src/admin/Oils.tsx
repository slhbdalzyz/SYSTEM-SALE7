import { useEffect, useState } from "react";
import { formatMoney, litres, looseCheaper, oilReminder, oilSettingsSchema, toMinor, type OilSettings, type TechRate } from "@pos/shared";
import { sendText } from "../whatsapp";
import type { Call } from "./Admin";
import { monthName } from "./MyPay";

/**
 * «🛢 الزيوت»: each oil with its sealed packs and its loose price, the containers open now,
 * counting the sealed packs on the shelf, the oils report, and the oil-change settings.
 */

interface OilUnit { id: string; name: string; factorMilli: number; priceMinor: number; isBase: boolean; isPack: boolean; loosePriceMinor: number | null; barcode: string | null; sealed: number | null }
interface OpenC { id: string; productId: string; productName: string; packName: string; storeName: string; sizeMilli: number; leftMilli: number; costMinor: number; openedAt: string; openedBy: string | null }
interface Oil { id: string; name: string; categoryId: string | null; costMinor: number; looseMode: "fixed" | "pack"; minStockMilli: number; location: string | null; active: boolean; stockMilli: number; units: OilUnit[]; open: OpenC[] }
interface Dept { id: string; name: string; icon: string | null }
interface PackDraft { id?: string; name: string; size: string; price: string; barcode: string; loose: string }

const money = (s: string) => toMinor(Number(String(s).replace(",", ".")) || 0);
const major = (m: number | null | undefined) => (m ? String(m / 1000) : "");
const dmy = (iso: string | null | undefined) => (iso ? iso.slice(0, 10).split("-").reverse().join("/") : "—");
const today = () => new Date().toLocaleDateString("en-CA");
const errText = (e: unknown) => (e as Error).message ?? String(e);

export function Oils({ call, storeId, shopName }: { call: Call; storeId: string; shopName: string }) {
  const [tab, setTab] = useState<"oils" | "open" | "count" | "report" | "settings">("oils");
  const [oils, setOils] = useState<Oil[]>([]);
  const [msg, setMsg] = useState<{ text: string; bad?: boolean } | null>(null);
  const load = async () => setOils(await call<Oil[]>(`/oils/products?storeId=${storeId}`));
  useEffect(() => void load().catch((e) => setMsg({ text: errText(e), bad: true })), [storeId]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <div className="stack">
      <div className="seg" role="tablist">
        <button className={tab === "oils" ? "active" : ""} onClick={() => setTab("oils")}>🛢 الزيوت والعبوات</button>
        <button className={tab === "open" ? "active" : ""} onClick={() => setTab("open")}>🫙 المفتوحة الآن</button>
        <button className={tab === "count" ? "active" : ""} onClick={() => setTab("count")}>📋 جرد العبوات</button>
        <button className={tab === "report" ? "active" : ""} onClick={() => setTab("report")}>📊 تقرير الزيوت</button>
        <button className={tab === "settings" ? "active" : ""} onClick={() => setTab("settings")}>⚙️ تغيير الزيت</button>
      </div>
      {msg && <div className={msg.bad ? "error" : "ok-notice"}>{msg.text}</div>}
      {tab === "oils" && <OilList call={call} oils={oils} reload={load} />}
      {tab === "open" && <OpenList call={call} storeId={storeId} oils={oils} reload={load} />}
      {tab === "count" && <PackCount call={call} storeId={storeId} oils={oils} reload={load} />}
      {tab === "report" && <OilReport call={call} storeId={storeId} shopName={shopName} />}
      {tab === "settings" && <OilSettingsCard call={call} />}
    </div>
  );
}

function OilList({ call, oils, reload }: { call: Call; oils: Oil[]; reload: () => Promise<void> }) {
  const [edit, setEdit] = useState<Oil | "new" | null>(null);
  return (
    <>
      <div className="hint">كل زيت صنف واحد: يتباع بالعبوة المقفولة (1، 4، 5 لتر، كل وحدة بباركودها وسعرها) أو فرط باللتر من عبوة مفتوحة. المخزون باللتر، والكاشير يختار من أي عبوة مفتوحة يصب.</div>
      <div className="row"><span className="spacer" /><button className="primary" onClick={() => setEdit("new")}>➕ زيت جديد</button></div>
      {edit && <OilForm call={call} oil={edit === "new" ? null : edit} onClose={() => setEdit(null)} onSaved={async () => { setEdit(null); await reload(); }} />}
      <div className="card">
        <table className="table">
          <thead><tr><th>الزيت</th><th>الفرط</th><th>العبوات المقفولة</th><th>مفتوح</th><th>المخزون</th><th /></tr></thead>
          <tbody>
            {oils.map((o) => {
              const base = o.units.find((u) => u.isBase);
              const packs = o.units.filter((u) => u.isPack);
              const cheap = packs.filter((p) => looseCheaper(o.looseMode === "pack" && p.loosePriceMinor ? p.loosePriceMinor : base?.priceMinor ?? 0, { sizeMilli: p.factorMilli, priceMinor: p.priceMinor }));
              return (
                <tr key={o.id} className={o.active ? "" : "muted"}>
                  <td><b>{o.name}</b>{cheap.length > 0 && <div className="bad small">⚠️ الفرط أرخص من {cheap.map((p) => p.name).join("، ")}</div>}</td>
                  <td>{o.looseMode === "pack" ? <span className="muted">حسب العبوة</span> : <span className="num">{formatMoney(base?.priceMinor ?? 0)}</span>} <small className="muted">للتر</small></td>
                  <td>{packs.map((p) => <div key={p.id}>{p.name}: <b className="num">{p.sealed ?? 0}</b> <small className="muted num">{formatMoney(p.priceMinor)}</small></div>)}</td>
                  <td>{o.open.length ? o.open.map((c) => <div key={c.id} className="small">{c.packName} · {litres(c.leftMilli)}</div>) : <span className="muted">—</span>}</td>
                  <td className="num">{litres(o.stockMilli)}</td>
                  <td><button className="small" onClick={() => setEdit(o)}>تعديل</button></td>
                </tr>
              );
            })}
            {!oils.length && <tr><td colSpan={6} className="muted">ما فيش زيوت لسه. ضيف أول زيت وعبواته.</td></tr>}
          </tbody>
        </table>
      </div>
    </>
  );
}

function OilForm({ call, oil, onClose, onSaved }: { call: Call; oil: Oil | null; onClose: () => void; onSaved: () => Promise<void> }) {
  const base = oil?.units.find((u) => u.isBase);
  const [name, setName] = useState(oil?.name ?? "");
  const [dept, setDept] = useState(oil?.categoryId ?? "");
  const [depts, setDepts] = useState<Dept[]>([]);
  const [mode, setMode] = useState<"fixed" | "pack">(oil?.looseMode ?? "fixed");
  const [loose, setLoose] = useState(major(base?.priceMinor));
  const [cost, setCost] = useState(major(oil?.costMinor));
  const [packs, setPacks] = useState<PackDraft[]>(oil ? oil.units.filter((u) => u.isPack).map((u) => ({ id: u.id, name: u.name, size: String(u.factorMilli / 1000), price: major(u.priceMinor), barcode: u.barcode ?? "", loose: major(u.loosePriceMinor) }))
    : [{ name: "علبة 1 لتر", size: "1", price: "", barcode: "", loose: "" }, { name: "جالون 4 لتر", size: "4", price: "", barcode: "", loose: "" }]);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => void call<Dept[]>("/categories").then(setDepts), []); // eslint-disable-line react-hooks/exhaustive-deps
  const setP = (i: number, p: Partial<PackDraft>) => setPacks(packs.map((x, j) => (j === i ? { ...x, ...p } : x)));
  const warn = packs.filter((p) => looseCheaper(mode === "pack" && money(p.loose) ? money(p.loose) : money(loose), { sizeMilli: toMinor(Number(p.size) || 0), priceMinor: money(p.price) }));

  async function save() {
    if (!name.trim()) return setErr("اكتب اسم الزيت");
    if (!money(loose) && mode === "fixed") return setErr("اكتب سعر لتر الفرط");
    setBusy(true); setErr("");
    try {
      await call("/oils/products", {
        method: "POST",
        body: {
          ...(oil ? { id: oil.id } : {}), name: name.trim(), categoryId: dept || null, looseMode: mode, loosePriceMinor: money(loose), costMinor: money(cost),
          packs: packs.filter((p) => p.name.trim() && Number(p.size) > 0).map((p) => ({ ...(p.id ? { id: p.id } : {}), name: p.name.trim(), sizeMilli: toMinor(Number(p.size)), priceMinor: money(p.price), barcode: p.barcode.trim(), loosePriceMinor: mode === "pack" && money(p.loose) ? money(p.loose) : null })),
        },
      });
      await onSaved();
    } catch (e) { setErr(errText(e)); }
    setBusy(false);
  }

  return (
    <div className="card stack">
      <div className="panel-head"><b>{oil ? `تعديل ${oil.name}` : "زيت جديد"}</b></div>
      <div className="grid-2">
        <label>اسم الزيت<input value={name} onChange={(e) => setName(e.target.value)} placeholder="رافينول 10W-40" autoFocus /></label>
        <label>القسم<select value={dept} onChange={(e) => setDept(e.target.value)}><option value="">—</option>{depts.map((d) => <option key={d.id} value={d.id}>{d.icon} {d.name}</option>)}</select></label>
        <label>تكلفة اللتر (تتحدث من فواتير الشراء)<input className="num" inputMode="decimal" value={cost} onChange={(e) => setCost(e.target.value)} /></label>
        <label>سعر لتر الفرط<input className="num" inputMode="decimal" value={loose} onChange={(e) => setLoose(e.target.value)} /></label>
      </div>
      <div className="seg" role="group" aria-label="سعر الفرط">
        <button className={mode === "fixed" ? "active" : ""} onClick={() => setMode("fixed")}>سعر فرط ثابت للتر</button>
        <button className={mode === "pack" ? "active" : ""} onClick={() => setMode("pack")}>سعر الفرط حسب العبوة اللي يصب منها</button>
      </div>
      <div className="sub-head">العبوات المقفولة</div>
      <table className="table">
        <thead><tr><th>العبوة</th><th>الحجم (لتر)</th><th>سعر العبوة</th><th>الباركود</th>{mode === "pack" && <th>لتر الفرط منها</th>}<th /></tr></thead>
        <tbody>
          {packs.map((p, i) => (
            <tr key={i}>
              <td><input value={p.name} onChange={(e) => setP(i, { name: e.target.value })} /></td>
              <td><input className="num" inputMode="decimal" style={{ width: 70 }} value={p.size} onChange={(e) => setP(i, { size: e.target.value })} /></td>
              <td><input className="num" inputMode="decimal" style={{ width: 90 }} value={p.price} onChange={(e) => setP(i, { price: e.target.value })} /></td>
              <td><input className="num" value={p.barcode} onChange={(e) => setP(i, { barcode: e.target.value })} /></td>
              {mode === "pack" && <td><input className="num" inputMode="decimal" style={{ width: 90 }} value={p.loose} placeholder={loose} onChange={(e) => setP(i, { loose: e.target.value })} /></td>}
              <td><button className="ghost danger small" onClick={() => setPacks(packs.filter((_, j) => j !== i))}>✕</button></td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="row"><button className="ghost" onClick={() => setPacks([...packs, { name: "جالون 5 لتر", size: "5", price: "", barcode: "", loose: "" }])}>➕ عبوة</button></div>
      {warn.length > 0 && <div className="notice">⚠️ سعر الفرط أرخص من العبوة المقفولة في: {warn.map((p) => p.name).join("، ")}. الزبون يكسب لو اشترى فرط.</div>}
      {err && <div className="error">{err}</div>}
      <div className="row"><span className="spacer" /><button onClick={onClose}>إلغاء</button><button className="primary" disabled={busy} onClick={() => void save()}>حفظ</button></div>
    </div>
  );
}

function OpenList({ call, storeId, oils, reload }: { call: Call; storeId: string; oils: Oil[]; reload: () => Promise<void> }) {
  const [d, setD] = useState<{ open: OpenC[]; closed: { id: string; product_name: string; pack_name: string; size_milli: number; loss_milli: number; cost_minor: number; opened_at: string; closed_at: string; closed_by: string | null; sold_milli: number }[] } | null>(null);
  const [err, setErr] = useState("");
  const load = async () => setD(await call(`/oils/containers?storeId=${storeId}`));
  useEffect(() => void load(), [storeId]); // eslint-disable-line react-hooks/exhaustive-deps
  async function finish(c: OpenC) {
    if (!confirm(`«${c.productName}» ${c.packName} خلصت؟${c.leftMilli > 0 ? `\nاللي باقي (${litres(c.leftMilli)}) يتسجل فاقد.` : ""}`)) return;
    try { await call(`/oils/containers/${c.id}/finish`, { method: "POST", body: {} }); await load(); await reload(); } catch (e) { setErr(errText(e)); }
  }
  async function open(productId: string, unitId: string) {
    try { await call("/oils/containers", { method: "POST", body: { storeId, productId, unitId } }); await load(); await reload(); } catch (e) { setErr(errText(e)); }
  }
  if (!d) return <div className="muted">جاري التحميل…</div>;
  return (
    <>
      {err && <div className="error">{err}</div>}
      <div className="card">
        <div className="panel-head"><b>المفتوحة الآن</b></div>
        <table className="table">
          <thead><tr><th>الزيت</th><th>العبوة</th><th>الباقي</th><th>مفتوحة من</th><th>فتحها</th><th /></tr></thead>
          <tbody>
            {d.open.map((c) => (
              <tr key={c.id}>
                <td>{c.productName}</td><td>{c.packName}</td>
                <td><span className="meter inline" aria-hidden><i style={{ width: `${Math.round((c.leftMilli / Math.max(c.sizeMilli, 1)) * 100)}%` }} /></span> <b className="num">{litres(c.leftMilli)}</b> <small className="muted">من {litres(c.sizeMilli)}</small></td>
                <td>{dmy(c.openedAt)}</td><td>{c.openedBy ?? "—"}</td>
                <td><button className="small danger" onClick={() => void finish(c)}>خلصت</button></td>
              </tr>
            ))}
            {!d.open.length && <tr><td colSpan={6} className="muted">ما فيش عبوة مفتوحة.</td></tr>}
          </tbody>
        </table>
        <div className="row wrap">
          <span className="muted">افتح عبوة:</span>
          {oils.flatMap((o) => o.units.filter((u) => u.isPack).map((u) => <button key={u.id} className="small" onClick={() => void open(o.id, u.id)}>{o.name} · {u.name} <span className="muted num">({u.sealed ?? 0})</span></button>))}
        </div>
      </div>
      <div className="card">
        <div className="panel-head"><b>آخر العبوات اللي خلصت</b></div>
        <table className="table">
          <thead><tr><th>الزيت</th><th>العبوة</th><th>انباع منها</th><th>الفاقد</th><th>قيمة الفاقد</th><th>فُتحت</th><th>خلصت</th></tr></thead>
          <tbody>
            {d.closed.map((c) => (
              <tr key={c.id}>
                <td>{c.product_name}</td><td>{c.pack_name}</td><td className="num">{litres(c.sold_milli)}</td>
                <td className={c.loss_milli ? "bad num" : "num"}>{c.loss_milli ? litres(c.loss_milli) : "—"}</td>
                <td className="num">{c.loss_milli ? formatMoney(Math.round((c.loss_milli * c.cost_minor) / 1000)) : "—"}</td>
                <td>{dmy(c.opened_at)}</td><td>{dmy(c.closed_at)}{c.closed_by ? ` · ${c.closed_by}` : ""}</td>
              </tr>
            ))}
            {!d.closed.length && <tr><td colSpan={7} className="muted">—</td></tr>}
          </tbody>
        </table>
      </div>
    </>
  );
}

function PackCount({ call, storeId, oils, reload }: { call: Call; storeId: string; oils: Oil[]; reload: () => Promise<void> }) {
  const [counts, setCounts] = useState<Record<string, string>>({});
  const [msg, setMsg] = useState<{ text: string; bad?: boolean } | null>(null);
  const rows = oils.flatMap((o) => o.units.filter((u) => u.isPack).map((u) => ({ o, u })));
  async function save() {
    const list = Object.entries(counts).filter(([, v]) => v.trim() !== "").map(([unitId, v]) => ({ unitId, counted: Math.max(0, Math.round(Number(v) || 0)) }));
    if (!list.length) return setMsg({ text: "اكتب العدد اللي في الرف", bad: true });
    try {
      const r = await call<{ changed: number }>("/oils/pack-count", { method: "POST", body: { storeId, counts: list } });
      setMsg({ text: r.changed ? `تم: ${r.changed} عبوات تعدلت` : "كل شي مطابق 👍" });
      setCounts({});
      await reload();
    } catch (e) { setMsg({ text: errText(e), bad: true }); }
  }
  return (
    <div className="card stack">
      <div className="hint">عد العبوات المقفولة اللي في الرف واكتبها. الفرق عن الدفاتر يتسجل، والكاشير يشوف العدد الصحيح.</div>
      <table className="table">
        <thead><tr><th>الزيت</th><th>العبوة</th><th>في الدفاتر</th><th>في الرف</th><th>الفرق</th></tr></thead>
        <tbody>
          {rows.map(({ o, u }) => {
            const v = counts[u.id];
            const diff = v !== undefined && v.trim() !== "" ? Math.round(Number(v) || 0) - (u.sealed ?? 0) : null;
            return (
              <tr key={u.id}>
                <td>{o.name}</td><td>{u.name}</td><td className="num">{u.sealed ?? 0}</td>
                <td><input className="num" inputMode="numeric" style={{ width: 90 }} value={v ?? ""} onChange={(e) => setCounts({ ...counts, [u.id]: e.target.value })} /></td>
                <td className={`num ${diff ? (diff < 0 ? "bad" : "ok") : ""}`}>{diff === null ? "" : diff > 0 ? `+${diff}` : diff}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {msg && <div className={msg.bad ? "error" : "ok-notice"}>{msg.text}</div>}
      <div className="row"><span className="spacer" /><button className="primary" onClick={() => void save()}>حفظ الجرد</button></div>
    </div>
  );
}

interface Report {
  loose: { qty_milli: number; total_minor: number; profit_minor: number; bills: number };
  packs: { id: string; product_name: string; pack_name: string; factor_milli: number; qty_milli: number; total_minor: number; profit_minor: number }[];
  loss: { rows: { product_name: string; pack_name: string; loss_milli: number; value_minor: number; closed_at: string }[]; milli: number; valueMinor: number };
  byProduct: { id: string; name: string; loose_milli: number; loose_minor: number; loose_profit_minor: number; sealed_milli: number; sealed_minor: number; sealed_profit_minor: number }[];
  open: (OpenC & { valueMinor: number })[];
  sealed: { unitId: string; name: string; productName: string; sizeMilli: number; sealed: number }[];
}

function OilReport({ call, storeId }: { call: Call; storeId: string; shopName: string }) {
  const first = today().slice(0, 8) + "01";
  const [from, setFrom] = useState(first);
  const [to, setTo] = useState(today());
  const [r, setR] = useState<Report | null>(null);
  const [tech, setTech] = useState<{ sharesMinor: number; servicesMinor: number; servicesProfitMinor: number; afterSharesMinor: number } | null>(null);
  useEffect(() => {
    void call<Report>(`/oils/report?storeId=${storeId}&from=${from}&to=${to}`).then(setR);
    void call<NonNullable<typeof tech>>(`/technicians/summary?storeId=${storeId}&from=${from}&to=${to}`).then(setTech).catch(() => setTech(null));
  }, [storeId, from, to]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!r) return <div className="muted">جاري التحميل…</div>;
  const sealedMinor = r.packs.reduce((a, p) => a + p.total_minor, 0);
  const sealedProfit = r.packs.reduce((a, p) => a + p.profit_minor, 0);
  const sealedLitres = r.packs.reduce((a, p) => a + (p.qty_milli * p.factor_milli) / 1000, 0);
  const all = r.loose.qty_milli + sealedLitres;
  return (
    <div className="stack">
      <div className="row wrap">
        <label>من<input type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></label>
        <label>إلى<input type="date" value={to} onChange={(e) => setTo(e.target.value)} /></label>
      </div>
      <div className="kpis">
        <div className="kpi"><span className="muted">فرط</span><b className="num">{litres(r.loose.qty_milli)}</b><small className="muted">{formatMoney(r.loose.total_minor)} · ربح {formatMoney(r.loose.profit_minor)}</small></div>
        <div className="kpi"><span className="muted">عبوات مقفولة</span><b className="num">{litres(sealedLitres)}</b><small className="muted">{formatMoney(sealedMinor)} · ربح {formatMoney(sealedProfit)}</small></div>
        <div className="kpi"><span className="muted">نسبة الفرط</span><b className="num">{all ? Math.round((r.loose.qty_milli / all) * 100) : 0}%</b><small className="muted">من اللترات المباعة</small></div>
        <div className="kpi"><span className="muted">الفاقد</span><b className="num bad">{litres(r.loss.milli)}</b><small className="muted">قيمته {formatMoney(r.loss.valueMinor)}</small></div>
        {tech && tech.servicesMinor > 0 && <div className="kpi"><span className="muted">👨‍🔧 حصص الفنيين</span><b className="num">{formatMoney(tech.sharesMinor)}</b><small className="muted">ربح الخدمات بعدها {formatMoney(tech.afterSharesMinor)}</small></div>}
      </div>
      <div className="card">
        <div className="panel-head"><b>كل زيت: فرط ومقفول</b></div>
        <table className="table">
          <thead><tr><th>الزيت</th><th>فرط</th><th>مبيعات الفرط</th><th>ربح الفرط</th><th>مقفول</th><th>مبيعات المقفول</th><th>ربح المقفول</th></tr></thead>
          <tbody>
            {r.byProduct.map((p) => (
              <tr key={p.id}><td>{p.name}</td><td className="num">{litres(p.loose_milli)}</td><td className="num">{formatMoney(p.loose_minor)}</td><td className="num">{formatMoney(p.loose_profit_minor)}</td>
                <td className="num">{litres(p.sealed_milli)}</td><td className="num">{formatMoney(p.sealed_minor)}</td><td className="num">{formatMoney(p.sealed_profit_minor)}</td></tr>
            ))}
            {!r.byProduct.length && <tr><td colSpan={7} className="muted">ما فيش مبيعات زيوت في الفترة هذي.</td></tr>}
          </tbody>
        </table>
      </div>
      <div className="grid-2">
        <div className="card">
          <div className="panel-head"><b>المقفول في الرف الآن</b></div>
          <table className="table"><tbody>{r.sealed.map((s) => <tr key={s.unitId}><td>{s.productName}</td><td>{s.name}</td><td className={`num ${s.sealed <= 0 ? "bad" : ""}`}>{s.sealed}</td></tr>)}</tbody></table>
        </div>
        <div className="card">
          <div className="panel-head"><b>المفتوح الآن</b></div>
          <table className="table"><tbody>{r.open.map((c) => <tr key={c.id}><td>{c.productName}</td><td>{c.packName}</td><td className="num">{litres(c.leftMilli)}</td><td className="num muted">{formatMoney(c.valueMinor)}</td></tr>)}</tbody></table>
          {!r.open.length && <div className="muted">—</div>}
        </div>
      </div>
      {r.loss.rows.length > 0 && (
        <div className="card">
          <div className="panel-head"><b>الفاقد</b></div>
          <table className="table"><tbody>{r.loss.rows.map((x, i) => <tr key={i}><td>{dmy(x.closed_at)}</td><td>{x.product_name}</td><td>{x.pack_name}</td><td className="num bad">{litres(x.loss_milli)}</td><td className="num">{formatMoney(x.value_minor)}</td></tr>)}</tbody></table>
        </div>
      )}
    </div>
  );
}

function OilSettingsCard({ call }: { call: Call }) {
  const [s, setS] = useState<OilSettings | null>(null);
  const [services, setServices] = useState<{ id: string; name: string }[]>([]);
  const [msg, setMsg] = useState<{ text: string; bad?: boolean } | null>(null);
  useEffect(() => {
    void call<{ settings: { oils?: OilSettings } }>("/settings").then((r) => setS(oilSettingsSchema.parse(r.settings.oils ?? {})));
    void call<{ services: { id: string; name: string }[] }>("/technicians/rates").then((r) => setServices(r.services)).catch(() => undefined);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  if (!s) return <div className="muted">جاري التحميل…</div>;
  const set = (p: Partial<OilSettings>) => setS({ ...s, ...p });
  async function save() {
    try { await call("/settings/oils", { method: "PATCH", body: s }); setMsg({ text: "تم الحفظ" }); } catch (e) { setMsg({ text: errText(e), bad: true }); }
  }
  return (
    <div className="card stack">
      <div className="grid-2">
        <label>تغيير الزيت كل (كم)<input className="num" inputMode="numeric" value={s.intervalKm} onChange={(e) => set({ intervalKm: Number(e.target.value) || 0 })} /></label>
        <label>أو كل (شهور)<input className="num" inputMode="numeric" value={s.intervalMonths} onChange={(e) => set({ intervalMonths: Number(e.target.value) || 0 })} /></label>
        <label>أجرة «🛢 تغيير زيت»
          <select value={s.serviceProductId ?? ""} onChange={(e) => set({ serviceProductId: e.target.value || null })}>
            <option value="">الخدمة اللي اسمها «تغيير…»</option>
            {services.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
          </select>
        </label>
        <label>ذكّر قبل الموعد بـ (أيام)<input className="num" inputMode="numeric" value={s.remindDays} onChange={(e) => set({ remindDays: Number(e.target.value) || 0 })} /></label>
        <label>تصب أول من
          <select value={s.pourOrder} onChange={(e) => set({ pourOrder: e.target.value as OilSettings["pourOrder"] })}>
            <option value="least">العبوة اللي باقي فيها أقل</option>
            <option value="oldest">العبوة المفتوحة من زمان</option>
          </select>
        </label>
        <label className="check"><input type="checkbox" checked={s.looseLabel} onChange={(e) => set({ looseLabel: e.target.checked })} /> 🏷 ملصق لكل قارورة فرط (الاسم، الكمية، السعر، التاريخ)</label>
      </div>
      <label>رسالة التذكير بالواتساب
        <textarea rows={5} value={s.reminder} onChange={(e) => set({ reminder: e.target.value })} />
        <small className="muted">{"{name}"} صاحب السيارة · {"{car}"} السيارة · {"{plate}"} اللوحة · {"{due}"} الموعد · {"{last}"} آخر تغيير · {"{shop}"} المحل</small>
      </label>
      <div className="muted small">مثال: {oilReminder(s.reminder, { name: "علي", car: "هيونداي أكسنت", plate: "5-123456", due: "يوم 01/03/2027 أو عند 125,000 كم", last: "01/12/2026 عند 120,000 كم", shop: "المحل" })}</div>
      {msg && <div className={msg.bad ? "error" : "ok-notice"}>{msg.text}</div>}
      <div className="row"><span className="spacer" /><button className="primary" onClick={() => void save()}>حفظ</button></div>
    </div>
  );
}

// ---- Cars ----

interface Car {
  id: string; plate: string; name: string | null; ownerName: string | null; phone: string | null; oilProductId: string | null; oilName?: string | null; oilQtyMilli: number | null;
  filterName?: string | null; filterProductId: string | null; intervalKm: number | null; intervalMonths: number | null; lastKm: number | null; lastAt: string | null; nextKm: number | null; nextAt: string | null;
  visits?: number; remindedAt?: string | null; note?: string | null;
}

/** «🚗 السيارات»: every car by its plate, the ones due for a change, and the WhatsApp reminder. */
export function Cars({ call }: { call: Call }) {
  const [due, setDue] = useState<"all" | "soon" | "late">("soon");
  const [q, setQ] = useState("");
  const [d, setD] = useState<{ today: string; remindDays: number; cars: Car[] } | null>(null);
  const [open, setOpen] = useState<(Car & { visits: { id: string; km: number | null; changed: boolean; items: string; total_minor: number; at: string; number: string | null }[] }) | null>(null);
  const [err, setErr] = useState("");
  const load = async () => setD(await call(`/cars?due=${due}${q.trim() ? `&q=${encodeURIComponent(q.trim())}` : ""}`));
  useEffect(() => { const t = setTimeout(() => void load().catch((e) => setErr(errText(e))), 250); return () => clearTimeout(t); }, [due, q]); // eslint-disable-line react-hooks/exhaustive-deps

  async function remind(c: Car) {
    try {
      const r = await call<{ phone: string | null; text: string }>(`/cars/${c.id}/reminder`);
      if (!r.phone) return setErr(`ما فيش رقم هاتف لصاحب ${c.plate}`);
      sendText(r.phone, r.text);
      await call(`/cars/${c.id}/reminded`, { method: "POST", body: {} });
      await load();
    } catch (e) { setErr(errText(e)); }
  }
  return (
    <div className="stack">
      <div className="row wrap">
        <div className="seg" role="tablist">
          <button className={due === "soon" ? "active" : ""} onClick={() => setDue("soon")}>⏰ قرّب موعدها</button>
          <button className={due === "late" ? "active" : ""} onClick={() => setDue("late")}>🔴 فات موعدها</button>
          <button className={due === "all" ? "active" : ""} onClick={() => setDue("all")}>كل السيارات</button>
        </div>
        <input style={{ flex: 1, minWidth: 180 }} value={q} onChange={(e) => setQ(e.target.value)} placeholder="ابحث باللوحة أو الاسم أو الهاتف" />
      </div>
      {err && <div className="error">{err}</div>}
      {open && (
        <div className="card stack">
          <div className="panel-head"><b className="num">{open.plate}</b><span>{open.name}</span><span className="spacer" /><button className="small" onClick={() => setOpen(null)}>إغلاق</button></div>
          <div className="muted">{open.ownerName} · {open.phone} · 🛢 {open.oilName ?? "—"} {open.oilQtyMilli ? litres(open.oilQtyMilli) : ""} · الفلتر: {open.filterName ?? "—"}</div>
          <table className="table">
            <thead><tr><th>اليوم</th><th>الفاتورة</th><th>العداد</th><th>اللي انعمل</th><th>المبلغ</th></tr></thead>
            <tbody>{open.visits.map((v) => <tr key={v.id}><td>{dmy(v.at)}</td><td className="num">{v.number ?? "—"}</td><td className="num">{v.km ? v.km.toLocaleString("en") : "—"}</td><td>{v.changed ? "🛢 " : ""}{v.items}</td><td className="num">{formatMoney(v.total_minor)}</td></tr>)}</tbody>
          </table>
        </div>
      )}
      <div className="card">
        <table className="table">
          <thead><tr><th>اللوحة</th><th>السيارة</th><th>صاحبها</th><th>الزيت</th><th>آخر تغيير</th><th>الجاي</th><th /></tr></thead>
          <tbody>
            {d?.cars.map((c) => {
              const late = c.nextAt && d && c.nextAt < d.today;
              return (
                <tr key={c.id}>
                  <td><button className="link num" onClick={async () => setOpen(await call(`/cars/${c.id}`))}>{c.plate}</button></td>
                  <td>{c.name ?? "—"}</td>
                  <td>{c.ownerName ?? "—"}{c.phone && <div className="muted small num">{c.phone}</div>}</td>
                  <td>{c.oilName ?? "—"}{c.oilQtyMilli ? <small className="muted"> · {litres(c.oilQtyMilli)}</small> : null}</td>
                  <td>{dmy(c.lastAt)}{c.lastKm ? <div className="muted small num">{c.lastKm.toLocaleString("en")} كم</div> : null}</td>
                  <td className={late ? "bad" : ""}>{dmy(c.nextAt)}{c.nextKm ? <div className="muted small num">{c.nextKm.toLocaleString("en")} كم</div> : null}</td>
                  <td>{c.phone && <button className="small" onClick={() => void remind(c)}>📲 ذكّره{c.remindedAt ? " ✓" : ""}</button>}</td>
                </tr>
              );
            })}
            {d && !d.cars.length && <tr><td colSpan={7} className="muted">{due === "all" ? "ما فيش سيارات لسه. الكاشير يضيفها من «🚗 السيارة»." : "ما فيش سيارات هنا 👍"}</td></tr>}
          </tbody>
        </table>
      </div>
    </div>
  );
}

// ---- Technicians ----

interface Tech { id: string; name: string; phone: string | null; jobTitle: string | null; active: boolean; hasPin: boolean; salaryMinor: number; rate: TechRate | null; shareMinor: number; baseMinor: number; bills: number; cars: number; qtyMilli: number; paidMinor: number; advanceMinor: number }
interface Statement { technician: { id: string; name: string; phone: string | null }; month: string; rows: { id: string; created_at: string; name: string; qty_milli: number; base_minor: number; part_bp: number; amount_minor: number; number: string; plate: string | null; car: string | null }[]; shareMinor: number; baseMinor: number; paidMinor: number; advanceMinor: number }
interface Sheet { remainingMinor: number; netMinor: number }

const rateText = (r: TechRate | null) => (!r ? "—" : r.kind === "percent" ? `${r.value / 100}%` : `${formatMoney(r.value)} للخدمة`);
const toRate = (kind: "percent" | "fixed", v: string): TechRate | null => (Number(v) > 0 ? { kind, value: kind === "percent" ? Math.round(Number(v) * 100) : money(v) } : null);

/** «👨‍🔧 الفنيين»: who did what this month, their share, the statement, and paying it out with the salary. */
export function Technicians({ call, storeId, shopName }: { call: Call; storeId: string; shopName: string }) {
  const [month, setMonth] = useState(today().slice(0, 7));
  const [d, setD] = useState<{ month: string; technicians: Tech[] } | null>(null);
  const [rates, setRates] = useState<{ services: { id: string; name: string; priceMinor: number; rate: TechRate | null }[]; overrides: { userId: string; productId: string; rate: TechRate }[] } | null>(null);
  const [st, setSt] = useState<Statement | null>(null);
  const [form, setForm] = useState<{ id?: string; name: string; phone: string; salary: string; kind: "percent" | "fixed"; value: string } | null>(null);
  const [msg, setMsg] = useState<{ text: string; bad?: boolean } | null>(null);
  const load = async () => {
    setD(await call(`/technicians/board?month=${month}`));
    setRates(await call("/technicians/rates"));
  };
  useEffect(() => void load().catch((e) => setMsg({ text: errText(e), bad: true })), [month]); // eslint-disable-line react-hooks/exhaustive-deps

  async function saveTech() {
    if (!form || form.name.trim().length < 2) return;
    const body = { name: form.name.trim(), phone: form.phone.trim() || null, salaryMinor: money(form.salary), rate: toRate(form.kind, form.value) };
    try {
      if (form.id) await call(`/technicians/${form.id}`, { method: "PATCH", body });
      else await call("/technicians", { method: "POST", body });
      setForm(null);
      await load();
    } catch (e) { setMsg({ text: errText(e), bad: true }); }
  }
  async function setRate(productId: string, userId: string | null, kind: "percent" | "fixed", v: string) {
    try { await call("/technicians/rates", { method: "PUT", body: { productId, userId, rate: toRate(kind, v) } }); setRates(await call("/technicians/rates")); } catch (e) { setMsg({ text: errText(e), bad: true }); }
  }
  async function pay(t: Tech, kind: "payment" | "advance") {
    const sheet = await call<Sheet>(`/payroll/${t.id}?month=${month}`);
    const suggested = kind === "payment" ? Math.min(sheet.remainingMinor, Math.max(0, t.shareMinor - t.paidMinor - t.advanceMinor)) || sheet.remainingMinor : 0;
    const v = prompt(kind === "payment" ? `نصرف لـ${t.name} كم؟ (المتبقي له ${formatMoney(sheet.remainingMinor)})` : `سلفة لـ${t.name} بكم؟`, suggested ? String(suggested / 1000) : "");
    if (!v) return;
    try {
      await call("/payroll/entries", { method: "POST", body: { userId: t.id, month, kind, amountMinor: money(v), storeId, note: kind === "payment" ? "صرف حصة الخدمات" : undefined } });
      setMsg({ text: kind === "payment" ? `تم صرف ${formatMoney(money(v))} لـ${t.name}` : `تم: سلفة ${formatMoney(money(v))} لـ${t.name}` });
      await load();
    } catch (e) { setMsg({ text: errText(e), bad: true }); }
  }
  async function statement(t: Tech) { setSt(await call(`/technicians/${t.id}/statement?month=${month}`)); }

  const total = (k: keyof Tech) => (d?.technicians ?? []).reduce((a, t) => a + (t[k] as number), 0);
  return (
    <div className="stack">
      <div className="row wrap">
        <label>الشهر<input type="month" value={month} onChange={(e) => setMonth(e.target.value)} /></label>
        <span className="spacer" />
        <button className="primary" onClick={() => setForm({ name: "", phone: "", salary: "", kind: "percent", value: "" })}>➕ فني جديد</button>
      </div>
      {msg && <div className={msg.bad ? "error" : "ok-notice"}>{msg.text}</div>}
      {form && (
        <div className="card stack">
          <div className="grid-2">
            <label>الاسم<input value={form.name} autoFocus onChange={(e) => setForm({ ...form, name: e.target.value })} /></label>
            <label>الهاتف<input className="num" value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} /></label>
            <label>راتب ثابت (لو عنده)<input className="num" inputMode="decimal" value={form.salary} onChange={(e) => setForm({ ...form, salary: e.target.value })} /></label>
            <label>حصته العامة (لو الخدمة ما عندهاش)
              <div className="row">
                <select value={form.kind} onChange={(e) => setForm({ ...form, kind: e.target.value as "percent" | "fixed" })} style={{ width: "auto" }}><option value="percent">نسبة %</option><option value="fixed">مبلغ للخدمة</option></select>
                <input className="num" inputMode="decimal" value={form.value} onChange={(e) => setForm({ ...form, value: e.target.value })} />
              </div>
            </label>
          </div>
          <div className="muted small">الفني ما يحتاجش دخول للمنظومة ولا ياخذ مكان مستخدم. لو تبيه يشوف حصته في «💼 راتبي» عطيه رقم سري من «الموظفين».</div>
          <div className="row"><span className="spacer" /><button onClick={() => setForm(null)}>إلغاء</button><button className="primary" onClick={() => void saveTech()}>حفظ</button></div>
        </div>
      )}
      {d && (
        <div className="kpis">
          <div className="kpi"><span className="muted">خدمات الفنيين {monthName(d.month)}</span><b className="num">{formatMoney(total("baseMinor"))}</b></div>
          <div className="kpi"><span className="muted">حصصهم</span><b className="num">{formatMoney(total("shareMinor"))}</b></div>
          <div className="kpi"><span className="muted">صرفنا</span><b className="num">{formatMoney(total("paidMinor"))}</b><small className="muted">سلف {formatMoney(total("advanceMinor"))}</small></div>
        </div>
      )}
      <div className="card">
        <table className="table">
          <thead><tr><th>الفني</th><th>السيارات</th><th>الفواتير</th><th>جاب للمحل</th><th>حصته</th><th>صرفنا</th><th>سلف</th><th /></tr></thead>
          <tbody>
            {d?.technicians.map((t) => (
              <tr key={t.id} className={t.active ? "" : "muted"}>
                <td><b>{t.name}</b><div className="muted small">{rateText(t.rate)}{t.salaryMinor ? ` · راتب ${formatMoney(t.salaryMinor)}` : ""}</div></td>
                <td className="num">{t.cars}</td><td className="num">{t.bills}</td>
                <td className="num">{formatMoney(t.baseMinor)}</td><td className="num"><b>{formatMoney(t.shareMinor)}</b></td>
                <td className="num">{formatMoney(t.paidMinor)}</td><td className="num">{formatMoney(t.advanceMinor)}</td>
                <td className="row wrap">
                  <button className="small" onClick={() => void statement(t)}>📄 كشف</button>
                  <button className="small primary" onClick={() => void pay(t, "payment")}>💵 اصرف</button>
                  <button className="small" onClick={() => void pay(t, "advance")}>سلفة</button>
                  <button className="small ghost" onClick={() => setForm({ id: t.id, name: t.name, phone: t.phone ?? "", salary: major(t.salaryMinor), kind: t.rate?.kind ?? "percent", value: t.rate ? (t.rate.kind === "percent" ? String(t.rate.value / 100) : major(t.rate.value)) : "" })}>تعديل</button>
                </td>
              </tr>
            ))}
            {d && !d.technicians.length && <tr><td colSpan={8} className="muted">ما فيش فنيين. ضيف محمد وعلي وغيرهم، والكاشير يختار مين دار الخدمة.</td></tr>}
          </tbody>
        </table>
      </div>
      {st && <TechStatement st={st} shopName={shopName} onClose={() => setSt(null)} />}
      {rates && (
        <div className="card">
          <div className="panel-head"><b>حصة كل خدمة</b><span className="muted small">على أجرة الخدمة بعد الخصم. ولكل فني حصة خاصة لو تبي.</span></div>
          <table className="table">
            <thead><tr><th>الخدمة</th><th>السعر</th><th>للكل</th>{d?.technicians.filter((t) => t.active).map((t) => <th key={t.id}>{t.name}</th>)}</tr></thead>
            <tbody>
              {rates.services.map((s) => (
                <tr key={s.id}>
                  <td>{s.name}</td><td className="num">{formatMoney(s.priceMinor)}</td>
                  <td><RateCell rate={s.rate} onSave={(k, v) => void setRate(s.id, null, k, v)} /></td>
                  {d?.technicians.filter((t) => t.active).map((t) => <td key={t.id}><RateCell rate={rates.overrides.find((o) => o.userId === t.id && o.productId === s.id)?.rate ?? null} placeholder="مثل الكل" onSave={(k, v) => void setRate(s.id, t.id, k, v)} /></td>)}
                </tr>
              ))}
              {!rates.services.length && <tr><td colSpan={3} className="muted">ما فيش خدمات. ضيف خدمة (تغيير زيت، غسيل…) من الأصناف.</td></tr>}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function RateCell({ rate, placeholder, onSave }: { rate: TechRate | null; placeholder?: string; onSave: (k: "percent" | "fixed", v: string) => void }) {
  const [kind, setKind] = useState<"percent" | "fixed">(rate?.kind ?? "percent");
  const [v, setV] = useState(rate ? (rate.kind === "percent" ? String(rate.value / 100) : major(rate.value)) : "");
  const dirty = v !== (rate ? (rate.kind === "percent" ? String(rate.value / 100) : major(rate.value)) : "") || kind !== (rate?.kind ?? "percent");
  return (
    <div className="row rate-cell">
      <input className="num" inputMode="decimal" value={v} placeholder={placeholder} onChange={(e) => setV(e.target.value)} onBlur={() => dirty && onSave(kind, v)} onKeyDown={(e) => e.key === "Enter" && onSave(kind, v)} />
      <button type="button" className="small ghost" title="نسبة أو مبلغ" onClick={() => { const k = kind === "percent" ? "fixed" : "percent"; setKind(k); if (v) onSave(k, v); }}>{kind === "percent" ? "%" : "د.ل"}</button>
    </div>
  );
}

function statementHtml(st: Statement, shopName: string) {
  const esc = (s: string | null | undefined) => (s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
  const rows = st.rows.map((r, i) => `<tr><td>${i + 1}</td><td>${dmy(r.created_at)}</td><td>${esc(r.number)}</td><td>${esc([r.plate, r.car].filter(Boolean).join(" · "))}</td><td>${esc(r.name)}</td><td class="n">${formatMoney(r.base_minor, "")}</td><td class="n">${r.part_bp < 10000 ? `${r.part_bp / 100}%` : ""}</td><td class="n">${formatMoney(r.amount_minor, "")}</td></tr>`).join("");
  const left = st.shareMinor - st.paidMinor - st.advanceMinor;
  return `<!doctype html><html dir="rtl" lang="ar"><head><meta charset="utf-8"><title>كشف ${esc(st.technician.name)} ${st.month}</title><style>
    body{font-family:system-ui,Tahoma,sans-serif;max-width:190mm;margin:0 auto;padding:10mm;color:#000}h1,h2{margin:0}
    table{width:100%;border-collapse:collapse;margin-top:5mm}th,td{border:1px solid #999;padding:4px 6px;text-align:right}th{background:#eee}.n{text-align:left;font-variant-numeric:tabular-nums}
    .tot{display:flex;gap:8mm;justify-content:flex-end;margin-top:4mm;font-weight:700}.muted{color:#555}@media print{body{padding:0}}
  </style></head><body><h1>${esc(shopName)}</h1><h2>كشف حصة الفني: ${esc(st.technician.name)} — ${monthName(st.month)}</h2>
  <table><thead><tr><th>#</th><th>اليوم</th><th>الفاتورة</th><th>السيارة</th><th>الخدمة</th><th>الأجرة</th><th>نصيبه</th><th>الحصة</th></tr></thead><tbody>${rows}</tbody></table>
  <div class="tot"><span>الخدمات ${formatMoney(st.baseMinor)}</span><span>الحصة ${formatMoney(st.shareMinor)}</span><span>صرفنا ${formatMoney(st.paidMinor)}</span><span>سلف ${formatMoney(st.advanceMinor)}</span><span>الباقي ${formatMoney(left)}</span></div>
  <p class="muted">التوقيع: ____________</p><script>onload=()=>{print();}</script></body></html>`;
}

function TechStatement({ st, shopName, onClose }: { st: Statement; shopName: string; onClose: () => void }) {
  const left = st.shareMinor - st.paidMinor - st.advanceMinor;
  function print() {
    const w = window.open("", "_blank", "width=800,height=900");
    if (!w) return;
    w.document.write(statementHtml(st, shopName));
    w.document.close();
  }
  function wa() {
    const lines = st.rows.map((r) => `• ${dmy(r.created_at)} ${r.name}${r.plate ? ` (${r.plate})` : ""}: ${formatMoney(r.amount_minor, "")}`).join("\n");
    sendText(st.technician.phone, `كشف حصتك من ${shopName} — ${monthName(st.month)}\n${lines}\nالحصة: ${formatMoney(st.shareMinor)}\nصرفنا: ${formatMoney(st.paidMinor)} · سلف: ${formatMoney(st.advanceMinor)}\nالباقي: ${formatMoney(left)}`);
  }
  return (
    <div className="card stack">
      <div className="panel-head"><b>كشف {st.technician.name} — {monthName(st.month)}</b><span className="spacer" /><button className="small" onClick={print}>🖨 طباعة / PDF</button><button className="small" onClick={wa}>📲 واتساب</button><button className="small" onClick={onClose}>إغلاق</button></div>
      <table className="table">
        <thead><tr><th>اليوم</th><th>الفاتورة</th><th>السيارة</th><th>الخدمة</th><th>الأجرة</th><th>الحصة</th></tr></thead>
        <tbody>{st.rows.map((r) => <tr key={r.id}><td>{dmy(r.created_at)}</td><td className="num">{r.number}</td><td>{r.plate ? <span className="num">{r.plate}</span> : "—"}{r.car ? ` · ${r.car}` : ""}</td><td>{r.name}{r.part_bp < 10000 ? <small className="muted"> ({r.part_bp / 100}%)</small> : null}</td><td className="num">{formatMoney(r.base_minor)}</td><td className={`num ${r.amount_minor < 0 ? "bad" : ""}`}>{formatMoney(r.amount_minor)}</td></tr>)}</tbody>
      </table>
      <div className="row wrap"><span className="spacer" /><span>الحصة <b className="num">{formatMoney(st.shareMinor)}</b></span><span>صرفنا <b className="num">{formatMoney(st.paidMinor)}</b></span><span>سلف <b className="num">{formatMoney(st.advanceMinor)}</b></span><span>الباقي <b className="num">{formatMoney(left)}</b></span></div>
    </div>
  );
}
