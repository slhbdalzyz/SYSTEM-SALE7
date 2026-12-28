import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticatorTransport,
} from "@simplewebauthn/server";
import { audit } from "../db";
import { HttpError, authenticate } from "../auth";

/**
 * Sign-in with the fingerprint (or face) the device already knows: Windows Hello on a laptop,
 * the fingerprint on an Android phone, Face ID / Touch ID on an iPhone or a Mac.
 * The device keeps the private key and checks the finger itself; we keep the public key only.
 */

const b64 = (u: Uint8Array) => Buffer.from(u).toString("base64url");
const unb64 = (s: string) => new Uint8Array(Buffer.from(s, "base64url"));

/**
 * The site the page is on decides where a passkey works. A passkey is bound by the browser to
 * that site, so a look-alike site can never use one made here. Only https pages, or the shop
 * computer's own app (localhost), may use them; a browser on the shop network (http://192.168…)
 * cannot, the browser itself refuses.
 */
export function relyingParty(req: FastifyRequest): { origin: string; rpID: string } {
  const origin = req.headers.origin;
  if (!origin) throw new HttpError(400, "البصمة تشتغل من المتصفح أو التطبيق بس");
  let u: URL;
  try {
    u = new URL(origin);
  } catch {
    throw new HttpError(400, "عنوان الصفحة غير صالح");
  }
  const local = u.hostname === "localhost" || u.hostname.endsWith(".localhost");
  if (u.protocol !== "https:" && !(u.protocol === "http:" && local)) throw new HttpError(400, "البصمة تحتاج صفحة آمنة (https). من متصفح على شبكة المحل استعمل كلمة السر.");
  const allowed = process.env.WEBAUTHN_ORIGINS?.split(",").map((s) => s.trim()).filter(Boolean);
  if (allowed?.length && !allowed.includes(u.origin) && !local) throw new HttpError(400, "البصمة غير متاحة من هذا العنوان");
  return { origin: u.origin, rpID: u.hostname };
}

const nameSchema = z.string().trim().min(1).max(60);

