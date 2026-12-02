import { useState } from "react";
import { DEMO } from "../api";
import { session } from "../session";
import { DEMO_CHECKER_TOKEN, DEMO_DEVICE_TOKEN, DEMO_KITCHEN_TOKEN, DEMO_PLATFORM } from "./seed";

/** A strip on every screen of the demo with the logins to try, and a way to start over. */
export function DemoBar() {
  const [open, setOpen] = useState(true);
  if (!DEMO) return null;
  async function reset() {
    if (!confirm("نمسحوا كل البيانات ونرجعوا المحل التجريبي من الأول؟")) return;
    const { resetDemo } = await import("./server");
    await resetDemo();
    try {
      localStorage.clear();
      indexedDB.deleteDatabase("pos");
    } catch {
      /* ignore */
    }
    location.reload();
  }
  const checker = session.deviceKind === "price_checker";
  const kitchen = session.deviceKind === "kitchen";
  function switchDevice(to: "pos" | "price_checker" | "kitchen") {
    session.deviceToken = to === "kitchen" ? DEMO_KITCHEN_TOKEN : to === "price_checker" ? DEMO_CHECKER_TOKEN : DEMO_DEVICE_TOKEN;
    session.deviceKind = to;
    session.staffToken = null;
    location.reload();
  }
  let type: "grocery" | "restaurant" | "electronics" | "building" | "oils" = "grocery";
  try {
    const t = localStorage.getItem("pos.demoType");
    if (t === "restaurant" || t === "electronics" || t === "building" || t === "oils") type = t;
  } catch {
    /* storage blocked */
  }
  const restaurant = type === "restaurant";
  async function switchType(next: typeof type) {
    const { setDemoBusiness } = await import("./server");
    await setDemoBusiness(next);
    try {
      localStorage.setItem("pos.demoType", next);
    } catch {
      /* storage blocked */
    }
    if (next !== "restaurant" && kitchen) return switchDevice("pos");
    location.reload();
  }
  const q = new URLSearchParams(location.search);
  if (q.get("screen") === "display") return null;
  const platform = q.get("app") === "platform";
  return (
    <div className="demo-bar">
      <b>نسخة تجريبية</b>
      {open && platform && (
        <span>
          لوحة المنصة (لصاحب الخدمة): <b className="num">{DEMO_PLATFORM.email}</b> / <b className="num">{DEMO_PLATFORM.password}</b>
        </span>
      )}
      {open && !platform && (
        <span>
          الكاشير: <b>أحمد</b> رقمه <b className="num">1234</b> · المالك رقمه <b className="num">9999</b> · الإدارة:{" "}
          <b className="num">owner@demo.ly</b> / <b className="num">demo12345</b> (المحاسبة: <b className="num">mona@demo.ly</b>، مدخل البيانات: <b className="num">khaled@demo.ly</b>، بنفس كلمة السر) · باركودات للتجربة: <b className="num">6191234500042</b> (كرتونة بيبسي)،{" "}
          <b className="num">2000101012504</b> (ميزان: طماطم 1.250 كغ){type === "electronics" && <> · IMEI للتجربة: <b className="num">354678110000010</b> (سامسونج A15)</>}{type === "oils" && <> · اضغط «🚗 السيارة» واكتب <b className="num">5-123456</b>، أو امسح جالون رافينول <b className="num">4014835000044</b>، أو اختار «رافينول» وصب فرط</>}{type === "building" && <> · اختار العميل «شركة البناء الحديث» (مقاول) وشوف الأسعار تتغير، وجرّب «📄 عرض سعر» رقم <b className="num">1</b></>}
        </span>
      )}
      <span className="spacer" />
      <a href={platform ? location.pathname : "?app=platform"}><button type="button">{platform ? "شاشة المحل" : "لوحة المنصة"}</button></a>
      {!platform && type !== "grocery" && <button onClick={() => void switchType("grocery")}>🛒 رجوع للسوبرماركت</button>}
      {!platform && type !== "restaurant" && <button onClick={() => void switchType("restaurant")}>🍽️ جرّب كمطعم</button>}
      {!platform && type !== "electronics" && <button onClick={() => void switchType("electronics")}>📱 جرّب كمحل هواتف</button>}
      {!platform && type !== "building" && <button onClick={() => void switchType("building")}>🧱 جرّب كمواد بناء</button>}
      {!platform && type !== "oils" && <button onClick={() => void switchType("oils")}>🛢 جرّب كمحل زيوت</button>}
      {!platform && restaurant && <button onClick={() => switchDevice(kitchen ? "pos" : "kitchen")}>{kitchen ? "رجوع للكاشير" : "👨‍🍳 شاشة المطبخ"}</button>}
      {!platform && !kitchen && <button onClick={() => switchDevice(checker ? "pos" : "price_checker")}>{checker ? "رجوع للكاشير" : "جرّب قارئ الأسعار"}</button>}
      <button onClick={() => setOpen(!open)}>{open ? "إخفاء" : "عرض"}</button>
      <button onClick={reset}>بيانات جديدة</button>
    </div>
  );
}
