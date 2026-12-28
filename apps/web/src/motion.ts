import { createElement, useEffect, useRef, useState } from "react";

/**
 * The screens' movement: cards that rise in, buttons that ripple where they are pressed, a soft
 * light under the pointer on cards, and numbers that count up. Everything here is decoration:
 * it never waits on anything, and it switches off on its own when the device asks for less motion
 * or the shop picks «مطفية» (a slow till computer, or a person who finds it tiring).
 */
export type MotionLevel = "full" | "calm" | "off";
const KEY = "pos.motion";
export const MOTION_LABEL: Record<MotionLevel, string> = { full: "✨ حركات كاملة", calm: "🌤 حركات خفيفة", off: "⏸ بدون حركات" };
const NEXT: Record<MotionLevel, MotionLevel> = { full: "calm", calm: "off", off: "full" };
const CLASS: Record<MotionLevel, string> = { full: "", calm: "motion-calm", off: "motion-off" };

export function readMotion(): MotionLevel {
  try {
    const v = localStorage.getItem(KEY);
    return v === "calm" || v === "off" ? v : "full";
  } catch {
    return "full";
  }
}

function put(level: MotionLevel) {
  const html = document.documentElement;
  html.classList.remove("motion-calm", "motion-off");
  if (CLASS[level]) html.classList.add(CLASS[level]);
}

/** True when nothing should move: the device's own setting, or the shop's choice. */
export function motionOff(): boolean {
  if (typeof window === "undefined") return true;
  if (document.documentElement.classList.contains("motion-off")) return true;
  return window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
}

/** The switch shown beside the light/dark one: full → light → none. Kept on this device. */
export function useMotionLevel(): [MotionLevel, () => void] {
  const [m, setM] = useState<MotionLevel>(readMotion);
  const next = () => {
    const n = NEXT[m];
    try {
      localStorage.setItem(KEY, n);
    } catch {
      /* private window: lasts until the page closes */
    }
    put(n);
    setM(n);
  };
  return [m, next];
}

let installed = false;

/**
 * Called once at start. Listens on the whole page (one listener each, not one per card), so every
 * button and card in every screen gets the same feel without touching each screen.
 */
export function installMotion() {
  if (installed || typeof document === "undefined") return;
  installed = true;
  put(readMotion());

  // A ripple from the point pressed. The button keeps its own look; ::after carries the ring.
  document.addEventListener(
    "pointerdown",
    (e) => {
      if (motionOff()) return;
      const el = (e.target as Element | null)?.closest?.("button, a.button") as HTMLElement | null;
      if (!el || (el as HTMLButtonElement).disabled) return;
      const r = el.getBoundingClientRect();
      el.style.setProperty("--rx", `${e.clientX - r.left}px`);
      el.style.setProperty("--ry", `${e.clientY - r.top}px`);
      el.classList.remove("rippling");
      // Read layout once so the animation starts again on a quick second press.
      void el.offsetWidth;
      el.classList.add("rippling");
    },
    { passive: true },
  );
  document.addEventListener("animationend", (e) => {
    if (e.animationName === "ripple") (e.target as Element).classList.remove("rippling");
  });

  // A soft light that follows the pointer over a card. One frame at most per screen refresh.
  let frame = 0;
  let last: PointerEvent | null = null;
  document.addEventListener(
    "pointermove",
    (e) => {
      if (e.pointerType !== "mouse") return;
      last = e;
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        const ev = last;
        if (!ev || motionOff()) return;
        const card = (ev.target as Element | null)?.closest?.(".card, .kpi, .tile, .attn, .land-feature, .plan") as HTMLElement | null;
        if (!card) return;
        const r = card.getBoundingClientRect();
        card.style.setProperty("--mx", `${ev.clientX - r.left}px`);
        card.style.setProperty("--my", `${ev.clientY - r.top}px`);
      });
    },
    { passive: true },
  );
}

const ease = (t: number) => 1 - Math.pow(1 - t, 3);

/**
 * A number that runs up to its value when it first shows and glides when it changes (a new sale
 * on the home screen). The last frame is always the exact value, formatted by the caller.
 */
export function useCountUp(value: number, ms = 700): number {
  const [shown, setShown] = useState(() => (motionOff() ? value : 0));
  const from = useRef(shown);
  useEffect(() => {
    if (motionOff() || !Number.isFinite(value)) {
      from.current = value;
      setShown(value);
      return;
    }
    const start = performance.now();
    const a = from.current;
    let id = 0;
    const step = (now: number) => {
      const t = Math.min(1, (now - start) / ms);
      const v = t >= 1 ? value : Math.round(a + (value - a) * ease(t));
      from.current = v;
      setShown(v);
      if (t < 1) id = requestAnimationFrame(step);
    };
    id = requestAnimationFrame(step);
    return () => cancelAnimationFrame(id);
  }, [value, ms]);
  return shown;
}

/** <CountUp value={t.totalMinor} format={formatMoney} /> — the counting number, in a span. */
export function CountUp({ value, format = String, ms }: { value: number; format?: (n: number) => string; ms?: number }) {
  const n = useCountUp(value, ms);
  return createElement("span", { className: "count-up" }, format(n));
}

/** Briefly marks an element when a value changes (the till total after a scan). */
export function useBump<T>(value: T): string {
  const [k, setK] = useState(0);
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    setK((x) => x + 1);
  }, [value]);
  return k === 0 ? "" : k % 2 ? "bump-a" : "bump-b";
}
