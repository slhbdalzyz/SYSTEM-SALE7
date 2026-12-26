import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it } from "vitest";
import { makeScaleBarcode, type CatalogProduct } from "@pos/shared";
import { db, storeCatalog, nextInvoiceNumber } from "../src/localdb";
import { findByCode } from "../src/lookup";
import { addLine, lineFor, repriceFor, switchUnit, toSaleInput } from "../src/pos/cart";
import { parseScaleLine, parseScaleOutput } from "../src/scale";

const water: CatalogProduct = {
  id: "11111111-1111-4111-8111-111111111111", name: "مياه", sku: "W1", categoryId: null, isWeighted: false, scaleCode: null, taxBp: 0,
  costMinor: 400, minStockMilli: 0, active: true, trackExpiry: false, updatedAt: new Date().toISOString(),
  units: [
    { id: "21111111-1111-4111-8111-111111111111", name: "قنينة", factorMilli: 1000, priceMinor: 750, isBase: true, barcodes: ["6191234500011"] },
    { id: "31111111-1111-4111-8111-111111111111", name: "شد 6", factorMilli: 6000, priceMinor: 4000, isBase: false, barcodes: ["6191234500028"] },
  ],
};
const tomato: CatalogProduct = {
  ...water, id: "41111111-1111-4111-8111-111111111111", name: "طماطم", sku: null, isWeighted: true, scaleCode: "00101",
  units: [{ id: "51111111-1111-4111-8111-111111111111", name: "كيلو", factorMilli: 1000, priceMinor: 3500, isBase: true, barcodes: [] }],
};

beforeEach(async () => {
  await db.delete();
  await db.open();
  await storeCatalog([water, tomato], true);
});

describe("lookup", () => {
  it("finds the unit a barcode belongs to", async () => {
    expect((await findByCode("6191234500028"))?.unit.name).toBe("شد 6");
  });
  it("reads weight from a scale label", async () => {
    const hit = await findByCode(makeScaleBarcode("20", "00101", 1250));
    expect(hit?.product.name).toBe("طماطم");
    expect(hit?.qtyMilli).toBe(1250);
  });
  it("finds by SKU and misses unknown codes", async () => {
    expect((await findByCode("W1"))?.product.id).toBe(water.id);
    expect(await findByCode("0000000000000")).toBeNull();
  });
  it("forgets barcodes removed from a product on the next sync", async () => {
    await storeCatalog([{ ...water, units: [{ ...water.units[0], barcodes: ["999"] }] }], false);
    expect(await findByCode("6191234500011")).toBeNull();
    expect((await findByCode("999"))?.product.id).toBe(water.id);
  });
});

describe("cart", () => {
  it("merges the same counted item and keeps weighed items apart", () => {
    let r = addLine([], lineFor(water, water.units[0], 1000));
    r = addLine(r.lines, lineFor(water, water.units[0], 2000));
    expect(r.lines).toHaveLength(1);
    expect(r.lines[0].qtyMilli).toBe(3000);
    r = addLine(r.lines, lineFor(tomato, tomato.units[0], 500));
    r = addLine(r.lines, lineFor(tomato, tomato.units[0], 700));
    expect(r.lines).toHaveLength(3);
  });
});

describe("device", () => {
  it("numbers invoices per device", async () => {
    expect(await nextInvoiceNumber("P1")).toBe("P1-1");
    expect(await nextInvoiceNumber("P1")).toBe("P1-2");
  });
  it("parses common scale outputs", () => {
    expect(parseScaleLine("ST,GS,+  1.250kg")).toBe(1250);
    expect(parseScaleLine("  850 g")).toBe(850);
    expect(parseScaleLine("---")).toBeNull();
    expect(parseScaleLine("US,GS,+  1.180kg")).toBeNull(); // still settling
    expect(parseScaleLine("01250")).toBe(1250);
    expect(parseScaleLine("2.5 lb")).toBe(1134);
    expect(parseScaleOutput("0.98kg\r\nUS,GS,+  1.010kg\r\nST,GS,+  1.020kg\r\nUS,GS,+  1.100kg\r\n")).toBe(1020);
    expect(parseScaleOutput("\x02  0.000kg\x03")).toBeNull();
  });
});

