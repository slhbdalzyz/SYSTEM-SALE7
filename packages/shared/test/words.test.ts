import { describe, expect, it } from "vitest";
import { amountInWords, numberToWords, readShopSettings } from "../src";

describe("amounts in Arabic words", () => {
  it("writes numbers the way invoices say them", () => {
    expect(numberToWords(0)).toBe("صفر");
    expect(numberToWords(7)).toBe("سبعة");
    expect(numberToWords(12)).toBe("اثنا عشر");
    expect(numberToWords(25)).toBe("خمسة وعشرون");
    expect(numberToWords(150)).toBe("مائة وخمسون");
    expect(numberToWords(200)).toBe("مائتان");
    expect(numberToWords(1000)).toBe("ألف");
    expect(numberToWords(2000)).toBe("ألفان");
    expect(numberToWords(3500)).toBe("ثلاثة آلاف وخمسمائة");
    expect(numberToWords(11000)).toBe("أحد عشر ألف");
    expect(numberToWords(1_250_075)).toBe("مليون ومائتان وخمسون ألف وخمسة وسبعون");
  });
  it("writes dinars and dirhams", () => {
    expect(amountInWords(150_000)).toBe("فقط مائة وخمسون دينار ليبي لا غير");
    expect(amountInWords(1_250_500)).toBe("فقط ألف ومائتان وخمسون دينار ليبي وخمسمائة درهم لا غير");
    expect(amountInWords(750)).toBe("فقط سبعمائة وخمسون درهم لا غير");
    expect(amountInWords(0)).toBe("فقط صفر دينار ليبي لا غير");
  });
  it("gives every invoice setting a default", () => {
    const r = readShopSettings({ receipt: { template: "fancy", color: "red" } }).receipt;
    expect([r.template, r.color, r.columns.unit, r.amountInWords, r.whatsappSize, r.officeSize, r.whatsappAs]).toEqual(["classic", "#0f766e", true, true, "roll", "A4", "link"]);
  });
});
