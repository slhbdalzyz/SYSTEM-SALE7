// The local edition's server: the same API as the cloud, for one shop, on the shop's own computer.
// The Windows app starts it in the background with its own Node, and the till talks to it on
// http://127.0.0.1:7400. The database is PGlite in a folder on the disk, so nothing needs the internet.
//
//   POS_DATA_DIR   where the shop's data lives (required)
//   PORT, HOST     default 7400 on 127.0.0.1 (this computer only)
//   POS_PARENT_PID the app that started it: when that is gone, this closes the database and stops
//   POS_SHUTDOWN_TOKEN  lets the app ask for a clean stop on POST /api/local/shutdown
process.env.POS_LOCAL = "1";

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { buildApp } from "../app";
import type { Db } from "../db";
import { PgliteDb, pgliteParsers } from "../pglite-db";
import { localRoutes } from "./routes";
import { BackupError, copyBeforeUpdate, LocalBackups, open } from "./backup";
import { LocalLicense, readMachineId } from "./license";
import { migrateLocal as migrate } from "./migrate";
import { moveIn, type NewOwner } from "./move-in";
import { lanAddresses, readNetwork, saveNetwork, serveWeb, startFinder } from "./network";

const dataDir: string = process.env.POS_DATA_DIR ?? "";
if (!dataDir) {
  console.error("POS_DATA_DIR is required");
  process.exit(2);
}
const port = Number(process.env.PORT ?? 7400);
// This computer only, unless the owner turned on the shop network (then every network card).
const localHost = process.env.HOST ?? "127.0.0.1";
const hostFor = (lan: boolean) => (lan ? "0.0.0.0" : localHost);
mkdirSync(dataDir, { recursive: true });