describe("receipt rows for the thermal printer", async () => {
  const { receiptRows } = await import("../src/hardware/receiptImage");
  const base = { storeName: "المحل", deviceName: "كاشير 1", cashierName: "أحمد" };
  const text = (rows: ReturnType<typeof receiptRows>) => JSON.stringify(rows);

  it("lists each line, the total, the cash and the change", () => {
    const rows = receiptRows({
      ...base,
      changeMinor: 1500,
      sale: {
        id: water.id, number: "P1-0007", createdAt: "2026-10-24T10:00:00Z", invoiceDiscountMinor: 0, totalMinor: 8500,
        lines: [{ productId: water.id, unitId: water.units[0].id, name: "مياه", qtyMilli: 2000, priceMinor: 750, discountMinor: 0, promoMinor: 0, taxBp: 0 },
                { productId: water.id, unitId: water.units[1].id, name: "مياه شد 6", qtyMilli: 1000, priceMinor: 7000, discountMinor: 0, promoMinor: 0, taxBp: 0 }],
        payments: [{ method: "cash", amountMinor: 10000 }],
      },
    });
    const t = text(rows);
    for (const s of ["المحل", "P1-0007", "مياه شد 6", "8.500", "10.000", "1.500"]) expect(t).toContain(s);
  });

  it("shows points spent, earned and the new balance, and points given back on a return", () => {
    const t = text(receiptRows({
      ...base,
      points: { spent: 200, earned: 8, balance: 33 },
      sale: {
        id: water.id, number: "P1-0009", createdAt: "2026-10-24T10:00:00Z", invoiceDiscountMinor: 0, totalMinor: 10000,
        lines: [{ productId: water.id, unitId: water.units[1].id, name: "مياه شد 6", qtyMilli: 1000, priceMinor: 10000, discountMinor: 0, promoMinor: 0, taxBp: 0 }],
        payments: [{ method: "points", amountMinor: 2000 }, { method: "cash", amountMinor: 8000 }],
      },
    }));
    for (const s of ["نقاط", "2.000", "نقاط مصروفة", "200", "+8", "رصيد نقاطك", "33"]) expect(t).toContain(s);
    const r = text(receiptRows({ ...base, ret: { number: "P1-0010", originalNumber: "P1-0009", customerName: "زبون", method: "cash", totalMinor: 10000, refundMinor: 8000, pointsMinor: 2000, pointsBack: 200, pointsTaken: 8, reason: "تالف", lines: [] } }));
    for (const s of ["8.000", "نقاط رجعت", "200 (2.000", "نقاط انسحبت"]) expect(r).toContain(s);
  });

  it("shows what is left on a credit invoice and all the customer owes, unless the shop hides it", async () => {
    const { readShopSettings } = await import("@pos/shared");
    const { pageHtml } = await import("../src/hardware/pageInvoice");
    const sale = {
      id: water.id, number: "P1-0011", createdAt: "2026-10-24T10:00:00Z", invoiceDiscountMinor: 0, totalMinor: 50000,
      lines: [{ productId: water.id, unitId: water.units[0].id, name: "مياه", qtyMilli: 1000, priceMinor: 50000, discountMinor: 0, promoMinor: 0, taxBp: 0 }],
      payments: [{ method: "credit" as const, amountMinor: 50000 }],
    };
    const d = { ...base, sale, customerName: "عبدالباسط", debt: { creditMinor: 50000, leftMinor: 30000, balanceMinor: 120000 } };
    const t = text(receiptRows(d));
    for (const s of ["المتبقي من الفاتورة", "30.000", "إجمالي الدين عليك", "120.000"]) expect(t).toContain(s);
    const page = pageHtml(d, { size: "A4", textScale: 1, marginMm: 0 });
    for (const s of ["المتبقي من الفاتورة", "30.000", "إجمالي الدين عليك", "120.000"]) expect(page).toContain(s);
    // Paid in cash and owing nothing: no debt lines. The shop can switch them off.
    expect(text(receiptRows({ ...d, debt: { creditMinor: 0, leftMinor: 0, balanceMinor: 0 } }))).not.toContain("الدين");
    const off = { name: "المحل", settings: readShopSettings({ receipt: { showDebt: false } }) };
    expect(text(receiptRows({ ...d, shop: off }))).not.toContain("الدين");
  });

  it("prints a refund and a debt payment", () => {
    const r = text(receiptRows({ ...base, ret: { number: "P1-0008", originalNumber: "P1-0007", customerName: null, method: "cash", totalMinor: 1500, refundMinor: 1500, pointsMinor: 0, pointsBack: 0, pointsTaken: 0, reason: "تالف", lines: [{ name: "مياه", qtyMilli: 2000, totalMinor: 1500 }] } }));
    expect(r).toContain("P1-0007");
    expect(r).toContain("1.500");
    const p = text(receiptRows({ ...base, payment: { customerName: "محمد", amountMinor: 50000, cash: true, parts: [{ method: "cash", amountMinor: 50000 }], balanceMinor: 20000, at: "2026-10-24T10:00:00Z" } }));
    expect(p).toContain("محمد");
    expect(p).toContain("50.000");
    expect(p).toContain("كاش");
    // Split: each way with its amount, and where the transfer went.
    const s = text(receiptRows({ ...base, payment: { customerName: "محمد", amountMinor: 50000, cash: true, balanceMinor: 0, at: "2026-10-24T10:00:00Z", note: "دفعة شهر 10",
      parts: [{ method: "cash", amountMinor: 20000 }, { method: "transfer", amountMinor: 30000, bank: "مصرف الوحدة", reference: "TRX-9" }] } }));
    expect(s).toContain("تحويل مصرفي");
    expect(s).toContain("30.000");
    expect(s).toContain("مصرف الوحدة · TRX-9");
    expect(s).toContain("دفعة شهر 10");
  });

  it("prints the shop's own details from its settings, and marks a reprint as a copy", async () => {
    const { readShopSettings } = await import("@pos/shared");
    const settings = readShopSettings({
      phone: "0911111111", address: "شارع الجمهورية", city: "طرابلس", taxNumber: "TX-55", logo: "data:image/png;base64,AAAA",
      bank: { name: "مصرف الوحدة", accountNumber: "998877" }, receipt: { header: "مفتوح 24 ساعة", footer: "نورتونا", showBank: true, showTaxNumber: true, showCashier: false },
    });
    const sale = { id: water.id, number: "P1-0009", createdAt: "2026-10-24T10:00:00Z", invoiceDiscountMinor: 0, totalMinor: 750,
      lines: [{ productId: water.id, unitId: water.units[0].id, name: "مياه", qtyMilli: 1000, priceMinor: 750, discountMinor: 0, promoMinor: 0, taxBp: 0 }],
      payments: [{ method: "cash" as const, amountMinor: 750 }] };
    const rows = receiptRows({ ...base, storeName: "فرع السوق", shop: { name: "سوبرماركت النور", settings }, sale });
    const t = text(rows);
    expect(rows[0]).toEqual({ kind: "image", src: "data:image/png;base64,AAAA" });
    for (const s of ["سوبرماركت النور", "فرع السوق", "مفتوح 24 ساعة", "شارع الجمهورية، طرابلس", "0911111111", "TX-55", "مصرف الوحدة", "998877", "نورتونا"]) expect(t).toContain(s);
    expect(t).not.toContain("أحمد");
    expect(t).not.toContain("نسخة");
    expect(text(receiptRows({ ...base, shop: { name: "سوبرماركت النور", settings }, sale, copy: true }))).toContain("*** نسخة ***");
    // Without settings it still prints a plain receipt under the branch's name.
    const plain = text(receiptRows({ ...base, sale }));
    expect(plain).toContain("المحل");
    expect(plain).toContain("أحمد");
    expect(plain).not.toContain("998877");
  });
});

