import { writeXlsx } from "./sheet";
import { downloadBlob } from "../owner/backup";

/** The parts of a count's sheet the spreadsheet needs. Quantities in thousandths, money in minor units. */
export interface CountForSheet {
  note: string | null; created_at: string; applied_at: string | null; categoryName: string | null;
  lines: { name: string; category?: string | null; system_milli: number | null; counted_milli: number; damaged_milli: number; diff_milli: number | null; cost_minor: number; price_minor?: number; counted_by_name: string | null; counted_at: string }[];
  left: { name: string; category?: string | null; system_milli: number | null; cost_minor: number }[];
  totals: { shortMinor: number; overMinor: number; damagedMinor: number; countedCostMinor: number; countedPriceMinor: number; leftCostMinor: number } | null;
}

const q = (milli: number) => milli / 1000;
const m = (minor: number) => Math.round(minor) / 1000;
const day = (s: string) => new Date(s).toLocaleString("en-GB", { dateStyle: "short", timeStyle: "short" });

/**
 * One spreadsheet of a count for the shop's accounts: every counted item with what the books said,
 * what was counted, the damaged, the difference and its value at cost; then what was not counted;
 * then the totals. Owners and managers only (it shows the books).
 */
export function countSheetRows(d: CountForSheet): (string | number | null)[][] {
  const rows: (string | number | null)[][] = [
    ["الصنف", "القسم", "بالنظام", "معدود سليم", "تالف أو منتهي", "الفرق", "سعر الشراء", "قيمة الفرق", "قيمة المعدود بالتكلفة", "عدّه", "وقت العد"],
  ];
  const byName = (a: { name: string; category?: string | null }, b: { name: string; category?: string | null }) =>
    (a.category ?? "").localeCompare(b.category ?? "", "ar") || a.name.localeCompare(b.name, "ar");
  for (const l of [...d.lines].sort(byName)) {
    const diff = l.diff_milli ?? 0;
    rows.push([
      l.name, l.category ?? "", l.system_milli === null ? null : q(l.system_milli), q(l.counted_milli), l.damaged_milli ? q(l.damaged_milli) : 0,
      q(diff), m(l.cost_minor), m((diff * l.cost_minor) / 1000), m((l.counted_milli * l.cost_minor) / 1000), l.counted_by_name ?? "", day(l.counted_at),
    ]);
  }
  if (d.left.length) {
    rows.push([], ["باقي ما تعدّش"]);
    for (const p of [...d.left].sort(byName)) {
      rows.push([p.name, p.category ?? "", p.system_milli === null ? null : q(p.system_milli), null, null, null, m(p.cost_minor), null, null, "", ""]);
    }
  }
  if (d.totals) {
    const t = d.totals;
    rows.push(
      [],
      ["الإجمالي"],
      ["الناقص", null, null, null, null, null, null, m(t.shortMinor)],
      ["الزايد", null, null, null, null, null, null, m(t.overMinor)],
      ["التالف والمنتهي", null, null, null, null, null, null, m(t.damagedMinor)],
      ["قيمة المعدود بالتكلفة", null, null, null, null, null, null, null, m(t.countedCostMinor)],
      ["قيمة المعدود بسعر البيع", null, null, null, null, null, null, null, m(t.countedPriceMinor)],
      ["قيمة اللي ما تعدّش (بالنظام)", null, null, null, null, null, null, null, m(t.leftCostMinor)],
    );
  }
  rows.push([], [`${d.note || "جرد"}${d.categoryName ? ` · قسم ${d.categoryName}` : ""} · بدأ ${day(d.created_at)}${d.applied_at ? ` · طُبّق ${day(d.applied_at)}` : " · لسه ما تطبّقش"}`]);
  return rows;
}

export function downloadCount(d: CountForSheet) {
  const date = new Date(d.applied_at ?? d.created_at).toISOString().slice(0, 10);
  downloadBlob(writeXlsx("الجرد", countSheetRows(d)), `stock-count-${date}.xlsx`);
}
