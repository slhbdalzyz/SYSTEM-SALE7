import type { CatalogCustomer, CatalogProduct, Offer } from "@pos/shared";
import { api, ApiError } from "./api";
import { db, getMeta, setMeta, storeCatalog } from "./localdb";
import { session } from "./session";
import { syncOils } from "./pos/oils";

export interface SyncState {
  online: boolean;
  pending: number;
  failed: number;
  lastSync: string | null;
  error: string | null;
}

let state: SyncState = { online: navigator.onLine, pending: 0, failed: 0, lastSync: null, error: null };
const listeners = new Set<(s: SyncState) => void>();

function update(p: Partial<SyncState>) {
  state = { ...state, ...p };
  listeners.forEach((l) => l(state));
}

export function onSync(fn: (s: SyncState) => void) {
  listeners.add(fn);
  fn(state);
  return () => listeners.delete(fn);
}

export async function refreshCounts() {
  const all = await db.outbox.toArray();
  const counts = { pending: all.length, failed: all.filter((o) => o.error).length };
  update(counts);
  return counts;
}

/** Tells the server this till is there and what it still holds, when that changed or once a minute. */
let lastBeat = { at: 0, key: "" };
async function heartbeat(token: string, c: { pending: number; failed: number }) {
  const key = `${c.pending}/${c.failed}`;
  if (key === lastBeat.key && Date.now() - lastBeat.at < 60_000) return;
  await api("/devices/heartbeat", { token, body: c }).catch(() => undefined);
  lastBeat = { at: Date.now(), key };
}

/** Pulls catalog changes. A small overlap avoids missing edits committed while the last sync ran. */
export async function syncCatalog(token: string) {
  const last = await getMeta<string>("catalogSince");
  const since = last ? new Date(new Date(last).getTime() - 60_000).toISOString() : undefined;
  const r = await api<{ serverTime: string; products: CatalogProduct[]; full: boolean }>(
    `/sync/catalog${since ? `?since=${encodeURIComponent(since)}` : ""}`,
    { token },
  );
  await storeCatalog(r.products, r.full);
  await setMeta("catalogSince", r.serverTime);
}

/** Customers are few per shop, so the whole list with balances is refreshed each time. */
export async function syncCustomers(token: string) {
  const list = await api<CatalogCustomer[]>("/customers", { token });
  await db.transaction("rw", db.customers, async () => {
    await db.customers.clear();
    await db.customers.bulkPut(list);
  });
}

/** Offers are few; the device keeps the whole running list for working offline. */
export async function syncOffers(token: string) {
  const list = await api<Offer[]>("/sync/offers", { token });
  await setMeta("offers", list);
}

/** The soonest expiry date on this branch's shelf for each dated item, to warn at the till. */
export async function syncExpiry(token: string) {
  const list = await api<{ productId: string; expiry: string }[]>("/sync/expiry", { token });
  await setMeta("expiry", list);
}

export async function loadExpiry(): Promise<Map<string, string>> {
  return new Map(((await getMeta<{ productId: string; expiry: string }[]>("expiry")) ?? []).map((x) => [x.productId, x.expiry]));
}

export interface DiningTable { id: string; name: string; area: string | null; seats: number }

/** This branch's tables, for restaurants: kept on the till so they work offline. */
export async function syncTables(token: string) {
  await setMeta("tables", await api<DiningTable[]>("/sync/tables", { token }));
}

export async function loadTables(): Promise<DiningTable[]> {
  return (await getMeta<DiningTable[]>("tables")) ?? [];
}

export async function loadOffers() {
  return (await getMeta<Offer[]>("offers")) ?? [];
}

/**
 * Sends queued work in the order it happened. A rejected sale stays in the queue with its error
 * so a manager can see it; it does not block the sales behind it.
 */
