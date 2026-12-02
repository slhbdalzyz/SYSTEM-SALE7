import { useEffect, useMemo, useRef, useState } from "react";
import {
  evenParts, formatMoney, groupPours, litres, looseCheaper, loosePrice, nextChange, plateKey, planPour, toMinor,
  type CatalogProduct, type CatalogUnit, type LineTech, type OilSettings, type OpenContainer, type PourPart, type SaleCar, type SealedPack,
} from "@pos/shared";
import { api } from "../api";
import { db, getMeta, setMeta } from "../localdb";
import { printLabels } from "../hardware/labels";
import { lineFor, type CartLine } from "./cart";
import { Modal } from "./dialogs";

/**
 * The till's side of an oils shop: oil poured loose from open containers (a pack opened when
 * needed), the containers open now and «خلصت», the car card by plate, and who did a service.
 * Everything is kept on the device so it works offline; the server learns it with the sale.
 */

export interface LocalOil { open: OpenContainer[]; sealed: Record<string, number> }
export interface CarCard {
  id: string; plate: string; name: string | null; ownerName: string | null; phone: string | null; customerId: string | null;
  oilProductId: string | null; oilQtyMilli: number | null; filterProductId: string | null; intervalKm: number | null; intervalMonths: number | null;
  lastKm: number | null; lastAt: string | null; nextKm: number | null; nextAt: string | null;
}
export interface Technician { id: string; name: string }

/** Pulled only on tills of shops that use any of it (set by the till from the shop's features). */
export async function syncOils(token: string) {
  if (!(await getMeta<boolean>("oilsOn"))) return;
  const [c, cars, techs] = await Promise.all([
    api<LocalOil>("/sync/containers", { token }),
    api<CarCard[]>("/sync/cars", { token }),
    api<Technician[]>("/technicians", { token }),
  ]);
  await setMeta("oil", c);
  await setMeta("cars", cars);
  await setMeta("technicians", techs);
}
export const loadOil = async (): Promise<LocalOil> => (await getMeta<LocalOil>("oil")) ?? { open: [], sealed: {} };
export const loadCars = async (): Promise<CarCard[]> => (await getMeta<CarCard[]>("cars")) ?? [];
export const loadTechs = async (): Promise<Technician[]> => (await getMeta<Technician[]>("technicians")) ?? [];

const packsOf = (p: CatalogProduct) => p.units.filter((u) => u.pack);
const baseOf = (p: CatalogProduct) => p.units.find((u) => u.isBase) ?? p.units[0];

/** What is open, less what lines already in the bill took (and with the packs they opened). */
export function available(oil: LocalOil, lines: CartLine[], skipKey?: string): LocalOil {
  const open = oil.open.map((c) => ({ ...c }));
  const sealed = { ...oil.sealed };
  for (const l of lines) {
    if (l.key === skipKey) continue;
    for (const p of l.pours ?? []) {
      let c = open.find((x) => x.id === p.containerId);
      if (!c && p.opened) {
        c = { id: p.containerId, productId: l.productId, unitId: p.unitId, packName: p.packName, sizeMilli: p.qtyMilli + p.leftAfter, leftMilli: p.qtyMilli + p.leftAfter, openedAt: new Date().toISOString() };
        open.push(c);
        if (p.unitId) sealed[p.unitId] = (sealed[p.unitId] ?? 0) - 1;
      }
      if (c) c.leftMilli = Math.max(0, c.leftMilli - p.qtyMilli);
    }
    // A sealed pack sold whole leaves the shelf.
    if (!l.pours && l.unitId in sealed) sealed[l.unitId] -= Math.round(l.qtyMilli / 1000);
  }
  return { open: open.filter((c) => c.leftMilli > 0), sealed };
}

/** After a sale: the device's own copy follows what was poured and opened, until the next sync. */
export async function keepPours(lines: CartLine[]) {
  const oil = await loadOil();
  if (!oil.open.length && !Object.keys(oil.sealed).length && !lines.some((l) => l.pours?.length)) return;
  await setMeta("oil", available(oil, lines));
}

