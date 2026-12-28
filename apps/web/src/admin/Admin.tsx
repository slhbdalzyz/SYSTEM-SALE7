import { useCallback, useEffect, useState } from "react";
import { THEME_LABEL, useAppTheme } from "../theme";
import { MOTION_LABEL, useMotionLevel } from "../motion";
import { api, ApiError, LOCAL } from "../api";
import { session, supportMode } from "../session";
import type { Screen } from "../App";
import { Products } from "./Products";
import { Reports } from "./Reports";
import { Home } from "./Home";
import { Staff } from "./Staff";
import { Devices } from "./Devices";
import { PayMethodsCard } from "./PayMethods";
import { ShiftCard } from "./ShiftCard";
import { TillLayoutCard } from "./TillLayoutCard";
import { DisplayAdsCard } from "./DisplayAdsCard";
import { LoyaltyCard } from "./LoyaltyCard";
import { QuickKeys } from "./QuickKeys";
import { Customers } from "./Customers";
import { Purchasing } from "./Purchasing";
import { Branches } from "./Branches";
import { Offers } from "./Offers";
import { Labels, type LabelDraft } from "./Labels";
import { Butcher } from "./Butcher";
import { Restaurant } from "./Restaurant";
import { Electronics, Repairs } from "./Electronics";
import { Recipes } from "./Restaurant";
import { Deliveries, Installments, Kits, Quotes } from "./Business";
import { Subscription, subNotice, type Sub } from "./Subscription";
import { LocalBackup } from "./LocalBackup";
import { AppUpdate } from "./AppUpdate";
import { LocalNetwork } from "./LocalNetwork";
import { LocalLicense, licNotice, type Lic } from "./LocalLicense";
import { Expenses } from "./Expenses";
import { Alerts } from "../owner/Alerts";
import { AlertSettings, BackupCard, RestoreCard } from "../owner/Settings";
import { ExportCard, LocalWipeCard, ResetCard } from "../owner/Fresh";
import { setPreferredView } from "../owner/Owner";
import { Payroll } from "./Payroll";
import { Money } from "./Money";
import { Loans } from "./Loans";
import { Cars, Oils, Technicians } from "./Oils";
import { MyPay } from "./MyPay";
import { ShopSettings } from "./ShopSettings";
import { Invoices } from "./Invoices";
import { Counts } from "./Counts";
import { Zakat } from "./Zakat";
import { AuditLog } from "./AuditLog";
import { SecurityCard } from "./Security";
import { PasskeyCard } from "./Passkeys";
import { FromPaper } from "./FromPaper";
import { ROLE_NAMES, shopModules, type Feature, type ModuleKey, type Permission, type ReportFav } from "@pos/shared";
import { Features } from "./Features";
import { TYPES } from "../Setup";
import { Announcements, Support } from "./Support";
import { Assistant } from "./Assistant";

export interface Me {
  user: { id: string; name: string; role: string; job_title?: string | null; permissions: Permission[] };
  tenant: { id: string; name: string; currency: string; business_type?: string; features?: Record<Feature, boolean>; settings?: { menu?: { hidePaper?: boolean }; modules?: Record<string, boolean> } };
  stores: { id: string; name: string; address: string | null; receipt_footer: string | null; active: boolean }[];
}

export type Call = <T>(path: string, opts?: { method?: string; body?: unknown }) => Promise<T>;

