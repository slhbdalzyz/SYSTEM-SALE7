-- Sign-in with the device's own fingerprint or face (passkeys, WebAuthn): Windows Hello,
-- an Android fingerprint, Face ID / Touch ID. Only the public key is kept here; the private
-- key never leaves the device, and the fingerprint itself never leaves its sensor.
CREATE TABLE passkeys (
  id text PRIMARY KEY, -- the credential id, base64url
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  public_key text NOT NULL, -- base64url COSE key
  counter bigint NOT NULL DEFAULT 0,
  transports text[],
  rp_id text NOT NULL, -- the site it was made on: a passkey only works there
  name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz
);
CREATE INDEX passkeys_user ON passkeys (user_id);

-- One-time challenges, a few minutes each.
CREATE TABLE passkey_challenges (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  challenge text NOT NULL,
  user_id uuid REFERENCES users(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('register', 'login')),
  rp_id text NOT NULL,
  expires_at timestamptz NOT NULL DEFAULT now() + interval '5 minutes'
);
