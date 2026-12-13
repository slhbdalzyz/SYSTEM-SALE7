// The page the owner sees when Claude or ChatGPT asks to connect: sign in as the shop's owner,
// see which app is asking and where it sends them back, pick what it may do, and allow it.
// Plain HTML with no script, served by the API itself.
import type { FastifyReply } from "fastify";

const esc = (s: unknown) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

export interface AuthorizeParams {
  response_type: "code";
  client_id: string;
  redirect_uri: string;
  state?: string;
  code_challenge: string;
  code_challenge_method: string;
  scope?: string;
  resource?: string;
}

export interface PageInput {
  params: AuthorizeParams;
  client: string;
  site: string;
  error?: string;
  email?: string;
  write: boolean;
  del: boolean;
  /** The second step, with the authenticator app on: the signed ticket from the first step. */
  ticket?: string;
}

const STYLE = `
:root{--bg:#f4f6f8;--card:#fff;--ink:#14202b;--muted:#5b6875;--line:#d9e0e6;--brand:#0f7a5c;--brand-ink:#fff;--warn:#a23b1f;--soft:#eef6f2}
@media (prefers-color-scheme:dark){:root{--bg:#0f1418;--card:#182027;--ink:#e8eef3;--muted:#9aa7b2;--line:#2b3640;--brand:#2fb38a;--brand-ink:#06140f;--warn:#ff8a6b;--soft:#16261f}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.6 system-ui,"Segoe UI",Tahoma,sans-serif}
main{max-width:440px;margin:0 auto;padding:24px 16px 40px}
.brand{font-weight:800;font-size:20px;margin-bottom:12px}.brand span{color:var(--brand)}
.card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:20px}
h1{font-size:20px;margin:0 0 6px}p{margin:0 0 12px}.muted{color:var(--muted);font-size:14px}
.site{display:inline-block;direction:ltr;font-weight:700;background:var(--soft);border-radius:6px;padding:0 6px}
.err{background:color-mix(in srgb,var(--warn) 12%,transparent);color:var(--warn);border-radius:8px;padding:8px 12px;margin-bottom:12px;font-weight:600}
fieldset{border:1px solid var(--line);border-radius:10px;margin:14px 0;padding:8px 12px}legend{padding:0 6px;font-weight:700;font-size:14px}
label.opt{display:flex;gap:10px;align-items:flex-start;padding:8px 0}label.opt input{margin-top:5px;width:18px;height:18px;flex:none}
label.opt small{display:block;color:var(--muted);font-size:13px}
.field{display:block;margin:10px 0}.field span{display:block;font-size:14px;font-weight:600;margin-bottom:4px}
.field input{width:100%;padding:11px 12px;border:1px solid var(--line);border-radius:10px;background:var(--bg);color:var(--ink);font-size:16px}
.code input{direction:ltr;text-align:center;letter-spacing:6px;font-size:22px}
.btns{display:flex;gap:10px;margin-top:16px}.btns button{flex:1;padding:12px;border-radius:10px;font-size:16px;font-weight:700;cursor:pointer}
.yes{background:var(--brand);color:var(--brand-ink);border:0}.no{background:transparent;color:var(--ink);border:1px solid var(--line)}
.addr{direction:ltr;text-align:left;font:600 15px/1.5 ui-monospace,Menlo,Consolas,monospace;background:var(--soft);border:1px solid var(--line);border-radius:10px;padding:10px 12px;margin:12px 0 4px;word-break:break-all;-webkit-user-select:all;user-select:all}
h2{font-size:16px;margin:18px 0 6px}ol{margin:0;padding-inline-start:22px}li{margin:4px 0}
footer{margin-top:14px}`;

function shell(title: string, body: string) {
  return `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer"><title>${esc(title)}</title><style>${STYLE}</style></head>
<body><main><div class="brand">Sale7 <span>·</span> منظومة المحل</div>${body}</main></body></html>`;
}

const hidden = (p: AuthorizeParams) =>
  (Object.keys(p) as (keyof AuthorizeParams)[])
    .filter((k) => p[k] !== undefined)
    .map((k) => `<input type="hidden" name="${k}" value="${esc(p[k])}">`)
    .join("");

