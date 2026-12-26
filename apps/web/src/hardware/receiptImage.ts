// Draws a receipt on a canvas the width of the paper. The browser does the Arabic shaping,
// so the printer only ever gets black and white dots.
import { METHOD_LABELS, ORDER_TYPE_LABELS, computeLine, computeTotals, formatMoney, formatQty, warrantyLabel, warrantyUntil } from "@pos/shared";
import type { ReceiptData } from "../pos/Receipt";
import { loanLines } from "../pos/shiftReport";
import { partDetail, partName } from "../pos/settleText";
import { debtLines, invoiceLook, lineName, qrLink, saleTitle, words } from "./invoiceParts";
import { qrMatrix } from "../invoiceLink";

export type Row =
  | { kind: "image"; src: string }
  | { kind: "center"; text: string; size?: number; bold?: boolean }
  | { kind: "pair"; right: string; left: string; size?: number; bold?: boolean }
  | { kind: "item"; name: string; detail: string; amount: string }
  /** An items-table row: the name, the quantity, the price, the total; small lines under the name. */
  | { kind: "cols"; cells: [string, string, string, string]; head?: boolean; sub?: string[] }
  | { kind: "qr"; text: string }
  | { kind: "rule" }
  | { kind: "space"; h: number };

const METHOD = METHOD_LABELS;
// No comma: in a right-to-left line it would jump to the other side of the time.
const when = (iso: string) => new Date(iso).toLocaleString("en-GB", { dateStyle: "short", timeStyle: "short" }).replace(",", "");