describe("switching the packing sold", () => {
  it("sells the same line as a pack at the pack's price, and back", () => {
    const piece = lineFor(water, water.units[0], 2000);
    expect(piece.units?.map((u) => u.name)).toEqual(["قنينة", "شد 6"]);
    const pack = switchUnit({ ...piece, discountMinor: 100 }, water.units[1].id);
    expect(pack).toMatchObject({ key: piece.key, unitId: water.units[1].id, unitName: "شد 6", priceMinor: 4000, qtyMilli: 2000, discountMinor: 0, isBaseUnit: false, name: "مياه (شد 6)" });
    expect(switchUnit(pack, water.units[0].id)).toMatchObject({ priceMinor: 750, name: "مياه (قنينة)" });
    expect(lineFor(tomato, tomato.units[0], 1000).units).toBeUndefined();
  });
});

describe("WhatsApp links", async () => {
  const { waNumber, waLink, fillTemplate, DEFAULT_INVOICE_MESSAGE } = await import("@pos/shared");
  it("turns Libyan numbers into WhatsApp numbers", () => {
    expect(waNumber("091-234 5678")).toBe("218912345678");
    expect(waNumber("+218 92 1234567")).toBe("218921234567");
    expect(waNumber("00218911111111")).toBe("218911111111");
    expect(waNumber("912345678")).toBe("218912345678");
    expect(waNumber("123")).toBeNull();
  });
  it("writes the message and leaves the number out when there is none", () => {
    const text = fillTemplate(DEFAULT_INVOICE_MESSAGE, { shop: "النور", number: "P1-7", total: "9.500 د.ل", link: "https://x/?r=1" });
    expect(text).toContain("P1-7");
    expect(text).toContain("https://x/?r=1");
    expect(fillTemplate("{a} {b}", { a: "1" })).toBe("1 {b}");
    expect(waLink("0912345678", "مرحبا")).toBe(`https://wa.me/218912345678?text=${encodeURIComponent("مرحبا")}`);
    expect(waLink(null, "x")).toBe("https://wa.me/?text=x");
  });
});

describe("shift-close (Z) report", async () => {
  const { shiftReport } = await import("../src/pos/shiftReport");
  const { receiptRows } = await import("../src/hardware/receiptImage");
  it("adds up sales by way of payment, returns, debt paid and the cash in the drawer", () => {
    const at = new Date().toISOString();
    const line = (qty: number, price: number) => ({ productId: water.id, unitId: water.units[0].id, name: "مياه", qtyMilli: qty, priceMinor: price, discountMinor: 0, promoMinor: 0, taxBp: 0 });
    const sale = (id: string, total: number, payments: { method: "cash" | "card" | "credit"; amountMinor: number }[], change = 0) => ({
      id, number: id, shiftId: "s", createdAt: at, totalMinor: total, cashierName: "أحمد", kind: "sale" as const,
      cashInMinor: payments.filter((p) => p.method === "cash").reduce((a, p) => a + p.amountMinor, 0), changeMinor: change,
      input: { id, number: id, shiftId: "s", createdAt: at, lines: [line(2000, total / 2)], invoiceDiscountMinor: 0, payments, totalMinor: total },
    });
    const list = [
      sale("A1", 10000, [{ method: "cash", amountMinor: 20000 }], 10000),
      sale("A2", 6000, [{ method: "card", amountMinor: 6000 }]),
      sale("A3", 4000, [{ method: "cash", amountMinor: 1000 }, { method: "credit", amountMinor: 3000 }]),
      { id: "r", number: "R1", shiftId: "s", createdAt: at, totalMinor: -1500, cashInMinor: -1500, changeMinor: 0, cashierName: "أحمد", input: null, kind: "return" as const },
      { id: "p", number: "تسديد", shiftId: "s", createdAt: at, totalMinor: 0, cashInMinor: 2500, changeMinor: 0, cashierName: "أحمد", input: null, kind: "payment" as const },
    ];
    const z = shiftReport({ openedAt: at, openingCashMinor: 50000 }, list, 61500, at);
    expect(z).toMatchObject({ sales: 3, salesMinor: 20000, byMethod: { cash: 11000, card: 6000, credit: 3000 }, returns: 1, returnsMinor: 1500, debtPaidCashMinor: 2500 });
    expect(z.expectedCashMinor).toBe(50000 + 10000 + 1000 - 1500 + 2500);
    expect(z.items[0]).toMatchObject({ name: "مياه", qtyMilli: 6000, totalMinor: 20000 });
    const rows = receiptRows({ storeName: "الرئيسي", deviceName: "كاشير 1", cashierName: "أحمد", shift: z });
    const text = rows.map((r) => ("text" in r ? r.text : "right" in r ? `${r.right} ${r.left}` : "")).join("\n");
    expect(text).toContain("تقرير قفل الوردية");
    expect(text).toContain("عجز");
  });
});

