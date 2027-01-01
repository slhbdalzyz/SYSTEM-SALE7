// The local edition's backups: made by the server on this computer every day and after each shift,
// optionally encrypted and copied to a USB stick or a second disk, and restored from here.
import { useEffect, useState } from "react";
import { api, apiUpload } from "../api";
import { db } from "../localdb";
import { session } from "../session";
import { buildBackup, downloadBlob, readManifest, type BackupManifest } from "../owner/backup";
import type { Call } from "./Admin";

interface File { name: string; size: number; at: string; where: "local" | "extra" }
interface Status { lastAt: string | null; lastError: string | null; extraError: string | null; dir: string; extraDir: string | null; encrypted: boolean; running: boolean; warning: string | null; files: File[] }

const when = (iso: string) => new Date(iso).toLocaleString("en-GB", { dateStyle: "short", timeStyle: "short" });
const mb = (n: number) => `${(n / 1024 / 1024).toFixed(1)} MB`;

/** After a restore the till's own copy (catalog, queued sales) belongs to the old data: start clean. */
export async function afterRestore() {
  await db.delete().catch(() => undefined);
  session.adminToken = null;
  session.staffToken = null;
  location.reload();
}

export function LocalBackup({ call }: { call: Call }) {
  const [s, setS] = useState<Status | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [extra, setExtra] = useState("");
  const [pw, setPw] = useState("");
  const [asking, setAsking] = useState<File | null>(null);
  const [restorePw, setRestorePw] = useState("");
  const load = () => call<Status>("/local/backup").then((r) => { setS(r); setExtra(r.extraDir ?? ""); }).catch((e) => setError((e as Error).message));
  useEffect(() => void load(), []); // eslint-disable-line react-hooks/exhaustive-deps

  async function act(fn: () => Promise<unknown>, done: string) {
    setBusy(true);
    setError(null);
    setMsg(null);
    try {
      await fn();
      setMsg(done);
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function restoreFrom(f: File) {
    setBusy(true);
    setError(null);
    try {
      await call(`/local/restore/${f.where}/${f.name}`, { body: { password: restorePw || undefined } });
      await afterRestore();
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  }

  if (!s) return error ? <div className="error">{error}</div> : <div className="muted">جاري التحميل…</div>;
  return (
    <div className="stack">
      {s.warning && <div className="error">⚠️ {s.warning}</div>}
      <div className="card stack">
        <h3 style={{ margin: 0 }}>💾 النسخ الاحتياطي على هذا الجهاز</h3>
        <div>النظام ياخذ نسخة كاملة من بيانات المحل وحده كل يوم، وبعد قفل كل وردية، ويخلّي آخر 30 نسخة.</div>
        <div className="row">
          <span>آخر نسخة: <b className="num">{s.lastAt ? when(s.lastAt) : "ما فيش نسخة بعد"}</b></span>
          <span className={s.encrypted ? "badge ok" : "badge off"}>{s.encrypted ? "🔒 مشفرة" : "غير مشفرة"}</span>
          <span className="spacer" />
          <button className="primary" disabled={busy || s.running} onClick={() => act(() => call("/local/backup", { method: "POST" }), "تمت النسخة ✓")}>{busy || s.running ? "جاري النسخ…" : "خذ نسخة الآن"}</button>
        </div>
        <div className="muted small" dir="ltr" style={{ textAlign: "right" }}>{s.dir}</div>
      </div>

      <div className="card stack">
        <h3 style={{ margin: 0 }}>🔌 مكان ثاني للنسخ (فلاشة أو قرص ثاني)</h3>
        <div className="muted">لو خرب الجهاز، النسخة اللي على نفس الجهاز تضيع معاه. حط فلاشة أو قرص ثاني والنظام ينسخ عليه كل مرة.</div>
        <div className="row" style={{ flexWrap: "nowrap" }}>
          <input dir="ltr" value={extra} onChange={(e) => setExtra(e.target.value)} placeholder="E:\Sale7-Backups" style={{ flex: 1 }} />
          <button disabled={busy} onClick={() => act(() => call("/local/backup/settings", { method: "PUT", body: { extraDir: extra.trim() || null } }), extra.trim() ? "تم حفظ المكان ✓" : "تم إلغاء المكان الثاني")}>حفظ</button>
        </div>
      </div>

      <div className="card stack">
        <h3 style={{ margin: 0 }}>🔒 تشفير النسخ</h3>
        <div className="muted">بكلمة سر، اللي يلقى الفلاشة ما يقدرش يفتح بيانات المحل. احفظ كلمة السر في مكان آمن: من غيرها ما تقدرش تسترجع النسخة على جهاز جديد.</div>
        <div className="row" style={{ flexWrap: "nowrap" }}>
          <input type="password" value={pw} onChange={(e) => setPw(e.target.value)} placeholder="6 حروف أو أكثر" style={{ flex: 1 }} />
          <button disabled={busy || pw.length < 6} onClick={() => act(async () => { await call("/local/backup/settings", { method: "PUT", body: { password: pw } }); setPw(""); }, "النسخ الجاية مشفرة ✓")}>{s.encrypted ? "تغيير كلمة السر" : "تشفير النسخ"}</button>
          {s.encrypted && <button disabled={busy} onClick={() => act(() => call("/local/backup/settings", { method: "PUT", body: { password: null } }), "تم إلغاء التشفير")}>إلغاء التشفير</button>}
        </div>
      </div>

      {msg && <div className="notice">{msg}</div>}
      {error && <div className="error">{error}</div>}

      <div className="card stack">
        <h3 style={{ margin: 0 }}>↩️ استرجاع نسخة</h3>
        <div className="muted">الاسترجاع يرجّع كل بيانات المحل لوقت النسخة. اللي صار بعدها يضيع (البيانات الحالية تنحفظ على جنب للاحتياط).</div>
        {asking && (
          <div className="error stack">
            <b>متأكد تبي ترجّع المحل لنسخة {when(asking.at)}؟</b>
            <label>كلمة سر النسخ (لو النسخة مشفرة من جهاز ثاني)<input type="password" value={restorePw} onChange={(e) => setRestorePw(e.target.value)} /></label>
            <div className="row">
              <button className="danger" disabled={busy} onClick={() => restoreFrom(asking)}>{busy ? "جاري الاسترجاع…" : "نعم، استرجع"}</button>
              <button onClick={() => setAsking(null)}>إلغاء</button>
            </div>
          </div>
        )}
        <table>
          <thead><tr><th>النسخة</th><th>الحجم</th><th>المكان</th><th /></tr></thead>
          <tbody>
            {s.files.map((f) => (
              <tr key={`${f.where}/${f.name}`}>
                <td className="num">{when(f.at)}</td>
                <td className="num">{mb(f.size)}</td>
                <td>{f.where === "extra" ? "🔌 المكان الثاني" : "💻 هذا الجهاز"}</td>
                <td><button disabled={busy} onClick={() => { setRestorePw(""); setAsking(f); }}>استرجاع</button></td>
              </tr>
            ))}
            {!s.files.length && <tr><td colSpan={4} className="muted">ما فيش نسخ بعد</td></tr>}
          </tbody>
        </table>
        <RestoreUpload token={session.adminToken} />
      </div>
      <MoveCard />
    </div>
  );
}

/** Moving the shop between this computer and the online edition, both ways. */
function MoveCard() {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [coming, setComing] = useState(false);
  async function save() {
    setError(null);
    setDone(null);
    setBusy("جاري التجهيز…");
    try {
      const b = await buildBackup(session.adminToken, (n, t) => setBusy(`جاري التجهيز… ${n} من ${t}`));
      downloadBlob(b.blob, b.name);
      setDone(`تم ✓ الملف ${b.name} في «التنزيلات».`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  }
  return (
    <div className="card stack">
      <h3 style={{ margin: 0 }}>🔄 النقل بين الويندوز والنت</h3>
      <div><b>من هنا للنت:</b> نزّل ملف النقل، وبعدها في نسخة النت افتح «النسخ الاحتياطي» ← «استرجاع نسخة احتياطية» وارفعه. لو محلك مش مسجّل على النت، سجّل محل جديد وارفع الملف فيه قبل ما تدخّل أي شي.</div>
      <div className="row"><button disabled={!!busy} onClick={() => void save()}>{busy ?? "نزّل ملف النقل للنت"}</button></div>
      {done && <div className="notice">{done}</div>}
      {error && <div className="error">{error}</div>}
      <div><b>من النت لهنا:</b> محلك على النت يجي للجهاز هذا كامل، في مكان البيانات اللي عليه توا.</div>
      {coming ? (
        <>
          <div className="error">كل اللي على هذا الجهاز توا يتبدّل باللي في الملف، والبيع اللي صار هنا بعد آخر نقل يضيع. النظام ياخذ نسخة احتياطية منه قبل.</div>
          <MoveIn token={session.adminToken} />
          <div className="row"><button className="ghost" onClick={() => setComing(false)}>إلغاء</button></div>
        </>
      ) : (
        <div className="row"><button onClick={() => setComing(true)}>جيب محلي من النت</button></div>
      )}
    </div>
  );
}

const HELD: [string, string][] = [["products", "صنف"], ["sales", "فاتورة"], ["customers", "زبون"], ["suppliers", "مورد"], ["purchase_invoices", "فاتورة شراء"], ["expenses", "مصروف"]];

/**
 * Brings the shop over from the online edition's backup file. The file holds no passwords, so the
 * owner picks the ones for this computer. On the first run (no token) this computer becomes the
 * shop's till too; later, only if it already was one.
 */
export function MoveIn({ token, onDone }: { token: string | null; onDone?: () => void }) {
  const [file, setFile] = useState<Blob | null>(null);
  const [m, setM] = useState<BackupManifest | null>(null);
  const [f, setF] = useState({ email: "", password: "", pin: "", deviceName: session.device?.name ?? "كاشير الويندوز" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const till = !token || !!session.deviceToken;
  const ok = !!m && /^\S+@\S+\.\S+$/.test(f.email) && f.password.length >= 8 && /^\d{4,8}$/.test(f.pin) && (!till || !!f.deviceName.trim());
  const count = (n: string) => m?.tables.find((t) => t.name === n)?.rows ?? 0;

  async function pick(x: Blob | undefined) {
    setError(null);
    setM(null);
    setFile(x ?? null);
    if (!x) return;
    try {
      setM(await readManifest(x));
    } catch (e) {
      setError((e as Error).message);
    }
  }

  async function go() {
    if (!file || !ok) return;
    setBusy(true);
    setError(null);
    try {
      await apiUpload("/local/move-in", file, { "x-owner": encodeURIComponent(JSON.stringify({ email: f.email.trim(), password: f.password, pin: f.pin })) }, token);
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
      return;
    }
    // The shop is here. Whatever fails from now on, the owner can sign in and add the till by hand.
    await db.delete().catch(() => undefined);
    session.adminToken = null;
    session.staffToken = null;
    session.deviceToken = null;
    session.device = null;
    try {
      const t = (await api<{ token: string }>("/auth/login", { body: { email: f.email.trim(), password: f.password } })).token;
      if (till) {
        const store = (await api<{ stores: { id: string; name: string; active: boolean }[] }>("/me", { token: t })).stores.find((s) => s.active)!;
        const name = f.deviceName.trim();
        const d = await api<{ id: string; prefix: string; deviceToken: string }>("/devices", { body: { storeId: store.id, name, kind: "pos" }, token: t });
        session.deviceToken = d.deviceToken;
        session.device = { id: d.id, name, prefix: d.prefix, storeName: store.name };
        session.deviceKind = "pos";
      }
      session.adminToken = t;
      await db.open();
      if (onDone) return onDone();
    } catch {
      /* the sign-in screen comes up instead */
    }
    location.reload();
  }

  return (
    <div className="stack">
      <div className="muted small">في نسخة النت: اقفل الورديات، وافتح «النسخ الاحتياطي» ونزّل النسخة، وجيب الملف هنا.</div>
      <label>ملف النسخة من النت (backup-….ndjson.gz)<input type="file" accept=".gz,.ndjson" disabled={busy} onChange={(e) => void pick(e.target.files?.[0])} /></label>
      {m && (
        <>
          <div className="notice">
            نسخة يوم <b className="num">{when(m.createdAt)}</b>، فيها {HELD.filter(([n]) => count(n)).map(([n, l]) => `${count(n)} ${l}`).join("، ") || "بيانات قليلة"}.
          </div>
          <div className="muted small">كلمات السر ما تجيش في الملف. اختار كلمة سر ورقم سري ليك على هذا الجهاز، وبعدها عطي العاملين أرقامهم من «الموظفين».</div>
          <div className="form-grid">
            <label>البريد الإلكتروني<input type="email" value={f.email} disabled={busy} onChange={(e) => setF({ ...f, email: e.target.value })} /></label>
            <label>كلمة السر (8 حروف أو أكثر)<input type="password" autoComplete="new-password" value={f.password} disabled={busy} onChange={(e) => setF({ ...f, password: e.target.value })} /></label>
            <label>رقمك السري للكاشير (4 لين 8 أرقام)<input className="num" inputMode="numeric" type="password" autoComplete="off" value={f.pin} disabled={busy} onChange={(e) => setF({ ...f, pin: e.target.value.replace(/\D/g, "").slice(0, 8) })} /></label>
            {till && <label>اسم هذا الجهاز<input value={f.deviceName} maxLength={60} disabled={busy} onChange={(e) => setF({ ...f, deviceName: e.target.value })} /></label>}
          </div>
        </>
      )}
      {error && <div className="error">{error}</div>}
      <button type="button" className="primary" disabled={!ok || busy} onClick={() => void go()}>{busy ? "جاري النقل… (ممكن ياخذ دقيقة)" : "انقل المحل لهذا الجهاز"}</button>
    </div>
  );
}

/** A backup file from somewhere else: a USB stick, or the old computer. Also used on the first run. */
export function RestoreUpload({ token }: { token: string | null }) {
  const [file, setFile] = useState<Blob | null>(null);
  const [pw, setPw] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function go() {
    if (!file) return;
    setBusy(true);
    setError(null);
    try {
      await apiUpload("/local/restore", file, pw ? { "x-backup-password": encodeURIComponent(pw) } : {}, token);
      await afterRestore();
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  }
  return (
    <div className="stack">
      <b>استرجاع من ملف (فلاشة أو جهاز قديم)</b>
      <input type="file" accept=".s7bak" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
      <label>كلمة سر النسخ (لو مشفرة)<input type="password" value={pw} onChange={(e) => setPw(e.target.value)} /></label>
      {error && <div className="error">{error}</div>}
      <button type="button" className="primary" disabled={!file || busy} onClick={go}>{busy ? "جاري الاسترجاع… (ممكن ياخذ دقيقة)" : "استرجاع من الملف"}</button>
    </div>
  );
}