export function receiptRows(d: ReceiptData): Row[] {
  const shop = d.shop;
  const r = shop?.settings.receipt;
  const set = shop?.settings;
  const center = (text: string | false | null | undefined, size?: number, bold?: boolean): Row[] => (text ? [{ kind: "center", text, size, bold }] : []);
  // The shop (its logo, name, branch, address, phone, tax number), then what this paper is.
  const head = (title: string, at: string): Row[] => [
    ...(r?.showLogo && set?.logo ? [{ kind: "image", src: set.logo } as Row] : []),
    ...center(shop?.name ?? d.storeName, 30, true),
    ...center(shop && r?.showBranch && d.storeName !== shop.name && d.storeName, 20),
    ...center(r?.header),
    ...center(r?.showAddress && [set?.address, set?.city].filter(Boolean).join("، ")),
    ...center(r?.showPhone && [set?.phone, set?.phone2].filter(Boolean).join(" · ")),
    ...center(r?.showTaxNumber && set?.taxNumber && `الرقم الضريبي: ${set.taxNumber}`),
    ...center(r?.showTaxNumber && set?.commercialReg && `السجل التجاري: ${set.commercialReg}`),
    { kind: "rule" },
    ...center(d.copy ? "*** نسخة ***" : null, 22, true),
    { kind: "center", text: title, size: 24, bold: true },
    { kind: "center", text: when(at) },
    ...center(r?.showCashier === false ? d.deviceName : `${d.deviceName} · ${d.cashierName}`),
    { kind: "rule" },
  ];
  const bank = set?.bank;
  const tail: Row[] = [
    ...(r?.showBank && bank && (bank.accountNumber || bank.iban)
      ? [
          { kind: "center", text: [bank.name, bank.branch].filter(Boolean).join(" - ") || "الحساب المصرفي", bold: true } as Row,
          ...center(bank.accountName),
          ...center(bank.accountNumber && `رقم الحساب: ${bank.accountNumber}`),
          ...center(bank.iban && `IBAN: ${bank.iban}`),
          { kind: "rule" } as Row,
        ]
      : []),
    { kind: "space", h: 6 },
    { kind: "center", text: d.footer || r?.footer || "شكراً لزيارتكم" },
  ];
  // The kitchen's slip: big, no prices, the notes under each dish, and what was taken off.
  if (d.kitchen) {
    const k = d.kitchen;
    const add = k.lines.filter((l) => !l.cancelled);
    const off = k.lines.filter((l) => l.cancelled);
    const dish = (l: (typeof k.lines)[number], sign: string): Row[] => [
      { kind: "pair", right: `${sign}${l.name}`, left: `× ${formatQty(l.qtyMilli, l.qtyMilli % 1000 !== 0)}`, size: 26, bold: true },
      ...(l.note ? [{ kind: "center", text: `«${l.note}»`, size: 22 } as Row] : []),
    ];
    return [
      { kind: "center", text: "👨‍🍳 المطبخ", size: 22 },
      { kind: "center", text: k.label, size: 36, bold: true },
      { kind: "center", text: `${ORDER_TYPE_LABELS[k.orderType]} · ${when(k.at)}` },
      ...center(d.copy ? "*** نسخة ***" : null, 22, true),
      { kind: "rule" },
      ...add.flatMap((l) => dish(l, "")),
      ...(off.length ? [{ kind: "rule" } as Row, { kind: "center", text: "✖ إلغاء", size: 26, bold: true } as Row, ...off.flatMap((l) => dish(l, "✖ "))] : []),
      { kind: "rule" },
      { kind: "center", text: d.cashierName },
      { kind: "space", h: 20 },
    ];
  }
  if (d.loan) {
    const l = d.loan;
    const title = l.move === "open" ? (l.kind === "loan" ? "إيصال سلفة" : "إيصال أمانة") : l.kind === "loan" ? "رجوع سلفة" : "رفع من الأمانة";
    const day = (s: string) => s.split("-").reverse().join("/");
    return [
      ...head(title, l.at),
      { kind: "pair", right: "الاسم", left: l.personName, size: 24, bold: true },
      ...(l.phone ? [{ kind: "pair", right: "التلفون", left: l.phone } as Row] : []),
      { kind: "pair", right: l.move === "open" ? (l.kind === "loan" ? "خذا من المحل" : "حط عند المحل") : l.kind === "loan" ? "رجّع" : "رفع", left: formatMoney(l.amountMinor), size: 28, bold: true },
      { kind: "pair", right: l.kind === "loan" ? "الباقي عليه" : "الباقي عند المحل", left: formatMoney(l.leftMinor) },
      ...(l.dueOn && l.kind === "loan" && l.leftMinor > 0 ? [{ kind: "pair", right: "يرجّعها يوم", left: day(l.dueOn) } as Row] : []),
      ...(l.note ? [{ kind: "pair", right: "ملاحظة", left: l.note } as Row] : []),
      ...(l.sign ? [{ kind: "space", h: 40 } as Row, { kind: "pair", right: "التوقيع", left: "........................" } as Row, { kind: "space", h: 20 } as Row] : []),
      { kind: "rule" },
      ...tail,
    ];
  }
  if (d.ret) {
    const r = d.ret;
    return [
      ...head(`مرتجع ${r.number}`, new Date().toISOString()),
      { kind: "pair", right: "عن الفاتورة", left: r.originalNumber },
      ...(r.customerName ? [{ kind: "pair", right: "العميل", left: r.customerName } as Row] : []),
      { kind: "rule" },
      ...r.lines.map((l): Row => ({ kind: "item", name: l.name, detail: `× ${formatQty(l.qtyMilli, l.qtyMilli % 1000 !== 0)}`, amount: formatMoney(l.totalMinor, "") })),
      { kind: "rule" },
      { kind: "pair", right: "المبلغ المرجع", left: formatMoney(r.refundMinor ?? r.totalMinor), size: 26, bold: true },
      { kind: "pair", right: "طريقة الإرجاع", left: METHOD[r.method] },
      ...(r.pointsBack > 0 ? [{ kind: "pair", right: "نقاط رجعت", left: `${r.pointsBack} (${formatMoney(r.pointsMinor)})` } as Row] : []),
      ...(r.pointsTaken > 0 ? [{ kind: "pair", right: "نقاط انسحبت", left: String(r.pointsTaken) } as Row] : []),
      { kind: "pair", right: "السبب", left: r.reason },
      { kind: "rule" },
      ...tail,
    ];
  }
  if (d.shift) {
    const z = d.shift;
    const diff = z.countedCashMinor - z.expectedCashMinor;
    const m = (v: number) => formatMoney(v);
    return [
      ...head(z.x ? "تقرير X (الوردية مازالت مفتوحة)" : "تقرير قفل الوردية", z.closedAt),
      { kind: "pair", right: "فتحت", left: when(z.openedAt) },
      { kind: "pair", right: "قفلت", left: when(z.closedAt) },
      { kind: "rule" },
      { kind: "pair", right: `المبيعات (${z.sales} فاتورة)`, left: m(z.salesMinor), size: 24, bold: true },
      ...(Object.entries(z.byMethod) as [keyof typeof METHOD, number][]).filter(([, v]) => v).map(([k, v]): Row => ({ kind: "pair", right: `  ${METHOD[k]}`, left: m(v) })),
      ...(z.discountMinor > 0 ? [{ kind: "pair", right: "الخصومات", left: m(z.discountMinor) } as Row] : []),
      ...(z.promoMinor > 0 ? [{ kind: "pair", right: "العروض", left: m(z.promoMinor) } as Row] : []),
      ...(z.returns ? [{ kind: "pair", right: `المرتجعات (${z.returns})`, left: `−${m(z.returnsMinor)}` } as Row] : []),
      ...(z.debtPaidCashMinor ? [{ kind: "pair", right: "تسديد ديون (كاش)", left: m(z.debtPaidCashMinor) } as Row] : []),
      ...Object.entries(z.debtPaidOther ?? {}).map(([k, v]): Row => ({ kind: "pair", right: `تسديد ديون (${k})`, left: m(v) })),
      ...(z.drawerMoves ?? []).map((v): Row => ({ kind: "pair", right: `${v.kind === "in" ? "إيداع" : "سحب"}: ${v.reason}`, left: `${v.kind === "in" ? "+" : "−"}${m(v.amountMinor)}` })),
      ...loanLines(z).map((t): Row => { const [right, left] = t.split(": "); return { kind: "pair", right, left }; }),
      { kind: "rule" },
      { kind: "pair", right: "كاش أول الوردية", left: m(z.openingCashMinor) },
      ...(z.x
        ? [{ kind: "pair", right: "المفروض في الدرج توا", left: m(z.expectedCashMinor), bold: true } as Row]
        : [
          ...(z.blind ? [] : [{ kind: "pair", right: "الكاش المتوقع", left: m(z.expectedCashMinor), bold: true } as Row]),
          { kind: "pair", right: "الكاش الموجود", left: m(z.countedCashMinor), bold: true } as Row,
          ...Object.entries(z.notes ?? {}).filter(([, n]) => n > 0).sort((a, b) => Number(b[0]) - Number(a[0]))
            .map(([d, n]): Row => ({ kind: "pair", right: `  ${n} × ${d}`, left: m(Math.round(Number(d) * 1000) * n) })),
          ...(z.blind ? [] : [{ kind: "pair", right: diff === 0 ? "مطابق ✓" : diff > 0 ? "زيادة" : "عجز", left: m(Math.abs(diff)), size: 26, bold: true } as Row]),
          ...(z.card ? [{ kind: "pair", right: "البطاقة (الجهاز)", left: z.blind ? m(z.card.counted) : `${m(z.card.counted)} / ${m(z.card.expected)}` } as Row] : []),
          ...(z.transfer ? [{ kind: "pair", right: "التحويلات", left: z.blind ? m(z.transfer.counted) : `${m(z.transfer.counted)} / ${m(z.transfer.expected)}` } as Row] : []),
          ...(z.floatMinor !== null && z.floatMinor !== undefined ? [
            { kind: "pair", right: "فكّة للوردية الجاية", left: m(z.floatMinor) } as Row,
            { kind: "pair", right: "للخزنة", left: m(Math.max(0, z.countedCashMinor - z.floatMinor)), bold: true } as Row,
          ] : []),
          ...(z.reason ? [{ kind: "pair", right: "سبب الفرق", left: z.reason } as Row] : []),
          ...(z.approvedBy ? [{ kind: "pair", right: "وافق", left: z.approvedBy } as Row] : []),
        ]),
      ...(z.items.length ? [{ kind: "rule" } as Row, { kind: "center", text: "الأكثر مبيعاً", bold: true } as Row,
        ...z.items.map((l): Row => ({ kind: "item", name: l.name, detail: `× ${formatQty(l.qtyMilli, l.qtyMilli % 1000 !== 0)}`, amount: formatMoney(l.totalMinor, "") }))] : []),
      { kind: "rule" },
      { kind: "space", h: 30 },
      { kind: "center", text: "توقيع الكاشير ____________" },
      { kind: "space", h: 20 },
      { kind: "center", text: "توقيع المسؤول ____________" },
    ];
  }
  if (d.payment) {
    const p = d.payment;
    return [
      ...head("إيصال تسديد", p.at),
      { kind: "pair", right: "العميل", left: p.customerName },
      { kind: "pair", right: "المبلغ", left: formatMoney(p.amountMinor), size: 26, bold: true },
      ...(p.parts.length === 1
        ? [{ kind: "pair", right: "الطريقة", left: partName(p.parts[0]) } as Row]
        : p.parts.map((x) => ({ kind: "pair", right: partName(x), left: formatMoney(x.amountMinor) }) as Row)),
      ...p.parts.filter((x) => x.bank || x.reference).map((x) => ({ kind: "pair", right: p.parts.length === 1 ? "إلى" : `${partName(x)} إلى`, left: partDetail(x) }) as Row),
      ...(p.note ? [{ kind: "pair", right: "ملاحظة", left: p.note } as Row] : []),
      { kind: "pair", right: "الرصيد المتبقي", left: formatMoney(p.balanceMinor) },
      { kind: "rule" },
      ...tail,
    ];
  }
  const s = d.sale!;
  const t = computeTotals(s.lines, s.invoiceDiscountMinor);
  // Offer savings get their own line; "الخصم" is only what the cashier took off.
  const promo = s.lines.reduce((a, l) => a + (l.promoMinor ?? 0), 0);
  const look = invoiceLook(d);
  const col = look.columns;
  const unitCol = col.unit && s.lines.some((l) => l.unitName);
  const inWords = words(d, t.total);
  const qr = qrLink(d);
  return [
    ...head(`${saleTitle(d, "فاتورة")} ${s.number}`, s.createdAt),
    ...(d.customerName ? [{ kind: "pair", right: "العميل", left: d.customerName } as Row, { kind: "rule" } as Row] : []),
    ...(d.employeeName ? [{ kind: "pair", right: "على راتب", left: d.employeeName } as Row, { kind: "rule" } as Row] : []),
    ...(s.orderType ? [{ kind: "pair", right: ORDER_TYPE_LABELS[s.orderType], left: s.tableName ?? "", bold: true } as Row, { kind: "rule" } as Row] : []),
    { kind: "cols", head: true, cells: ["الصنف", "الكمية", "السعر", "الإجمالي"] },
    { kind: "rule" },
    ...s.lines.flatMap((l, i): Row[] => {
      const c = computeLine(l);
      const q = formatQty(l.qtyMilli, l.qtyMilli % 1000 !== 0);
      return [{
        kind: "cols",
        cells: [`${col.lineNo ? `${i + 1}. ` : ""}${lineName(l, unitCol)}`, unitCol && l.unitName ? `${q} ${l.unitName}` : q, formatMoney(l.priceMinor, ""), formatMoney(c.total, "")],
        sub: [
          ...(l.note ? [`«${l.note}»`] : []),
          ...(col.code && l.code ? [`الكود ${l.code}`] : []),
          ...(l.discountMinor ? [`خصم ${formatMoney(l.discountMinor, "")}`] : []),
          ...(l.promoMinor ? [`${l.offerName ?? "عرض"} −${formatMoney(l.promoMinor, "")}`] : []),
          ...(col.tax && c.tax ? [`منها ضريبة ${formatMoney(c.tax, "")}`] : []),
        ],
      },
      // Phones: the number of each one sold, and until when it is under warranty.
      ...(l.serials ?? []).map((sn): Row => ({ kind: "pair", right: "IMEI / S.N", left: sn })),
      ...(l.warrantyMonths ? [{ kind: "pair", right: warrantyLabel(l.warrantyMonths), left: `حتى ${(warrantyUntil(s.createdAt, l.warrantyMonths) ?? "").split("-").reverse().join("/")}` } as Row] : []),
      ];
    }),
    { kind: "rule" },
    ...(t.discount > 0 ? [{ kind: "pair", right: "المجموع", left: formatMoney(t.subtotal) } as Row] : []),
    ...(t.discount - promo > 0 ? [{ kind: "pair", right: "الخصم", left: formatMoney(t.discount - promo) } as Row] : []),
    ...(r?.showSavings !== false && promo > 0 ? [{ kind: "pair", right: "وفّرت من العروض", left: formatMoney(promo) } as Row] : []),
    ...(t.tax > 0 ? [{ kind: "pair", right: "منها ضريبة", left: formatMoney(t.tax) } as Row] : []),
    { kind: "pair", right: "الإجمالي", left: formatMoney(t.total), size: 32, bold: true },
    ...(inWords ? [{ kind: "center", text: inWords, size: 18 } as Row] : []),
    ...s.payments.map((p): Row => ({ kind: "pair", right: p.label ?? METHOD[p.method], left: formatMoney(p.amountMinor) })),
    ...((d.changeMinor ?? 0) > 0 ? [{ kind: "pair", right: "الباقي", left: formatMoney(d.changeMinor ?? 0) } as Row] : []),
    ...(debtLines(d).length ? [{ kind: "rule" } as Row, ...debtLines(d).map((x): Row => ({ kind: "pair", right: x.label, left: x.value, bold: x.bold }))] : []),
    ...(d.points
      ? [
          { kind: "rule" } as Row,
          ...(d.points.spent > 0 ? [{ kind: "pair", right: "نقاط مصروفة", left: String(d.points.spent) } as Row] : []),
          ...(d.points.earned > 0 ? [{ kind: "pair", right: "نقاط كسبتها", left: `+${d.points.earned}` } as Row] : []),
          { kind: "pair", right: "رصيد نقاطك", left: String(d.points.balance), bold: true } as Row,
        ]
      : []),
    { kind: "rule" },
    ...(look.terms ? [{ kind: "center", text: look.terms, size: 18 } as Row, { kind: "rule" } as Row] : []),
    ...(qr ? [{ kind: "qr", text: qr } as Row, { kind: "center", text: "امسح لعرض الفاتورة على تلفونك", size: 17 } as Row] : []),
    ...tail,
  ];
}

