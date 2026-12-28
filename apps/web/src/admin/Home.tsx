import { OpenShifts } from "./ShiftCard";
import { useEffect, useState, type ReactNode } from "react";
import { HOME_WIDGETS, formatMoney, formatQty, type HomeLayout, type HomeWidget } from "@pos/shared";
import type { Call } from "./Admin";
import type { Dashboard } from "../owner/Owner";
import { ChartSkeleton, Heatmap, RankBars, Sparkline, TimeChart } from "./charts";
import { DrillDialog, type Drill } from "./drill";
import { GoalCard } from "./goals";
import { Board } from "./Board";
import { addDays, dmy, local } from "./reportKit";
import { PinnedReports } from "./Insights";
import { CountUp } from "../motion";
import type { ReportFav } from "@pos/shared";

const DAYS = ["الأحد", "الاثنين", "الثلاثاء", "الأربعاء", "الخميس", "الجمعة", "السبت"];

/** What the charts on the home page draw from: this month and the one before, day by day. */
interface HomePeriod {
  from: string; to: string;
  series: { day: string; totalMinor: number; profitMinor: number; salesCount: number }[];
  heat: { dow: number; hour: number; sales_count: number; total_minor: number }[];
  topProducts: { product_id: string; name: string; weighted: boolean; qty_milli: number; total_minor: number; profit_minor: number }[];
}
const WIDGET_NAMES: Record<HomeWidget, string> = {
  kpis: "أرقام اليوم", goal: "🎯 الهدف", pinned: "📌 التقارير المثبتة", week: "آخر 7 أيام", attention: "🔔 اللي يحتاج انتباهك",
  month: "الشهر هذا مقابل اللي قبله", heat: "أوقات الزحمة", top: "الأكثر مبيعاً هذا الشهر", lowStock: "أصناف قربت تخلص", shifts: "الورديات المفتوحة",
};
/** The standard page, before the owner arranges it. */
const DEFAULT: HomeLayout = [
  { id: "kpis", hidden: false }, { id: "goal", hidden: false }, { id: "pinned", hidden: false }, { id: "week", hidden: false }, { id: "attention", hidden: false },
  { id: "month", hidden: false }, { id: "heat", hidden: true }, { id: "top", hidden: true }, { id: "lowStock", hidden: false }, { id: "shifts", hidden: false },
];
/** The saved order, with any piece added since put at the end (shown) so nothing goes missing. */
function merge(saved: HomeLayout): HomeLayout {
  if (!saved.length) return DEFAULT;
  const have = new Set(saved.map((w) => w.id));
  return [...saved, ...HOME_WIDGETS.filter((id) => !have.has(id)).map((id) => ({ id, hidden: false }))];
}
const WIDE: HomeWidget[] = ["kpis", "pinned", "goal"];

