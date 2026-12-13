import { ApiError } from "../api";

/**
 * What a phone counted while the internet was down, kept on the phone until it can be sent. Each
 * entry has its own id (the server counts an entry sent twice once) and the time it was counted
 * (the server reads the books as of then).
 */
export interface CountEntry {
  entryId: string; productId: string; name: string; isWeighted: boolean;
  countedMilli: number; damagedMilli: number; add: boolean; countedAt: string;
}

const key = (countId: string) => `count-queue:${countId}`;

export function readQueue(countId: string): CountEntry[] {
  try {
    const v = JSON.parse(localStorage.getItem(key(countId)) ?? "[]");
    return Array.isArray(v) ? (v as CountEntry[]) : [];
  } catch {
    return [];
  }
}

export function writeQueue(countId: string, q: CountEntry[]) {
  if (q.length) localStorage.setItem(key(countId), JSON.stringify(q));
  else localStorage.removeItem(key(countId));
}

/** No answer from the server (no internet), or the server could not answer for now: try again later. */
export const isOffline = (e: unknown) => e instanceof ApiError && (e.status === 0 || e.status === 502 || e.status === 503 || e.status === 504);

export type Send = (e: CountEntry) => Promise<unknown>;

/**
 * Sends the queued entries in the order they were counted. Stops at the first one that cannot be
 * sent for lack of internet and keeps it and the rest; an entry the server turns down (the count
 * was closed meanwhile, the item was removed) is dropped and reported.
 */
export async function flushQueue(countId: string, send: Send): Promise<{ sent: number; left: number; refused: { name: string; reason: string }[] }> {
  const q = readQueue(countId);
  const refused: { name: string; reason: string }[] = [];
  let sent = 0;
  while (q.length) {
    try {
      await send(q[0]);
      sent++;
    } catch (e) {
      if (isOffline(e)) break;
      refused.push({ name: q[0].name, reason: (e as Error).message });
    }
    q.shift();
    writeQueue(countId, q);
  }
  return { sent, left: q.length, refused };
}

/** The items on the phone's list, kept for when the count is reopened without internet. */
export function cacheJson<T>(k: string, v: T) {
  try {
    localStorage.setItem(k, JSON.stringify(v));
  } catch {
    /* full: the screen still works while it is open */
  }
}

export function cachedJson<T>(k: string): T | null {
  try {
    const v = localStorage.getItem(k);
    return v ? (JSON.parse(v) as T) : null;
  } catch {
    return null;
  }
}