/** The owner's screens, grouped as they appear in the side menu. */
const NAV = [
  { group: "", items: { home: ["🏠", "لوحة التحكم"], paper: ["📒", "من الدفتر للنظام"], reports: ["📊", "التقارير"], alerts: ["🔔", "التنبيهات"] } },
  { group: "المخزون", items: { products: ["📦", "الأصناف والأقسام"], purchasing: ["🚚", "المشتريات والموردين"], branches: ["🏬", "الفروع والتحويلات"], counts: ["📋", "جرد المخزون"], labels: ["🏷️", "ملصقات الباركود"], quick: ["🔘", "أزرار الكاشير"], oils: ["🛢️", "الزيوت والعبوات"], butcher: ["🔪", "أسعار اليوم والتقطيع"], restaurant: ["🍽️", "المطعم: الطاولات والوصفات"], electronics: ["📱", "الأجهزة والصيانة"], blends: ["🧪", "التركيبات والوصفات"], kits: ["🎒", "القوائم الجاهزة"] } },
  { group: "المبيعات", items: { invoices: ["🧾", "المبيعات والفواتير"], customers: ["👥", "العملاء والديون"], cars: ["🚗", "السيارات وتغيير الزيت"], offers: ["🎁", "العروض"], quotes: ["📄", "عروض الأسعار"], orders: ["📝", "الطلبيات المسبقة"], installments: ["📆", "الأقساط"], deliveries: ["🚚", "التوصيل"] } },
  { group: "المال", items: { money: ["🏦", "الخزينة والأرصدة"], loans: ["🤝", "السلف والأمانات"], expenses: ["💸", "المصروفات"], zakat: ["🕌", "الزكاة"] } },
  { group: "الموظفين", items: { staff: ["🧑‍💼", "الموظفين والصلاحيات"], payroll: ["💰", "الرواتب"], technicians: ["👨‍🔧", "الفنيين وحصصهم"], mypay: ["💼", "راتبي"] } },
  { group: "الإدارة", items: { features: ["🧩", "مميزات المحل"], settings: ["⚙️", "الإعدادات"], devices: ["🖥️", "الأجهزة"], assistant: ["🔌", "ربط Claude و ChatGPT"], audit: ["🕵️", "سجل العمليات"], backup: ["💾", "النسخ الاحتياطي"], subscription: ["⭐", "الاشتراك"], support: ["🛟", "الدعم الفني"] } },
] as const;
type ItemKeys<T> = T extends { items: infer I } ? keyof I : never;
type Tab = ItemKeys<(typeof NAV)[number]>;
const TABS = Object.assign({}, ...NAV.map((g) => g.items), LOCAL ? { subscription: ["⭐", "الترخيص"] } : {}) as Record<Tab, readonly [string, string]>;

/** What opens each screen. "owner" = the shop owner only; null = everyone (their own pay). */
const NEEDS: Record<Tab, Permission | "owner" | null> = {
  home: "reports", paper: "owner", reports: "reports", alerts: "alerts", products: "products", purchasing: "purchasing", branches: "branches", counts: "products", labels: "products", quick: "products", butcher: "products", oils: "products", cars: "customers", technicians: "payroll", restaurant: "products", electronics: null, blends: "products", kits: "products", quotes: "sales", orders: "sales", installments: "customers", deliveries: "sales",
  invoices: "sales", features: "settings", settings: "settings", customers: "customers", offers: "offers", expenses: "expenses", money: "money", loans: "money", staff: "staff", payroll: "payroll", mypay: null, devices: "devices",
  backup: "owner", subscription: "owner", audit: "owner", zakat: "owner", support: "settings", assistant: "owner",
};
/** Screens that follow one of the shop's features (🧩 مميزات المحل). */
const MODULE_OF: Partial<Record<Tab, ModuleKey[]>> = {
  butcher: ["butcher"], oils: ["oils"], cars: ["cars"], technicians: ["technicians"], restaurant: ["tables"], electronics: ["serials", "repairs"], blends: ["recipes"], kits: ["kits"],
  quotes: ["quotes"], orders: ["orders"], installments: ["installments"], deliveries: ["delivery"], loans: ["loans"],
};
/** Screens the platform can close for a plan or a shop. */
const FEATURE_OF: Partial<Record<Tab, Feature>> = { zakat: "zakat", quick: "quick_keys", payroll: "payroll", offers: "offers", counts: "counts" };