describe("spreadsheets from paper", async () => {
  const { mapSheet, parseCsv, readNumber, templateCsv } = await import("../src/admin/sheet");
  it("reads numbers the way people write them", () => {
    expect(readNumber("4.500")).toBe(4.5);
    expect(readNumber("12,5")).toBe(12.5);
    expect(readNumber("1,250.75")).toBe(1250.75);
    expect(readNumber("١٢٥٫٥ د.ل")).toBe(125.5);
    expect(readNumber("")).toBeNaN();
  });
  it("turns the filled template back into items, any column order, and points at bad lines", () => {
    const back = parseCsv(templateCsv("products"));
    expect(back[0][0]).toBe("اسم الصنف");
    const m = mapSheet("products", back);
    expect(m.rows[0]).toEqual({ name: "سكر 1 كيلو", barcode: "6281000000011", category: "المواد الغذائية", unit: "كيس", priceMinor: 4500, costMinor: 3800, qtyMilli: 24000, minStockMilli: 5000, weighted: false, packUnit: "شوال", packFactorMilli: 10000, packPriceMinor: 42000 });
    expect(m.rows[1]).toMatchObject({ name: "بيبسي علبة", unit: "علبة", packUnit: "صندوق", packFactorMilli: 24000, packPriceMinor: 30000, packBarcode: "6281000000035" });
    expect(m.rows[2]).toMatchObject({ name: "طماطم", qtyMilli: 40500, weighted: true });
    expect(m.rows[2].barcode).toBeUndefined();
    expect(m.rows[2].packUnit).toBeUndefined();
    const odd = mapSheet("products", [["دفتر البقالة"], ["الكمية", "السعر", "الاسم"], ["3", "abc", "بيبسي"], ["", "", ""], ["2", "1.5", "مياه"], ["1", "1", ""]]);
    expect(odd.rows).toEqual([expect.objectContaining({ name: "مياه", priceMinor: 1500, qtyMilli: 2000 })]);
    expect(odd.lines).toEqual([5]);
    expect(odd.errors).toEqual([{ row: 3, message: "السعر مش رقم: abc" }, { row: 6, message: "بدون اسم" }]);
    expect(mapSheet("customers", [["شي"], ["ثاني"]]).missing).toEqual(["اسم العميل"]);
  });
  it("adds a box of 24 to an item, and reads a line typed per box", () => {
    const head = ["الاسم", "الوحدة", "سعر البيع", "التكلفة", "الكمية", "العبوة الكبيرة", "فيها كم", "سعر العبوة"];
    const m = mapSheet("products", [head,
      ["مياه", "قنينة", "1", "0.6", "48", "صندوق", "12", ""],
      ["عصير", "علبة", "2", "", "", "", "24", "40"],
      // «صندوق فيه 24» typed as the unit: price, cost and quantity are per box.
      ["حليب", "صندوق", "36", "24", "3", "", "24", ""],
      ["تونة", "علبة", "5", "", "", "كرتونة", "", ""],
      ["رز", "كيس", "5", "", "", "شوال", "1", ""],
    ]);
    expect(m.rows[0]).toMatchObject({ unit: "قنينة", priceMinor: 1000, qtyMilli: 48000, packUnit: "صندوق", packFactorMilli: 12000 });
    expect(m.rows[0].packPriceMinor).toBeUndefined();
    expect(m.rows[1]).toMatchObject({ packUnit: "صندوق", packFactorMilli: 24000, packPriceMinor: 40000 });
    expect(m.rows[2]).toMatchObject({ unit: "حبة", priceMinor: 1500, costMinor: 1000, qtyMilli: 72000, packUnit: "صندوق", packFactorMilli: 24000, packPriceMinor: 36000 });
    expect(m.errors).toEqual([{ row: 5, message: "اكتب كم حبة في الـكرتونة" }, { row: 6, message: "العدد في العبوة لازم رقم صحيح أكبر من 1: 1" }]);
  });
  it("reads the debt book, fixing phone numbers Excel stripped of their 0", () => {
    const m = mapSheet("customers", [["الاسم", "الهاتف", "الدين"], ["محمد", 912345678, "125.5"], ["علي", "", "-20"]]);
    expect(m.rows).toEqual([{ name: "محمد", phone: "0912345678", balanceMinor: 125500 }, { name: "علي", balanceMinor: -20000 }]);
  });
});

describe("reading an .xlsx file", async () => {
  const { readXlsx, mapSheet } = await import("../src/admin/sheet");
  it("reads shared strings, inline strings, numbers and blank cells", async () => {
    const { zipSync, strToU8 } = await import("fflate");
    const x = (s: string) => strToU8(`<?xml version="1.0"?>${s}`);
    const zip = zipSync({
      "xl/workbook.xml": x(`<workbook xmlns:r="r"><sheets><sheet name="ديون" sheetId="1" r:id="rId1"/></sheets></workbook>`),
      "xl/_rels/workbook.xml.rels": x(`<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>`),
      "xl/sharedStrings.xml": x(`<sst><si><t>اسم العميل</t></si><si><t>الدين القديم</t></si><si><r><t>محمد </t></r><r><t>&amp; أولاده</t></r></si></sst>`),
      "xl/worksheets/sheet1.xml": x(`<worksheet><sheetData>
        <row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="s"><v>1</v></c></row>
        <row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>912345678</v></c><c r="C2"><v>125.5</v></c></row>
        <row r="4"><c r="A4" t="inlineStr"></c><c r="B4"/></row>
        <row r="5"><c r="A5" t="inlineStr"><is><t>سالم</t></is></c><c r="C5" t="str"><v>40</v></c></row>
      </sheetData></worksheet>`),
    });
    const rows = readXlsx(zip);
    expect(rows[0]).toEqual(["اسم العميل", "", "الدين القديم"]);
    expect(rows[1]).toEqual(["محمد & أولاده", 912345678, 125.5]);
    expect(rows[2]).toEqual([]);
    expect(mapSheet("customers", rows).rows).toEqual([{ name: "محمد & أولاده", balanceMinor: 125500 }, { name: "سالم", balanceMinor: 40000 }]);
  });
});