export async function flushOutbox(token: string) {
  const items = await db.outbox.orderBy("seq").toArray();
  const sales = items.filter((i) => i.kind === "sale");
  for (const item of items.filter((i) => i.kind === "shift_open")) {
    try {
      await api("/shifts/open", { token, body: item.payload });
      await db.outbox.delete(item.seq!);
    } catch (e) {
      if (e instanceof ApiError && e.status > 0) await db.outbox.update(item.seq!, { error: e.message });
      else throw e;
    }
  }
  for (let i = 0; i < sales.length; i += 50) {
    const chunk = sales.slice(i, i + 50);
    const r = await api<{ results: { id: string; status: string; error?: string }[] }>("/sales/batch", {
      token,
      body: { sales: chunk.map((c) => c.payload) },
    });
    for (const res of r.results) {
      const item = chunk.find((c) => c.refId === res.id);
      if (!item) continue;
      if (res.status === "rejected") await db.outbox.update(item.seq!, { error: res.error });
      else await db.outbox.delete(item.seq!);
    }
  }
  // Kitchen tickets: the kitchen screen gets them as soon as the line is up.
  const tickets = items.filter((i) => i.kind === "kitchen");
  for (let i = 0; i < tickets.length; i += 50) {
    const chunk = tickets.slice(i, i + 50);
    try {
      await api("/kitchen/tickets", { token, body: { tickets: chunk.map((c) => c.payload) } });
      await db.outbox.bulkDelete(chunk.map((c) => c.seq!));
    } catch (e) {
      if (e instanceof ApiError && e.status > 0) for (const c of chunk) await db.outbox.update(c.seq!, { error: e.message });
      else throw e;
    }
  }
  // Loans and deposits made while the line was down, then money back on them.
  for (const item of items.filter((i) => i.kind === "loan" || i.kind === "loan_move")) {
    const p = item.payload as { loanId?: string; body: unknown };
    try {
      await api(item.kind === "loan" ? "/loans" : `/loans/${p.loanId}/moves`, { token, body: p.body });
      await db.outbox.delete(item.seq!);
    } catch (e) {
      if (e instanceof ApiError && e.status > 0) await db.outbox.update(item.seq!, { error: e.message });
      else throw e;
    }
  }
  // Carts cancelled at the till: only for the owner's report, so a refusal just drops them.
  for (const item of items.filter((i) => i.kind === "void")) {
    try {
      await api("/sales/voids", { token, body: item.payload });
    } catch (e) {
      if (!(e instanceof ApiError && e.status > 0)) throw e;
    }
    await db.outbox.delete(item.seq!);
  }
  // Packs opened and finished at the till («فتح جالون»، «خلصت»), after the sales that poured from them.
  const events = items.filter((i) => i.kind === "container");
  for (let i = 0; i < events.length; i += 100) {
    const chunk = events.slice(i, i + 100);
    try {
      await api("/oils/containers/events", { token, body: { events: chunk.map((c) => c.payload) } });
      await db.outbox.bulkDelete(chunk.map((c) => c.seq!));
    } catch (e) {
      if (e instanceof ApiError && e.status > 0) for (const c of chunk) await db.outbox.update(c.seq!, { error: e.message });
      else throw e;
    }
  }
  for (const item of items.filter((i) => i.kind === "drawer")) {
    try {
      await api("/shifts/drawer", { token, body: item.payload });
      await db.outbox.delete(item.seq!);
    } catch (e) {
      if (e instanceof ApiError && e.status > 0) await db.outbox.update(item.seq!, { error: e.message });
      else throw e;
    }
  }
  for (const item of items.filter((i) => i.kind === "shift_close")) {
    const { shiftId, closingCashMinor } = item.payload as { shiftId: string; closingCashMinor: number };
    try {
      await api(`/shifts/${shiftId}/close`, { token, body: { closingCashMinor } });
    } catch (e) {
      if (!(e instanceof ApiError && e.status === 409)) throw e; // 409: already closed
    }
    await db.outbox.delete(item.seq!);
  }
}

/** Raised when the owner (or the clock) closed this till's shift on the server. */
export const SHIFT_CLOSED = "pos:shift-closed";

/**
 * The owner can close a shift from the dashboard, and the shop can close shifts at a set hour:
 * the till learns it here and stops selling into that shift.
 */
async function checkShift(token: string) {
  const open = (await db.shifts.toArray()).find((s) => !s.closedAt);
  if (!open) return;
  const queued = (await db.outbox.toArray()).some((i) => (i.kind === "shift_open" || i.kind === "shift_close") && i.refId === open.id);
  if (queued) return;
  const r = await api<{ shift: { id: string } | null }>("/shifts/current", { token });
  if (r.shift?.id === open.id) return;
  await db.shifts.update(open.id, { closedAt: new Date().toISOString() });
  window.dispatchEvent(new CustomEvent(SHIFT_CLOSED, { detail: { id: open.id } }));
}

export async function syncNow() {
  const token = session.staffToken;
  if (!token) return;
  try {
    await flushOutbox(token);
    await checkShift(token);
    await syncCatalog(token);
    await syncCustomers(token);
    await syncOffers(token);
    await syncExpiry(token);
    await syncTables(token);
    await syncOils(token);
    update({ online: true, lastSync: new Date().toISOString(), error: null });
    await heartbeat(token, await refreshCounts());
  } catch (e) {
    const offline = e instanceof ApiError && e.status === 0;
    update({ online: !offline, error: offline ? null : (e as Error).message });
  } finally {
    await refreshCounts();
  }
}

let timer: ReturnType<typeof setInterval> | null = null;
export function startSyncLoop() {
  if (timer) return;
  void syncNow();
  timer = setInterval(syncNow, 20_000);
  window.addEventListener("online", () => void syncNow());
  window.addEventListener("offline", () => update({ online: false }));
}
