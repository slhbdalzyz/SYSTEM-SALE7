import { useCallback, useEffect, useState } from "react";
import { ASSISTANT_ACCESS_LABELS, formatMoney, type AssistantAccess, type AssistantGrant, type AssistantStatus } from "@pos/shared";
import { DEMO } from "../api";
import { date } from "../billing";
import type { Call } from "./Admin";

const BADGE: Record<AssistantAccess, string> = { plan: "ok", addon: "ok", trial: "warn", ended: "bad", blocked: "bad", off: "off" };
const when = (iso: string) => new Date(iso).toLocaleString("en-GB", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
const money = (m: number) => formatMoney(m).replace(".000", "");
const EXAMPLE_URL = "https://sale7-pos.vercel.app/api/mcp";

/**
 * «🔌 ربط Claude و ChatGPT»: the owner connects their own Claude or ChatGPT to the shop, sees what
 * each connection may do and did, and cuts one off. Only the owner opens this page.
 */
export function Assistant({ call, shopName, openSupport }: { call: Call; shopName: string; openSupport: () => void }) {
  const [s, setS] = useState<AssistantStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ text: string; bad?: boolean } | null>(null);
  const load = useCallback(() => call<AssistantStatus>("/assistant").then(setS).catch((e) => setError((e as Error).message)), [call]);
  useEffect(() => {
    if (!DEMO) void load();
  }, [load]);

  async function act(fn: () => Promise<unknown>, ok: string) {
    setMsg(null);
    try {
      await fn();
      await load();
      setMsg({ text: ok });
    } catch (e) {
      setMsg({ text: (e as Error).message, bad: true });
    }
  }

  if (DEMO) {
    return (
      <div className="stack">
        <Intro />
        <div className="notice">في النسخة التجريبية الربط ما يمشيش. في نظامك تلقى هنا عنوان محلك، وحالة الاشتراك، والربطات اللي عملتها وشن عملت.</div>
        <HowTo url={EXAMPLE_URL} />
        <Limits />
      </div>
    );
  }
  if (error) return <div className="error">{error}</div>;
  if (!s) return <div className="muted">جاري التحميل…</div>;
  const usable = ["plan", "addon", "trial"].includes(s.access);
  return (
    <div className="stack">
      <Intro />
      <Status s={s} shopName={shopName} openSupport={openSupport} />
      {msg && <div className={msg.bad ? "error" : "badge ok"} style={{ padding: 10 }}>{msg.text}</div>}
      {usable && <HowTo url={s.mcpUrl} />}
      <Connections s={s} act={act} call={call} />
      {s.recent.length > 0 && (
        <div className="card stack">
          <h3 style={{ margin: 0 }}>شن عمل المساعد مؤخراً</h3>
          <div className="table-wrap">
            <table>
              <thead><tr><th>الوقت</th><th>الطلب</th><th>من</th><th>النتيجة</th></tr></thead>
              <tbody>
                {s.recent.map((r, i) => (
                  <tr key={i}>
                    <td className="num">{when(r.at)}</td>
                    <td>{r.tool}</td>
                    <td>{r.client ?? "—"}</td>
                    <td>{r.ok ? <span className="badge ok">تم</span> : <span className="muted">{r.note ?? "ما تمش"}</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <small className="muted">كل تغيير يعمله المساعد يتسجل زادة في «🕵️ سجل العمليات» باسمك.</small>
        </div>
      )}
      <Limits />
    </div>
  );
}

function Intro() {
  return (
    <div className="card stack">
      <h3 style={{ margin: 0 }}>اسأل Claude أو ChatGPT على محلك</h3>
      <p style={{ margin: 0 }}>
        اربط المنظومة بحسابك في Claude أو ChatGPT، واسأله بكلامك: «قداش بعنا اليوم؟»، «شن الأصناف اللي قربت تخلص؟»، «منو عليه ديون أكثر من شهر؟»، «زيد سعر البيبسي لدينار و750».
        يقرا التقارير ويجاوبك، ويجهزلك الإضافات والتعديلات، وما ينفذ حتى تغيير إلا بعد ما توافق عليه في المحادثة.
      </p>
    </div>
  );
}

function Status({ s, shopName, openSupport }: { s: AssistantStatus; shopName: string; openSupport: () => void }) {
  const left = Math.max(0, s.trial.free - s.trial.used);
  const ask = `السلام عليكم، نبي نفعّل «ربط Claude و ChatGPT» لمحل ${shopName}.`;
  const phone = s.supportPhone?.replace(/\D/g, "").replace(/^0/, "218");
  const text: Record<AssistantAccess, string> = {
    plan: `ضمن باقتك «${s.planName}»، ما عليك شي زيادة.`,
    addon: `مفعّل كإضافة لين ${s.addonUntil ? date(s.addonUntil) : ""}.`,
    trial: `تقدر تجربه مجاناً: باقيلك ${left} طلب من ${s.trial.free}. السؤال الواحد ياخذ عادة من طلب لـ 5 طلبات. بعدها تقدر تفعّله بـ ${money(s.priceMinor)} في الشهر، أو تاخذ باقة فيها الميزة.`,
    ended: `خلصت التجربة المجانية (${s.trial.free} طلب). فعّله بـ ${money(s.priceMinor)} في الشهر وكمّل معاه.`,
    blocked: "الميزة مقفولة لمحلك. تواصل مع الدعم لو تبيها.",
    off: "الخدمة متوقفة حالياً من Sale7. ترجع قريب.",
  };
  return (
    <div className="card stack">
      <div className="row">
        <h3 style={{ margin: 0 }}>الحالة</h3>
        <span className={`badge ${BADGE[s.access]}`}>{ASSISTANT_ACCESS_LABELS[s.access]}</span>
        <span className="spacer" />
        {s.access !== "off" && <span className="muted num">اليوم: {s.today.calls} طلب من {s.today.limit}</span>}
      </div>
      <p style={{ margin: 0 }}>{text[s.access]}</p>
      {(s.access === "trial" || s.access === "ended" || s.access === "blocked") && (
        <div className="row">
          {phone
            ? <a className="button primary" href={`https://wa.me/${phone}?text=${encodeURIComponent(ask)}`} target="_blank" rel="noreferrer">💬 اطلب التفعيل على الواتساب</a>
            : <button className="primary" onClick={openSupport}>🛟 اطلب التفعيل من الدعم الفني</button>}
        </div>
      )}
    </div>
  );
}

type App = "claude" | "chatgpt";

function HowTo({ url }: { url: string }) {
  const [app, setApp] = useState<App>("claude");
  const [copied, setCopied] = useState(false);
  return (
    <div className="card stack">
      <h3 style={{ margin: 0 }}>كيف تربطه</h3>
      <label>عنوان محلك (انسخه وحطه في Claude أو ChatGPT)
        <div className="row" style={{ flexWrap: "nowrap" }}>
          <input readOnly value={url} onFocus={(e) => e.target.select()} style={{ direction: "ltr", flex: 1 }} />
          <button onClick={() => void navigator.clipboard?.writeText(url).then(() => setCopied(true)).catch(() => undefined)}>{copied ? "✓ اتنسخ" : "📋 انسخ"}</button>
        </div>
      </label>
      <div className="seg" role="tablist" style={{ justifySelf: "start" }}>
        <button className={app === "claude" ? "active" : ""} onClick={() => setApp("claude")}>Claude</button>
        <button className={app === "chatgpt" ? "active" : ""} onClick={() => setApp("chatgpt")}>ChatGPT</button>
      </div>
      {app === "claude" ? (
        <ol style={{ margin: 0, paddingInlineStart: 22, lineHeight: 1.9 }}>
          <li>افتح Claude من الموقع claude.ai أو من برنامج الكمبيوتر، وادخل على <b dir="ltr">Customize → Connectors</b>.</li>
          <li>اضغط <b dir="ltr">+ Add</b> ثم <b dir="ltr">Add custom connector</b>، سمّيه Sale7 والصق العنوان اللي فوق، واضغط <b dir="ltr">Add</b>.</li>
          <li>اضغط <b dir="ltr">Connect</b>: تفتحلك صفحة Sale7، ادخل ببريد وكلمة سر صاحب المحل، واختار شن يقدر يدير، واضغط «اسمح».</li>
          <li>في أي محادثة: من زر <b>+</b> ← <b dir="ltr">Connectors</b> تأكد إن Sale7 شغال، واسأله على محلك. بعد الربط يمشي حتى من تطبيق Claude في التلفون.</li>
        </ol>
      ) : (
        <ol style={{ margin: 0, paddingInlineStart: 22, lineHeight: 1.9 }}>
          <li>افتح ChatGPT من الموقع chatgpt.com في الكمبيوتر (الإضافة تتعمل من الموقع).</li>
          <li>ادخل على صفحة <b dir="ltr">Plugins</b> (أو <b dir="ltr">Apps</b>) واضغط <b>+</b> ثم <b dir="ltr">Add custom MCP server</b>.</li>
          <li>الاسم Sale7، والصق العنوان في <b dir="ltr">Server URL</b>، واختار في <b dir="ltr">Authentication</b>: <b dir="ltr">OAuth</b>. وافق على التنبيه واعمل <b dir="ltr">Create</b> ثم <b dir="ltr">Install</b>.</li>
          <li>تفتحلك صفحة Sale7: ادخل ببريد وكلمة سر صاحب المحل، واختار شن يقدر يدير، واضغط «اسمح». ChatGPT نفسه يسألك قبل أي تأكيد تغيير.</li>
        </ol>
      )}
      <small className="muted">
        الربط يحتاج بريد وكلمة سر صاحب المحل (وكود التحقق لو مفعّل). الموظفين ما يقدروش يربطوه. لو تغيّرت القوائم في Claude أو ChatGPT، دوّر على «custom connector» أو «MCP».
        {app === "claude" && " الحساب المجاني في Claude يسمح بموصل مخصص واحد بس."}
      </small>
    </div>
  );
}

function Connections({ s, act, call }: { s: AssistantStatus; act: (fn: () => Promise<unknown>, ok: string) => Promise<void>; call: Call }) {
  const rights = (g: AssistantGrant, body: { write?: boolean; delete?: boolean }) =>
    act(() => call(`/assistant/grants/${g.id}`, { method: "PATCH", body }), "تم الحفظ. التغييرات اللي كانت مجهزة بالصلاحيات القديمة اتلغت.");
  return (
    <div className="card stack">
      <h3 style={{ margin: 0 }}>الربطات</h3>
      {s.grants.length === 0 ? (
        <p className="muted" style={{ margin: 0 }}>ما فيش أي ربط لتوا. أول ما تربط Claude أو ChatGPT يطلع هنا.</p>
      ) : (
        s.grants.map((g) => (
          <div key={g.id} className="stack" style={{ gap: 6, borderTop: "1px solid var(--line)", paddingTop: 10 }}>
            <div className="row">
              <b>{g.client}</b>
              <span className="muted" dir="ltr">{g.site}</span>
              <span className="spacer" />
              <button className="danger" onClick={() => { if (confirm(`نفصل «${g.client}»؟ يوقف على طول، ولو تبيه ترجع تربطه من جديد.`)) void act(() => call(`/assistant/grants/${g.id}/revoke`, { body: {} }), "تم الفصل"); }}>افصل</button>
            </div>
            <div className="muted">
              مربوط من {date(g.createdAt)}{g.lastUsedAt ? ` · آخر استعمال ${when(g.lastUsedAt)}` : ""} · {g.calls30} طلب في آخر 30 يوم
            </div>
            <div className="row" style={{ gap: 18 }}>
              <label className="row" style={{ gap: 6 }}><input type="checkbox" className="switch" checked disabled /> يقرا التقارير والبيانات</label>
              <label className="row" style={{ gap: 6 }}><input type="checkbox" className="switch" checked={g.write} onChange={(e) => void rights(g, { write: e.target.checked })} /> يضيف ويعدّل (بعد موافقتك)</label>
              <label className="row" style={{ gap: 6 }}><input type="checkbox" className="switch" checked={g.delete} onChange={(e) => void rights(g, { delete: e.target.checked })} /> يوقف أصناف ويحذف (بعد موافقتك)</label>
            </div>
          </div>
        ))
      )}
      <small className="muted">القراءة دايماً مسموحة. أي إضافة أو تعديل أو حذف يعرضه عليك المساعد في المحادثة ويستنى موافقتك قبل ما يتنفذ.</small>
    </div>
  );
}

function Limits() {
  return (
    <div className="hint">
      المساعد ما يقدرش: يبيع من الكاشير، يفتح الدرج، يرجّع أو يحذف فواتير، يغيّر كلمات السر والصلاحيات، أو يلمس النسخ الاحتياطي والإعدادات. هذي تديرها انت من المنظومة.
    </div>
  );
}