describe("saving parts of the shop as Excel", async () => {
  const { readXlsx, mapSheet, writeXlsx, headersOf } = await import("../src/admin/sheet");
  it("writes a file «من الدفتر للنظام» reads back: barcodes as text, services without stock", async () => {
    const blob = writeXlsx("الأصناف", [
      headersOf("products"),
      ["بيبسي علبة", "06281000000028", "المشروبات", "علبة", "صندوق", 24, 30, "6281000000035", 1.5, 1, 96, 24, "لا", "لا"],
      ["تركيب لصقة شاشة", "", "خدمات", "جهاز", "", null, null, "", 5, 0, null, null, "لا", "نعم"],
      ["محمد & <أولاده>", "", "", "قطعة", "", null, null, "", 2, 1, 3, null, "لا", "لا"],
    ]);
    const rows = readXlsx(new Uint8Array(await blob.arrayBuffer()));
    expect(rows[1][1]).toBe("06281000000028");
    const m = mapSheet("products", rows);
    expect(m.errors).toEqual([]);
    expect(m.rows[0]).toMatchObject({ name: "بيبسي علبة", barcode: "06281000000028", unit: "علبة", priceMinor: 1500, qtyMilli: 96000, packUnit: "صندوق", packFactorMilli: 24000, packPriceMinor: 30000, packBarcode: "6281000000035" });
    expect(m.rows[1]).toMatchObject({ name: "تركيب لصقة شاشة", service: true, qtyMilli: 0, unit: "جهاز" });
    expect(m.rows[2]).toMatchObject({ name: "محمد & <أولاده>", qtyMilli: 3000 });
  });
});

describe("phones by IMEI", async () => {
  const { toSaleInput } = await import("../src/pos/cart");
  const { receiptRows } = await import("../src/hardware/receiptImage");
  const phone: CatalogProduct = {
    ...water, id: "61111111-1111-4111-8111-111111111111", name: "سامسونج A15", sku: null, serialized: true, warrantyMonths: 12, serials: ["354678110000010", "354678110000028"],
    units: [{ id: "71111111-1111-4111-8111-111111111111", name: "حبة", factorMilli: 1000, priceMinor: 650000, isBase: true, barcodes: [] }],
  };

  it("finds the phone by the IMEI on its box, and keeps each number once on the line", async () => {
    await storeCatalog([water, phone], false);
    const hit = await findByCode("35-467811-000001-0");
    expect(hit).toMatchObject({ serial: "354678110000010", product: { id: phone.id } });
    let r = addLine([], { ...lineFor(phone, phone.units[0], 1000), serials: ["354678110000010"] });
    r = addLine(r.lines, { ...lineFor(phone, phone.units[0], 1000), serials: ["354678110000028"] });
    expect(r.lines).toHaveLength(1);
    expect(r.lines[0]).toMatchObject({ qtyMilli: 2000, serialized: true, serials: ["354678110000010", "354678110000028"] });
    // A number sold no longer comes up once the till has the new stock list.
    await storeCatalog([{ ...phone, serials: ["354678110000028"] }], false);
    expect(await findByCode("354678110000010")).toBeNull();
  });

  it("prints each IMEI and the warranty's last day on the receipt", () => {
    const line = { ...lineFor(phone, phone.units[0], 1000), serials: ["354678110000010"] };
    const sale = toSaleInput({ id: phone.id, number: "P1-0100", shiftId: null, lines: [line], offers: [], invoiceDiscountMinor: 0, payments: [{ method: "cash", amountMinor: 650000 }] });
    expect(sale.lines[0]).toMatchObject({ serials: ["354678110000010"], warrantyMonths: 12 });
    const t = JSON.stringify(receiptRows({ storeName: "المحل", deviceName: "كاشير 1", cashierName: "أحمد", sale: { ...sale, createdAt: "2026-11-18T10:00:00Z" } }));
    expect(t).toContain("354678110000010");
    expect(t).toContain("ضمان سنة");
    expect(t).toContain("حتى 18/11/2027");
  });
});

describe("prices by kind of customer on the till", () => {
  const cement: CatalogProduct = {
    id: "00000000-0000-4000-8000-0000000000c1", name: "أسمنت", sku: null, categoryId: null, isWeighted: false, scaleCode: null, taxBp: 0, costMinor: 0, minStockMilli: 0,
    active: true, trackExpiry: false, updatedAt: new Date().toISOString(),
    units: [
      { id: "00000000-0000-4000-8000-0000000000c2", name: "شكارة", factorMilli: 1000, priceMinor: 42000, isBase: true, barcodes: [], tierPrices: { contractor: 39000 } },
      { id: "00000000-0000-4000-8000-0000000000c3", name: "طن", factorMilli: 20000, priceMinor: 800000, isBase: false, barcodes: [], tierPrices: { contractor: 760000 } },
    ],
  };
  it("prices a line for a contractor and moves it back when the customer goes", () => {
    const l = lineFor(cement, cement.units[0], 10_000, "contractor");
    expect(l.priceMinor).toBe(39000);
    const [back] = repriceFor([l], "contractor", "retail");
    expect(back.priceMinor).toBe(42000);
    // A price the cashier typed stays as it is.
    const [typed] = repriceFor([{ ...l, priceMinor: 37000 }], "contractor", null);
    expect(typed.priceMinor).toBe(37000);
    expect(switchUnit(l, cement.units[1].id, "contractor").priceMinor).toBe(760000);
  });
  it("carries the quote, the building site and the delivery on the sale", () => {
    const l = lineFor(cement, cement.units[0], 1000);
    const s = toSaleInput({ id: crypto.randomUUID(), number: "T1-1", shiftId: null, lines: [l], offers: [], invoiceDiscountMinor: 0, payments: [{ method: "cash", amountMinor: 42000 }],
      deal: { quoteId: "00000000-0000-4000-8000-0000000000d1", project: "عمارة السراج", delivery: { address: "قرجي" } } });
    expect(s.quoteId).toBe("00000000-0000-4000-8000-0000000000d1");
    expect(s.project).toBe("عمارة السراج");
    expect(s.delivery?.address).toBe("قرجي");
  });
});

