// An amount written out in Arabic words, the way invoices say it: «فقط مائة وخمسون دينار لا غير».

const ONES = ["", "واحد", "اثنان", "ثلاثة", "أربعة", "خمسة", "ستة", "سبعة", "ثمانية", "تسعة", "عشرة"];
const TEENS = ["عشرة", "أحد عشر", "اثنا عشر", "ثلاثة عشر", "أربعة عشر", "خمسة عشر", "ستة عشر", "سبعة عشر", "ثمانية عشر", "تسعة عشر"];
const TENS = ["", "", "عشرون", "ثلاثون", "أربعون", "خمسون", "ستون", "سبعون", "ثمانون", "تسعون"];
const HUNDREDS = ["", "مائة", "مائتان", "ثلاثمائة", "أربعمائة", "خمسمائة", "ستمائة", "سبعمائة", "ثمانمائة", "تسعمائة"];

function below1000(n: number): string {
  const parts: string[] = [];
  const h = Math.floor(n / 100);
  const r = n % 100;
  if (h) parts.push(HUNDREDS[h]);
  if (r) {
    if (r <= 10) parts.push(ONES[r]);
    else if (r < 20) parts.push(TEENS[r - 10]);
    else parts.push(r % 10 ? `${ONES[r % 10]} و${TENS[Math.floor(r / 10)]}` : TENS[Math.floor(r / 10)]);
  }
  return parts.join(" و");
}

/** One scale (thousands, millions…): «ألف», «ألفان», «ثلاثة آلاف», «أحد عشر ألف». */
function scale(count: number, one: string, two: string, many: string): string {
  if (count === 1) return one;
  if (count === 2) return two;
  if (count <= 10) return `${below1000(count)} ${many}`;
  return `${below1000(count)} ${one}`;
}

/** A whole number in Arabic words (0 to 999,999,999,999). */
export function numberToWords(n: number): string {
  n = Math.floor(Math.abs(n));
  if (n === 0) return "صفر";
  const groups: string[] = [];
  const billions = Math.floor(n / 1e9);
  const millions = Math.floor((n % 1e9) / 1e6);
  const thousands = Math.floor((n % 1e6) / 1e3);
  const rest = n % 1e3;
  if (billions) groups.push(billions >= 1000 ? `${numberToWords(billions)} مليار` : scale(billions, "مليار", "ملياران", "مليارات"));
  if (millions) groups.push(scale(millions, "مليون", "مليونان", "ملايين"));
  if (thousands) groups.push(scale(thousands, "ألف", "ألفان", "آلاف"));
  if (rest) groups.push(below1000(rest));
  return groups.join(" و");
}

/** An amount in dirham (1 dinar = 1000) as invoices write it: «فقط مائة وخمسون دينار وخمسمائة درهم لا غير». */
export function amountInWords(minor: number): string {
  const m = Math.round(Math.abs(minor));
  const dinars = Math.floor(m / 1000);
  const dirhams = m % 1000;
  const parts: string[] = [];
  if (dinars || !dirhams) parts.push(`${numberToWords(dinars)} دينار ليبي`);
  if (dirhams) parts.push(`${numberToWords(dirhams)} درهم`);
  return `فقط ${parts.join(" و")} لا غير`;
}