/** «فتح جالون» or «خلصت» at the till, sent with the next sync. */
export async function containerEvent(e: { id: string; action: "open" | "finish"; productId?: string; unitId?: string; packName?: string; sizeMilli?: number }) {
  const at = new Date().toISOString();
  await db.outbox.add({ kind: "container", refId: e.id, payload: { id: e.id, action: e.action, productId: e.productId, unitId: e.unitId, at }, createdAt: at });
  const oil = await loadOil();
  if (e.action === "open" && e.productId && e.unitId) {
    oil.open.push({ id: e.id, productId: e.productId, unitId: e.unitId, packName: e.packName ?? "عبوة", sizeMilli: e.sizeMilli ?? 0, leftMilli: e.sizeMilli ?? 0, openedAt: at });
    oil.sealed[e.unitId] = (oil.sealed[e.unitId] ?? 0) - 1;
  } else {
    oil.open = oil.open.filter((c) => c.id !== e.id);
  }
  await setMeta("oil", oil);
}

/** A car on a bill: kept on the device at once, so the next bill finds it even offline. */
export async function keepCar(c: SaleCar, settings: OilSettings) {
  const cars = await loadCars();
  const was = cars.find((x) => x.id === c.id || plateKey(x.plate) === plateKey(c.plate));
  const at = new Date().toISOString();
  const next = c.changed ? nextChange({ km: c.km ?? null, at, intervalKm: c.intervalKm ?? was?.intervalKm ?? settings.intervalKm, intervalMonths: c.intervalMonths ?? was?.intervalMonths ?? settings.intervalMonths }) : null;
  const card: CarCard = {
    id: was?.id ?? c.id, plate: c.plate, name: c.name ?? was?.name ?? null, ownerName: c.ownerName ?? was?.ownerName ?? null, phone: c.phone ?? was?.phone ?? null, customerId: was?.customerId ?? null,
    oilProductId: c.oilProductId ?? was?.oilProductId ?? null, oilQtyMilli: c.oilQtyMilli ?? was?.oilQtyMilli ?? null, filterProductId: c.filterProductId ?? was?.filterProductId ?? null,
    intervalKm: c.intervalKm ?? was?.intervalKm ?? null, intervalMonths: c.intervalMonths ?? was?.intervalMonths ?? null,
    lastKm: c.changed ? c.km ?? was?.lastKm ?? null : was?.lastKm ?? null, lastAt: c.changed ? at : was?.lastAt ?? null,
    nextKm: next ? next.nextKm : was?.nextKm ?? null, nextAt: next ? next.nextAt : was?.nextAt ?? null,
  };
  await setMeta("cars", [card, ...cars.filter((x) => x !== was)]);
}

const ago = (iso: string) => {
  const d = Math.floor((Date.now() - new Date(iso).getTime()) / 864e5);
  return d <= 0 ? "اليوم" : d === 1 ? "من يوم" : d === 2 ? "من يومين" : d < 11 ? `من ${d} أيام` : `من ${d} يوم`;
};
const dmy = (iso: string | null) => (iso ? iso.slice(0, 10).split("-").reverse().join("/") : "—");
const QUICK = [250, 500, 750, 1000, 1500, 2000, 4000];

/**
 * Oil sold loose: how much, and which open container it is poured from. Least left first (or
 * oldest), then the others, then a new pack of the size chosen; split over several when one is
 * not enough. The price follows the pack in "pack" mode.
 */
