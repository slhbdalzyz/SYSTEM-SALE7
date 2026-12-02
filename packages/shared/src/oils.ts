import { z } from "zod";

/**
 * Oils shops: one oil comes in sealed packs (1, 4, 5 litres), each with its own barcode and
 * price, and is also sold loose (فرط) from packs opened in the shop. Stock is kept in litres;
 * a pack opened becomes an "open container" that loose sales are poured from.
 *
 * Car card: each car by its plate, the oil it takes and when its next change is due.
 * Technicians: who did a service, and their share of its fee.
 */

/** How the loose litre is priced: one price for every litre, or the price set on the pack it is poured from. */
export const LOOSE_MODES = ["fixed", "pack"] as const;
export type LooseMode = (typeof LOOSE_MODES)[number];

export const TECH_KINDS = ["percent", "fixed"] as const;
export type TechKind = (typeof TECH_KINDS)[number];
/** A technician's share of a service: a percent of its fee (in basis points), or a fixed amount for each one done. */
export interface TechRate { kind: TechKind; value: number }

/** One pour from one open container, as the till sends it with the sale line. */
export const pourSchema = z.object({
  /** Made on the till when it opens a new pack, so an offline till can open one too. */
  containerId: z.string().uuid(),
  /** The pack the container was opened from (only needed when the till opened it). */
  unitId: z.string().uuid().optional(),
  /** The till opened this pack for this sale. */
  opened: z.boolean().optional(),
  qtyMilli: z.number().int().positive(),
});
export type Pour = z.infer<typeof pourSchema>;

/** Who did a service on this line, and the part of its share they get (10000 = all of it). */
export const lineTechSchema = z.object({ userId: z.string().uuid(), partBp: z.number().int().min(1).max(10000) });
export type LineTech = z.infer<typeof lineTechSchema>;

/** The car the bill is for: made or updated on the till, offline too. */
export const saleCarSchema = z.object({
  id: z.string().uuid(),
  plate: z.string().trim().min(1).max(30),
  name: z.string().trim().max(80).optional(),
  ownerName: z.string().trim().max(120).optional(),
  phone: z.string().trim().max(30).optional(),
  /** The odometer today. */
  km: z.number().int().min(0).max(5_000_000).optional(),
  oilProductId: z.string().uuid().optional(),
  oilQtyMilli: z.number().int().min(0).max(100_000).optional(),
  filterProductId: z.string().uuid().optional(),
  intervalKm: z.number().int().min(0).max(100_000).optional(),
  intervalMonths: z.number().int().min(0).max(36).optional(),
  /** An oil change was done on this bill: the next one is worked out from today. */
  changed: z.boolean().optional(),
  note: z.string().trim().max(300).optional(),
});
export type SaleCar = z.infer<typeof saleCarSchema>;

export const oilSettingsSchema = z.object({
  /** Kilometres between oil changes, and months, whichever comes first. */
  intervalKm: z.number().int().min(0).max(100_000).default(5000),
  intervalMonths: z.number().int().min(0).max(36).default(3),
  /** The labour service the «🛢 تغيير زيت» button adds. */
  serviceProductId: z.string().uuid().nullable().default(null),
  /** Remind this many days before the change is due. */
  remindDays: z.number().int().min(0).max(60).default(3),
  reminder: z.string().trim().max(600).default("السلام عليكم {name}،\nنذكّركم إن موعد تغيير زيت سيارتك {car} ({plate}) {due}.\nآخر تغيير: {last}.\nنستنوك في {shop} 🌹").catch("السلام عليكم {name}،\nنذكّركم إن موعد تغيير زيت سيارتك {car} ({plate}) {due}.\nآخر تغيير: {last}.\nنستنوك في {shop} 🌹"),
  /** Print a small label for each loose bottle (name, quantity, price, date). */
  looseLabel: z.boolean().default(false),
  /** Which open container to pour from first when the seller does not choose. */
  pourOrder: z.enum(["least", "oldest"]).default("least"),
});
export type OilSettings = z.infer<typeof oilSettingsSchema>;

/** An open container as the till keeps it. */
export interface OpenContainer {
  id: string;
  productId: string;
  unitId: string | null;
  /** Name of the pack it was opened from ("جالون 4 لتر"). */
  packName: string;
  sizeMilli: number;
  leftMilli: number;
  openedAt: string;
}

/** A sealed pack the seller can open. */
export interface SealedPack { unitId: string; name: string; sizeMilli: number; sealed: number }

export interface PourPart { containerId: string; unitId: string | null; packName: string; qtyMilli: number; opened: boolean; leftAfter: number }

/**
 * Where a loose sale is poured from: the container the seller picked first, then the other open
 * ones (least left first, or oldest), then new packs of the chosen size until it is covered.
 * Returns what is still missing when there is nothing more to open.
 */
