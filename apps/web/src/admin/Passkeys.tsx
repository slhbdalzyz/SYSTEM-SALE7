import { useEffect, useState } from "react";
import type { Call } from "./Admin";
import { addPasskey, forgetPasskeyHere, passkeySupported } from "../passkey";
import { session } from "../session";

type Key = { id: string; name: string; site: string; createdAt: string; lastUsedAt: string | null };
const day = (s: string | null) => (s ? new Date(s).toLocaleDateString("en-GB") : "—");

/** The fingerprints (and faces) this account can sign in with, one per device. */
export function PasskeyCard({ call }: { call: Call }) {
  const [keys, setKeys] = useState<Key[] | null>(null);
  const [here, setHere] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [hasEmail, setHasEmail] = useState(true);
  const load = () => call<{ passkeys: Key[] }>("/auth/passkeys").then((r) => setKeys(r.passkeys)).catch(() => setKeys([]));
  useEffect(() => {
    void load();
    void passkeySupported().then(setHere);
    void call<{ user: { email: string | null } }>("/me").then((m) => setHasEmail(!!m.user.email)).catch(() => {});
  }, [call]);
  const run = async (fn: () => Promise<void>) => {
    setError(null);
    setDone(null);
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  if (!hasEmail || keys === null) return null;
  return (
    <section className="card stack">
      <div className="row">
        <h3 style={{ margin: 0 }}>👆 الدخول بالبصمة</h3>
        <span className={`badge ${keys.length ? "ok" : "off"}`}>{keys.length ? `${keys.length} جهاز` : "مش مفعّل"}</span>
      </div>
      <p className="muted" style={{ margin: 0 }}>
        تدخل بإصبعك أو بوجهك بدل البريد وكلمة السر: بصمة التلفون، Windows Hello في الكمبيوتر، أو Face ID في الآيفون. البصمة نفسها ما تطلعش من جهازك أبداً، والجهاز يتأكد منها بروحه.
      </p>
      {here ? (
        <div><button className="primary" disabled={busy} onClick={() => run(async () => { await addPasskey(session.adminToken); await load(); setDone("✓ تفعّلت. من الدخول الجاي اضغط «👆 دخول بالبصمة»."); })}>👆 فعّل البصمة على هذا الجهاز</button></div>
      ) : (
        <div className="muted" style={{ fontSize: ".9rem" }}>هذا الجهاز ما فيهش قارئ بصمة أو Windows Hello مفعّل، أو مفتوح من عنوان مش آمن. فعّلها من تلفونك أو من كمبيوتر فيه بصمة.</div>
      )}
      {done && <div className="badge ok">{done}</div>}
      {keys.length > 0 && (
        <table>
          <thead><tr><th>الجهاز</th><th>تفعّلت</th><th>آخر دخول</th><th /></tr></thead>
          <tbody>
            {keys.map((k) => (
              <tr key={k.id}>
                <td>{k.name}<div className="muted" style={{ fontSize: ".75rem" }}>{k.site}</div></td>
                <td className="num">{day(k.createdAt)}</td>
                <td className="num">{day(k.lastUsedAt)}</td>
                <td style={{ whiteSpace: "nowrap" }}>
                  <button className="ghost" disabled={busy} onClick={() => { const name = prompt("اسم الجهاز", k.name)?.trim(); if (name) void run(async () => { await call(`/auth/passkeys/${encodeURIComponent(k.id)}`, { method: "PATCH", body: { name } }); await load(); }); }}>✏️</button>
                  <button className="ghost danger" disabled={busy} onClick={() => { if (confirm(`نشيلو البصمة من «${k.name}»؟ ما يقدرش يدخل بيها بعدها.`)) void run(async () => { await call(`/auth/passkeys/${encodeURIComponent(k.id)}`, { method: "DELETE" }); if (keys.length === 1) forgetPasskeyHere(); await load(); }); }}>🗑</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <small className="muted">لو ضاع تلفون أو تبدّل كمبيوتر، شيل بصمته من هنا.</small>
      {error && <div className="error">{error}</div>}
    </section>
  );
}