const FONT = `"Cairo", "Segoe UI", Tahoma, Arial, sans-serif`;

/** Loads the pictures a receipt shows (the logo), so drawing it stays synchronous. */
export async function loadReceiptImages(rows: Row[]): Promise<Map<string, HTMLImageElement>> {
  const out = new Map<string, HTMLImageElement>();
  for (const r of rows) {
    if (r.kind !== "image" || out.has(r.src)) continue;
    const img = new Image();
    img.src = r.src;
    try {
      await img.decode();
      out.set(r.src, img);
    } catch {
      /* a broken logo is left out */
    }
  }
  return out;
}

/** Lays the rows out on a canvas `dots` wide (384 for 58 mm, 576 for 80 mm paper). */
/** `textScale` is the shop's chosen text size (1 = normal), `margin` the blank edge in dots on each side. */
export function drawReceipt(rows: Row[], dots: number, images = new Map<string, HTMLImageElement>(), textScale = 1, margin?: number): HTMLCanvasElement {
  const pad = margin ?? Math.round(dots * 0.02);
  const base = dots >= 576 ? 22 : 20;
  const scale = (base / 22) * textScale;
  const canvas = document.createElement("canvas");
  canvas.width = dots;
  // Tall enough for any row (a wrapped name, the logo, the QR); trimmed to what was drawn at the end.
  canvas.height = Math.min(32000, 1200 + rows.length * 160);
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, dots, canvas.height);
  ctx.fillStyle = "#000";
  ctx.textBaseline = "top";
  ctx.direction = "rtl";
  const font = (size = 22, bold = false) => {
    ctx.font = `${bold ? "700" : "400"} ${Math.round(size * scale)}px ${FONT}`;
    return Math.round(size * scale * 1.45);
  };
  const wrap = (text: string, max: number) => {
    const words = text.split(" ");
    const lines: string[] = [];
    let cur = "";
    for (const w of words) {
      const next = cur ? `${cur} ${w}` : w;
      if (ctx.measureText(next).width > max && cur) {
        lines.push(cur);
        cur = w;
      } else cur = next;
    }
    if (cur) lines.push(cur);
    return lines;
  };
  let y = pad;
  for (const r of rows) {
    if (r.kind === "space") y += r.h;
    else if (r.kind === "image") {
      const img = images.get(r.src);
      if (!img) continue;
      // At most half the paper wide and 160 dots high, centred.
      const k = Math.min((dots * 0.5) / img.width, 160 / img.height, 1);
      const w = Math.round(img.width * k);
      const h = Math.round(img.height * k);
      ctx.drawImage(img, Math.round((dots - w) / 2), y, w, h);
      y += h + 8;
    }
    else if (r.kind === "qr") {
      // About 40% of the paper wide, centred, in whole dots per module so it stays sharp.
      const m = qrMatrix(r.text);
      const cell = Math.max(2, Math.floor((dots * 0.4) / m.length));
      const size = cell * m.length;
      const x0 = Math.round((dots - size) / 2);
      m.forEach((row, ry) => row.forEach((on, cx) => on && ctx.fillRect(x0 + cx * cell, y + ry * cell, cell, cell)));
      y += size + 8;
    }
    else if (r.kind === "cols") {
      // Right to left: the name takes the most room; the numbers sit centred in theirs.
      const W = dots - 2 * pad;
      const widths = [0.44, 0.17, 0.18, 0.21].map((k) => k * W);
      const lh = font(r.head ? 19 : 21, !!r.head);
      const cells = r.cells.map((c, i) => wrap(c, widths[i] - 6));
      let right = dots - pad;
      cells.forEach((lines, i) => {
        ctx.textAlign = i === 0 ? "right" : "center";
        const x = i === 0 ? right : right - widths[i] / 2;
        lines.forEach((line, k) => ctx.fillText(line, x, y + k * lh));
        right -= widths[i];
      });
      y += Math.max(...cells.map((c) => c.length)) * lh;
      if (r.sub?.length) {
        const sl = font(17);
        ctx.textAlign = "right";
        for (const line of r.sub.flatMap((x) => wrap(x, W))) {
          ctx.fillText(line, dots - pad, y);
          y += sl;
        }
      }
      y += 4;
    }
    else if (r.kind === "rule") {
      ctx.setLineDash([6, 4]);
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(pad, y + 6);
      ctx.lineTo(dots - pad, y + 6);
      ctx.stroke();
      ctx.setLineDash([]);
      y += 14;
    } else if (r.kind === "center") {
      const lh = font(r.size, r.bold);
      ctx.textAlign = "center";
      for (const line of wrap(r.text, dots - 2 * pad)) {
        ctx.fillText(line, dots / 2, y);
        y += lh;
      }
    } else if (r.kind === "pair") {
      const lh = font(r.size, r.bold);
      ctx.textAlign = "right";
      ctx.fillText(r.right, dots - pad, y);
      ctx.textAlign = "left";
      ctx.direction = "ltr";
      ctx.fillText(r.left, pad, y);
      ctx.direction = "rtl";
      y += lh;
    } else {
      let lh = font(22, true);
      ctx.textAlign = "right";
      for (const line of wrap(r.name, dots - 2 * pad)) {
        ctx.fillText(line, dots - pad, y);
        y += lh;
      }
      lh = font(20);
      ctx.fillText(r.detail, dots - pad, y);
      ctx.textAlign = "left";
      ctx.direction = "ltr";
      font(20, true);
      ctx.fillText(r.amount, pad, y);
      ctx.direction = "rtl";
      y += lh + 4;
    }
  }
  const out = document.createElement("canvas");
  out.width = dots;
  out.height = y + pad;
  out.getContext("2d")!.drawImage(canvas, 0, 0);
  return out;
}
