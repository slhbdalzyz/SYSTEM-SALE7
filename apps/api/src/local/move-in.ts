// A shop moving to this computer from the online edition. The online backup is one line per row
// (not a database folder like the local .s7bak), so it is loaded into an empty database: the shop,
// its owner and its first branch are made first under the ids they have online, then the ordinary
// restore fills in the rest. Keeping the ids is what lets the shop go back online later with a file
// from here.
import { gunzipSync } from "node:zlib";
import bcrypt from "bcryptjs";
import { inTx, type Db } from "../db";
import { manifestSchema, restoreWhole } from "../routes/restore";
import { BackupError } from "./backup";

export interface NewOwner { email: string; password: string; pin: string }
type Row = Record<string, unknown>;

/** In the file, but never brought in. */
const LEFT = ["audit_log", "subscription_payments"];
const NOT_BACKUP = "الملف هذا مش نسخة احتياطية من نسخة النت (ملف backup-….ndjson.gz)";

/** The file's lines, one at a time: a big shop's file is longer than one string can be. */
function* lines(file: Buffer): Generator<string> {
  let data = file;
  if (file[0] === 0x1f && file[1] === 0x8b) {
    try {
      data = gunzipSync(file);
    } catch {
      throw new BackupError("الملف تالف أو ما تحمّلش كامل. نزّله من جديد");
    }
  }
  for (let i = 0; i < data.length; ) {
    let end = data.indexOf(10, i);
    if (end < 0) end = data.length;
    if (end > i) yield data.toString("utf8", i, end);
    i = end + 1;
  }
}

/** Fills the empty `db` with the shop in `file`. `old` is the database it will replace. */
export async function moveIn(db: Db, file: Buffer, owner: NewOwner, old?: Db) {
  const it = lines(file);
  const parse = (line: string | undefined) => {
    try {
      return JSON.parse(line ?? "") as Row;
    } catch {
      throw new BackupError(NOT_BACKUP);
    }
  };
  const head = manifestSchema.safeParse(parse(it.next().value as string | undefined).manifest);
  if (!head.success) throw new BackupError(NOT_BACKUP);
  const m = head.data;
  const v = (await db.query(`SELECT max(name) AS v FROM schema_migrations`)).rows[0].v as string;
  if (m.schema && m.schema > v) throw new BackupError("نسخة النت أحدث من البرنامج هذا. حدّث البرنامج قبل، وبعدها انقل");
  const emailHash = await bcrypt.hash(owner.password, 12);
  const pinHash = await bcrypt.hash(owner.pin, 10);

  await inTx(db, async (tx) => {
    const wanted = new Set(m.tables.map((t) => t.name));
    const counts: Record<string, number> = {};
    const first: Record<string, Row[]> = { tenants: [], stores: [], users: [] };
    // The shop itself comes first in the file, so the staging job can belong to it.
    const shop = parse(it.next().value as string | undefined) as { t?: string; r?: Row };
    if (shop.t !== "tenants" || shop.r?.id !== m.tenantId) throw new BackupError(NOT_BACKUP);
    await tx.query(`INSERT INTO tenants (id, name, plan_code, status, paid_until) VALUES ($1, $2, 'chain', 'trial', now() + interval '14 days')`, [m.tenantId, String(shop.r.name ?? "المحل")]);

    const job = (await tx.query(`INSERT INTO restore_jobs (tenant_id, user_id, manifest) VALUES ($1, $1, $2) RETURNING id`, [m.tenantId, m])).rows[0].id as string;
    let batch: { t: string; r: Row }[] = [];
    const flush = async () => {
      if (batch.length) await tx.query(`INSERT INTO restore_rows (job_id, tbl, row) SELECT $1, x->>'t', x->'r' FROM jsonb_array_elements($2::jsonb) x`, [job, JSON.stringify(batch)]);
      batch = [];
    };
    const take = async (x: { t?: string; r?: Row }) => {
      if (!x.t || !x.r || !wanted.has(x.t)) throw new BackupError(NOT_BACKUP);
      counts[x.t] = (counts[x.t] ?? 0) + 1;
      first[x.t]?.push(x.r);
      if (LEFT.includes(x.t)) return;
      batch.push({ t: x.t, r: x.r });
      if (batch.length >= 1000) await flush();
    };
    await take(shop);
    for (const line of it) await take(parse(line));
    await flush();
    // The log grows while the file is being made, and stays online either way.
    for (const t of m.tables) if (!LEFT.includes(t.name) && (counts[t.name] ?? 0) !== t.rows) throw new BackupError("الملف ناقص، ما تحمّلش كامل. نزّله من جديد");

    // The owner signs in here with the password and PIN just typed.
    const oldest = (rows: Row[]) => [...rows].sort((a, b) => Number(b.active) - Number(a.active) || String(a.created_at).localeCompare(String(b.created_at)))[0];
    const me = oldest(first.users.filter((u) => u.role === "owner"));
    const branch = oldest(first.stores);
    if (!me || !branch) throw new BackupError(NOT_BACKUP);
    await tx.query(`INSERT INTO stores (id, tenant_id, name) VALUES ($1, $2, $3)`, [branch.id, m.tenantId, branch.name]);
    await tx.query(`INSERT INTO users (id, tenant_id, name, email, password_hash, pin_hash, role) VALUES ($1, $2, $3, $4, $5, $6, 'owner')`, [me.id, m.tenantId, me.name, owner.email.toLowerCase(), emailHash, pinHash]);
    await restoreWhole(tx, job, m.tenantId, me.id as string, { ...m, edition: "cloud" });

    // Moving in again over the same shop: the staff keep the PINs they already use on this computer.
    const staff = old ? (await old.query(`SELECT id, password_hash, pin_hash FROM users WHERE id <> $1`, [me.id])).rows : [];
    for (const u of staff) await tx.query(`UPDATE users SET password_hash = $2, pin_hash = $3 WHERE id = $1`, [u.id, u.password_hash, u.pin_hash]);
  }).catch((e: { code?: string }) => {
    if (e.code && /^2[23]/.test(e.code)) throw new BackupError(`ما قدرناش ننقلوا الملف: البيانات فيها تعارض (${e.code}). ما تغيّر شي على الجهاز`);
    throw e;
  });
}