/** The owner's first screen: today against yesterday, the week, the month, and what needs attention, in the owner's order. */
export function Home({ call, storeId, userName, open, openReport }: { call: Call; storeId: string; userName: string; open: (tab: "reports" | "purchasing" | "products" | "alerts" | "customers" | "settings" | "devices" | "staff" | "paper" | "zakat") => void; openReport?: (f: ReportFav) => void }) {
  const [d, setD] = useState<Dashboard | null>(null);
  const [expiring, setExpiring] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [start, setStart] = useState<Onboarding | null>(null);
  const [period, setPeriod] = useState<HomePeriod | null>(null);
  const [layout, setLayout] = useState<HomeLayout>(DEFAULT);
  const [arrange, setArrange] = useState(false);
  const [board, setBoard] = useState(false);
  const [drill, setDrill] = useState<Drill | null>(null);
  const [hideStart, setHideStart] = useState(() => {
    try {
      return localStorage.getItem("pos.hideStart") === "1";
    } catch {
      return false;
    }
  });
  useEffect(() => void call<Onboarding>("/onboarding").then(setStart).catch(() => setStart(null)), [call]);
  useEffect(() => void call<{ settings: { homeLayout?: HomeLayout } }>("/settings").then((r) => setLayout(merge(r.settings.homeLayout ?? []))).catch(() => undefined), [call]);
  const [hawl, setHawl] = useState<{ daysLeft: number; label: string; remind: number } | null>(null);
  // Only the owner can read it; for everyone else the call fails quietly and nothing shows.
  useEffect(() => void call<{ hawl: { daysLeft: number; label: string }; settings: { remindDays: number } }>("/zakat/settings").then((r) => setHawl({ ...r.hawl, remind: r.settings.remindDays })).catch(() => setHawl(null)), [call]);
  const [tick, setTick] = useState(0);
  const today = local();
  const monthStart = `${today.slice(0, 7)}-01`;
  const prevStart = `${addDays(monthStart, -1).slice(0, 7)}-01`;
  useEffect(() => {
    call<Dashboard>(`/dashboard?storeId=${storeId}`).then(setD).catch((e) => setError((e as Error).message));
    call<unknown[]>(`/stock/expiring?storeId=${storeId}&days=7`).then((r) => setExpiring(r.length)).catch(() => setExpiring(null));
    // Without the reports the charts just don't show.
    call<HomePeriod>(`/reports/period?from=${prevStart}&to=${today}&storeId=${storeId}`).then(setPeriod).catch(() => setPeriod(null));
  }, [call, storeId, tick, prevStart, today]);
  if (error) return <div className="error">{error}</div>;
  if (!d) return <ChartSkeleton kpis={4} height={240} />;

  const t = d.today;
  const vs = t.yesterdayUntilNowMinor ? Math.round(((t.totalMinor - t.yesterdayUntilNowMinor) / t.yesterdayUntilNowMinor) * 100) : null;
  const hour = new Date().getHours();
  const hello = hour < 12 ? "صباح الخير" : "مساء الخير";
  const dateLabel = `${DAYS[new Date(`${d.date}T12:00:00Z`).getUTCDay()]} ${d.date.split("-").reverse().join("/")}`;
  const last = (n: number, f: (x: HomePeriod["series"][number]) => number) => period?.series.slice(-n).map(f);
  const saveLayout = async (next: HomeLayout) => {
    setLayout(next);
    try {
      await call("/settings/home-layout", { method: "PUT", body: next });
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const widgets: Record<HomeWidget, () => ReactNode> = {
    kpis: () => (
      <div className="kpis kpis-hero">
        <div className="kpi hero">
          <span>مبيعات اليوم</span>
          <b className="num"><CountUp value={t.totalMinor} format={formatMoney} /></b>
          <small>
            {vs === null ? "ما فيش مبيعات أمس لنفس الوقت" : <><span className={vs >= 0 ? "up" : "down"}>{vs >= 0 ? "▲" : "▼"} {Math.abs(vs)}%</span> عن أمس لنفس الساعة ({formatMoney(t.yesterdayUntilNowMinor)})</>}
          </small>
          {period && <Sparkline values={last(14, (x) => x.totalMinor)!} color="#ffffff" label="المبيعات آخر 14 يوم" width={140} />}
        </div>
        <div className="kpi"><span className="muted">الفواتير</span><b className="num"><CountUp value={t.salesCount} /></b><small className="muted">متوسط {formatMoney(t.avgMinor)}</small>{period && <Sparkline values={last(14, (x) => x.salesCount)!} color="var(--c3)" label="الفواتير آخر 14 يوم" />}</div>
        <div className="kpi"><span className="muted">ربح اليوم</span><b className="num ok"><CountUp value={t.profitMinor} format={formatMoney} /></b><small className="muted">بعد المصروفات {formatMoney(t.netMinor)}</small>{period && <Sparkline values={last(14, (x) => x.profitMinor)!} color="var(--c2)" label="الربح آخر 14 يوم" />}</div>
        <div className="kpi"><span className="muted">هذا الشهر</span><b className="num"><CountUp value={d.month.totalMinor} format={formatMoney} /></b><small className="muted">صافي الربح {formatMoney(d.month.netMinor)}</small>{period && <Sparkline values={period.series.filter((x) => x.day >= monthStart).map((x) => x.totalMinor)} label="مبيعات الشهر يوم بيوم" />}</div>
      </div>
    ),
    goal: () => <GoalCard call={call} storeId={storeId} />,
    pinned: () => (openReport ? <PinnedReports call={call} storeId={storeId} openFav={openReport} /> : null),
    week: () => {
      const wk = period ? period.series.slice(-7) : null;
      const before = period ? period.series.slice(-14, -7) : null;
      return (
        <div className="card panel">
          <div className="panel-head"><b>آخر 7 أيام</b><span className="spacer" /><button className="ghost" onClick={() => open("reports")}>كل التقارير ←</button></div>
          {wk && before && before.length === 7 ? (
            <TimeChart name="آخر 7 أيام" data={wk.map((w) => ({ label: DAYS[new Date(`${w.day}T12:00:00Z`).getUTCDay()].replace("ال", ""), title: `${DAYS[new Date(`${w.day}T12:00:00Z`).getUTCDay()]} ${dmy(w.day)}`, values: [w.totalMinor, w.profitMinor] }))}
              names={["المبيعات", "الربح"]} fmt={formatMoney} height={240}
              compare={{ name: "الأسبوع اللي قبله", values: before.map((x) => x.totalMinor), labels: before.map((x) => dmy(x.day)) }}
              onPick={(i) => setDrill({ kind: "invoices", title: `فواتير ${dmy(wk[i].day)}`, from: wk[i].day, to: wk[i].day, storeId })} />
          ) : (
            <TimeChart data={d.week.map((w) => ({ label: DAYS[new Date(`${w.day}T12:00:00Z`).getUTCDay()].replace("ال", ""), values: [w.totalMinor, w.profitMinor] }))} names={["المبيعات", "الربح"]} fmt={formatMoney} height={240} />
          )}
        </div>
      );
    },
    attention: () => (
      <div className="stack">
        <button className="attn" onClick={() => open("alerts")}>
          <span className="attn-icon">🔔</span><span><b>{d.unreadAlerts}</b> تنبيه جديد</span>
        </button>
        <button className={`attn ${d.lowStock.count ? "warn" : ""}`} onClick={() => open("purchasing")}>
          <span className="attn-icon">📉</span><span><b>{d.lowStock.count}</b> صنف قرب يخلص</span>
        </button>
        <button className={`attn ${expiring ? "bad" : ""}`} onClick={() => open("reports")}>
          <span className="attn-icon">⏳</span><span><b>{expiring ?? "—"}</b> صنف صلاحيته تنتهي خلال أسبوع</span>
        </button>
        <button className="attn" onClick={() => open("customers")}>
          <span className="attn-icon">👥</span><span>ديون العملاء <b className="num">{formatMoney(d.customersOweMinor)}</b></span>
        </button>
        <button className="attn" onClick={() => open("purchasing")}>
          <span className="attn-icon">🚚</span><span>علينا للموردين <b className="num">{formatMoney(d.weOweMinor)}</b></span>
        </button>
      </div>
    ),
    month: () => {
      if (!period) return null;
      // Running totals: this month day by day against the same day of the month before.
      const cum = (rows: HomePeriod["series"]) => rows.reduce<number[]>((a, x) => [...a, (a[a.length - 1] ?? 0) + x.totalMinor], []);
      const now = cum(period.series.filter((x) => x.day >= monthStart));
      const prevRows = period.series.filter((x) => x.day < monthStart);
      const before = cum(prevRows);
      const daysIn = new Date(Number(today.slice(0, 4)), Number(today.slice(5, 7)), 0).getDate();
      const n = Math.max(now.length, Math.min(daysIn, before.length));
      return (
        <div className="card panel">
          <div className="panel-head"><b>الشهر هذا مقابل اللي قبله</b><small className="muted">مجموع متراكم يوم بيوم</small></div>
          <TimeChart name="الشهر هذا مقابل اللي قبله" fmt={formatMoney} names={["الشهر هذا"]}
            data={Array.from({ length: n }, (_, i) => ({ label: String(i + 1), title: `يوم ${i + 1}`, values: [now[i] ?? NaN] }))}
            compare={{ name: "الشهر اللي فات", values: Array.from({ length: n }, (_, i) => before[i] ?? null), labels: Array.from({ length: n }, (_, i) => (prevRows[i] ? dmy(prevRows[i].day) : "")) }} />
        </div>
      );
    },
    heat: () => (period ? (
      <div className="card panel">
        <div className="panel-head"><b>أوقات الزحمة</b><small className="muted">من {dmy(period.from)}</small></div>
        <Heatmap cells={period.heat} fmt={formatMoney} onPick={(dow, h) => setDrill({ kind: "invoices", title: `فواتير أيام ${DAYS[dow]} الساعة ${String(h).padStart(2, "0")}:00`, from: period.from, to: period.to, storeId, params: { dow, hour: h } })} />
      </div>
    ) : null),
    top: () => <TopThisMonth call={call} storeId={storeId} from={monthStart} to={today} />,
    lowStock: () => (
      <div className="card panel">
        <div className="panel-head"><b>أصناف قربت تخلص</b></div>
        {d.lowStock.items.length === 0 ? <div className="muted">ما فيش نواقص.</div> : (
          <table><tbody>{d.lowStock.items.map((p) => (
            <tr key={`${p.id}-${p.storeName}`}><td>{p.name}</td><td><span className={p.stockMilli <= 0 ? "badge bad" : "badge off"}><span className="num">{formatQty(p.stockMilli, p.weighted)}</span></span></td><td className="muted num">الحد {formatQty(p.minMilli, p.weighted)}</td></tr>
          ))}</tbody></table>
        )}
      </div>
    ),
    shifts: () => (
      <div className="card panel">
        <div className="panel-head"><b>الورديات المفتوحة (كل الفروع)</b></div>
        <OpenShifts call={call} onChanged={() => setTick((t) => t + 1)} />
      </div>
    ),
  };

  return (
    <div className="stack">
      <div className="hello">
        <div>
          <h2>{hello} يا {userName.split(" ")[0]} 👋</h2>
          <span className="muted">{dateLabel}</span>
        </div>
        <span className="spacer" />
        <button className="primary" onClick={() => open("purchasing")}>+ فاتورة توريد</button>
        <button onClick={() => open("products")}>+ بطاقة صنف</button>
        <button onClick={() => open("reports")}>📊 التقارير</button>
        <button onClick={() => setBoard(true)} title="أرقام اليوم كبار، تتحدث وحدها كل دقيقة">📺 شاشة كبيرة</button>
        <button className="ghost" onClick={() => setArrange(!arrange)}>{arrange ? "✓ خلصت" : "✏️ رتّب اللوحة"}</button>
      </div>

      {hawl && hawl.daysLeft <= Math.max(hawl.remind, 7) && (
        <div className="notice" style={{ cursor: "pointer" }} onClick={() => open("zakat")}>
          🕌 حول الزكاة {hawl.daysLeft === 0 ? "اليوم" : `بعد ${hawl.daysLeft} يوم`} ({hawl.label}). <u>ابدأ جرد الزكاة واحسبها</u>
        </div>
      )}

      {start && !hideStart && <GettingStarted s={start} open={open} hide={() => {
        setHideStart(true);
        try {
          localStorage.setItem("pos.hideStart", "1");
        } catch {
          /* private mode */
        }
      }} />}

      {arrange && <Arrange layout={layout} save={saveLayout} />}

      <div className="home-grid">
        {layout.filter((w) => !w.hidden).map((w) => {
          const el = widgets[w.id]();
          return el ? <div key={w.id} className={`home-cell ${WIDE.includes(w.id) ? "wide" : ""}`}>{el}</div> : null;
        })}
      </div>
      {board && <Board call={call} storeId={storeId} onClose={() => setBoard(false)} />}
      {drill && <DrillDialog d={drill} call={call} onClose={() => setDrill(null)} />}
    </div>
  );
}

/** The home page's pieces: drag them (or ▲▼ on a phone) into order, and hide the ones not wanted. */
function Arrange({ layout, save }: { layout: HomeLayout; save: (l: HomeLayout) => Promise<void> }) {
  const [drag, setDrag] = useState<number | null>(null);
  const move = (from: number, to: number) => {
    if (to < 0 || to >= layout.length || from === to) return;
    const n = [...layout];
    const [x] = n.splice(from, 1);
    n.splice(to, 0, x);
    void save(n);
  };
  return (
    <div className="card panel stack">
      <div className="panel-head"><b>✏️ رتّب اللوحة</b><small className="muted">اسحب القطعة لمكانها، أو استعمل ▲▼. اللي تخفيه يرجع وقت ما تبي.</small><span className="spacer" /><button className="ghost small" onClick={() => void save(DEFAULT)}>رجّع الأصلي</button></div>
      <div className="arrange">
        {layout.map((w, i) => (
          <div key={w.id} className={`arrange-row ${w.hidden ? "off" : ""} ${drag === i ? "dragging" : ""}`} draggable
            onDragStart={() => setDrag(i)} onDragEnd={() => setDrag(null)}
            onDragOver={(e) => e.preventDefault()} onDrop={() => { if (drag !== null) move(drag, i); setDrag(null); }}>
            <span className="arrange-grip" aria-hidden>⋮⋮</span>
            <span className="arrange-name">{WIDGET_NAMES[w.id]}</span>
            <button className="ghost small" disabled={i === 0} onClick={() => move(i, i - 1)} aria-label="فوق">▲</button>
            <button className="ghost small" disabled={i === layout.length - 1} onClick={() => move(i, i + 1)} aria-label="تحت">▼</button>
            <label className="check"><input type="checkbox" checked={!w.hidden} onChange={(e) => void save(layout.map((x, j) => (j === i ? { ...x, hidden: !e.target.checked } : x)))} /> تبان</label>
          </div>
        ))}
      </div>
    </div>
  );
}

/** The items that sold most this month, by money. */
function TopThisMonth({ call, storeId, from, to }: { call: Call; storeId: string; from: string; to: string }) {
  const [rows, setRows] = useState<HomePeriod["topProducts"] | null>(null);
  useEffect(() => void call<HomePeriod>(`/reports/period?from=${from}&to=${to}&storeId=${storeId}`).then((r) => setRows(r.topProducts)).catch(() => setRows(null)), [call, storeId, from, to]);
  if (!rows) return null;
  return (
    <div className="card panel">
      <div className="panel-head"><b>الأكثر مبيعاً هذا الشهر</b></div>
      <RankBars name="الأكثر مبيعاً هذا الشهر" rows={rows.slice(0, 8).map((p) => ({ key: p.product_id, label: p.name, value: p.total_minor, note: `${formatQty(p.qty_milli, p.weighted)} ${p.weighted ? "كغ" : "قطعة"} · ربح ${formatMoney(p.profit_minor)}` }))} fmt={formatMoney} />
    </div>
  );
}

interface Onboarding { businessType: string; steps: Record<"settings" | "products" | "purchases" | "devices" | "staff" | "sales", boolean> }

/** A new shop's first steps, each one a button to the screen that does it; it goes away once done. */
function GettingStarted({ s, open, hide }: { s: Onboarding; open: (tab: "settings" | "products" | "purchasing" | "devices" | "staff" | "paper") => void; hide: () => void }) {
  const steps: { done: boolean; title: string; hint: string; go: () => void }[] = [
    { done: s.steps.settings, title: "بيانات المحل", hint: "العنوان والهاتف والشعار تطلع في الفاتورة", go: () => open("settings") },
    { done: s.steps.products, title: "ضيف أصنافك", hint: "بطاقة صنف لكل صنف، والباركود يتعمل تلقائياً", go: () => open("products") },
    { done: s.steps.purchases, title: "أول فاتورة توريد", hint: "الكميات والتكلفة وأسعار البيع مرة وحدة", go: () => open("purchasing") },
    { done: s.steps.devices, title: "اعتمد جهاز الكاشير", hint: "هذا الكمبيوتر أو أي جهاز تاني", go: () => open("devices") },
    { done: s.steps.staff, title: "ضيف الكاشيرات", hint: "كل واحد برقم سري وصلاحياته", go: () => open("staff") },
  ];
  const done = steps.filter((x) => x.done).length;
  if (done === steps.length) return null;
  return (
    <div className="card stack getting-started">
      <div className="row">
        <b>🚀 خطوات البداية</b>
        <span className="muted">{done} من {steps.length}</span>
        <span className="spacer" />
        <button className="ghost" onClick={hide}>إخفاء</button>
      </div>
      <div className="progress"><span style={{ width: `${(done / steps.length) * 100}%` }} /></div>
      {!s.steps.products && (
        <button className="paper-cta" onClick={() => open("paper")}>
          📒 <b>كنت تخدم بالدفتر؟</b> دخّل أصنافك وكمياتها وديون العملاء من ملف Excel مرة وحدة، وابدأ اليوم ←
        </button>
      )}
      <div className="start-steps">
        {steps.map((x, i) => (
          <button key={x.title} className={x.done ? "done" : ""} onClick={x.go}>
            <span className="start-n">{x.done ? "✓" : i + 1}</span>
            <span><b>{x.title}</b><small>{x.hint}</small></span>
          </button>
        ))}
      </div>
    </div>
  );
}
