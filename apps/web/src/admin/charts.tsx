import { useEffect, useRef, useState, type ReactNode } from "react";

/**
 * SVG charts for the reports, with no chart library.
 *
 * Colours: categorical hues come in a fixed order (never cycled, never by rank) and are CSS
 * variables, so the dark screen has its own steps (checked for colour blindness against each
 * surface). Values and labels wear the text colours, never the series colour.
 *
 * Every chart: a tooltip that follows the mouse or the finger, a tap that opens what is behind
 * a point (when the screen gives `onPick`), a table view, and saving it as a picture to send.
 */
export const SERIES = ["var(--c1)", "var(--c2)", "var(--c3)", "var(--c4)", "var(--c5)", "var(--c6)", "var(--c7)", "var(--c8)"] as const;
/** One hue, light to dark (dark to light on the dark screen): how much. */
export const SEQ = ["var(--s1)", "var(--s2)", "var(--s3)", "var(--s4)", "var(--s5)", "var(--s6)"] as const;
export const OTHER = "var(--c-other)";

function useWidth<T extends HTMLElement>(): [React.RefObject<T>, number] {
  const ref = useRef<T>(null);
  const [w, setW] = useState(600);
  useEffect(() => {
    if (!ref.current) return;
    const ro = new ResizeObserver(([e]) => setW(Math.max(220, Math.round(e.contentRect.width))));
    ro.observe(ref.current);
    return () => ro.disconnect();
  }, []);
  return [ref, w];
}

/** Round numbers for the value axis: 0 and 3–4 steps up to just above the max (and below a min under 0). */
export function ticks(max: number, min = 0): number[] {
  const span = Math.max(max, 0) - Math.min(min, 0);
  if (span <= 0) return [0];
  const raw = span / 4;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw)!;
  const out = [];
  const lo = Math.min(0, Math.floor(min / step) * step);
  for (let v = lo; v <= max + step * 0.001; v += step) out.push(Math.round(v * 1000) / 1000);
  if (out[out.length - 1] < max) out.push(out[out.length - 1] + step);
  return out;
}

export const short = (minor: number) => {
  const d = minor / 1000;
  if (Math.abs(d) >= 1e6) return `${(d / 1e6).toFixed(1)}م`;
  if (Math.abs(d) >= 1e3) return `${(d / 1e3).toFixed(Math.abs(d) >= 1e4 ? 0 : 1)}أ`;
  return String(Math.round(d));
};
const pctChange = (now: number, then: number) => (then ? Math.round(((now - then) / Math.abs(then)) * 100) : null);
const isTouch = (e: React.PointerEvent) => e.pointerType === "touch" || e.pointerType === "pen";

function Tip({ x, y, w, children }: { x: number; y: number; w: number; children: ReactNode }) {
  // Kept inside the chart: flips to the other side of the pointer near the edge.
  const flip = x > w * 0.6;
  return <div className="chart-tip" style={{ top: Math.max(0, y - 10), left: flip ? undefined : x + 12, right: flip ? w - x + 12 : undefined }}>{children}</div>;
}
function Change({ now, then, lowerIsBetter }: { now: number; then: number; lowerIsBetter?: boolean }) {
  const p = pctChange(now, then);
  if (p === null) return null;
  const good = lowerIsBetter ? p <= 0 : p >= 0;
  return <span className={`delta ${p === 0 ? "muted" : good ? "ok" : "bad"}`}>{p > 0 ? "▲" : p < 0 ? "▼" : "="} {Math.abs(p)}%</span>;
}

// ── The frame every chart sits in: table view, picture, and the "tap to open" hint ──────────────

export interface TableData { head: string[]; rows: (string | number)[][] }

/** The chart's toolbar (table / picture) and its table view; the picture leaves the toolbar out. */
function Shell({ name, table, children, className = "", hint }: { name: string; table?: TableData; children: ReactNode; className?: string; hint?: string }) {
  const [asTable, setAsTable] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const [busy, setBusy] = useState(false);
  return (
    <div className={`chart-shell ${className}`} ref={box}>
      <div className="chart-tools" data-noshot>
        {hint && !asTable && <span className="muted chart-hint">{hint}</span>}
        {table && <button className="ghost small" onClick={() => setAsTable(!asTable)} title={asTable ? "ارجع للرسم" : "اعرضها جدول"} aria-pressed={asTable}>{asTable ? "📈 رسم" : "▦ جدول"}</button>}
        <button className="ghost small" disabled={busy} title="احفظها صورة أو ابعثها" onClick={async () => {
          if (!box.current) return;
          setBusy(true);
          try {
            await shareChart(box.current, name);
          } finally {
            setBusy(false);
          }
        }}>📷 صورة</button>
      </div>
      {asTable && table ? <ChartTable t={table} /> : children}
    </div>
  );
}

function ChartTable({ t }: { t: TableData }) {
  return (
    <div className="chart-table">
      <table>
        <thead><tr>{t.head.map((h) => <th key={h}>{h}</th>)}</tr></thead>
        <tbody>{t.rows.map((r, i) => <tr key={i}>{r.map((c, j) => <td key={j} className={j ? "num" : ""}>{c}</td>)}</tr>)}</tbody>
      </table>
      {t.rows.length === 0 && <div className="muted">ما فيش بيانات</div>}
    </div>
  );
}

/** Copies every computed style onto the clone, so the picture looks like the screen. */
function inlineStyles(src: Element, dst: Element) {
  const cs = getComputedStyle(src);
  const svg = src instanceof SVGElement;
  // Lines drawn in with a dash animation are plain lines in the picture; the svg keeps its own size.
  const drawn = svg && src.classList.contains("draw");
  let css = "";
  for (let i = 0; i < cs.length; i++) {
    const p = cs[i];
    if (p.startsWith("animation") || p.startsWith("transition")) continue;
    if (drawn && p.startsWith("stroke-dash")) continue;
    if (src.tagName.toLowerCase() === "svg" && (p === "width" || p === "height" || p === "inline-size" || p === "block-size")) continue;
    css += `${p}:${cs.getPropertyValue(p)};`;
  }
  dst.setAttribute("style", css);
  if (drawn) dst.removeAttribute("pathLength");
  for (let i = 0; i < src.children.length; i++) if (dst.children[i]) inlineStyles(src.children[i], dst.children[i]);
}