export function Admin({ go }: { go: (s: Screen) => void }) {
  const [me, setMe] = useState<Me | null>(null);
  const [tab, setTabState] = useState<Tab>("home");
  const [menu, setMenu] = useState(false);
  const setTab = (t: Tab) => {
    setTabState(t);
    setMenu(false);
    window.scrollTo?.(0, 0);
  };
  const [error, setError] = useState<string | null>(null);
  const [sub, setSub] = useState<Sub | null>(null);
  const [labelDraft, setLabelDraft] = useState<LabelDraft[] | null>(null);
  const [reportFav, setReportFav] = useState<ReportFav | null>(null);
  const [storeId, setStoreId] = useState<string | null>(() => {
    try {
      return localStorage.getItem("pos.adminStore");
    } catch {
      return null;
    }
  });
  const pickStore = (id: string) => {
    setStoreId(id);
    try {
      localStorage.setItem("pos.adminStore", id);
    } catch {
      /* private mode */
    }
  };

  const [theme, nextTheme] = useAppTheme();
  const [motion, nextMotion] = useMotionLevel();
  const logout = useCallback(() => {
    session.adminToken = null;
    go(session.deviceToken ? "pin" : "setup");
  }, [go]);

  const call: Call = useCallback(
    async (path, opts) => {
      try {
        return await api(path, { ...opts, token: session.adminToken });
      } catch (e) {
        if (e instanceof ApiError && e.status === 401) logout();
        throw e;
      }
    },
    [logout],
  );

  const loadMe = useCallback(() => call<Me>("/me").then(setMe).catch((e) => setError((e as Error).message)), [call]);
  useEffect(() => {
    void loadMe();
    if (!LOCAL) call<Sub>("/subscription")
      .then((s) => {
        setSub(s);
        if (["locked", "suspended", "cancelled"].includes(s.state) || new URLSearchParams(location.search).has("payment")) setTab("subscription");
      })
      .catch(() => setSub(null));
  }, [call, loadMe]);
  // On the shop's own computer the yearly licence takes the subscription's place.
  const [lic, setLic] = useState<Lic | null>(null);
  const loadLic = useCallback(() => {
    if (!LOCAL) return;
    call<Lic>("/local/license")
      .then((l) => {
        setLic(l);
        if (["locked", "suspended"].includes(l.state)) setTab("subscription");
      })
      .catch(() => setLic(null));
  }, [call]);
  useEffect(() => loadLic(), [loadLic]);
  const notice = LOCAL ? lic && licNotice(lic) : sub && subNotice(sub);
  // On the shop's own computer: say so when backups stopped (no copy for 3 days, USB stick missing).
  const [backupWarning, setBackupWarning] = useState<string | null>(null);
  useEffect(() => {
    if (LOCAL && me?.user.role === "owner") call<{ warning: string | null }>("/local/backup/warning").then((r) => setBackupWarning(r.warning)).catch(() => undefined);
  }, [call, me?.user.role]);

  if (error) return <div className="center"><div className="error">{error}</div></div>;
  if (!me) return <div className="center muted">جاري التحميل…</div>;
  const open = me.stores.filter((s) => s.active);
  const store = open.find((s) => s.id === storeId) ?? open[0] ?? me.stores[0];

  const isOwner = me.user.role === "owner";
  const mods = shopModules(me.tenant.business_type, me.tenant.settings?.modules);
  const can = (t: Tab) => {
    // Screens of a feature the shop turned off (or never needed) stay out of the menu.
    const need = MODULE_OF[t];
    if (need && !need.some((k) => mods[k])) return false;
    // On the shop's own computer there is no monthly subscription and no platform to write to.
    if (LOCAL && (t === "support" || t === "assistant")) return false;
    if (t === "electronics") return isOwner || ["products", "purchasing", "sales", "customers"].some((p) => me.user.permissions.includes(p as Permission));
    // Put away by the owner once the shop moved off paper; brought back from the settings.
    if (t === "paper" && me.tenant.settings?.menu?.hidePaper) return false;
    const f = FEATURE_OF[t];
    if (f && me.tenant.features && me.tenant.features[f] === false) return false;
    const n = NEEDS[t];
    return n === null || isOwner || (n !== "owner" && me.user.permissions.includes(n));
  };
  // Someone who can't see the dashboard starts on the first screen they can open.
  const shown: Tab = can(tab) ? tab : ((Object.keys(TABS) as Tab[]).find(can) ?? "mypay");
  return (
    <div className={`shell ${menu ? "menu-open" : ""}`}>
      <aside className="side">
        <div className="side-brand">
          <div className="logo">{me.tenant.name.trim().slice(0, 1)}</div>
          <div style={{ minWidth: 0 }}>
            <b className="ellipsis" title={me.tenant.name}>{me.tenant.name}</b>
            {open.length > 1 ? (
              <select value={store.id} onChange={(e) => pickStore(e.target.value)} aria-label="الفرع">
                {open.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
              </select>
            ) : <small>{store.name}</small>}
          </div>
        </div>
        <nav>
          {NAV.map((g) => ({ g, keys: (Object.keys(g.items) as Tab[]).filter(can) })).filter((x) => x.keys.length).map(({ g, keys }) => (
            <div key={g.group} className="side-group">
              {g.group && <small>{g.group}</small>}
              {keys.map((k) => (
                <button key={k} className={shown === k ? "active" : ""} onClick={() => setTab(k)}>
                  <span className="side-icon">{TABS[k][0]}</span>{TABS[k][1]}
                </button>
              ))}
            </div>
          ))}
        </nav>
        <div className="side-foot">
          <div className="avatar">{me.user.name.trim().slice(0, 1)}</div>
          <div style={{ minWidth: 0, flex: 1 }}><b className="ellipsis" title={me.user.name}>{me.user.name}</b><small>{me.user.job_title || ROLE_NAMES[me.user.role as keyof typeof ROLE_NAMES]}</small></div>
          <button className="ghost" onClick={logout}>خروج</button>
        </div>
      </aside>
      <div className="side-scrim" onClick={() => setMenu(false)} />
      <main className="main">
        <header className="topbar">
          <button className="ghost burger" onClick={() => setMenu(true)} aria-label="القائمة">☰</button>
          <h1>{TABS[shown][0]} {TABS[shown][1]}</h1>
          <span className="spacer" />
          <button className="ghost" onClick={nextTheme} title="لون الشاشة: اضغط للتبديل">{THEME_LABEL[theme]}</button>
          <button className="ghost" onClick={nextMotion} title={`${MOTION_LABEL[motion]}: اضغط للتبديل`} aria-label={MOTION_LABEL[motion]}>{MOTION_LABEL[motion].split(" ")[0]}</button>
          {can("reports") && <button onClick={() => { setPreferredView("owner"); go("owner"); }}>📱 عرض التلفون</button>}
          {session.deviceToken && !supportMode() && <button className="primary" onClick={() => go("pin")}>🛒 شاشة الكاشير</button>}
        </header>
        {notice && isOwner && shown !== "subscription" && (
          <div className={notice.bad ? "error" : "notice"} onClick={() => setTab("subscription")} style={{ cursor: "pointer" }}>
            {notice.text} <u>التفاصيل</u>
          </div>
        )}
        {backupWarning && isOwner && shown !== "backup" && (
          <div className="error" onClick={() => setTab("backup")} style={{ cursor: "pointer" }}>⚠️ {backupWarning} <u>النسخ الاحتياطي</u></div>
        )}
        {LOCAL && isOwner && <AppUpdate call={call} />}
        <Announcements call={call} />
        <div className="stack page-enter" key={`${store.id}:${shown}`}>
          {shown === "home" && <Home call={call} storeId={store.id} userName={me.user.name} open={setTab} openReport={(f) => { setReportFav(f); setTab("reports"); }} />}
          {shown === "reports" && <Reports key={reportFav?.id ?? "reports"} call={call} storeId={store.id} stores={open} fav={reportFav} shopName={me.tenant.name} />}
          {shown === "products" && <Products call={call} storeId={store.id} mods={mods} onLabels={(d) => { setLabelDraft(d); setTab("labels"); }} />}
          {shown === "purchasing" && <Purchasing call={call} storeId={store.id} onLabels={(d) => { setLabelDraft(d); setTab("labels"); }} />}
          {shown === "paper" && <FromPaper call={call} storeId={store.id} open={setTab} onHide={async () => { await call("/settings/menu", { method: "PATCH", body: { hidePaper: true } }); await loadMe(); setTab("home"); }} />}
          {shown === "counts" && <Counts call={call} storeId={store.id} canApply={isOwner || me.user.role === "manager"} />}
          {shown === "audit" && <AuditLog call={call} />}
          {shown === "quick" && <QuickKeys call={call} stores={open} />}
          {shown === "zakat" && <Zakat call={call} open={setTab} />}
          {shown === "oils" && <Oils call={call} storeId={store.id} shopName={me.tenant.name} />}
          {shown === "cars" && <Cars call={call} />}
          {shown === "technicians" && <Technicians call={call} storeId={store.id} shopName={me.tenant.name} />}
          {shown === "butcher" && <Butcher call={call} storeId={store.id} />}
          {shown === "restaurant" && <Restaurant call={call} storeId={store.id} />}
          {shown === "electronics" && <Electronics call={call} storeId={store.id} shopName={me.tenant.name} repairs={mods.repairs} serials={mods.serials} />}
          {shown === "quotes" && <Quotes call={call} shopName={me.tenant.name} />}
          {shown === "orders" && <Repairs call={call} storeId={store.id} shopName={me.tenant.name} kind="order" />}
          {shown === "installments" && <Installments call={call} shopName={me.tenant.name} />}
          {shown === "deliveries" && <Deliveries call={call} />}
          {shown === "features" && <Features call={call} mods={mods} typeName={TYPES.find((x) => x.id === (me.tenant.business_type ?? "grocery"))?.name ?? "محل"} onChanged={loadMe} />}
          {shown === "kits" && <Kits call={call} storeId={store.id} type={me.tenant.business_type ?? ""} />}
          {shown === "blends" && <><div className="hint">{me.tenant.business_type === "bakery" ? "حط وصفة كل صنف (دقيق، سكر، زبدة…): البيع ينقص المواد الخام من المخزون وتعرف تكلفة كل قطعة وربحها." : me.tenant.business_type === "perfume" ? "العطر المركب أو البوكس: حط مكوناته (زيوت بالمل، قارورة، علبة)، والبيع ينقص المكونات من المخزون وتعرف تكلفته الحقيقية." : "خدمة تستعمل قطع (مثلاً تركيب شاشة أو تغيير زيت): حط القطع اللي تستعملها، وكل ما تنباع الخدمة تنقص القطع من المخزون وتعرف ربحها الحقيقي."}</div><Recipes call={call} storeId={store.id} label={me.tenant.business_type === "bakery" ? "الصنف (خبز، كيك، حلويات)" : me.tenant.business_type === "perfume" ? "الصنف (عطر مركب أو بوكس)" : "الخدمة (تركيب، صيانة) أو الطقم"} /></>}
          {shown === "labels" && <Labels call={call} storeId={store.id} storeName={me.tenant.name} draft={labelDraft} clearDraft={() => setLabelDraft(null)} />}
          {shown === "branches" && <Branches call={call} storeId={store.id} isOwner={isOwner} onStoresChanged={loadMe} />}
          {shown === "offers" && <Offers call={call} storeId={store.id} stores={me.stores} />}
          {shown === "customers" && <Customers call={call} isOwner={me.user.role === "owner"} tiers={mods.tiers} />}
          {shown === "invoices" && <Invoices call={call} storeId={store.id} stores={open} />}
          {shown === "settings" && <><ShopSettings call={call} storeName={store.name} onSaved={loadMe} openAlerts={() => setTab("alerts")} /><PayMethodsCard call={call} /><TillLayoutCard call={call} businessType={me.tenant.business_type} />
              <DisplayAdsCard call={call} /><ShiftCard call={call} />{me.tenant.features?.loyalty !== false && <LoyaltyCard call={call} isOwner={me.user.role === "owner"} />}<SecurityCard call={call} /><PasskeyCard call={call} /></>}
          {shown === "mypay" && !can("settings") && <><SecurityCard call={call} /><PasskeyCard call={call} /></>}
          {shown === "alerts" && <><Alerts call={call} /><AlertSettings call={call} isOwner={isOwner} /></>}
          {shown === "expenses" && <Expenses call={call} storeId={store.id} stores={open} />}
          {shown === "backup" && (isOwner ? (
            <>
              {LOCAL ? <><LocalBackup call={call} /><RestoreCard partsOnly /></> : <><BackupCard /><RestoreCard /></>}
              <ExportCard call={call} storeId={store.id} storeName={store.name} />
              <ResetCard call={call} storeId={store.id} />
              {LOCAL && <LocalWipeCard call={call} />}
            </>
          ) : <div className="notice">النسخة الاحتياطية لصاحب المحل فقط</div>)}
          {shown === "staff" && <Staff call={call} isOwner={isOwner} mine={me.user.permissions} />}
          {shown === "payroll" && <Payroll call={call} storeId={store.id} />}
          {shown === "money" && <Money call={call} />}
          {shown === "loans" && <Loans call={call} shopName={me.tenant.name} />}
          {shown === "mypay" && <MyPay token={session.adminToken} />}
          {shown === "subscription" && (LOCAL ? <LocalLicense call={call} onChange={loadLic} /> : <Subscription call={call} />)}
          {shown === "support" && <Support call={call} isOwner={isOwner} />}
          {shown === "assistant" && <Assistant call={call} shopName={me.tenant.name} openSupport={() => setTab("support")} />}
          {shown === "devices" && LOCAL && <LocalNetwork call={call} isOwner={isOwner} />}
          {shown === "devices" && <Devices call={call} storeId={store.id} storeName={store.name} stores={open} go={go} isOwner={isOwner} />}
        </div>
      </main>
    </div>
  );
}
