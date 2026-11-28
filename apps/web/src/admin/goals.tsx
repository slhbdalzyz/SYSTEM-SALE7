// The month's and the day's sales targets: how far along, where the pace says it will land,
// and setting them.
import { useEffect, useState } from "react";
import { formatMoney, type SalesGoals } from "@pos/shared";
import type { Call } from "./Admin";
import { GoalBar } from "./charts";
import { local } from "./reportKit";

interface Totals { totalMinor: number; salesCount: number }
interface Forecast { projectedMinor: number; daysGone: number; daysInMonth: number }

/** The target for this branch if it has its own, else the shop's (only when looking at the whole shop or the only branch). */
export function monthGoal(g: SalesGoals, storeId?: string | null) {
  if (storeId && g.byStore[storeId]) return g.byStore[storeId];
  return g.monthlyMinor;
}

export function GoalCard({ call, storeId, stores = [], editable = true }: { call: Call; storeId?: string | null; stores?: { id: string; name: string }[]; editable?: boolean }) {
  const [g, setG] = useState<SalesGoals | null>(null);
  const [month, setMonth] = useState<Totals | null>(null);
  const [day, setDay] = useState<Totals | null>(null);
  const [fc, setFc] = useState<Forecast | null>(null);
  const [edit, setEdit] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const today = local();
  const first = `${today.slice(0, 7)}-01`;
  const sid = storeId ? `&storeId=${storeId}` : "";
  useEffect(() => {
    call<{ settings: { goals?: SalesGoals } }>("/settings").then((r) => setG(r.settings.goals ?? { monthlyMinor: 0, dailyMinor: 0, byStore: {} })).catch(() => setG(null));
    call<Totals>(`/reports/totals?from=${first}&to=${today}${sid}`).then(setMonth).catch(() => setMonth(null));
    call<Totals>(`/reports/totals?from=${today}&to=${today}${sid}`).then(setDay).catch(() => setDay(null));
    call<Forecast>(`/reports/forecast${storeId ? `?storeId=${storeId}` : ""}`).then(setFc).catch(() => setFc(null));
  }, [call, first, today, sid, storeId]);
  if (!g) return null;
  const mg = monthGoal(g, storeId);
  const daysIn = fc?.daysInMonth ?? new Date(Number(today.slice(0, 4)), Number(today.slice(5, 7)), 0).getDate();
  const gone = Number(today.slice(8));
  // How much of today is gone, by the shop's usual opening hours (8 in the morning to 11 at night).
  const hour = Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Africa/Tripoli", hour: "2-digit", hour12: false }).format(new Date())) % 24;
  const dayGone = Math.min(1, Math.max(0, (hour - 8) / 15));

  if (!editable && !mg && !g.dailyMinor) return null;
  if (edit) return <GoalForm g={g} storeId={storeId} stores={stores} call={call} done={(n) => { if (n) setG(n); setEdit(false); }} onError={setError} error={error} />;
  return (
    <div className="card panel stack">
      <div className="panel-head"><b>🎯 الهدف</b><span className="spacer" />{editable && <button className="ghost small" onClick={() => setEdit(true)}>{mg || g.dailyMinor ? "✏️ غيّر" : "+ حط هدف"}</button>}</div>
      {!mg && !g.dailyMinor && <div className="muted">حط هدف للشهر أو لليوم، ويبانلك هنا قداش وصلت، وهل المعدل هذا يوصلك ليه.</div>}
      {mg > 0 && month && <GoalBar label="هذا الشهر" now={month.totalMinor} goal={mg} forecast={fc?.projectedMinor} elapsed={(gone - 1 + dayGone) / daysIn} fmt={formatMoney} />}
      {g.dailyMinor > 0 && day && <GoalBar label="اليوم" now={day.totalMinor} goal={g.dailyMinor} elapsed={dayGone} fmt={formatMoney} />}
    </div>
  );
}

function GoalForm({ g, storeId, stores, call, done, onError, error }: {
  g: SalesGoals; storeId?: string | null; stores: { id: string; name: string }[]; call: Call;
  done: (g: SalesGoals | null) => void; onError: (e: string | null) => void; error: string | null;
}) {
  const din = (m: number) => (m ? String(m / 1000) : "");
  const [month, setMonth] = useState(din(g.monthlyMinor));
  const [day, setDay] = useState(din(g.dailyMinor));
  const [branch, setBranch] = useState<Record<string, string>>(Object.fromEntries(stores.map((s) => [s.id, din(g.byStore[s.id] ?? 0)])));
  const minor = (v: string) => Math.max(0, Math.round(Number(v.replace(",", ".")) * 1000) || 0);
  return (
    <form className="card panel stack" onSubmit={async (e) => {
      e.preventDefault();
      onError(null);
      try {
        const byStore = Object.fromEntries(Object.entries(branch).map(([k, v]) => [k, minor(v)]).filter(([, v]) => (v as number) > 0));
        const r = await call<{ goals: SalesGoals }>("/settings/goals", { method: "PATCH", body: { monthlyMinor: minor(month), dailyMinor: minor(day), byStore } });
        done(r.goals);
      } catch (x) {
        onError((x as Error).message);
      }
    }}>
      <div className="panel-head"><b>🎯 هدف المبيعات</b></div>
      <div className="grid-2">
        <label>هدف الشهر (د.ل)<input inputMode="decimal" value={month} onChange={(e) => setMonth(e.target.value)} placeholder="مثلاً 50000" /></label>
        <label>هدف اليوم (د.ل)<input inputMode="decimal" value={day} onChange={(e) => setDay(e.target.value)} placeholder="مثلاً 2000" /></label>
      </div>
      {stores.length > 1 && (
        <>
          <small className="muted">ولكل فرع هدف شهري خاص بيه (اختياري): يطلع لما تختار الفرع.</small>
          <div className="grid-2">{stores.map((s) => <label key={s.id}>{s.name}<input inputMode="decimal" value={branch[s.id] ?? ""} onChange={(e) => setBranch({ ...branch, [s.id]: e.target.value })} /></label>)}</div>
        </>
      )}
      {error && <div className="error">{error}</div>}
      <div className="row"><button className="primary">حفظ</button><button type="button" onClick={() => done(null)}>إلغاء</button><span className="spacer" />{(g.monthlyMinor > 0 || g.dailyMinor > 0) && <button type="button" className="ghost danger" onClick={() => { setMonth(""); setDay(""); setBranch({}); }}>امسح الأهداف</button>}</div>
    </form>
  );
}