/** The chart as a PNG at twice the size, with its name and the date on it. */
export async function chartPng(node: HTMLElement, title: string): Promise<Blob> {
  const w = Math.ceil(node.offsetWidth);
  const h = Math.ceil(node.offsetHeight);
  const clone = node.cloneNode(true) as HTMLElement;
  inlineStyles(node, clone);
  clone.querySelectorAll("[data-noshot]").forEach((e) => e.remove());
  const root = getComputedStyle(document.documentElement);
  const panel = root.getPropertyValue("--panel").trim() || "#fff";
  const ink = root.getPropertyValue("--ink").trim() || "#111";
  const muted = root.getPropertyValue("--muted").trim() || "#666";
  const font = getComputedStyle(document.body).fontFamily;
  const date = new Intl.DateTimeFormat("ar-LY-u-nu-latn", { timeZone: "Africa/Tripoli", dateStyle: "medium", timeStyle: "short" }).format(new Date());
  const pad = 18;
  const W = w + pad * 2;
  const H = h + 74;
  const wrap = document.createElement("div");
  wrap.setAttribute("xmlns", "http://www.w3.org/1999/xhtml");
  wrap.setAttribute("style", `width:${W}px;height:${H}px;box-sizing:border-box;padding:${pad}px;background:${panel};color:${ink};font-family:${font};direction:rtl`);
  const head = document.createElement("div");
  head.setAttribute("style", "font-weight:800;font-size:16px;margin-bottom:8px");
  head.textContent = title;
  const foot = document.createElement("div");
  foot.setAttribute("style", `color:${muted};font-size:11px;margin-top:6px`);
  foot.textContent = date;
  wrap.append(head, clone, foot);
  const xml = new XMLSerializer().serializeToString(wrap);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}"><foreignObject x="0" y="0" width="${W}" height="${H}">${xml}</foreignObject></svg>`;
  const img = new Image();
  img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  await img.decode();
  const canvas = document.createElement("canvas");
  canvas.width = W * 2;
  canvas.height = H * 2;
  const ctx = canvas.getContext("2d")!;
  ctx.scale(2, 2);
  ctx.drawImage(img, 0, 0, W, H);
  return new Promise((ok, no) => canvas.toBlob((b) => (b ? ok(b) : no(new Error("ما قدرناش نعمل الصورة"))), "image/png"));
}