export function PourDialog({ product, oil, settings, initialMilli, onDone, onClose }: {
  product: CatalogProduct; oil: LocalOil; settings: OilSettings; initialMilli?: number;
  onDone: (lines: CartLine[], label: boolean) => void; onClose: () => void;
}) {
  const base = baseOf(product);
  const packs: (SealedPack & { unit: CatalogUnit })[] = packsOf(product).map((u) => ({ unitId: u.id, name: u.name, sizeMilli: u.factorMilli, sealed: oil.sealed[u.id] ?? 0, unit: u }));
  const mine = oil.open.filter((c) => c.productId === product.id && c.leftMilli > 0);
  const order = settings.pourOrder;
  const sorted = [...mine].sort((a, b) => (order === "least" ? a.leftMilli - b.leftMilli : a.openedAt.localeCompare(b.openedAt)) || a.openedAt.localeCompare(b.openedAt));
  const [first, setFirst] = useState<string | null>(sorted[0]?.id ?? null);
  const bestPack = [...packs].sort((a, b) => Number(b.sealed > 0) - Number(a.sealed > 0) || b.sizeMilli - a.sizeMilli)[0] ?? null;
  const [packId, setPackId] = useState<string | null>(bestPack?.unitId ?? null);
  const [text, setText] = useState(initialMilli ? String(initialMilli / 1000) : "");
  const [ml, setMl] = useState(false);
  const [label, setLabel] = useState(settings.looseLabel);
  const input = useRef<HTMLInputElement>(null);
  const ids = useRef<string[]>([]);
  useEffect(() => input.current?.select(), []);

  const qtyMilli = (() => {
    const n = Number(text.replace(",", "."));
    if (!Number.isFinite(n) || n <= 0) return 0;
    return ml ? Math.round(n) : toMinor(n);
  })();
  const pack = packs.find((p) => p.unitId === packId) ?? null;
  // New containers keep their ids while the cashier changes the amount.
  const plan = useMemo(() => {
    let i = 0;
    return planPour({ qtyMilli, open: mine, first, order, newPack: pack ? { unitId: pack.unitId, name: pack.name, sizeMilli: pack.sizeMilli } : null, newId: () => (ids.current[i] ??= crypto.randomUUID(), ids.current[i++]) });
  }, [qtyMilli, first, packId, oil]); // eslint-disable-line react-hooks/exhaustive-deps
  const priceOf = (unitId: string | null) => loosePrice(product.looseMode, base.priceMinor, packs.find((p) => p.unitId === unitId)?.unit);
  const totalMinor = plan.parts.reduce((a, p) => a + Math.round((priceOf(p.unitId) * p.qtyMilli) / 1000), 0) + Math.round((base.priceMinor * plan.missingMilli) / 1000);
  const opening = plan.parts.filter((p) => p.opened).length;
  const short = pack && opening > pack.sealed;
  const cheaper = packs.filter((p) => looseCheaper(priceOf(p.unitId), { sizeMilli: p.sizeMilli, priceMinor: p.unit.priceMinor }));
  const firstC = mine.find((c) => c.id === first);

  function done() {
    if (qtyMilli <= 0) return;
    // One line for each price (in "pack" mode, litres from a gallon and from a bottle cost differently).
    const groups = new Map<number, PourPart[]>();
    for (const p of plan.parts) groups.set(priceOf(p.unitId), [...(groups.get(priceOf(p.unitId)) ?? []), p]);
    const out: CartLine[] = [];
    for (const [price, parts] of groups) {
      const q = parts.reduce((a, p) => a + p.qtyMilli, 0);
      out.push({ ...lineFor(product, base, q), name: `${product.name} (فرط)`, unitName: "لتر", priceMinor: price, pours: parts, units: undefined });
    }
    if (plan.missingMilli > 0) {
      const last = out.find((l) => l.priceMinor === base.priceMinor);
      if (last) last.qtyMilli += plan.missingMilli;
      else out.push({ ...lineFor(product, base, plan.missingMilli), name: `${product.name} (فرط)`, unitName: "لتر", pours: [], units: undefined });
    }
    onDone(out, label);
  }

  return (
    <Modal title={`🛢 ${product.name} فرط`} onClose={onClose} wide>
      <div className="pour">
        <div className="row">
          <label style={{ flex: 1 }}>
            الكمية
            <input ref={input} className="num" inputMode="decimal" value={text} autoFocus onChange={(e) => setText(e.target.value)} onKeyDown={(e) => e.key === "Enter" && done()} placeholder={ml ? "مثلاً 750" : "مثلاً 1.5"} />
          </label>
          <div className="seg" role="group" aria-label="الوحدة">
            <button className={!ml ? "active" : ""} onClick={() => { setMl(false); if (qtyMilli) setText(String(qtyMilli / 1000)); }}>لتر</button>
            <button className={ml ? "active" : ""} onClick={() => { setMl(true); if (qtyMilli) setText(String(qtyMilli)); }}>مل</button>
          </div>
        </div>
        <div className="chips">
          {QUICK.map((q) => <button key={q} type="button" className={qtyMilli === q ? "active" : ""} onClick={() => { setText(ml ? String(q) : String(q / 1000)); input.current?.focus(); }}>{q === 250 ? "¼" : q === 500 ? "½" : q === 750 ? "¾" : ""} {litres(q)}</button>)}
          {firstC && <button type="button" onClick={() => setText(ml ? String(firstC.leftMilli) : String(firstC.leftMilli / 1000))}>كل اللي باقي ({litres(firstC.leftMilli)})</button>}
        </div>

        <div className="sub-head">تصب من</div>
        {sorted.length > 0 ? (
          <div className="pour-list">
            {sorted.map((c) => (
              <label key={c.id} className={`pour-c ${first === c.id ? "picked" : ""}`}>
                <input type="radio" name="first" checked={first === c.id} onChange={() => setFirst(c.id)} />
                <span>{c.packName}</span>
                <span className="meter" aria-hidden><i style={{ width: `${Math.round((c.leftMilli / Math.max(c.sizeMilli, 1)) * 100)}%` }} /></span>
                <b className="num">{litres(c.leftMilli)}</b>
                <small className="muted">مفتوح {ago(c.openedAt)}</small>
              </label>
            ))}
          </div>
        ) : (
          <div className="notice">ما فيش عبوة مفتوحة من الزيت هذا. نفتح جديدة؟</div>
        )}
        {packs.length > 0 && (
          <div className="row wrap">
            <span className="muted">{sorted.length ? "لو ما كفّاش، نفتح:" : "افتح:"}</span>
            <div className="chips">
              {packs.map((p) => <button key={p.unitId} type="button" className={packId === p.unitId ? "active" : ""} onClick={() => setPackId(p.unitId)}>🆕 {p.name} <span className="count num">{p.sealed}</span></button>)}
            </div>
          </div>
        )}

        {qtyMilli > 0 && (
          <div className="pour-plan">
            {groupPours(plan.parts).map((p) => (
              <div key={p.containerId} className="row">
                <span>{p.opened ? "🆕" : "🛢"} <b className="num">{litres(p.qtyMilli)}</b> من {p.packName}{p.opened ? (p.times > 1 ? ` جديد × ${p.times}` : " جديد") : ""}</span>
                <span className="spacer" />
                <small className="muted">يبقى فيه {litres(p.leftAfter)}</small>
              </div>
            ))}
            {plan.missingMilli > 0 && <div className="notice">⚠️ {litres(plan.missingMilli)} ما فيش منها عبوة على الجهاز. تنباع وتنقص من المخزن، وصاحب المحل يشوفها.</div>}
            {short && <div className="notice">⚠️ الجهاز يقول ما فيش {pack!.name} مقفولة كفاية ({pack!.sealed}). تأكد من الرف.</div>}
          </div>
        )}
        {cheaper.length > 0 && <div className="notice">⚠️ سعر الفرط أرخص من العبوة المقفولة: {cheaper.map((p) => `${litres(p.sizeMilli)} فرط بـ ${formatMoney(Math.round((priceOf(p.unitId) * p.sizeMilli) / 1000))} والعبوة بـ ${formatMoney(p.unit.priceMinor)}`).join(" · ")}</div>}

        <div className="row">
          <label className="check"><input type="checkbox" checked={label} onChange={(e) => setLabel(e.target.checked)} /> 🏷 اطبع ملصق للقارورة</label>
          <span className="spacer" />
          <span className="muted">{product.looseMode === "pack" ? "السعر حسب العبوة" : `${formatMoney(base.priceMinor)} للتر`}</span>
          <b className="num big-total">{formatMoney(totalMinor)}</b>
        </div>
        <div className="row">
          <span className="spacer" />
          <button onClick={onClose}>إلغاء</button>
          <button className="primary" disabled={qtyMilli <= 0} onClick={done}>على الفاتورة</button>
        </div>
      </div>
    </Modal>
  );
}

