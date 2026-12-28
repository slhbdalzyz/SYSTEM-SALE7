import { startAuthentication, startRegistration, WebAuthnAbortService } from "@simplewebauthn/browser";
import { api, DEMO } from "./api";

/**
 * Sign-in with the fingerprint or face the device already knows (passkeys): Windows Hello,
 * an Android phone's fingerprint, Face ID / Touch ID. The finger is checked by the device; the
 * server only ever sees a signed answer.
 */

const HAS = "pos.passkey.has";
const ASKED = "pos.passkey.asked";
const store = {
  get: (k: string) => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k: string, v: string) => { try { localStorage.setItem(k, v); } catch { /* private mode */ } },
  del: (k: string) => { try { localStorage.removeItem(k); } catch { /* private mode */ } },
};

let ready: Promise<boolean> | null = null;
/** True when this device has a fingerprint reader / Windows Hello / Face ID the page may use. */
export function passkeySupported(): Promise<boolean> {
  ready ??= (async () => {
    if (DEMO || typeof window === "undefined" || !window.isSecureContext || !window.PublicKeyCredential) return false;
    try {
      return await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable();
    } catch {
      return false;
    }
  })();
  return ready;
}

/** A fingerprint was added on this device before (so the login screen puts the button first). */
export const passkeyOnThisDevice = () => store.get(HAS) === "1";
/** Ask once per device, after a password sign-in, whether to turn the fingerprint on. */
export const shouldOfferPasskey = () => store.get(HAS) !== "1" && store.get(ASKED) !== "1";
export const declinePasskeyOffer = () => store.set(ASKED, "1");
export const forgetPasskeyHere = () => store.del(HAS);

/** What the device is called in the list, e.g. «ويندوز · 28/12/2026». */
export function deviceLabel(): string {
  const ua = navigator.userAgent;
  const kind = /iPhone/.test(ua) ? "آيفون" : /iPad/.test(ua) ? "آيباد" : /Android/.test(ua) ? (/Mobile/.test(ua) ? "تلفون أندرويد" : "تابلت أندرويد") : /Windows/.test(ua) ? "كمبيوتر ويندوز" : /Mac/.test(ua) ? "ماك" : "جهاز";
  return `${kind} · ${new Date().toLocaleDateString("en-GB")}`;
}

/** The device's own message when the person cancels or the time runs out, said plainly. */
function plain(e: unknown): Error {
  const name = (e as { name?: string })?.name;
  if (name === "NotAllowedError" || name === "AbortError") return new Error("تلغت البصمة أو خلص الوقت. جرّب مرة ثانية.");
  if (name === "InvalidStateError") return new Error("البصمة مفعّلة على هذا الجهاز من قبل.");
  if (name === "SecurityError") return new Error("البصمة ما تشتغلش من هذا العنوان. استعمل كلمة السر.");
  return e instanceof Error ? e : new Error("صار خطأ في البصمة");
}

/** Adds this device's fingerprint to the signed-in account. */
export async function addPasskey(token: string | null, name = deviceLabel()): Promise<void> {
  const { challengeId, options } = await api<{ challengeId: string; options: Parameters<typeof startRegistration>[0]["optionsJSON"] }>("/auth/passkeys/register/options", { method: "POST", body: {}, token });
  let response;
  try {
    response = await startRegistration({ optionsJSON: options });
  } catch (e) {
    const err = plain(e);
    // Already on this device: that is what was wanted.
    if ((e as { name?: string })?.name === "InvalidStateError") store.set(HAS, "1");
    throw err;
  }
  await api("/auth/passkeys/register/verify", { body: { challengeId, response, name }, token });
  store.set(HAS, "1");
}

/** Signs in with a fingerprint: no email or password typed. Returns the session token. */
export async function signInWithPasskey(): Promise<string> {
  WebAuthnAbortService.cancelCeremony();
  const { challengeId, options } = await api<{ challengeId: string; options: Parameters<typeof startAuthentication>[0]["optionsJSON"] }>("/auth/passkey/options", { method: "POST", body: {} });
  let response;
  try {
    response = await startAuthentication({ optionsJSON: options });
  } catch (e) {
    throw plain(e);
  }
  const r = await api<{ token: string }>("/auth/passkey/login", { body: { challengeId, response } });
  store.set(HAS, "1");
  return r.token;
}
