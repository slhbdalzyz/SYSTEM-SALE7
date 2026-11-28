import { useEffect, useState } from "react";

/** The owner's screens (not the till, which has its own): light, dark, or as the device is set. */
export type AppTheme = "light" | "dark" | "auto";
const KEY = "pos.appTheme";
export const THEME_LABEL: Record<AppTheme, string> = { light: "☀️ فاتح", dark: "🌙 ليلي", auto: "🖥 حسب الجهاز" };
const NEXT: Record<AppTheme, AppTheme> = { light: "dark", dark: "auto", auto: "light" };

function read(): AppTheme {
  try {
    const v = localStorage.getItem(KEY);
    return v === "dark" || v === "auto" ? v : "light";
  } catch {
    return "light";
  }
}

/** Puts the chosen look on the page while the screen is open; returns it and the switch to the next one. */
export function useAppTheme(): [AppTheme, () => void] {
  const [t, setT] = useState<AppTheme>(read);
  useEffect(() => {
    const html = document.documentElement;
    const cls = t === "dark" ? "app-dark" : t === "auto" ? "app-auto" : "";
    if (cls) html.classList.add(cls);
    return () => {
      if (cls) html.classList.remove(cls);
    };
  }, [t]);
  const next = () => {
    const n = NEXT[t];
    try {
      localStorage.setItem(KEY, n);
    } catch {
      /* private window: lasts until the page closes */
    }
    setT(n);
  };
  return [t, next];
}