// Two copies of PostgreSQL writing the same folder would ruin it: only one server per folder.
const lockFile = path.join(dataDir, "server.lock");
function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}
/** Whether that process is a Node one: Windows soon gives an old server's number to another program. */
function isNode(pid: number) {
  if (process.platform !== "win32") return true;
  try {
    const out = execFileSync("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], { encoding: "utf8", windowsHide: true, timeout: 5000 });
    return /node/i.test(out);
  } catch {
    return true; // can't tell: count it as one
  }
}
/** Whether a server answers on the port (one still starting gets a few seconds). */
async function answering(seconds: number) {
  for (let i = 0; i < seconds * 2; i++) {
    try {
      if ((await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(1000) })).ok) return true;
    } catch {
      /* not answering */
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}
// A lock left by a server that did not stop cleanly (the computer turned off, the app killed while
// updating) names a process that is gone, or one that now belongs to another program. Only a live
// server that answers keeps the folder; otherwise the lock is old and this server takes over.
if (existsSync(lockFile)) {
  const pid = Number(readFileSync(lockFile, "utf8"));
  if (pid && pid !== process.pid && alive(pid) && isNode(pid) && (await answering(20))) {
    console.error(`another server (pid ${pid}) is using ${dataDir}`);
    process.exit(3);
  }
  if (pid && pid !== process.pid) console.log(`old lock from pid ${pid} left behind: taking over`);
}
writeFileSync(lockFile, String(process.pid));

// The key that signs sign-ins, made once per computer and kept with the data.
const secretFile = path.join(dataDir, "secret.key");
if (!existsSync(secretFile)) writeFileSync(secretFile, randomBytes(48).toString("hex"), { mode: 0o600 });
const jwtSecret = readFileSync(secretFile, "utf8").trim();

const here = path.dirname(fileURLToPath(import.meta.url));
const migrationsDir = [process.env.POS_MIGRATIONS_DIR, path.join(here, "migrations"), path.join(here, "..", "..", "migrations")].find((d) => d && existsSync(d))!;

// Backups go next to the data folder (C:\ProgramData\Sale7\backups), and to a second place if the owner picked one.
const root = path.dirname(path.resolve(dataDir));
const dbDir = path.join(dataDir, "db");
// An update that brings new tables first keeps a raw copy of the database as it was.
if (existsSync(dbDir) && pending(migrationsDir, dbDir)) copyBeforeUpdate(root, dbDir);

let pg = await PGlite.create(dbDir, { parsers: pgliteParsers });
await migrate(pg, migrationsDir, path.join(dataDir, "migrations.applied"));
const db = new PgliteDb(pg);

const backups = new LocalBackups(root, dataDir, () => db.exclusive(async () => Buffer.from(await (await pg.dumpDataDir("gzip")).arrayBuffer())));

/**
 * Puts another database in place of this one: opened (empty, or from `loadDataDir`) beside it and
 * filled by `fill`, and swapped in only when that worked. The one it replaces is kept aside.
 */
async function replaceDb(fill: (fresh: PGlite) => Promise<void>, loadDataDir?: Blob) {
  const tmp = path.join(dataDir, `db-restore-${Date.now()}`);
  try {
    const fresh = await PGlite.create(tmp, { parsers: pgliteParsers, loadDataDir });
    try {
      await migrate(fresh, migrationsDir, path.join(dataDir, "migrations.applied"));
      await fill(fresh);
    } finally {
      await fresh.close();
    }
  } catch (e) {
    rmSync(tmp, { recursive: true, force: true });
    throw e;
  }
  await db.exclusive(async () => {
    await pg.close();
    const aside = path.join(root, "backups", "replaced");
    mkdirSync(aside, { recursive: true });
    renameSync(dbDir, path.join(aside, `db-${Date.now()}`));
    for (const old of readdirSync(aside).sort().slice(0, -3)) rmSync(path.join(aside, old), { recursive: true, force: true });
    renameSync(tmp, dbDir);
    pg = await PGlite.create(dbDir, { parsers: pgliteParsers });
    db.swap(pg);
  });
  await license.apply(db);
}

/** Puts the database from a backup file in place of this one. */
async function restore(file: Buffer, password: string | null) {
  const packed = open(file, password, backups.known);
  await replaceDb(async (fresh) => {
    const n = (await fresh.query<{ n: number }>(`SELECT count(*)::int AS n FROM tenants`)).rows[0].n;
    if (!n) throw new BackupError("النسخة فاضية: ما فيهاش محل");
  }, new Blob([new Uint8Array(packed)])).catch((e) => {
    throw e instanceof BackupError ? e : new BackupError("الملف تالف أو مش نسخة من هذا النظام");
  });
  console.log("restored a backup");
}

/** Brings the shop over from the online edition's backup file (see move-in.ts). */
async function moveFromCloud(file: Buffer, owner: NewOwner) {
  await replaceDb((fresh) => moveIn(new PgliteDb(fresh) as unknown as Db, file, owner, db as unknown as Db));
  console.log("moved in from the online edition");
}

/** Puts an empty database in place of this one, for «إعادة ضبط». The one it replaces is kept aside. */
async function wipe() {
  await replaceDb(async () => undefined);
  console.log("started again with an empty database");
}

// The platform's public key is put in the server when the Windows app is built (see build-local-server.mjs).
const publicKeys = (process.env.POS_LICENSE_PUBLIC_KEY ?? "").split(",").map((k) => k.trim()).filter(Boolean);
const cloudUrl = process.env.POS_CLOUD_URL === "" ? null : (process.env.POS_CLOUD_URL ?? "https://sale7-pos.vercel.app/api");
const license = new LocalLicense(dataDir, readMachineId(dataDir), publicKeys, cloudUrl);
await license.apply(db);
const checkLicense = async () => {
  if (stopping) return;
  await license.renewOnline().catch(() => false);
  await license.apply(db).catch((e) => console.error("licence check failed", e));
};
setInterval(() => void checkLicense(), 10 * 60_000).unref();

// The web app's files, for the shop's other devices (next to server.mjs in the Windows app).
const webDir = [process.env.POS_WEB_DIR, path.join(here, "web")].find((d) => d && existsSync(path.join(d, "index.html"))) ?? null;
const networkCtl: { set: (lan: boolean) => Promise<void> } = { set: async () => undefined };

const shutdownToken = process.env.POS_SHUTDOWN_TOKEN ?? "";
const app = await buildApp({ db: db as unknown as Db, jwtSecret, logger: false });
await app.register(localRoutes, {
  shutdownToken,
  stop: () => void stop("asked"),
  backups,
  restore,
  moveFromCloud,
  wipe,
  license,
  network: { get: () => ({ lan: readNetwork(dataDir).lan, port, addresses: lanAddresses(), web: !!webDir }), set: (lan) => networkCtl.set(lan) },
});

// A backup every day the shop is open, and one after each shift closes.
const backupIfDue = async () => {
  if (stopping || !backups.due()) return;
  if (!(await db.query(`SELECT 1 FROM tenants LIMIT 1`)).rowCount) return;
  await backups.run().catch((e) => console.error("backup failed", e));
};
setTimeout(() => void backupIfDue(), 60_000).unref();
setInterval(() => void backupIfDue(), 10 * 60_000).unref();

let stopping = false;
let server: Server | undefined;
async function stop(why: string) {
  if (stopping) return;
  stopping = true;
  console.log(`stopping (${why})`);
  const hard = setTimeout(() => process.exit(1), 8000);
  hard.unref();
  server?.close();
  await app.close().catch(() => undefined);
  await backups.running?.catch(() => undefined);
  await db.idle().catch(() => undefined);
  await pg.close().catch(() => undefined);
  rmSync(lockFile, { force: true });
  process.exit(0);
}
process.on("SIGINT", () => void stop("SIGINT"));
process.on("SIGTERM", () => void stop("SIGTERM"));

const parent = Number(process.env.POS_PARENT_PID ?? 0);
if (parent) setInterval(() => !alive(parent) && void stop("app closed"), 2000).unref();

// The API answers under /api, as on the cloud, so the rest of the address stays free for the
// web app itself (other devices in the shop opening it from this computer).
await app.ready();
server = createServer((req, res) => {
  const url = req.url ?? "/";
  if (url === "/api" || url.startsWith("/api/") || url.startsWith("/api?")) {
    req.url = url.slice(4) || "/";
    if (req.method === "POST" && /^\/shifts\/[^/]+\/close/.test(req.url)) {
      res.on("finish", () => res.statusCode === 200 && void backups.run().catch((e) => console.error("backup failed", e)));
    }
    app.routing(req, res);
    return;
  }
  serveWeb(webDir, req, res);
});
async function listen(lan: boolean) {
  await new Promise<void>((resolve, reject) => {
    server!.once("error", reject);
    server!.listen(port, hostFor(lan), () => {
      server!.off("error", reject);
      resolve();
    });
  });
  console.log(`local server on http://${hostFor(lan)}:${port}, data in ${dataDir}`);
  stopFinder?.();
  stopFinder = lan ? startFinder(async () => {
    const t = (await db.query(`SELECT id, name FROM tenants ORDER BY created_at LIMIT 1`)).rows[0];
    return t ? { shopId: t.id, name: t.name, port } : null;
  }) : null;
}
let stopFinder: (() => void) | null = null;
/** Turns the shop network on or off: listens again on the new address, without a restart. */
async function setLan(lan: boolean) {
  saveNetwork(dataDir, { lan });
  await new Promise<void>((resolve) => {
    server!.close(() => resolve());
    server!.closeAllConnections();
  });
  try {
    await listen(lan);
  } catch (e) {
    // The port is taken on the network side: stay on this computer only.
    saveNetwork(dataDir, { lan: false });
    await listen(false);
    throw e;
  }
}
networkCtl.set = setLan;
await listen(readNetwork(dataDir).lan).catch(async (e) => {
  if (!readNetwork(dataDir).lan) throw e;
  console.error("shop network unavailable, this computer only", e);
  await listen(false);
});

/** Whether this version brings SQL files the database has not had yet (read from PGlite's files would need it open: use the list we wrote). */
function pending(dir: string, dbDir: string) {
  const applied = path.join(dbDir, "..", "migrations.applied");
  const have = existsSync(applied) ? readFileSync(applied, "utf8") : "";
  return readdirSync(dir).some((f) => f.endsWith(".sql") && !have.includes(f));
}