/** A small label for a loose bottle: the oil, how much, its price and the day. */
export function printLooseLabel(l: CartLine, storeName?: string) {
  const day = new Date().toLocaleDateString("en-GB");
  void printLabels([{ name: l.name, unitName: `${litres(l.qtyMilli)} · ${day}`, priceMinor: Math.round((l.priceMinor * l.qtyMilli) / 1000), code: l.code || "0000", copies: 1 }], undefined, storeName).catch(() => undefined);
}

/** The containers open now: «خلصت» on one that is empty (what was left counts as loss), or open a pack. */
export function ContainersDialog({ oil, products, onChanged, onClose }: { oil: LocalOil; products: CatalogProduct[]; onChanged: () => void; onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  const byProduct = products.filter((p) => p.looseMode).map((p) => ({ p, open: oil.open.filter((c) => c.productId === p.id) }));
  async function finish(c: OpenContainer, name: string) {
    if (!confirm(`«${name}» ${c.packName} خلصت؟\n${c.leftMilli > 0 ? `اللي باقي فيها (${litres(c.leftMilli)}) يتسجل فاقد.` : ""}`)) return;
    setBusy(true);
    await containerEvent({ id: c.id, action: "finish" });
    setBusy(false);
    onChanged();
  }
  async function open(p: CatalogProduct, u: CatalogUnit) {
    if ((oil.sealed[u.id] ?? 0) <= 0 && !confirm(`الجهاز يقول ما فيش ${u.name} مقفولة من «${p.name}». نفتح وحدة؟`)) return;
    setBusy(true);
    await containerEvent({ id: crypto.randomUUID(), action: "open", productId: p.id, unitId: u.id, packName: u.name, sizeMilli: u.factorMilli });
    setBusy(false);
    onChanged();
  }
  return (
    <Modal title="🛢 العبوات المفتوحة" onClose={onClose} wide>
      {!byProduct.length && <div className="muted">ما فيش زيوت تنباع فرط. من «🛢 الزيوت» في الإدارة حدد الزيت وعبواته.</div>}
      <div className="stack">
        {byProduct.map(({ p, open: cs }) => (
          <div key={p.id} className="card panel">
            <div className="panel-head"><b>{p.name}</b><span className="spacer" />
              {packsOf(p).map((u) => <button key={u.id} className="small" disabled={busy} onClick={() => void open(p, u)}>فتح {u.name} <span className="muted num">({oil.sealed[u.id] ?? 0})</span></button>)}
            </div>
            {cs.length === 0 ? <div className="muted">ما فيش مفتوح.</div> : cs.map((c) => (
              <div key={c.id} className="row pour-c">
                <span>{c.packName}</span>
                <span className="meter" aria-hidden><i style={{ width: `${Math.round((c.leftMilli / Math.max(c.sizeMilli, 1)) * 100)}%` }} /></span>
                <b className="num">{litres(c.leftMilli)}</b>
                <small className="muted">مفتوح {ago(c.openedAt)}</small>
                <span className="spacer" />
                <button className="small danger" disabled={busy} onClick={() => void finish(c, p.name)}>خلصت</button>
              </div>
            ))}
          </div>
        ))}
      </div>
      <div className="row"><span className="spacer" /><button className="primary" onClick={onClose}>تمام</button></div>
    </Modal>
  );
}

export interface OilChange { car: SaleCar; oil?: { product: CatalogProduct; qtyMilli: number } | null; filter?: CatalogProduct | null; service?: CatalogProduct | null }

/**
 * The car card at the till: found by its plate (or made new), with the oil it takes and when its
 * next change is due. «تغيير زيت» puts the oil, the filter and the labour on the bill in one go.
 */
export function CarDialog({ current, products, settings, onDone, onClear, onClose }: {
  current: SaleCar | null; products: CatalogProduct[]; settings: OilSettings;
  onDone: (r: OilChange, change: boolean) => void; onClear: () => void; onClose: () => void;
}) {
  const [cars, setCars] = useState<CarCard[]>([]);
  const [q, setQ] = useState(current?.plate ?? "");
  const [picked, setPicked] = useState<CarCard | null>(null);
  const [form, setForm] = useState<SaleCar | null>(current);
  const [km, setKm] = useState(current?.km ? String(current.km) : "");
  const [err, setErr] = useState("");
  useEffect(() => void loadCars().then((cs) => {
    setCars(cs);
    if (current) setPicked(cs.find((c) => c.id === current.id || plateKey(c.plate) === plateKey(current.plate)) ?? null);
  }), []); // eslint-disable-line react-hooks/exhaustive-deps

  const key = plateKey(q);
  const hits = key.length >= 2 ? cars.filter((c) => plateKey(c.plate).includes(key) || (c.ownerName ?? "").includes(q.trim()) || (c.phone ?? "").includes(q.trim())).slice(0, 8) : [];
  const oils = products.filter((p) => p.looseMode || /زيت/.test(p.name)).filter((p) => !p.isService);
  const filters = products.filter((p) => /فلتر|فلاتر/.test(p.name) && !p.isService);
  const services = products.filter((p) => p.isService);
  const service = products.find((p) => p.id === settings.serviceProductId) ?? services.find((p) => /تغيير/.test(p.name)) ?? null;

  function choose(c: CarCard | null) {
    setPicked(c);
    setErr("");
    setForm(c ? { id: c.id, plate: c.plate, name: c.name ?? undefined, ownerName: c.ownerName ?? undefined, phone: c.phone ?? undefined, oilProductId: c.oilProductId ?? undefined, oilQtyMilli: c.oilQtyMilli ?? undefined, filterProductId: c.filterProductId ?? undefined }
      : { id: crypto.randomUUID(), plate: q.trim() });
  }
  const set = (p: Partial<SaleCar>) => setForm((f) => (f ? { ...f, ...p } : f));
  const kmNow = Number(km.replace(/[,\s]/g, "")) || undefined;
  const due = picked && ((picked.nextKm && kmNow && kmNow >= picked.nextKm) || (picked.nextAt && picked.nextAt <= new Date().toLocaleDateString("en-CA")));

  function finish(change: boolean) {
    if (!form || !form.plate.trim()) return setErr("اكتب رقم اللوحة");
    if (picked && kmNow && picked.lastKm && kmNow < picked.lastKm && !confirm(`العداد ${kmNow.toLocaleString("en")} أقل من آخر مرة (${picked.lastKm.toLocaleString("en")}). متأكد؟`)) return;
    const car: SaleCar = { ...form, plate: form.plate.trim(), ...(kmNow ? { km: kmNow } : {}), ...(change ? { changed: true } : {}) };
    const oil = change && car.oilProductId ? products.find((p) => p.id === car.oilProductId) : null;
    onDone({ car, oil: oil ? { product: oil, qtyMilli: car.oilQtyMilli || 4000 } : null, filter: change && car.filterProductId ? products.find((p) => p.id === car.filterProductId) ?? null : null, service: change ? service : null }, change);
  }

  return (
    <Modal title="🚗 بطاقة السيارة" onClose={onClose} wide>
      {!form ? (
        <>
          <label>رقم اللوحة أو اسم صاحبها أو هاتفه
            <input className="num" value={q} autoFocus onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => e.key === "Enter" && (hits[0] ? choose(hits[0]) : choose(null))} placeholder="مثلاً 5-123456" />
          </label>
          <div className="stack">
            {hits.map((c) => (
              <button key={c.id} className="car-hit" onClick={() => choose(c)}>
                <b className="num">{c.plate}</b> {c.name && <span>{c.name}</span>} {c.ownerName && <span className="muted">· {c.ownerName}</span>}
                <span className="spacer" />
                {c.nextAt && <small className={c.nextAt <= new Date().toLocaleDateString("en-CA") ? "bad" : "muted"}>الجاي {dmy(c.nextAt)}</small>}
              </button>
            ))}
            {q.trim() && <button className="ghost" onClick={() => choose(null)}>➕ سيارة جديدة باللوحة {q.trim()}</button>}
          </div>
        </>
      ) : (
        <>
          {picked && (
            <div className={`card car-card ${due ? "due" : ""}`}>
              <div><b className="num">{picked.plate}</b> · {picked.name ?? "سيارة"}{picked.ownerName && ` · ${picked.ownerName}`}</div>
              <div className="muted">
                آخر تغيير: {dmy(picked.lastAt)}{picked.lastKm ? <> عند <span className="num">{picked.lastKm.toLocaleString("en")}</span> كم</> : null}
                {" · "}الجاي: {dmy(picked.nextAt)}{picked.nextKm ? <> أو <span className="num">{picked.nextKm.toLocaleString("en")}</span> كم</> : null}
              </div>
              {picked.oilProductId && <div>🛢 {products.find((p) => p.id === picked.oilProductId)?.name ?? "زيت"} · {litres(picked.oilQtyMilli ?? 0)}</div>}
              {due && <div className="bad">⏰ وقت تغيير الزيت</div>}
            </div>
          )}
          <div className="grid-2">
            <label>رقم اللوحة<input className="num" value={form.plate} onChange={(e) => set({ plate: e.target.value })} /></label>
            <label>العداد اليوم (كم)<input className="num" inputMode="numeric" value={km} onChange={(e) => setKm(e.target.value)} autoFocus placeholder={picked?.lastKm ? `آخر مرة ${picked.lastKm.toLocaleString("en")}` : ""} /></label>
            <label>السيارة<input value={form.name ?? ""} onChange={(e) => set({ name: e.target.value })} placeholder="هيونداي أكسنت 2015" /></label>
            <label>صاحبها<input value={form.ownerName ?? ""} onChange={(e) => set({ ownerName: e.target.value })} /></label>
            <label>الهاتف (للتذكير)<input className="num" inputMode="tel" value={form.phone ?? ""} onChange={(e) => set({ phone: e.target.value })} /></label>
            <label>الزيت اللي ياخذه
              <select value={form.oilProductId ?? ""} onChange={(e) => set({ oilProductId: e.target.value || undefined })}>
                <option value="">—</option>
                {oils.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            </label>
            <label>كمية الزيت (لتر)<input className="num" inputMode="decimal" value={form.oilQtyMilli ? String(form.oilQtyMilli / 1000) : ""} onChange={(e) => set({ oilQtyMilli: toMinor(Number(e.target.value) || 0) || undefined })} placeholder="4" /></label>
            <label>الفلتر
              <select value={form.filterProductId ?? ""} onChange={(e) => set({ filterProductId: e.target.value || undefined })}>
                <option value="">—</option>
                {(filters.length ? filters : products.filter((p) => !p.isService && !p.looseMode)).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            </label>
          </div>
          <div className="muted small">التغيير الجاي: كل {(form.intervalKm ?? picked?.intervalKm ?? settings.intervalKm).toLocaleString("en")} كم أو {form.intervalMonths ?? picked?.intervalMonths ?? settings.intervalMonths} شهور{service ? ` · الأجرة: ${service.name}` : ""}</div>
          {err && <div className="error">{err}</div>}
          <div className="row wrap">
            {current && <button className="ghost danger" onClick={onClear}>شيل السيارة من الفاتورة</button>}
            <button className="ghost" onClick={() => { setForm(null); setPicked(null); }}>سيارة ثانية</button>
            <span className="spacer" />
            <button onClick={() => finish(false)}>على الفاتورة</button>
            <button className="primary" onClick={() => finish(true)}>🛢 تغيير زيت</button>
          </div>
        </>
      )}
    </Modal>
  );
}

/** Who did the service: one technician or several, with the share split between them. */
export function TechDialog({ techs, current, oneLine, onDone, onClose }: {
  techs: Technician[]; current: LineTech[]; oneLine: string | null; onDone: (t: LineTech[], all: boolean) => void; onClose: () => void;
}) {
  const [picked, setPicked] = useState<string[]>(current.map((t) => t.userId));
  const [parts, setParts] = useState<Record<string, string>>(Object.fromEntries(current.map((t) => [t.userId, String(t.partBp / 100)])));
  const [all, setAll] = useState(!oneLine);
  function toggle(id: string) {
    const next = picked.includes(id) ? picked.filter((x) => x !== id) : [...picked, id];
    setPicked(next);
    const even = evenParts(next.length);
    setParts(Object.fromEntries(next.map((x, i) => [x, String(even[i] / 100)])));
  }
  const sum = picked.reduce((a, id) => a + Math.round((Number(parts[id]) || 0) * 100), 0);
  return (
    <Modal title="👨‍🔧 مين دار الخدمة؟" onClose={onClose}>
      {!techs.length && <div className="muted">ما فيش فنيين. ضيفهم من «👨‍🔧 الفنيين» في الإدارة.</div>}
      <div className="chips">
        {techs.map((t) => <button key={t.id} type="button" className={picked.includes(t.id) ? "active" : ""} onClick={() => toggle(t.id)}>{t.name}</button>)}
      </div>
      {picked.length > 1 && (
        <div className="stack">
          <div className="muted small">تقسيم الحصة بينهم (%)</div>
          {picked.map((id) => (
            <label key={id} className="row">
              <span style={{ flex: 1 }}>{techs.find((t) => t.id === id)?.name}</span>
              <input className="num" style={{ width: 90 }} inputMode="decimal" value={parts[id] ?? ""} onChange={(e) => setParts({ ...parts, [id]: e.target.value })} />
            </label>
          ))}
          {sum !== 10000 && <div className="error">المجموع لازم يكون 100% (الآن {sum / 100}%)</div>}
        </div>
      )}
      {oneLine && (
        <div className="seg" role="group">
          <button className={!all ? "active" : ""} onClick={() => setAll(false)}>{oneLine} بس</button>
          <button className={all ? "active" : ""} onClick={() => setAll(true)}>كل الخدمات في الفاتورة</button>
        </div>
      )}
      <div className="row">
        <span className="spacer" />
        <button onClick={onClose}>إلغاء</button>
        <button className="primary" disabled={picked.length > 1 && sum !== 10000} onClick={() => onDone(picked.map((id) => ({ userId: id, partBp: picked.length === 1 ? 10000 : Math.round((Number(parts[id]) || 0) * 100) })), all)}>تم</button>
      </div>
    </Modal>
  );
}

/** The car on this bill, under the customer. */
export function CarBox({ car, onEdit }: { car: SaleCar | null | undefined; onEdit: () => void }) {
  if (!car) return null;
  return (
    <div className="deal-box" onClick={onEdit}>
      <div>🚗 <b className="num">{car.plate}</b>{car.name ? ` · ${car.name}` : ""}{car.km ? <> · <span className="num">{car.km.toLocaleString("en")}</span> كم</> : null}{car.changed ? " · 🛢 تغيير زيت" : ""}</div>
    </div>
  );
}