export async function passkeyRoutes(app: FastifyInstance) {
  const limit = { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } };
  const signed = { preHandler: authenticate, ...limit };

  async function takeChallenge(id: string, kind: "register" | "login", rpID: string) {
    const r = await app.db.query(`DELETE FROM passkey_challenges WHERE id = $1 AND kind = $2 AND rp_id = $3 RETURNING challenge, user_id, expires_at > now() AS fresh`, [id, kind, rpID]);
    await app.db.query(`DELETE FROM passkey_challenges WHERE expires_at < now()`);
    const c = r.rows[0];
    if (!c?.fresh) throw new HttpError(400, "انتهت المهلة، جرّب مرة ثانية");
    return c as { challenge: string; user_id: string | null };
  }

  /** The fingerprints this account can sign in with. */
  app.get("/auth/passkeys", { preHandler: authenticate }, async (req) => {
    const r = await app.db.query(`SELECT id, name, rp_id, created_at, last_used_at FROM passkeys WHERE user_id = $1 AND tenant_id = $2 ORDER BY created_at`, [req.user.sub, req.user.tid]);
    return { passkeys: r.rows.map((p) => ({ id: p.id, name: p.name, site: p.rp_id, createdAt: p.created_at, lastUsedAt: p.last_used_at })) };
  });

  /** Step 1 of adding this device's fingerprint to the signed-in account. */
  app.post("/auth/passkeys/register/options", signed, async (req) => {
    const { rpID } = relyingParty(req);
    if (req.user.did || req.user.imp) throw new HttpError(403, "البصمة تتفعّل من دخول الإدارة بالبريد");
    const u = (await app.db.query(`SELECT id, name, email FROM users WHERE id = $1 AND tenant_id = $2 AND active`, [req.user.sub, req.user.tid])).rows[0];
    if (!u?.email) throw new HttpError(400, "البصمة للحسابات اللي تدخل بالبريد بس");
    const have = await app.db.query(`SELECT id, transports FROM passkeys WHERE user_id = $1 AND rp_id = $2`, [u.id, rpID]);
    if (have.rowCount! >= 10) throw new HttpError(400, "وصلت 10 بصمات، شيل وحدة قديمة أولاً");
    const options = await generateRegistrationOptions({
      rpName: "Sale7",
      rpID,
      userName: u.email,
      userDisplayName: u.name,
      userID: new TextEncoder().encode(u.id),
      attestationType: "none",
      // Already added on this device: the device says so instead of adding it twice.
      excludeCredentials: have.rows.map((p) => ({ id: p.id, transports: p.transports ?? undefined })),
      authenticatorSelection: { residentKey: "required", userVerification: "required", authenticatorAttachment: "platform" },
    });
    const c = await app.db.query(`INSERT INTO passkey_challenges (challenge, user_id, kind, rp_id) VALUES ($1,$2,'register',$3) RETURNING id`, [options.challenge, u.id, rpID]);
    return { challengeId: c.rows[0].id, options };
  });

  /** Step 2: the device made a key after checking the finger; keep its public half. */
  app.post("/auth/passkeys/register/verify", signed, async (req) => {
    const { origin, rpID } = relyingParty(req);
    const b = z.object({ challengeId: z.string().uuid(), response: z.any(), name: nameSchema }).parse(req.body);
    const c = await takeChallenge(b.challengeId, "register", rpID);
    if (c.user_id !== req.user.sub) throw new HttpError(400, "انتهت المهلة، جرّب مرة ثانية");
    let v;
    try {
      v = await verifyRegistrationResponse({ response: b.response, expectedChallenge: c.challenge, expectedOrigin: origin, expectedRPID: rpID, requireUserVerification: true });
    } catch {
      throw new HttpError(400, "ما قدرناش نتأكد من البصمة، جرّب مرة ثانية");
    }
    if (!v.verified) throw new HttpError(400, "ما قدرناش نتأكد من البصمة، جرّب مرة ثانية");
    const cred = v.registrationInfo.credential;
    await app.db.query(
      `INSERT INTO passkeys (id, tenant_id, user_id, public_key, counter, transports, rp_id, name) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (id) DO NOTHING`,
      [cred.id, req.user.tid, req.user.sub, b64(cred.publicKey), cred.counter, cred.transports ?? null, rpID, b.name],
    );
    await audit(app.db, { tenantId: req.user.tid, userId: req.user.sub, action: "user.passkey_added", data: { name: b.name } });
    return { ok: true };
  });

  app.patch("/auth/passkeys/:id", signed, async (req) => {
    const { id } = z.object({ id: z.string().max(400) }).parse(req.params);
    const { name } = z.object({ name: nameSchema }).parse(req.body);
    const r = await app.db.query(`UPDATE passkeys SET name = $3 WHERE id = $1 AND user_id = $2`, [id, req.user.sub, name]);
    if (!r.rowCount) throw new HttpError(404, "مش موجودة");
    return { ok: true };
  });

  app.delete("/auth/passkeys/:id", signed, async (req) => {
    const { id } = z.object({ id: z.string().max(400) }).parse(req.params);
    const r = await app.db.query(`DELETE FROM passkeys WHERE id = $1 AND user_id = $2 RETURNING name`, [id, req.user.sub]);
    if (!r.rowCount) throw new HttpError(404, "مش موجودة");
    await audit(app.db, { tenantId: req.user.tid, userId: req.user.sub, action: "user.passkey_removed", data: { name: r.rows[0].name } });
    return { ok: true };
  });

  /** Sign-in step 1: no email needed, the device offers the accounts it holds a fingerprint for. */
  app.post("/auth/passkey/options", limit, async (req) => {
    const { rpID } = relyingParty(req);
    const options = await generateAuthenticationOptions({ rpID, userVerification: "required" });
    const c = await app.db.query(`INSERT INTO passkey_challenges (challenge, kind, rp_id) VALUES ($1,'login',$2) RETURNING id`, [options.challenge, rpID]);
    return { challengeId: c.rows[0].id, options };
  });

  /** Sign-in step 2. The finger was checked by the device, so this stands in for the password and the 2-step code. */
  app.post("/auth/passkey/login", limit, async (req) => {
    const { origin, rpID } = relyingParty(req);
    const b = z.object({ challengeId: z.string().uuid(), response: z.object({ id: z.string().max(400) }).passthrough() }).parse(req.body);
    const c = await takeChallenge(b.challengeId, "login", rpID);
    const p = (await app.db.query(
      `SELECT p.id, p.public_key, p.counter, p.transports, u.id AS user_id, u.tenant_id, u.role
       FROM passkeys p JOIN users u ON u.id = p.user_id AND u.active WHERE p.id = $1 AND p.rp_id = $2`,
      [b.response.id, rpID],
    )).rows[0];
    if (!p) throw new HttpError(401, "البصمة هذي مش مربوطة بحساب. ادخل بكلمة السر وفعّلها من جديد.");
    let v;
    try {
      v = await verifyAuthenticationResponse({
        response: b.response as never,
        expectedChallenge: c.challenge,
        expectedOrigin: origin,
        expectedRPID: rpID,
        requireUserVerification: true,
        credential: { id: p.id, publicKey: unb64(p.public_key), counter: Number(p.counter), transports: (p.transports ?? undefined) as AuthenticatorTransport[] | undefined },
      });
    } catch {
      throw new HttpError(401, "ما قدرناش نتأكد من البصمة");
    }
    if (!v.verified) throw new HttpError(401, "ما قدرناش نتأكد من البصمة");
    await app.db.query(`UPDATE passkeys SET counter = $2, last_used_at = now() WHERE id = $1`, [p.id, v.authenticationInfo.newCounter]);
    await audit(app.db, { tenantId: p.tenant_id, userId: p.user_id, action: "user.passkey_login" });
    return { token: app.jwt.sign({ sub: p.user_id, tid: p.tenant_id, role: p.role }, { expiresIn: "12h" }) };
  });
}
