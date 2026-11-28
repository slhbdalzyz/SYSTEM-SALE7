// The big screen for the office or a TV: today's numbers in large type, the day hour by hour
// against the same day last week, the targets, and what sells most today. Refreshes every minute.
import { useEffect, useRef, useState } from "react";
import { METHOD_LABELS, formatMoney, type SalesGoals } from "@pos/shared";
import type { Call } from "./Admin";
import { Donut, GoalBar, RankBars, TimeChart } from "./charts";
import { addDays, local } from "./reportKit";
import { monthGoal } from "./goals";

interface Day {
  summary: { salesCount: number; totalMinor: number; grossProfitMinor: number; avgMinor: number };
  byHour: { hour: number; sales_count: number; total_minor: number }[];
  byMethod: Record<string, number>;
  topProducts: { product_id: string; name: string; total_minor: number; qty_milli: number }[];
}
const DAYS = ["الأحد", "الاثنين", "الثلاثاء", "الأربعاء", "الخميس", "الجمعة", "السبت"];
const PAY: Record<string, string> = { ...METHOD_LABELS, cash: "نقدي" };
const libyaHour = () => Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Africa/Tripoli", hour: "2-digit", hour12: false }).format(new Date())) % 24;
const clock = new Intl.DateTimeFormat("en-GB", { timeZone: "Africa/Tripoli", hour: "2-digit", minute: "2-digit", hour12: false });