/** On a phone: the share sheet (WhatsApp and the rest). On a computer: downloads the picture. */
export async function shareChart(node: HTMLElement, title: string) {
  const blob = await chartPng(node, title);
  const file = new File([blob], `${title.replace(/[\\/:*?"<>|]/g, "-")}.png`, { type: "image/png" });
  const nav = navigator as Navigator & { canShare?: (d: { files: File[] }) => boolean };
  if (nav.canShare?.({ files: [file] }) && matchMedia("(pointer: coarse)").matches) {
    try {
      await nav.share({ files: [file], title });
      return;
    } catch {
      /* closed the sheet: fall through to a download */
    }
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = file.name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Grey shapes in the place of a chart while its numbers load. */
export function ChartSkeleton({ height = 220, kpis = 0 }: { height?: number; kpis?: number }) {
  return (
    <div className="stack" aria-busy="true" aria-label="جاري التحميل">
      {kpis > 0 && <div className="kpis">{Array.from({ length: kpis }, (_, i) => <div key={i} className="kpi skel-kpi"><i className="skel" style={{ width: "50%" }} /><i className="skel" style={{ width: "75%", height: 22 }} /></div>)}</div>}
      <div className="card panel"><i className="skel" style={{ width: 140 }} /><div className="skel skel-chart" style={{ height }} /></div>
    </div>
  );
}

/**
 * Taps on a point: the mouse opens it at once; a finger first shows the tooltip, and a second tap
 * on the same point opens it.
 */
function usePick(onPick?: (i: number) => void) {
  const [hover, setHover] = useState<number | null>(null);
  const touched = useRef<number | null>(null);
  const down = (i: number, e: React.PointerEvent) => {
    if (!onPick) return setHover(i);
    if (isTouch(e) && touched.current !== i) {
      touched.current = i;
      setHover(i);
      return;
    }
    touched.current = null;
    onPick(i);
  };
  return { hover, setHover, down };
}

// ── Over time ───────────────────────────────────────────────────────────────────────────────────

export interface LinePoint { label: string; values: number[]; /** the full date, for the table and the tooltip */ title?: string }

/**
 * One value axis, one or more series over time (sales and profit share the same dinar scale).
 * The first series is an area, the rest lines. `compare` lays the period before under it as a
 * faint dashed line, with the gap shaded green where this period is ahead and red where behind.
 */
export function TimeChart({ data, names, fmt, height = 220, compare, onPick, goal, name }: {
  data: LinePoint[]; names: string[]; fmt: (n: number) => string; height?: number;
  compare?: { name: string; values: (number | null)[]; labels?: string[] };
  onPick?: (i: number) => void;
  /** A level to reach each day, drawn as a dashed line. */
  goal?: { value: number; label: string };
  name?: string;
}) {
  const [ref, w] = useWidth<HTMLDivElement>();
  const { hover, setHover, down } = usePick(onPick);
  const pad = { l: 44, r: 12, t: 12, b: 26 };
  const cmp = compare?.values ?? [];
  const finite = data.flatMap((d) => d.values).filter(Number.isFinite);
  const max = Math.max(0, ...finite, ...cmp.map((v) => v ?? 0), goal?.value ?? 0);
  const min = Math.min(0, ...finite);
  const ys = ticks(max, min);
  const top = ys[ys.length - 1] || 1;
  const bottom = ys[0];
  const iw = w - pad.l - pad.r;
  const ih = height - pad.t - pad.b;
  const x = (i: number) => pad.l + (data.length <= 1 ? iw / 2 : (i * iw) / (data.length - 1));
  const y = (v: number) => pad.t + ih - ((v - bottom) / (top - bottom || 1)) * ih;
  const path = (vals: (number | null)[]) => {
    let out = "";
    let pen = false;
    vals.forEach((v, i) => {
      if (v === null || v === undefined || !Number.isFinite(v)) return void (pen = false);
      out += `${pen ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)}`;
      pen = true;
    });
    return out;
  };
  const every = Math.max(1, Math.ceil(data.length / Math.max(1, Math.floor(iw / 56))));
  const s0 = data.map((d) => d.values[0] ?? NaN);
  const ok = (v: number | null | undefined): v is number => v !== null && v !== undefined && Number.isFinite(v);
  const show = (v: number | null | undefined) => (ok(v) ? fmt(v) : "—");
  // The gap between this period and the one before: one piece per stretch, split where they cross.
  const gaps: { d: string; up: boolean }[] = [];
  if (compare) {
    for (let i = 0; i < data.length - 1; i++) {
      const a0 = s0[i], a1 = s0[i + 1], b0 = cmp[i], b1 = cmp[i + 1];
      if (!ok(a0) || !ok(a1) || !ok(b0) || !ok(b1)) continue;
      const d0 = a0 - b0, d1 = a1 - b1;
      const seg = (xa: number, ya: number, yb: number, xb: number, yc: number, yd: number) => `M${xa},${y(ya)}L${xb},${y(yc)}L${xb},${y(yd)}L${xa},${y(yb)}Z`;
      if (d0 * d1 >= 0) gaps.push({ d: seg(x(i), a0, b0, x(i + 1), a1, b1), up: d0 + d1 >= 0 });
      else {
        const t = d0 / (d0 - d1);
        const xm = x(i) + t * (x(i + 1) - x(i));
        const vm = a0 + t * (a1 - a0);
        gaps.push({ d: `M${x(i)},${y(a0)}L${xm},${y(vm)}L${x(i)},${y(b0)}Z`, up: d0 > 0 });
        gaps.push({ d: `M${xm},${y(vm)}L${x(i + 1)},${y(a1)}L${x(i + 1)},${y(b1)}Z`, up: d1 > 0 });
      }
    }
  }
  const pointAt = (e: React.PointerEvent<SVGRectElement>) => {
    const bx = e.currentTarget.getBoundingClientRect();
    const i = Math.round(((e.clientX - bx.left) / bx.width) * (data.length - 1));
    return Math.min(data.length - 1, Math.max(0, i));
  };
  const allNames = compare ? [...names, compare.name] : names;
  const table: TableData = {
    head: ["", ...names, ...(compare ? [compare.name] : [])],
    rows: data.map((d, i) => [d.title ?? d.label, ...names.map((_, k) => { const v = d.values[k]; return v !== undefined && Number.isFinite(v) ? fmt(v) : "—"; }), ...(compare ? [cmp[i] === null || cmp[i] === undefined ? "—" : fmt(cmp[i]!)] : [])]),
  };
  const h = hover !== null ? data[hover] : null;
  return (
    <Shell name={name ?? names.join(" و ")} table={table} hint={onPick ? "اضغط على يوم تشوف فواتيره" : undefined}>
      <div className="chart" ref={ref} dir="ltr" onPointerLeave={(e) => !isTouch(e) && setHover(null)}>
        {allNames.length > 1 && <Legend names={names} ghost={compare?.name} />}
        <svg width={w} height={height} role="img" aria-label={name ?? names.join(" و ")} className="anim">
          {ys.map((v) => (
            <g key={v}>
              <line x1={pad.l} x2={w - pad.r} y1={y(v)} y2={y(v)} className={v === 0 ? "base" : "grid"} />
              <text x={pad.l - 6} y={y(v) + 4} textAnchor="end" className="axis">{short(v)}</text>
            </g>
          ))}
          {data.map((d, i) => (i % every === 0 || i === data.length - 1) && (
            <text key={i} x={x(i)} y={height - 8} textAnchor="middle" className="axis">{d.label}</text>
          ))}
          {gaps.map((g, i) => <path key={i} d={g.d} className={g.up ? "gap-up" : "gap-down"} />)}
          {data.length > 0 && !compare && s0.every(ok) && <path d={`${path(s0)}L${x(data.length - 1)},${y(0)}L${x(0)},${y(0)}Z`} fill={SERIES[0]} opacity={0.12} className="fade" />}
          {compare && <path d={path(cmp)} fill="none" className="ghost-line" />}
          {goal && goal.value > 0 && (
            <g>
              <line x1={pad.l} x2={w - pad.r} y1={y(goal.value)} y2={y(goal.value)} className="goal-line" />
              <text x={w - pad.r} y={y(goal.value) - 5} textAnchor="end" className="axis">{goal.label}</text>
            </g>
          )}
          {names.map((_, k) => <path key={k} d={path(data.map((d) => d.values[k] ?? null))} fill="none" stroke={SERIES[k]} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" pathLength={1} className="draw" />)}
          {data.length <= 1 && data.map((d, i) => names.map((_, k) => Number.isFinite(d.values[k] ?? NaN) && <circle key={`${i}-${k}`} cx={x(i)} cy={y(d.values[k] ?? 0)} r={4} fill={SERIES[k]} />))}
          {hover !== null && h && (
            <g>
              <line x1={x(hover)} x2={x(hover)} y1={pad.t} y2={pad.t + ih} className="cross" />
              {compare && cmp[hover] !== null && cmp[hover] !== undefined && <circle cx={x(hover)} cy={y(cmp[hover]!)} r={4} className="ghost-dot" />}
              {names.map((_, k) => ok(h.values[k]) && <circle key={k} cx={x(hover)} cy={y(h.values[k])} r={4.5} fill={SERIES[k]} stroke="var(--panel)" strokeWidth={2} />)}
            </g>
          )}
          <rect x={pad.l} y={pad.t} width={iw} height={ih} fill="transparent" style={{ cursor: onPick ? "pointer" : undefined, touchAction: "pan-y" }}
            onPointerMove={(e) => setHover(pointAt(e))}
            onPointerDown={(e) => down(pointAt(e), e)} />
        </svg>
        {hover !== null && h && (
          <Tip x={x(hover)} y={pad.t} w={w}>
            <b>{h.title ?? h.label}</b>
            {names.map((n, k) => <div key={n} className="tip-row"><i style={{ background: SERIES[k] }} />{n}<span className="num">{show(h.values[k])}</span></div>)}
            {compare && cmp[hover] !== null && cmp[hover] !== undefined && (
              <div className="tip-row"><i className="ghost-key" />{compare.name}{compare.labels?.[hover] && ` (${compare.labels[hover]})`}<span className="num">{fmt(cmp[hover]!)} {ok(h.values[0]) && <Change now={h.values[0]} then={cmp[hover]!} />}</span></div>
            )}
            {onPick && <div className="muted tip-more">{matchMedia("(pointer: coarse)").matches ? "اضغط مرة ثانية للتفاصيل" : "اضغط للتفاصيل"}</div>}
          </Tip>
        )}
      </div>
    </Shell>
  );
}

/** A small line in a number tile: which way the last days went. */
export function Sparkline({ values, color = SERIES[0], width = 96, height = 26, label }: { values: number[]; color?: string; width?: number; height?: number; label?: string }) {
  if (values.length < 2) return null;
  const max = Math.max(...values);
  const min = Math.min(0, ...values);
  const y = (v: number) => height - 3 - ((v - min) / (max - min || 1)) * (height - 6);
  const x = (i: number) => (i * (width - 4)) / (values.length - 1) + 2;
  const d = values.map((v, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join("");
  const last = values.length - 1;
  return (
    <svg width={width} height={height} className="spark anim" role="img" aria-label={label ?? "الاتجاه"} direction="ltr">
      <path d={`${d}L${x(last)},${height}L${x(0)},${height}Z`} fill={color} opacity={0.1} className="fade" />
      <path d={d} fill="none" stroke={color} strokeWidth={1.5} strokeLinejoin="round" pathLength={1} className="draw" />
      <circle cx={x(last)} cy={y(values[last])} r={2.5} fill={color} />
    </svg>
  );
}

// ── Bars ────────────────────────────────────────────────────────────────────────────────────────

const barPath = (cx: number, bw: number, topY: number, baseY: number) => {
  const h = baseY - topY;
  if (h <= 0) return "";
  const r = Math.min(4, bw / 2, h);
  const l = cx - bw / 2, rr = cx + bw / 2;
  // Rounded at the data end only, flat on the baseline.
  return `M${l},${baseY}V${topY + r}Q${l},${topY} ${l + r},${topY}H${rr - r}Q${rr},${topY} ${rr},${topY + r}V${baseY}Z`;
};

/** Vertical bars for one measure over a few buckets (hours, weekdays, ages of debt). */
export function BarChart({ data, fmt, height = 200, name, compare, onPick, colors }: {
  data: { label: string; value: number; sub?: string }[]; fmt: (n: number) => string; height?: number; name: string;
  /** The period before, as a thin mark at its level on each bar. */
  compare?: { name: string; values: number[] };
  onPick?: (i: number) => void;
  /** One colour per bar when the bars are steps of one thing (older debt = darker). */
  colors?: string[];
}) {
  const [ref, w] = useWidth<HTMLDivElement>();
  const { hover, setHover, down } = usePick(onPick);
  const pad = { l: 44, r: 8, t: 10, b: 26 };
  const ys = ticks(Math.max(0, ...data.map((d) => d.value), ...(compare?.values ?? [])));
  const top = ys[ys.length - 1] || 1;
  const iw = w - pad.l - pad.r;
  const ih = height - pad.t - pad.b;
  const slot = iw / Math.max(1, data.length);
  const bw = Math.max(4, Math.min(40, slot - 4));
  const y = (v: number) => pad.t + ih - (Math.max(v, 0) / top) * ih;
  const every = Math.max(1, Math.ceil(data.length / Math.max(1, Math.floor(iw / 34))));
  const table: TableData = { head: ["", name, ...(compare ? [compare.name] : [])], rows: data.map((d, i) => [d.label, fmt(d.value), ...(compare ? [fmt(compare.values[i] ?? 0)] : [])]) };
  return (
    <Shell name={name} table={table} hint={onPick ? "اضغط على عمود للتفاصيل" : undefined}>
      <div className="chart" ref={ref} dir="ltr" onPointerLeave={(e) => !isTouch(e) && setHover(null)}>
        {compare && <Legend names={[name]} ghost={compare.name} ghostBar />}
        <svg width={w} height={height} role="img" aria-label={name} className="anim">
          {ys.map((v) => (
            <g key={v}>
              <line x1={pad.l} x2={w - pad.r} y1={y(v)} y2={y(v)} className={v === 0 ? "base" : "grid"} />
              <text x={pad.l - 6} y={y(v) + 4} textAnchor="end" className="axis">{short(v)}</text>
            </g>
          ))}
          {data.map((d, i) => {
            const cx = pad.l + slot * i + slot / 2;
            const was = compare?.values[i];
            return (
              <g key={`${d.label}-${i}`} onPointerEnter={() => setHover(i)} onPointerDown={(e) => down(i, e)} style={{ cursor: onPick ? "pointer" : undefined }}>
                <rect x={pad.l + slot * i} y={pad.t} width={slot} height={ih} fill="transparent" />
                <path d={barPath(cx, bw, y(d.value), pad.t + ih)} fill={colors?.[i] ?? SERIES[0]} opacity={hover === null || hover === i ? 1 : 0.45} className="grow" />
                {was !== undefined && was > 0 && <line x1={cx - bw / 2 - 2} x2={cx + bw / 2 + 2} y1={y(was)} y2={y(was)} className="ghost-tick" />}
                {(i % every === 0) && <text x={cx} y={height - 8} textAnchor="middle" className="axis">{d.label}</text>}
              </g>
            );
          })}
        </svg>
        {hover !== null && data[hover] && (
          <Tip x={pad.l + slot * hover + slot / 2} y={y(data[hover].value)} w={w}>
            <b>{data[hover].label}</b>
            <div className="tip-row">{name}<span className="num">{fmt(data[hover].value)}</span></div>
            {compare && <div className="tip-row"><i className="ghost-key" />{compare.name}<span className="num">{fmt(compare.values[hover] ?? 0)} <Change now={data[hover].value} then={compare.values[hover] ?? 0} /></span></div>}
            {data[hover].sub && <div className="muted">{data[hover].sub}</div>}
            {onPick && <div className="muted tip-more">اضغط للتفاصيل</div>}
          </Tip>
        )}
      </div>
    </Shell>
  );
}

/**
 * Each day's bar split into parts (ways of paying, departments, branches). At most six named
 * parts in a fixed colour each; the rest go into «أخرى» in grey. A 2px gap between the parts.
 */
export function StackedBars({ labels, titles, series, fmt, height = 240, name, onPick }: {
  labels: string[]; titles?: string[]; series: { key: string; name: string; values: number[] }[]; fmt: (n: number) => string; height?: number; name: string;
  onPick?: (i: number) => void;
}) {
  const [ref, w] = useWidth<HTMLDivElement>();
  const { hover, setHover, down } = usePick(onPick);
  const [only, setOnly] = useState<string | null>(null);
  const shown = only ? series.filter((s) => s.key === only) : series;
  const totals = labels.map((_, i) => shown.reduce((a, s) => a + Math.max(0, s.values[i] ?? 0), 0));
  const pad = { l: 44, r: 8, t: 10, b: 26 };
  const ys = ticks(Math.max(0, ...totals));
  const top = ys[ys.length - 1] || 1;
  const iw = w - pad.l - pad.r;
  const ih = height - pad.t - pad.b;
  const slot = iw / Math.max(1, labels.length);
  const bw = Math.max(3, Math.min(40, slot - 3));
  const y = (v: number) => pad.t + ih - (v / top) * ih;
  const every = Math.max(1, Math.ceil(labels.length / Math.max(1, Math.floor(iw / 40))));
  const colour = (key: string) => {
    const i = series.findIndex((s) => s.key === key);
    return key === "__other" ? OTHER : SERIES[i] ?? OTHER;
  };
  const table: TableData = { head: ["", ...series.map((s) => s.name), "المجموع"], rows: labels.map((l, i) => [titles?.[i] ?? l, ...series.map((s) => fmt(s.values[i] ?? 0)), fmt(series.reduce((a, s) => a + (s.values[i] ?? 0), 0))]) };
  return (
    <Shell name={name} table={table} hint={onPick ? "اضغط على يوم تشوف فواتيره" : undefined}>
      <div className="chart" ref={ref} dir="ltr" onPointerLeave={(e) => !isTouch(e) && setHover(null)}>
        <div className="legend" dir="rtl">
          {series.map((s) => (
            <button key={s.key} className={`legend-btn ${only && only !== s.key ? "off" : ""}`} onClick={() => setOnly(only === s.key ? null : s.key)} title="اضغط تشوفه وحده">
              <i style={{ background: colour(s.key) }} />{s.name}
            </button>
          ))}
        </div>
        <svg width={w} height={height} role="img" aria-label={name} className="anim">
          {ys.map((v) => (
            <g key={v}>
              <line x1={pad.l} x2={w - pad.r} y1={y(v)} y2={y(v)} className={v === 0 ? "base" : "grid"} />
              <text x={pad.l - 6} y={y(v) + 4} textAnchor="end" className="axis">{short(v)}</text>
            </g>
          ))}
          {labels.map((l, i) => {
            const cx = pad.l + slot * i + slot / 2;
            let acc = 0;
            const parts = shown.map((s) => {
              const v = Math.max(0, s.values[i] ?? 0);
              const y0 = y(acc), y1 = y(acc + v);
              acc += v;
              return { s, v, y0, y1 };
            }).filter((p) => p.v > 0);
            return (
              <g key={i} onPointerEnter={() => setHover(i)} onPointerDown={(e) => down(i, e)} style={{ cursor: onPick ? "pointer" : undefined }} opacity={hover === null || hover === i ? 1 : 0.5}>
                <rect x={pad.l + slot * i} y={pad.t} width={slot} height={ih} fill="transparent" />
                {parts.map((p, k) => k === parts.length - 1
                  ? <path key={p.s.key} d={barPath(cx, bw, p.y1, p.y0)} fill={colour(p.s.key)} className="grow" />
                  : <rect key={p.s.key} x={cx - bw / 2} y={p.y1 + 1} width={bw} height={Math.max(0, p.y0 - p.y1 - 2)} fill={colour(p.s.key)} className="grow" />)}
                {(i % every === 0) && <text x={cx} y={height - 8} textAnchor="middle" className="axis">{l}</text>}
              </g>
            );
          })}
        </svg>
        {hover !== null && (
          <Tip x={pad.l + slot * hover + slot / 2} y={y(totals[hover])} w={w}>
            <b>{titles?.[hover] ?? labels[hover]}</b>
            {[...shown].reverse().filter((s) => (s.values[hover] ?? 0) !== 0).map((s) => (
              <div key={s.key} className="tip-row"><i style={{ background: colour(s.key) }} />{s.name}<span><span className="num">{fmt(s.values[hover] ?? 0)}</span> <span className="muted num">{totals[hover] ? Math.round(((s.values[hover] ?? 0) / totals[hover]) * 100) : 0}%</span></span></div>
            ))}
            <div className="tip-row tip-total">المجموع<span className="num">{fmt(totals[hover])}</span></div>
            {onPick && <div className="muted tip-more">اضغط للتفاصيل</div>}
          </Tip>
        )}
      </div>
    </Shell>
  );
}

/** A ranked list with a bar per row: departments, items, suppliers. Reads well right to left. */
export function RankBars({ rows, fmt, onPick, name = "الترتيب", compare }: {
  rows: { key: string; label: ReactNode; value: number; note?: ReactNode; text?: string }[]; fmt: (n: number) => string;
  onPick?: (key: string) => void; name?: string;
  /** Each row's value in the period before, by key: a thin mark on its bar. */
  compare?: Map<string, number>;
}) {
  const max = Math.max(1, ...rows.map((r) => r.value), ...(compare ? [...compare.values()] : []));
  const table: TableData = { head: ["", name], rows: rows.map((r) => [r.text ?? (typeof r.label === "string" ? r.label : r.key), fmt(r.value)]) };
  return (
    <Shell name={name} table={table} hint={onPick && rows.length ? "اضغط على سطر للتفاصيل" : undefined}>
      <div className="rank anim">
        {rows.map((r) => {
          const was = compare?.get(r.key);
          const Row = onPick ? "button" : "div";
          return (
            <Row key={r.key} className={`rank-row ${onPick ? "pick" : ""}`} title={fmt(r.value)} onClick={onPick ? () => onPick(r.key) : undefined}>
              <div className="rank-head"><span>{r.label}</span><span className="num">{fmt(r.value)}{was !== undefined && <> <Change now={r.value} then={was} /></>}</span></div>
              <div className="rank-track">
                <div className="grow-x" style={{ width: `${(Math.max(r.value, 0) / max) * 100}%` }} />
                {was !== undefined && was > 0 && <span className="rank-was" style={{ insetInlineStart: `${(was / max) * 100}%` }} title={`كانت ${fmt(was)}`} />}
              </div>
              {r.note && <div className="muted rank-note">{r.note}</div>}
            </Row>
          );
        })}
        {rows.length === 0 && <div className="muted">ما فيش بيانات في الفترة هذي</div>}
      </div>
    </Shell>
  );
}

/** Parts of a whole, at most five slices plus «أخرى» (payment methods): legend with values beside it. */
export function Donut({ items, fmt, onPick, name = "التوزيع" }: { items: { label: string; value: number; key?: string }[]; fmt: (n: number) => string; onPick?: (key: string) => void; name?: string }) {
  const [hover, setHover] = useState<number | null>(null);
  const sorted = items.filter((i) => i.value > 0);
  const shown = sorted.length > 6 ? [...sorted.slice(0, 5), { label: "أخرى", value: sorted.slice(5).reduce((a, i) => a + i.value, 0), key: "__other" }] : sorted;
  const total = shown.reduce((a, i) => a + i.value, 0);
  const R = 70;
  const r = 46;
  let a0 = -Math.PI / 2;
  const fill = (i: number) => (shown[i].key === "__other" ? OTHER : SERIES[i]);
  const arcs = shown.map((it, i) => {
    const a1 = a0 + (it.value / total) * Math.PI * 2;
    const g = shown.length > 1 ? 0.02 : 0;
    const [s, e] = [a0 + g, Math.max(a0 + g, a1 - g)];
    const big = e - s > Math.PI ? 1 : 0;
    const pt = (rad: number, a: number) => `${80 + rad * Math.cos(a)},${80 + rad * Math.sin(a)}`;
    const d = shown.length === 1
      ? `M80,${80 - R}A${R},${R} 0 1 1 79.99,${80 - R}L79.99,${80 - r}A${r},${r} 0 1 0 80,${80 - r}Z`
      : `M${pt(R, s)}A${R},${R} 0 ${big} 1 ${pt(R, e)}L${pt(r, e)}A${r},${r} 0 ${big} 0 ${pt(r, s)}Z`;
    a0 = a1;
    return <path key={it.label} d={d} fill={fill(i)} opacity={hover === null || hover === i ? 1 : 0.4}
      style={{ cursor: onPick && it.key !== "__other" ? "pointer" : undefined }}
      onPointerEnter={() => setHover(i)} onPointerLeave={() => setHover(null)}
      onClick={() => onPick && it.key && it.key !== "__other" && onPick(it.key)} />;
  });
  if (!total) return <div className="muted">ما فيش بيانات في الفترة هذي</div>;
  const table: TableData = { head: ["", "المبلغ", "النسبة"], rows: shown.map((i) => [i.label, fmt(i.value), `${Math.round((i.value / total) * 100)}%`]) };
  return (
    <Shell name={name} table={table}>
      <div className="donut">
        <svg viewBox="0 0 160 160" width={150} height={150} role="img" aria-label={name} className="anim spin-in">
          {arcs}
          <text x={80} y={76} textAnchor="middle" className="donut-total">{hover === null ? "الإجمالي" : shown[hover].label}</text>
          <text x={80} y={96} textAnchor="middle" className="donut-value">{fmt(hover === null ? total : shown[hover].value)}</text>
        </svg>
        <div className="legend-list">
          {shown.map((it, i) => (
            <div key={it.label} className="tip-row" onPointerEnter={() => setHover(i)} onPointerLeave={() => setHover(null)}>
              <i style={{ background: fill(i) }} />{it.label}
              <span><span className="num">{fmt(it.value)}</span> <span className="muted num">{Math.round((it.value / total) * 100)}%</span></span>
            </div>
          ))}
        </div>
      </div>
    </Shell>
  );
}

// ── Busy hours ──────────────────────────────────────────────────────────────────────────────────

const WEEK = ["الأحد", "الاثنين", "الثلاثاء", "الأربعاء", "الخميس", "الجمعة", "السبت"];
/** Saturday first, the way the week is said here. */
const WEEK_ORDER = [6, 0, 1, 2, 3, 4, 5];

/**
 * Hours of the day against days of the week, darker where more was sold. Only the hours the shop
 * sells in are drawn. A tap on a square opens those invoices.
 */
export function Heatmap({ cells, fmt, onPick, name = "أوقات الزحمة", by = "total" }: {
  cells: { dow: number; hour: number; total_minor: number; sales_count: number }[]; fmt: (n: number) => string;
  onPick?: (dow: number, hour: number) => void; name?: string; by?: "total" | "count";
}) {
  const [ref, w] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<{ dow: number; hour: number } | null>(null);
  const touched = useRef<string | null>(null);
  const val = (c: { total_minor: number; sales_count: number }) => (by === "total" ? c.total_minor : c.sales_count);
  const map = new Map(cells.map((c) => [`${c.dow}-${c.hour}`, c]));
  const hours = cells.map((c) => c.hour);
  if (!cells.length) return <div className="muted">ما فيش مبيعات في الفترة هذي</div>;
  const h0 = Math.min(...hours), h1 = Math.max(...hours);
  const cols = h1 - h0 + 1;
  const max = Math.max(...cells.map(val));
  const lab = 64;
  const gap = 2;
  const cw = Math.max(10, Math.min(40, (w - lab - 4) / cols - gap));
  const ch = 26;
  const step = (v: number) => (v <= 0 ? -1 : Math.min(SEQ.length - 1, Math.floor((v / max) * SEQ.length - 1e-9)));
  const H = ch * 7 + gap * 6 + 22;
  const W = lab + cols * (cw + gap);
  const every = cw < 18 ? 3 : cw < 26 ? 2 : 1;
  const hc = hover ? map.get(`${hover.dow}-${hover.hour}`) : undefined;
  const pick = (dow: number, hour: number, e: React.PointerEvent) => {
    setHover({ dow, hour });
    if (!onPick) return;
    const k = `${dow}-${hour}`;
    if (isTouch(e) && touched.current !== k) return void (touched.current = k);
    touched.current = null;
    if (map.get(k)) onPick(dow, hour);
  };
  // The best hour on each day, said in words beside the map.
  const table: TableData = {
    head: ["", ...Array.from({ length: cols }, (_, i) => `${h0 + i}`)],
    rows: WEEK_ORDER.map((d) => [WEEK[d], ...Array.from({ length: cols }, (_, i) => { const c = map.get(`${d}-${h0 + i}`); return c ? (by === "total" ? fmt(c.total_minor) : c.sales_count) : "—"; })]),
  };
  const fmtHour = (h: number) => `${String(h).padStart(2, "0")}:00`;
  return (
    <Shell name={name} table={table} hint={onPick ? "اضغط على مربع تشوف فواتيره" : undefined}>
      <div className="chart heat" ref={ref} onPointerLeave={(e) => !isTouch(e) && setHover(null)}>
        <svg width={Math.min(w, W)} height={H} role="img" aria-label={name} className="anim" direction="ltr" style={{ maxWidth: "100%" }}>
          {WEEK_ORDER.map((d, r) => (
            <g key={d}>
              <text x={lab - 8} y={r * (ch + gap) + ch / 2 + 4} textAnchor="end" className="axis">{WEEK[d].replace("ال", "")}</text>
              {Array.from({ length: cols }, (_, i) => {
                const hour = h0 + i;
                const c = map.get(`${d}-${hour}`);
                const s = c ? step(val(c)) : -1;
                const on = hover && hover.dow === d && hover.hour === hour;
                return (
                  <rect key={hour} x={lab + i * (cw + gap)} y={r * (ch + gap)} width={cw} height={ch} rx={3}
                    fill={s < 0 ? "var(--heat-empty)" : SEQ[s]} className={`fade ${on ? "heat-on" : ""}`}
                    style={{ cursor: onPick && c ? "pointer" : undefined }}
                    onPointerEnter={() => setHover({ dow: d, hour })} onPointerDown={(e) => pick(d, hour, e)} />
                );
              })}
            </g>
          ))}
          {Array.from({ length: cols }, (_, i) => (i % every === 0) && (
            <text key={i} x={lab + i * (cw + gap) + cw / 2} y={H - 6} textAnchor="middle" className="axis">{h0 + i}</text>
          ))}
        </svg>
        <div className="heat-key" dir="rtl"><span className="muted">أقل</span>{SEQ.map((c) => <i key={c} style={{ background: c }} />)}<span className="muted">أكثر</span></div>
        {hover && (
          <Tip x={Math.min(w, lab + (hover.hour - h0) * (cw + gap))} y={WEEK_ORDER.indexOf(hover.dow) * (ch + gap)} w={Math.min(w, W)}>
            <b>{WEEK[hover.dow]} · {fmtHour(hover.hour)}</b>
            <div className="tip-row">المبيعات<span className="num">{fmt(hc?.total_minor ?? 0)}</span></div>
            <div className="tip-row">الفواتير<span className="num">{hc?.sales_count ?? 0}</span></div>
            {onPick && hc && <div className="muted tip-more">اضغط للفواتير</div>}
          </Tip>
        )}
      </div>
    </Shell>
  );
}

// ── Where the money went ────────────────────────────────────────────────────────────────────────

export interface WaterStep { label: string; value: number; kind: "start" | "minus" | "plus" | "total" }

/**
 * From what was sold down to what is left: each cost takes its piece off, totals stand on the
 * baseline. Totals in blue, what was taken off in red, what was added in green.
 */
export function Waterfall({ steps, fmt, height = 260, name = "من المبيعات للصافي" }: { steps: WaterStep[]; fmt: (n: number) => string; height?: number; name?: string }) {
  const [ref, w] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  let run = 0;
  const bars = steps.map((s) => {
    let a: number, b: number;
    if (s.kind === "start" || s.kind === "total") {
      if (s.kind === "start") run = s.value;
      a = 0;
      b = s.kind === "total" ? run : s.value;
    } else if (s.kind === "minus") {
      a = run - s.value;
      b = run;
      run -= s.value;
    } else {
      a = run;
      b = run + s.value;
      run += s.value;
    }
    return { ...s, lo: Math.min(a, b), hi: Math.max(a, b), end: s.kind === "total" ? run : s.kind === "start" ? s.value : run };
  });
  const max = Math.max(0, ...bars.map((b) => b.hi));
  const min = Math.min(0, ...bars.map((b) => b.lo));
  const ys = ticks(max, min);
  const top = ys[ys.length - 1] || 1;
  const bottom = ys[0];
  const pad = { l: 44, r: 8, t: 22, b: 44 };
  const iw = w - pad.l - pad.r;
  const ih = height - pad.t - pad.b;
  const slot = iw / Math.max(1, bars.length);
  const bw = Math.max(10, Math.min(56, slot - 10));
  const y = (v: number) => pad.t + ih - ((v - bottom) / (top - bottom || 1)) * ih;
  const color = (k: WaterStep["kind"], v: number) => (k === "minus" ? "var(--bad-mark)" : k === "plus" ? "var(--good-mark)" : v < 0 ? "var(--bad-mark)" : SERIES[0]);
  const table: TableData = { head: ["البند", "المبلغ", "بعده"], rows: bars.map((b) => [b.label, `${b.kind === "minus" ? "− " : b.kind === "plus" ? "+ " : ""}${fmt(b.value)}`, fmt(b.end)]) };
  // Labels under the bars wrap to two short lines.
  const words = (s: string) => {
    const parts = s.split(" ");
    if (s.length <= 12 || parts.length < 2) return [s];
    const half = Math.ceil(parts.length / 2);
    return [parts.slice(0, half).join(" "), parts.slice(half).join(" ")];
  };
  return (
    <Shell name={name} table={table}>
      <div className="chart" ref={ref} dir="rtl" onPointerLeave={() => setHover(null)}>
        <svg width={w} height={height} role="img" aria-label={name} className="anim" direction="ltr">
          {ys.map((v) => (
            <g key={v}>
              <line x1={pad.l} x2={w - pad.r} y1={y(v)} y2={y(v)} className={v === 0 ? "base" : "grid"} />
              <text x={pad.l - 6} y={y(v) + 4} textAnchor="end" className="axis">{short(v)}</text>
            </g>
          ))}
          {bars.map((b, i) => {
            // Right to left: the first step stands on the right, like the page reads.
            const cx = w - pad.r - slot * i - slot / 2;
            const yTop = y(b.hi), yBot = y(b.lo);
            const next = bars[i + 1];
            const nx = cx - slot;
            return (
              <g key={b.label} onPointerEnter={() => setHover(i)} onPointerDown={() => setHover(i)} opacity={hover === null || hover === i ? 1 : 0.55}>
                <rect x={cx - slot / 2} y={pad.t} width={slot} height={ih} fill="transparent" />
                <rect x={cx - bw / 2} y={yTop} width={bw} height={Math.max(1, yBot - yTop)} rx={3} fill={color(b.kind, b.end)} className="grow" />
                {next && <line x1={cx - bw / 2} x2={nx + bw / 2} y1={y(b.end)} y2={y(b.end)} className="connector" />}
                <text x={cx} y={yTop - 6} textAnchor="middle" className="axis value">{b.kind === "minus" ? "−" : b.kind === "plus" ? "+" : ""}{short(b.value)}</text>
                {words(b.label).map((t, k) => <text key={k} x={cx} y={height - 26 + k * 13} textAnchor="middle" className="axis">{t}</text>)}
              </g>
            );
          })}
        </svg>
        {hover !== null && bars[hover] && (
          <Tip x={w - pad.r - slot * hover - slot / 2} y={y(bars[hover].hi)} w={w}>
            <b>{bars[hover].label}</b>
            <div className="tip-row">{bars[hover].kind === "minus" ? "ناقص" : bars[hover].kind === "plus" ? "زايد" : "المبلغ"}<span className="num">{fmt(bars[hover].value)}</span></div>
            {bars[hover].kind !== "start" && bars[hover].kind !== "total" && <div className="tip-row">يبقى<span className="num">{fmt(bars[hover].end)}</span></div>}
            {bars[0] && bars[0].value > 0 && <div className="muted">{Math.round((bars[hover].value / bars[0].value) * 100)}% من {bars[0].label}</div>}
          </Tip>
        )}
      </div>
    </Shell>
  );
}

// ── Targets ─────────────────────────────────────────────────────────────────────────────────────

/**
 * How far the month (or day) is toward its target: the bar is what was sold, a mark shows where
 * it should be by now at an even pace, and a faint stretch shows where it is heading.
 */
export function GoalBar({ now, goal, forecast, elapsed, fmt, label }: {
  now: number; goal: number; forecast?: number; /** share of the period gone, 0–1 */ elapsed: number; fmt: (n: number) => string; label: string;
}) {
  const scale = Math.max(goal, now, forecast ?? 0) * 1.04 || 1;
  const at = (v: number) => `${Math.min(100, (v / scale) * 100)}%`;
  const pace = goal * elapsed;
  const ahead = now >= pace;
  const done = now >= goal;
  const left = Math.max(0, goal - now);
  const will = forecast !== undefined ? forecast >= goal : undefined;
  return (
    <div className="goal" role="img" aria-label={`${label}: ${fmt(now)} من ${fmt(goal)}`}>
      <div className="goal-head">
        <b>{label}</b>
        <span><span className="num">{fmt(now)}</span> <span className="muted">من <span className="num">{fmt(goal)}</span></span></span>
        <span className={`badge ${done ? "ok" : ahead ? "ok" : "warn"}`}>{done ? "✓ وصلت" : `${Math.round((now / goal) * 100)}%`}</span>
      </div>
      <div className="goal-track">
        {forecast !== undefined && forecast > now && <div className="goal-forecast" style={{ width: at(forecast) }} />}
        <div className={`goal-fill grow-x ${done ? "done" : ""}`} style={{ width: at(now) }} />
        <span className="goal-target" style={{ insetInlineStart: at(goal) }} title={`الهدف ${fmt(goal)}`} />
        {!done && elapsed > 0 && elapsed < 1 && <span className="goal-pace" style={{ insetInlineStart: at(pace) }} title={`المفروض لين توا ${fmt(pace)}`} />}
      </div>
      <div className="muted goal-note">
        {done ? <>عديت الهدف بـ <span className="num">{fmt(now - goal)}</span></> : <>{ahead ? "▲ قدام" : "▼ ورا"} المعدل المطلوب بـ <span className="num">{fmt(Math.abs(now - pace))}</span> · باقي <span className="num">{fmt(left)}</span></>}
        {will !== undefined && !done && <> · {will ? "✓ على المعدل هذا حتوصله" : "⚠️ على المعدل هذا مش حتوصله"}{forecast !== undefined && <> (متوقع <span className="num">{fmt(forecast)}</span>)</>}</>}
      </div>
    </div>
  );
}

/**
 * Items that run out soon, on a line of days from today: the sooner, the more urgent. Urgency is
 * said in words and an icon beside the colour.
 */
export function DaysBars({ rows, horizon = 21, onPick }: { rows: { key: string; label: string; days: number; note?: string }[]; horizon?: number; onPick?: (key: string) => void }) {
  const level = (d: number) => (d <= 3 ? { c: "var(--bad-mark)", t: "⛔ مستعجل" } : d <= 7 ? { c: "var(--warn-mark)", t: "⚠️ قريب" } : { c: "var(--c1)", t: "🕒 فيه وقت" });
  const table: TableData = { head: ["الصنف", "يخلص بعد", ""], rows: rows.map((r) => [r.label, `${r.days} يوم`, level(r.days).t]) };
  return (
    <Shell name="أصناف حتخلص" table={table}>
      <div className="days anim">
        <div className="days-row days-head muted"><span /><span className="days-axis"><span>اليوم</span><span>بعد أسبوع</span><span>بعد {horizon} يوم</span></span><span className="days-when" /></div>
        {rows.map((r) => {
          const l = level(r.days);
          const Row = onPick ? "button" : "div";
          return (
            <Row key={r.key} className={`days-row ${onPick ? "pick" : ""}`} onClick={onPick ? () => onPick(r.key) : undefined}>
              <span className="days-name">{r.label}{r.note && <small className="muted"> · {r.note}</small>}</span>
              <span className="days-track">
                <i className="days-week" />
                <span className="days-bar grow-x" style={{ width: `${Math.max(2, Math.min(100, (r.days / horizon) * 100))}%`, background: l.c }} />
              </span>
              <span className="days-when"><b>{r.days === 0 ? "اليوم" : <><span className="num">{r.days}</span> يوم</>}</b> <small className="muted">{l.t}</small></span>
            </Row>
          );
        })}
        {rows.length === 0 && <div className="muted">✓ ما فيش صنف حيخلص قريب</div>}
      </div>
    </Shell>
  );
}

function Legend({ names, ghost, ghostBar }: { names: string[]; ghost?: string; ghostBar?: boolean }) {
  return (
    <div className="legend" dir="rtl">
      {names.map((n, k) => <span key={n}><i style={{ background: SERIES[k] }} />{n}</span>)}
      {ghost && <span><i className={ghostBar ? "ghost-key bar" : "ghost-key"} />{ghost}</span>}
    </div>
  );
}

/** A spreadsheet of the rows on screen, as CSV that Excel opens in Arabic. */
export function downloadCsv(name: string, header: string[], rows: (string | number)[][]) {
  const esc = (v: string | number) => {
    const s = String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const csv = "﻿" + [header, ...rows].map((r) => r.map(esc).join(",")).join("\r\n");
  const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = `${name}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