describe("the shift report with the shop's closing options", async () => {
  const { receiptRows } = await import("../src/hardware/receiptImage");
  const { nonCash, zText } = await import("../src/pos/shiftReport");
  const base = { storeName: "المحل", deviceName: "كاشير 1", cashierName: "أحمد" };
  const z = {
    openedAt: "2026-11-24T06:00:00Z", closedAt: "2026-11-24T14:00:00Z", openingCashMinor: 20000, sales: 3, salesMinor: 45000,
    byMethod: { cash: 30000, card: 10000, transfer: 5000 }, discountMinor: 0, promoMinor: 0, returns: 0, returnsMinor: 0, debtPaidCashMinor: 0,
    expectedCashMinor: 50000, countedCashMinor: 45000, items: [],
    notes: { "20": 2, "5": 1 }, card: { counted: 9000, expected: 10000 }, transfer: { counted: 5000, expected: 5000 }, floatMinor: 20000, reason: "باقي غلط", approvedBy: "عادل",
  };

  it("splits card money from transfers", () => {
    expect(nonCash({ cash: 1, card: 2, sadad: 3, transfer: 4, cheque: 5, credit: 6 })).toEqual({ card: 5, transfer: 9 });
  });

  it("prints the count note by note, the card machine, the change left and who approved", () => {
    const t = JSON.stringify(receiptRows({ ...base, shift: z }));
    for (const s of ["2 × 20", "1 × 5", "الكاش المتوقع", "عجز", "البطاقة", "فكّة للوردية الجاية", "للخزنة", "25.000", "باقي غلط", "عادل"]) expect(t).toContain(s);
  });

  it("leaves out the expected cash and the difference on a blind close, and prints an X report without a count", () => {
    const blind = JSON.stringify(receiptRows({ ...base, shift: { ...z, blind: true } }));
    expect(blind).not.toContain("الكاش المتوقع");
    expect(blind).not.toContain("عجز");
    expect(blind).toContain("الكاش الموجود");
    const x = JSON.stringify(receiptRows({ ...base, shift: { ...z, x: true } }));
    expect(x).toContain("تقرير X");
    expect(x).not.toContain("الكاش الموجود");
  });

  it("writes the WhatsApp message with the difference even when the close was blind", () => {
    const t = zText({ ...z, blind: true }, { shop: "المحل", device: "كاشير 1", cashier: "أحمد" });
    expect(t).toContain("عجز: 5.000");
    expect(t).toContain("فكّة للوردية الجاية");
  });
});

describe("the cashier screen's layouts", async () => {
  const { keyMap, layoutForBusiness, pickLayout, tillButtons, tillLayoutSchema } = await import("@pos/shared");
  const base = tillLayoutSchema.parse({});

  it("follows the kind of shop, unless the owner picked one for the shop, the till or the cashier", () => {
    expect(layoutForBusiness("grocery")).toBe("fast");
    expect(layoutForBusiness("restaurant")).toBe("restaurant");
    expect(layoutForBusiness("other")).toBe("standard");
    expect(pickLayout(base, "pharmacy", "d1", "u1")).toBe("pharmacy");
    const s = { ...base, shop: "touch" as const, devices: { d1: "wholesale" as const }, users: { u1: "clothing" as const } };
    expect(pickLayout(s, "pharmacy", "d2", "u2")).toBe("touch");
    expect(pickLayout(s, "pharmacy", "d1", "u2")).toBe("wholesale");
    expect(pickLayout(s, "pharmacy", "d1", "u1")).toBe("clothing");
  });

  it("puts the layout's buttons first, hides what it leaves out, and lets the owner change both", () => {
    const fast = tillButtons(base, "fast");
    expect(fast.slice(0, 2)).toEqual(["qty", "remove"]);
    expect(fast).not.toContain("quote");
    const own = tillButtons({ ...base, order: ["void"], buttons: { quote: true, hold: false } }, "fast");
    expect(own[0]).toBe("void");
    expect(own).toContain("quote");
    expect(own).not.toContain("hold");
  });

  it("moves a key, and the action that had it takes the old one", () => {
    const m = keyMap({ ...base, keys: { pay: "F10" } });
    expect(m.F10).toBe("pay");
    expect(m.F12).toBe("return");
    expect(Object.keys(m)).toHaveLength(12);
  });
});

