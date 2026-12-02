import { describe, expect, it } from "vitest";
import { evenParts, litres, looseCheaper, loosePrice, nextChange, oilReminder, planPour, plateKey, techRateFor, techShare } from "../src/oils";

const open = [
  { id: "a", productId: "p", unitId: "g4", packName: "جالون 4 لتر", sizeMilli: 4000, leftMilli: 500, openedAt: "2026-12-01T08:00:00Z" },
  { id: "b", productId: "p", unitId: "g5", packName: "جالون 5 لتر", sizeMilli: 5000, leftMilli: 3000, openedAt: "2026-11-30T08:00:00Z" },
];

describe("oils", () => {
  it("pours from the least left first, then opens new packs", () => {
    let n = 0;
    const r = planPour({ qtyMilli: 6000, open, newPack: { unitId: "g4", name: "جالون 4 لتر", sizeMilli: 4000 }, newId: () => `new${++n}` });
    expect(r.parts.map((p) => [p.containerId, p.qtyMilli, p.opened])).toEqual([["a", 500, false], ["b", 3000, false], ["new1", 2500, true]]);
    expect(r.missingMilli).toBe(0);
  });
  it("honours the container the seller picked, and the oldest order", () => {
    expect(planPour({ qtyMilli: 1000, open, first: "b" }).parts[0].containerId).toBe("b");
    expect(planPour({ qtyMilli: 1000, open, order: "oldest" }).parts[0].containerId).toBe("b");
    expect(planPour({ qtyMilli: 9000, open }).missingMilli).toBe(5500);
  });
  it("loose price by mode and the cheaper warning", () => {
    expect(loosePrice("fixed", 10000, { loosePriceMinor: 9000 })).toBe(10000);
    expect(loosePrice("pack", 10000, { loosePriceMinor: 9000 })).toBe(9000);
    expect(loosePrice("pack", 10000, { loosePriceMinor: null })).toBe(10000);
    expect(looseCheaper(9000, { sizeMilli: 4000, priceMinor: 40000 })).toBe(true);
    expect(looseCheaper(11000, { sizeMilli: 4000, priceMinor: 40000 })).toBe(false);
  });
  it("technician share: override, service, own rate; split", () => {
    const r = techRateFor(null, { kind: "percent", value: 3000 }, { kind: "fixed", value: 5000 });
    expect(r).toEqual({ kind: "percent", value: 3000 });
    expect(techRateFor({ kind: "fixed", value: 2000 }, r, null)).toEqual({ kind: "fixed", value: 2000 });
    expect(techShare(r, 20000, 1000, 10000)).toBe(6000);
    expect(techShare(r, 20000, 1000, 5000)).toBe(3000);
    expect(techShare({ kind: "fixed", value: 5000 }, 20000, 2000, 10000)).toBe(10000);
    expect(evenParts(3)).toEqual([3334, 3333, 3333]);
  });
  it("next change, plates, litres, reminder", () => {
    expect(nextChange({ km: 120000, at: "2026-11-30T10:00:00Z", intervalKm: 5000, intervalMonths: 3 })).toEqual({ nextKm: 125000, nextAt: "2027-02-28" });
    expect(plateKey("٥ - 123 456")).toBe("5123456");
    expect(litres(750)).toBe("750 مل");
    expect(litres(1500)).toBe("1.5 لتر");
    expect(oilReminder("{name} {plate} {x}", { name: "علي", car: "", plate: "5-1", due: "", last: "", shop: "" })).toBe("علي 5-1 {x}");
  });
});