export function planPour(a: {
  qtyMilli: number; open: OpenContainer[]; first?: string | null; order?: "least" | "oldest";
  newPack?: { unitId: string; name: string; sizeMilli: number } | null; newId?: () => string;
}): { parts: PourPart[]; missingMilli: number } {
  const order = a.order ?? "least";
  const rest = a.open.filter((c) => c.leftMilli > 0 && c.id !== a.first)
    .sort((x, y) => (order === "least" ? x.leftMilli - y.leftMilli : x.openedAt.localeCompare(y.openedAt)) || x.openedAt.localeCompare(y.openedAt));
  const firstC = a.open.find((c) => c.id === a.first && c.leftMilli > 0);
  const list = firstC ? [firstC, ...rest] : rest;
  let need = a.qtyMilli;
  const parts: PourPart[] = [];
  for (const c of list) {
    if (need <= 0) break;
    const take = Math.min(need, c.leftMilli);
    parts.push({ containerId: c.id, unitId: c.unitId, packName: c.packName, qtyMilli: take, opened: false, leftAfter: c.leftMilli - take });
    need -= take;
  }
  const make = a.newId ?? (() => crypto.randomUUID());
  // New packs, as many as it takes (a 6-litre pour from 4-litre gallons opens two).
  for (let i = 0; need > 0 && a.newPack && a.newPack.sizeMilli > 0 && i < 50; i++) {
    const take = Math.min(need, a.newPack.sizeMilli);
    parts.push({ containerId: make(), unitId: a.newPack.unitId, packName: a.newPack.name, qtyMilli: take, opened: true, leftAfter: a.newPack.sizeMilli - take });
    need -= take;
  }
  return { parts, missingMilli: Math.max(0, need) };
}

/** The price of a loose litre poured from a pack: the pack's own loose price in "pack" mode, else the fixed one. */
export function loosePrice(mode: LooseMode | null | undefined, fixedMinor: number, pack?: { loosePriceMinor?: number | null } | null): number {
  if (mode === "pack" && pack?.loosePriceMinor && pack.loosePriceMinor > 0) return pack.loosePriceMinor;
  return fixedMinor;
}

/** A pack's litres sold loose come to less than the sealed pack: the shop loses selling it open. */
export function looseCheaper(perLitreMinor: number, pack: { sizeMilli: number; priceMinor: number }): boolean {
  return perLitreMinor > 0 && pack.priceMinor > 0 && Math.round((perLitreMinor * pack.sizeMilli) / 1000) < pack.priceMinor;
}

/** The rate that applies: this technician on this service, else the service's, else the technician's own. */
export function techRateFor(override: TechRate | null | undefined, service: TechRate | null | undefined, tech: TechRate | null | undefined): TechRate | null {
  for (const r of [override, service, tech]) if (r && r.value > 0) return r;
  return null;
}

/** A technician's share of one line: a percent of the fee after discounts, or a fixed amount per piece, times their part. */
export function techShare(rate: TechRate | null, baseMinor: number, qtyMilli: number, partBp: number): number {
  if (!rate || rate.value <= 0) return 0;
  const whole = rate.kind === "percent" ? (baseMinor * rate.value) / 10000 : (rate.value * qtyMilli) / 1000;
  return Math.round((whole * partBp) / 10000);
}

/** Splits 10000 evenly over n technicians (the first takes the rounding). */
export function evenParts(n: number): number[] {
  if (n <= 0) return [];
  const each = Math.floor(10000 / n);
  return Array.from({ length: n }, (_, i) => (i === 0 ? 10000 - each * (n - 1) : each));
}

/** Next change: so many kilometres on, and so many months from the day it was done. */
export function nextChange(a: { km?: number | null; at: string; intervalKm: number; intervalMonths: number }): { nextKm: number | null; nextAt: string | null } {
  const nextKm = a.km != null && a.intervalKm > 0 ? a.km + a.intervalKm : null;
  let nextAt: string | null = null;
  if (a.intervalMonths > 0) {
    const d = new Date(a.at);
    const day = d.getUTCDate();
    const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + a.intervalMonths, 1));
    const last = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate();
    t.setUTCDate(Math.min(day, last));
    nextAt = t.toISOString().slice(0, 10);
  }
  return { nextKm, nextAt };
}

/** A plate written however (spaces, dashes, Arabic digits) as one key to find it by. */
export function plateKey(plate: string): string {
  return plate.replace(/[٠-٩]/g, (d) => String("٠١٢٣٤٥٦٧٨٩".indexOf(d))).replace(/[\s\-_/.|]+/g, "").toUpperCase();
}

/** Litres for people: 0.75 → "750 مل", 1.5 → "1.5 لتر". */
export function litres(milli: number): string {
  if (Math.abs(milli) < 1000 && milli % 1 === 0 && milli !== 0) return `${milli} مل`;
  const v = milli / 1000;
  return `${Number.isInteger(v) ? v : v.toFixed(3).replace(/0+$/, "").replace(/\.$/, "")} لتر`;
}

/** The reminder message with its blanks filled. */
export function oilReminder(template: string, v: { name: string; car: string; plate: string; due: string; last: string; shop: string }): string {
  return template.replace(/\{(\w+)\}/g, (m, k: string) => (k in v ? (v as Record<string, string>)[k] : m));
}

/** A pour for people: new packs of the same size taken whole are shown once, "× 3". */
export function groupPours<T extends { packName: string; qtyMilli: number; opened?: boolean; leftAfter?: number; containerId: string }>(parts: T[]): (T & { times: number })[] {
  const out: (T & { times: number })[] = [];
  for (const p of parts) {
    const last = out[out.length - 1];
    if (last && p.opened && last.opened && last.packName === p.packName && last.qtyMilli === p.qtyMilli && (last.leftAfter ?? 0) === (p.leftAfter ?? 0)) last.times++;
    else out.push({ ...p, times: 1 });
  }
  return out;
}