/** Sign in and allow (or, with the authenticator app on, the code step). */
export function authorizePage(i: PageInput) {
  const what = i.ticket
    ? `<p>افتح تطبيق المصادقة واكتب الرمز اللي فيه (6 أرقام).</p>
       <label class="field code"><span>رمز التحقق</span><input name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" required autofocus></label>
       <input type="hidden" name="ticket" value="${esc(i.ticket)}">`
    : `<fieldset><legend>شن يقدر يدير؟</legend>
        <label class="opt"><input type="checkbox" checked disabled><span>يقرا تقارير المحل وبياناته<small>المبيعات والأرباح، الأصناف والمخزون، العملاء والديون، الفواتير والمصروفات.</small></span></label>
        <label class="opt"><input type="checkbox" name="allow_write" value="1"${i.write ? " checked" : ""}><span>يضيف ويعدّل<small>أصناف وأسعار، عملاء وموردين، مصروفات ودفعات وفواتير توريد. كل تغيير يوريهولك قبل، وما يصير إلا لما توافق عليه في المحادثة.</small></span></label>
        <label class="opt"><input type="checkbox" name="allow_delete" value="1"${i.del ? " checked" : ""}><span>يوقف أصناف ويحذف<small>إيقاف أصناف، وحذف مصروفات وأقسام. هذا برضو يحتاج موافقتك على كل مرة.</small></span></label>
       </fieldset>
       <label class="field"><span>بريد صاحب المحل</span><input name="email" type="email" autocomplete="username" value="${esc(i.email)}" required></label>
       <label class="field"><span>كلمة السر</span><input name="password" type="password" autocomplete="current-password" required></label>`;
  return shell(
    "ربط المساعد بمنظومة المحل",
    `<div class="card">
      <h1>«${esc(i.client)}» يبي يوصل لمنظومة محلك</h1>
      <p class="muted">بعد ما توافق يرجعك على <span class="site">${esc(i.site)}</span>. لو مش انت اللي طلبت الربط من هناك، اضغط «لا».</p>
      ${i.error ? `<div class="err" role="alert">${esc(i.error)}</div>` : ""}
      <form method="post" autocomplete="on">
        ${hidden(i.params)}
        ${what}
        <div class="btns"><button class="yes" type="submit" name="action" value="allow">اسمح بالربط</button><button class="no" type="submit" name="action" value="deny" formnovalidate>لا</button></div>
      </form>
    </div>
    <footer class="muted">بس صاحب المحل يقدر يربط. تقدر تفصله أو تغيّر شن يقدر يدير في أي وقت من صفحة «🔌 ربط Claude و ChatGPT» في المنظومة.</footer>`,
  );
}

/** A request that can't go back to the app safely: say why, and stop here. */
export function errorPage(message: string) {
  return shell("ما نقدروش نكملوا الربط", `<div class="card"><h1>ما نقدروش نكملوا الربط</h1><div class="err" role="alert">${esc(message)}</div><p class="muted">ارجع للتطبيق اللي جيت منه وجرّب تربط من جديد.</p></div>`);
}

/** Someone opened the assistant's address in a browser: say what it is for and where to paste it. */
export function addressPage(url: string) {
  return shell(
    "عنوان ربط Claude و ChatGPT",
    `<div class="card">
      <h1>العنوان هذا يتحط في Claude أو ChatGPT</h1>
      <p>هو مش صفحة تفتحها في المتصفح. انسخه وحطه في Claude أو ChatGPT، وهما يوصلوا لمنظومة محلك بعد ما يوافق صاحب المحل.</p>
      <div class="addr">${esc(url)}</div>
      <h2>في Claude</h2>
      <ol>
        <li>من claude.ai ادخل على <b dir="ltr">Customize → Connectors</b>.</li>
        <li>اضغط <b dir="ltr">+ Add</b> ثم <b dir="ltr">Add custom connector</b>، سمّيه Sale7 والصق العنوان، واضغط <b dir="ltr">Add</b>.</li>
        <li>اضغط <b dir="ltr">Connect</b>، وادخل ببريد وكلمة سر صاحب المحل، واضغط «اسمح بالربط».</li>
      </ol>
      <h2>في ChatGPT</h2>
      <ol>
        <li>من chatgpt.com في الكمبيوتر ادخل على <b dir="ltr">Plugins</b> (أو <b dir="ltr">Apps</b>) واضغط <b>+</b> ثم <b dir="ltr">Add custom MCP server</b>.</li>
        <li>الاسم Sale7، والصق العنوان في <b dir="ltr">Server URL</b>، واختار في <b dir="ltr">Authentication</b>: <b dir="ltr">OAuth</b>، وكمّل.</li>
        <li>ادخل ببريد وكلمة سر صاحب المحل، واضغط «اسمح بالربط».</li>
      </ol>
    </div>
    <footer class="muted">الشرح كامل وحالة الربط في صفحة «🔌 ربط Claude و ChatGPT» في المنظومة. بس صاحب المحل يقدر يربط.</footer>`,
  );
}

/** Our own page: it may only post to us and then go back to the app's site, and nobody may frame it. */
export function sendPage(reply: FastifyReply, body: string, status: number, redirectUri?: string) {
  let back = "";
  try {
    back = redirectUri ? ` ${new URL(redirectUri).origin}` : "";
  } catch {
    back = "";
  }
  return reply
    .status(status)
    .header("content-security-policy", `default-src 'none'; style-src 'unsafe-inline'; form-action 'self'${back}; frame-ancestors 'none'; base-uri 'none'`)
    .header("x-frame-options", "DENY")
    .header("cache-control", "no-store")
    .type("text/html; charset=utf-8")
    .send(body);
}
