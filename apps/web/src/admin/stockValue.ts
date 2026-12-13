/** The parts of the stock value report the spreadsheet needs. Quantities in thousandths, money in minor units. */
export interface StockValueForSheet {
  at: string | null;
  costValueMinor: number; retailValueMinor: number;
  lines?: { name: string; category: string; stockMilli: number; costMinor: number; priceMinor: number; costValueMinor: number; retailValueMinor: number }[];
}

const m = (minor: number) => Math.round(minor) / 1000;

/**
 * The stock on a day, item by item, for the year's accounts: quantity, buying and selling price and
 * the value at each, grouped by department with a subtotal under each, then the grand total.
 * Quantities are those of the day; the prices are today's.
 */
export function stockValueRows(d: StockValueForSheet): (string | number | null)[][] {
  const head = ["القسم", "الصنف", "الكمية", "سعر الشراء", "القيمة بالتكلفة", "سعر البيع", "القيمة بالبيع"];
  const rows: (string | number | null)[][] = [
    [d.at ? `المخزون نهاية يوم ${d.at.split("-").reverse().join("/")}` : "المخزون الآن"],
    [],
    head,
  ];
  const lines = [...(d.lines ?? [])].sort((a, b) => a.category.localeCompare(b.category, "ar") || a.name.localeCompare(b.name, "ar"));
  let dept: string | null = null;
  let cost = 0;
  let retail = 0;
  const subtotal = () => {
    if (dept !== null) rows.push([`مجموع ${dept}`, null, null, null, m(cost), null, m(retail)]);
  };
  for (const l of lines) {
    if (l.category !== dept) {
      subtotal();
      dept = l.category;
      cost = 0;
      retail = 0;
    }
    cost += l.costValueMinor;
    retail += l.retailValueMinor;
    rows.push([l.category, l.name, l.stockMilli / 1000, m(l.costMinor), m(l.costValueMinor), m(l.priceMinor), m(l.retailValueMinor)]);
  }
  subtotal();
  rows.push([], ["المجموع الكلي", null, null, null, m(d.costValueMinor), null, m(d.retailValueMinor)]);
  rows.push(["الكميات من حركة المخزون حتى نهاية اليوم، والأسعار هي أسعار الشراء والبيع الحالية. الأصناف اللي مخزونها صفر أو بالسالب ما تدخلش."]);
  return rows;
}