describe("the cashier screen's frames", async () => {
  const { STRUCTURES, normalizeStructure, pickStructure, readStructureCode, structureCode, tillLayoutSchema } = await import("@pos/shared");
  const dev = "11111111-1111-4111-8111-111111111111";
  const usr = "22222222-2222-4222-8222-222222222222";
  const own = { id: "c-x", name: "هيكل عربي ✨", icon: "🧩", cols: [{ w: "1fr" as const, blocks: ["cart" as const] }], bottom: [], sheet: false, collapseKeys: false, showGrid: false, sideCats: false };

  it("takes the cashier's frame, else the till's, else the shop's, and forgets one that was deleted", () => {
    const s = tillLayoutSchema.parse({ frame: { shop: "wide", devices: { [dev]: "tablet" }, users: { [usr]: "c-x" } }, structures: [own] });
    expect(pickStructure(s, dev, usr).id).toBe("c-x");
    expect(pickStructure(s, dev, null).id).toBe("tablet");
    expect(pickStructure(s, null, null).id).toBe("wide");
    expect(pickStructure({ ...s, structures: [] }, null, usr).id).toBe("wide");
    expect(pickStructure(tillLayoutSchema.parse({ frame: { shop: "gone" } })).id).toBe("classic");
  });

  it("puts every part a sale needs on the screen, once", () => {
    const n = normalizeStructure({ ...own, cols: [{ w: "1fr", blocks: ["cart", "cart"] }], bottom: ["cart", "keys"] });
    expect(n.cols[0].blocks).toEqual(["cart", "scan", "totals"]);
    expect(n.bottom).toEqual(["keys"]);
    for (const st of STRUCTURES) expect(normalizeStructure(st)).toEqual(st);
  });

  it("passes a frame to another shop as a code, Arabic name and all", () => {
    const code = structureCode(own);
    expect(code.startsWith("SALE7-FRAME:")).toBe(true);
    expect(readStructureCode(code)?.name).toBe("هيكل عربي ✨");
    expect(readStructureCode("SALE7-FRAME:bm9wZQ==")).toBeNull();
    expect(readStructureCode("hello")).toBeNull();
  });
});

describe("the invoice: columns, unit, words, terms and pages", async () => {
  const { receiptRows } = await import("../src/hardware/receiptImage");
  const { pageHtml } = await import("../src/hardware/pageInvoice");
  const { pageBreaks } = await import("../src/hardware/invoicePdf");
  const { readShopSettings } = await import("@pos/shared");
  const base = { storeName: "المحل", deviceName: "كاشير 1", cashierName: "أحمد" };
  const sale = {
    id: water.id, number: "P1-12", createdAt: "2026-10-24T10:00:00Z", invoiceDiscountMinor: 0, totalMinor: 15000,
    lines: [{ productId: water.id, unitId: water.units[1].id, name: "مياه (شد 6)", unitName: "شد 6", code: "6191234500028", qtyMilli: 3000, priceMinor: 5000, discountMinor: 0, promoMinor: 0, taxBp: 0 }],
    payments: [{ method: "cash" as const, amountMinor: 15000 }],
  };

  it("prints the 80 mm roll in columns, with the unit, the amount in words, the terms and the title", () => {
    const settings = readShopSettings({ receipt: { title: "فاتورة مبيعات", terms: "الاسترجاع خلال 3 أيام" } });
    const rows = receiptRows({ ...base, shop: { name: "النور", settings }, sale });
    const t = JSON.stringify(rows);
    expect(rows.some((r) => r.kind === "cols")).toBe(true);
    for (const s of ["فاتورة مبيعات P1-12", "شد 6", "فقط", "خمسة عشر", "الاسترجاع خلال 3 أيام"]) expect(t).toContain(s);
    // The unit has its own column: the name is not repeated with it.
    expect(t).not.toContain("مياه (شد 6)");
  });

  it("leaves out what the shop switched off", () => {
    const settings = readShopSettings({ receipt: { amountInWords: false, qr: false, columns: { unit: false } } });
    const t = JSON.stringify(receiptRows({ ...base, shop: { name: "النور", settings }, sale }));
    expect(t).not.toContain("فقط");
    expect(t).not.toContain('"kind":"qr"');
    expect(t).toContain("مياه (شد 6)");
  });

  it("draws the A4 page with the chosen template, colour, code column, stamp and terms", () => {
    const settings = readShopSettings({ receipt: { template: "modern", color: "#1d4ed8", columns: { code: true }, stamp: "data:image/png;base64,AAAA", terms: "شروط المحل" } });
    const html = pageHtml({ ...base, customerName: "محمد", shop: { name: "النور", settings }, sale }, { size: "A4", textScale: 1, marginMm: 0 });
    for (const s of ["#1d4ed8", "6191234500028", "data:image/png;base64,AAAA", "شروط المحل", "محمد", "شد 6", "فقط"]) expect(html).toContain(s);
  });

  it("cuts a long invoice into pages only between rows", () => {
    expect(pageBreaks([100, 200, 300], 250, 1000)).toEqual([]);
    expect(pageBreaks([90, 180, 270, 360, 450], 500, 200)).toEqual([180, 360]);
    // No row edge on the page: cut where it must.
    expect(pageBreaks([], 500, 200)).toEqual([200, 400]);
  });

  it("sends the unit and the barcode with the sale for printing", () => {
    const line = lineFor(water, water.units[1], 2000);
    const input = toSaleInput({ id: water.id, number: "P1-1", shiftId: null, lines: [line], offers: [], invoiceDiscountMinor: 0, payments: [] });
    expect(input.lines[0]).toMatchObject({ unitName: "شد 6", code: "6191234500028" });
  });
});

describe("the customer's statement on paper", async () => {
  const { pageHtml } = await import("../src/hardware/pageInvoice");
  const { readShopSettings } = await import("@pos/shared");
  const shop = { name: "النور", settings: readShopSettings({ receipt: { stamp: "data:image/png;base64,STAMP" } }) };
  const base = { storeName: "النور", deviceName: "", cashierName: "", shop };

  it("lists the due invoices with their items, what is left on each, the stamp and the balance in words", () => {
    const html = pageHtml({ ...base, statement: { customerName: "سنوسي", customerPhone: "0913804361", mode: "due", balanceMinor: 1585500, rows: [
      { at: "2026-12-01T10:00:00Z", label: "فاتورة", ref: "P9-15", totalMinor: 1585500, amountMinor: 1585500, balanceMinor: 1585500, lines: [{ name: "اسمنت", unitName: "شوال", qtyMilli: 20000, priceMinor: 45000, totalMinor: 900000 }] },
    ] } }, { size: "A4", textScale: 1, marginMm: 0 });
    for (const s of ["كشف الفواتير المستحقة مفصّل", "سنوسي", "0913804361", "P9-15", "اسمنت", "شوال", "1,585.500", "data:image/png;base64,STAMP", "فقط", "توقيع العميل"]) expect(html).toContain(s);
  });

  it("shows all the movement in a period with the balance carried in", () => {
    const html = pageHtml({ ...base, statement: { customerName: "سنوسي", mode: "all", from: "2026-11-01", carriedMinor: 5000, balanceMinor: 2000, rows: [
      { at: "2026-11-05T10:00:00Z", label: "تسديد", ref: "كاش", amountMinor: -3000, balanceMinor: 2000 },
    ] } }, { size: "A4", textScale: 1, marginMm: 0 });
    for (const s of ["كشف حساب", "رصيد سابق للفترة", "مجموع الدائن", "3.000", "2.000"]) expect(html).toContain(s);
  });
});

