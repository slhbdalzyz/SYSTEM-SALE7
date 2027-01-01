import { useEffect, useState } from "react";
import { formatMoney, formatQty } from "@pos/shared";
import type { Call } from "./Admin";
import { writeXlsx } from "./sheet";
import { downloadBlob } from "../owner/backup";

interface Item { product_id: string; name: string; category: string | null; is_weighted: boolean; cost_minor: number; stock_milli: number }
interface Check { items: number; neverStocked: Item[]; noCost: Item[]; negative: Item[]; noBarcode: Item[] }
type Kind = "noCost" | "negative" | "neverStocked" | "noBarcode";

/** What each list means for the count, and what to do about it, in the order that matters most. */
const KINDS: { key: Kind; label: string; why: string; tone: "bad" | "" }[] = [
  { key: "noCost", label: "بدون سعر شراء", why: "قيمة الناقص والزايد فيها تطلع صفر، وقيمة المخزون تنقص. حط سعر الشراء من شاشة الأصناف قبل الجرد.", tone: "bad" },
  { key: "negative", label: "رصيدها بالسالب", why: "طلع منها أكثر من اللي دخل في النظام. غالبًا فاتورة شراء ما تسجلتش؛ سجّلها قبل الجرد لو لقيتها، والجرد يصلح الباقي.", tone: "bad" },
  { key: "neverStocked", label: "ما عندهاش كمية", why: "ما دخلتلها حتى كمية من قبل. عادي: الجرد يحط كميتها. لو فيها أصناف ما عادش تبيعها، وقّفها من شاشة الأصناف عشان ما تطلعش في الجرد.", tone: "" },
  { key: "noBarcode", label: "بدون باركود", why: "ما تنمسحش بالكاميرا، تنعد بالاسم بس. لو كثيرة، اطبع لها ملصقات من «ملصقات الباركود» قبل الجرد.", tone: "" },
];

const stamp = () => new Date().toISOString().slice(0, 10);

/**
 * Before the count: the items that would make it wrong or slow, so they get fixed while the shop
 * is still open, and a spreadsheet of all of them to work through.
 */
export function PreCount({ call, storeId }: { call: Call; storeId: string }) {
  const [d, setD] = useState<Check | null>(null);
  const [open, setOpen] = useState<Kind | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = () => call<Check>(`/counts/precheck?storeId=${storeId}`).then(setD).catch((e) => setError((e as Error).message));
  useEffect(() => void load(), [storeId]); // eslint-disable-line react-hooks/exhaustive-deps

  if (error) return <div className="error">{error}</div>;
  if (!d) return null;
  const problems = d.noCost.length + d.negative.length;

  function excel() {
    if (!d) return;
    const rows: (string | number | null)[][] = [["الصنف", "القسم", "المشكلة", "الكمية في النظام", "سعر الشراء"]];
    for (const k of KINDS) for (const i of d[k.key]) rows.push([i.name, i.category ?? "", k.label, i.stock_milli / 1000, i.cost_minor / 1000]);
    downloadBlob(writeXlsx("قبل الجرد", rows), `before-count-${stamp()}.xlsx`);
  }

  const shown = open ? KINDS.find((k) => k.key === open)! : null;
  return (
    <div className="card stack">
      <div className="row">
        <b>قبل ما تبدأ الجرد</b>
        <span className="muted">{d.items} صنف في المحل</span>
        <span className="spacer" />
        <button className="ghost" onClick={() => void load()}>↻ تحديث</button>
        <button className="ghost" onClick={excel}>⬇️ Excel</button>
      </div>
      <span className="muted">
        {problems ? `فيه ${problems} صنف يحتاج تصليح قبل الجرد، والباقي للعلم.` : "ما فيش شي يمنع الجرد. القوائم تحت للعلم."}
      </span>
      <div className="chips">
        {KINDS.map((k) => (
          <button key={k.key} className={open === k.key ? "active" : ""} onClick={() => setOpen(open === k.key ? null : k.key)}>
            {k.label} <span className={`badge ${d[k.key].length && k.tone ? k.tone : "off"}`}>{d[k.key].length}</span>
          </button>
        ))}
      </div>
      {shown && (
        <div className="stack">
          <span className="muted">{shown.why}</span>
          {d[shown.key].length === 0 ? <div className="muted">ما فيش 👌</div> : (
            <div style={{ maxHeight: 360, overflow: "auto" }}>
              <table>
                <thead><tr><th>الصنف</th><th>القسم</th><th>الكمية</th><th>سعر الشراء</th></tr></thead>
                <tbody>
                  {d[shown.key].map((i) => (
                    <tr key={i.product_id}>
                      <td>{i.name}</td>
                      <td>{i.category ?? "—"}</td>
                      <td className={`num ${i.stock_milli < 0 ? "diff-down" : ""}`}>{formatQty(i.stock_milli, i.is_weighted)}</td>
                      <td className="num">{i.cost_minor ? formatMoney(i.cost_minor) : "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