export function Board({ call, storeId, onClose }: { call: Call; storeId: string; onClose: () => void }) {
  const [today, setToday] = useState<Day | null>(null);
  const [week, setWeek] = useState<Day | null>(null);
  const [month, setMonth] = useState<number | null>(null);
  const [goals, setGoals] = useState<SalesGoals | null>(null);
  const [now, setNow] = useState(new Date());
  const [updated, setUpdated] = useState<Date | null>(null);
  const [profit, setProfit] = useState(() => {
    try {
      return localStorage.getItem("pos.boardProfit") === "1";
    } catch {
      return false;
    }
  });
  const box = useRef<HTMLDivElement>(null);
  const day = local(now);

  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(t);
  }, []);
  useEffect(() => {
    let live = true;
    const load = async () => {
      const d = local();
      const ago = addDays(d, -7);
      const sid = `&storeId=${storeId}`;
      try {
        const [a, b, m] = await Promise.all([
          call<Day>(`/reports/period?from=${d}&to=${d}${sid}`),
          call<Day>(`/reports/period?from=${ago}&to=${ago}${sid}`),
          call<{ totalMinor: number }>(`/reports/totals?from=${d.slice(0, 7)}-01&to=${d}${sid}`),
        ]);
        if (!live) return;
        setToday(a);
        setWeek(b);
        setMonth(m.totalMinor);
        setUpdated(new Date());
      } catch {
        /* the next minute tries again */
      }
    };
    void load();
    call<{ settings: { goals?: SalesGoals } }>("/settings").then((r) => live && setGoals(r.settings.goals ?? null)).catch(() => undefined);
    const t = setInterval(load, 60_000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [call, storeId]);
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === "Escape" && !document.fullscreenElement && onClose();
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [onClose]);

  const hour = libyaHour();
  // Running total hour by hour: today up to now, the same day last week all day.
  const run = (d: Day | null, upto: number) => {
    let acc = 0;
    return Array.from({ length: 24 }, (_, h) => {
      acc += d?.byHour.find((x) => x.hour === h)?.total_minor ?? 0;
      return h <= upto ? acc : NaN;
    });
  };
  const hours = [...(today?.byHour ?? []), ...(week?.byHour ?? [])].map((x) => x.hour);
  const h0 = hours.length ? Math.min(...hours, hour) : 8;
  const h1 = Math.max(hour, ...(week?.byHour.map((x) => x.hour) ?? [hour]));
  const t = run(today, hour);
  const w = run(week, 23);
  const weekNow = w[hour] ?? 0;
  const vs = weekNow ? Math.round(((today?.summary.totalMinor ?? 0) - weekNow) / weekNow * 100) : null;
  const mg = goals ? monthGoal(goals, storeId) : 0;
  const daysIn = new Date(Number(day.slice(0, 4)), Number(day.slice(5, 7)), 0).getDate();
  const dayGone = Math.min(1, Math.max(0, (hour - 8) / 15));

  return (
    <div className="board" ref={box} role="dialog" aria-label="الشاشة الكبيرة">
      <header className="board-top">
        <div>
          <b className="board-clock num">{clock.format(now)}</b>
          <span className="muted"> {DAYS[new Date(`${day}T12:00:00Z`).getUTCDay()]} {day.split("-").reverse().join("/")}</span>
        </div>
        <span className="spacer" />
        <span className="muted small">{updated ? `تحدّث ${clock.format(updated)} · كل دقيقة` : "جاري التحميل…"}</span>
        <button className="ghost" onClick={() => {
          const n = !profit;
          setProfit(n);
          try {
            localStorage.setItem("pos.boardProfit", n ? "1" : "0");
          } catch {
            /* private window */
          }
        }} title="الشاشة تبان للخدامة والزباين؟ خلّي الربح مخفي">{profit ? "🙈 خبّي الربح" : "👁 ورّي الربح"}</button>
        <button className="ghost" onClick={() => (document.fullscreenElement ? void document.exitFullscreen() : void box.current?.requestFullscreen?.())}>⛶ ملء الشاشة</button>
        <button className="ghost" onClick={() => { if (document.fullscreenElement) void document.exitFullscreen(); onClose(); }}>✕ قفل</button>
      </header>
      <div className="board-kpis">
        <div className="board-kpi hero">
          <span>مبيعات اليوم</span>
          <b className="num">{formatMoney(today?.summary.totalMinor ?? 0)}</b>
          <small>{vs === null ? "ما فيش بيع نفس اليوم الأسبوع اللي فات لنفس الساعة" : <><span className={vs >= 0 ? "up" : "down"}>{vs >= 0 ? "▲" : "▼"} {Math.abs(vs)}%</span> عن {DAYS[new Date(`${day}T12:00:00Z`).getUTCDay()]} اللي فات لنفس الساعة</>}</small>
        </div>
        <div className="board-kpi"><span>الفواتير</span><b className="num">{today?.summary.salesCount ?? 0}</b></div>
        <div className="board-kpi"><span>متوسط الفاتورة</span><b className="num">{formatMoney(today?.summary.avgMinor ?? 0)}</b></div>
        {profit && <div className="board-kpi"><span>ربح اليوم</span><b className="num ok">{formatMoney(today?.summary.grossProfitMinor ?? 0)}</b></div>}
        {month !== null && <div className="board-kpi"><span>هذا الشهر</span><b className="num">{formatMoney(month)}</b></div>}
      </div>
      <div className="board-grid">
        <div className="card panel board-main">
          <div className="panel-head"><b>اليوم ساعة بساعة (متراكم)</b></div>
          <TimeChart name="اليوم ساعة بساعة" fmt={formatMoney} names={["اليوم"]} height={300}
            data={Array.from({ length: h1 - h0 + 1 }, (_, i) => ({ label: `${h0 + i}`, title: `لين الساعة ${String(h0 + i + 1).padStart(2, "0")}:00`, values: [t[h0 + i]] }))}
            compare={{ name: "نفس اليوم الأسبوع اللي فات", values: w.slice(h0, h1 + 1) }} />
        </div>
        <div className="stack">
          {(mg > 0 || (goals?.dailyMinor ?? 0) > 0) && (
            <div className="card panel stack">
              <div className="panel-head"><b>🎯 الهدف</b></div>
              {(goals?.dailyMinor ?? 0) > 0 && <GoalBar label="اليوم" now={today?.summary.totalMinor ?? 0} goal={goals!.dailyMinor} elapsed={dayGone} fmt={formatMoney} />}
              {mg > 0 && month !== null && <GoalBar label="الشهر" now={month} goal={mg} elapsed={(Number(day.slice(8)) - 1 + dayGone) / daysIn} fmt={formatMoney} />}
            </div>
          )}
          <div className="card panel">
            <div className="panel-head"><b>الأكثر مبيعاً اليوم</b></div>
            <RankBars name="الأكثر مبيعاً اليوم" rows={(today?.topProducts ?? []).slice(0, 5).map((p) => ({ key: p.product_id, label: p.name, value: p.total_minor }))} fmt={formatMoney} />
          </div>
          <div className="card panel">
            <div className="panel-head"><b>طرق الدفع اليوم</b></div>
            <Donut name="طرق الدفع اليوم" items={Object.entries(today?.byMethod ?? {}).sort((a, b) => b[1] - a[1]).map(([k, v]) => ({ label: PAY[k] ?? k, value: v }))} fmt={formatMoney} />
          </div>
        </div>
      </div>
    </div>
  );
}