describe("a supplier's statement on paper", async () => {
  const { pageHtml } = await import("../src/hardware/pageInvoice");
  it("says what we owe the supplier, with the supplier's own words", () => {
    const html = pageHtml({ storeName: "النور", deviceName: "", cashierName: "", statement: { party: "supplier", customerName: "شركة الحبوب", mode: "due", balanceMinor: 55000, rows: [
      { at: "2026-12-01T10:00:00Z", label: "فاتورة شراء", ref: "F-1001", totalMinor: 105000, amountMinor: 105000, balanceMinor: 55000 },
    ] } }, { size: "A4", textScale: 1, marginMm: 0 });
    for (const s of ["كشف فواتير التوريد المستحقة", "المورد", "شركة الحبوب", "F-1001", "المستحق له", "توقيع المورد"]) expect(html).toContain(s);
    expect(html).not.toContain("توقيع العميل");
  });
});

describe("a count as a spreadsheet", async () => {
  const { countSheetRows } = await import("../src/admin/countExport");
  it("lists counted items with their difference and value, then what was not counted, then the totals", () => {
    const at = "2026-12-25T09:00:00.000Z";
    const rows = countSheetRows({
      note: "جرد آخر السنة", created_at: at, applied_at: null, categoryName: null,
      lines: [
        { name: "زيت 4 لتر", category: "زيوت", system_milli: 10000, counted_milli: 8000, damaged_milli: 1000, diff_milli: -1000, cost_minor: 45000, counted_by_name: "منى", counted_at: at },
        { name: "فلتر", category: "فلاتر", system_milli: 3000, counted_milli: 5000, damaged_milli: 0, diff_milli: 2000, cost_minor: 12500, counted_by_name: null, counted_at: at },
      ],
      left: [{ name: "شحم", category: "زيوت", system_milli: 2000, cost_minor: 7000 }],
      totals: { shortMinor: -45000, overMinor: 25000, damagedMinor: 45000, countedCostMinor: 460000, countedPriceMinor: 600000, leftCostMinor: 14000 },
    });
    expect(rows[0][0]).toBe("الصنف");
    // By department, then name: زيوت (zay) comes before فلاتر (fa).
    expect(rows[1].slice(0, 9)).toEqual(["زيت 4 لتر", "زيوت", 10, 8, 1, -1, 45, -45, 360]);
    expect(rows[2].slice(0, 9)).toEqual(["فلتر", "فلاتر", 3, 5, 0, 2, 12.5, 25, 62.5]);
    expect(rows[4]).toEqual(["باقي ما تعدّش"]);
    expect(rows[5].slice(0, 3)).toEqual(["شحم", "زيوت", 2]);
    expect(rows.find((r) => r[0] === "الناقص")?.[7]).toBe(-45);
    expect(rows.find((r) => r[0] === "قيمة المعدود بالتكلفة")?.[8]).toBe(460);
    expect(String(rows.at(-1)?.[0])).toContain("لسه ما تطبّقش");
  });
});

describe("counting without internet", async () => {
  const mem = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v), removeItem: (k: string) => void mem.delete(k) },
  });
  const { flushQueue, readQueue, writeQueue, isOffline } = await import("../src/admin/countQueue");
  const { ApiError } = await import("../src/api");
  const entry = (name: string) => ({ entryId: name, productId: name, name, isWeighted: false, countedMilli: 1000, damagedMilli: 0, add: true, countedAt: "2026-12-25T09:00:00.000Z" });

  it("sends what waited in order, keeps the rest while the internet is still down, and drops what the server turns down", async () => {
    writeQueue("c1", [entry("a"), entry("b"), entry("c"), entry("d")]);
    const sent: string[] = [];
    let online = true;
    const send = async (e: { name: string }) => {
      if (!online) throw new ApiError(0, "لا يوجد اتصال بالسيرفر");
      if (e.name === "b") throw new ApiError(400, "الجرد هذا مقفول");
      sent.push(e.name);
      if (e.name === "c") online = false;
    };
    const r = await flushQueue("c1", send);
    expect(sent).toEqual(["a", "c"]);
    expect(r).toEqual({ sent: 2, left: 1, refused: [{ name: "b", reason: "الجرد هذا مقفول" }] });
    expect(readQueue("c1").map((e) => e.name)).toEqual(["d"]);
    online = true;
    expect(await flushQueue("c1", send)).toEqual({ sent: 1, left: 0, refused: [] });
    expect(mem.has("count-queue:c1")).toBe(false);
  });

  it("tells no internet and a server that can't answer for now from a real refusal", () => {
    expect(isOffline(new ApiError(0, ""))).toBe(true);
    expect(isOffline(new ApiError(503, ""))).toBe(true);
    expect(isOffline(new ApiError(400, ""))).toBe(false);
    expect(isOffline(new Error("x"))).toBe(false);
  });
});
