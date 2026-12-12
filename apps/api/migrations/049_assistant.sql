-- Connecting Claude, ChatGPT and other AI assistants to a shop (MCP, with an OAuth sign-in by the owner).

-- Apps that asked to connect (dynamic client registration): Claude, ChatGPT…
CREATE TABLE assistant_clients (
  id text PRIMARY KEY,
  -- Only for an app that keeps a secret; kept as a hash, never the secret itself.
  secret_hash text,
  name text NOT NULL,
  redirect_uris text[] NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz
);

-- The owner's yes to one app, and what it may do. Taking it back ends every key it holds at once.
CREATE TABLE assistant_grants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_id text NOT NULL REFERENCES assistant_clients(id) ON DELETE CASCADE,
  can_write boolean NOT NULL DEFAULT false,
  can_delete boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  revoked_at timestamptz
);
CREATE INDEX assistant_grants_tenant ON assistant_grants (tenant_id, created_at DESC);

-- The one-time sign-in code, and the keys the app uses after it. Only their hashes are kept.
CREATE TABLE assistant_tokens (
  hash text PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('code', 'access', 'refresh')),
  grant_id uuid NOT NULL REFERENCES assistant_grants(id) ON DELETE CASCADE,
  -- The code only: where it goes back to, and the proof (PKCE) the app must show to swap it.
  redirect_uri text,
  challenge text,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX assistant_tokens_grant ON assistant_tokens (grant_id);
CREATE INDEX assistant_tokens_expiry ON assistant_tokens (expires_at);

-- A change the assistant prepared, waiting for the owner's yes in the chat before it is made.
CREATE TABLE assistant_changes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  grant_id uuid NOT NULL REFERENCES assistant_grants(id) ON DELETE CASCADE,
  tool text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('write', 'delete')),
  ops jsonb NOT NULL,
  summary text NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'done', 'failed')),
  result jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  done_at timestamptz
);
CREATE INDEX assistant_changes_tenant ON assistant_changes (tenant_id, created_at DESC);

-- Every request an assistant made: the owner's activity list, the daily cap and the free tries.
CREATE TABLE assistant_calls (
  id bigserial PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  grant_id uuid REFERENCES assistant_grants(id) ON DELETE SET NULL,
  tool text NOT NULL,
  ok boolean NOT NULL,
  trial boolean NOT NULL DEFAULT false,
  ms int,
  note text,
  at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX assistant_calls_tenant ON assistant_calls (tenant_id, at DESC);

-- The paid add-on: a shop whose plan doesn't include the assistant has it until this time.
ALTER TABLE tenants ADD COLUMN assistant_until timestamptz;

-- The add-on is paid like the subscription, on the same invoices, marked by what was paid for.
ALTER TABLE subscription_payments ADD COLUMN item text NOT NULL DEFAULT 'plan' CHECK (item IN ('plan', 'assistant'));

-- The top plan includes it; the others try it free and can add it for a monthly price.
UPDATE plans SET features = features || '{"assistant": false}'::jsonb WHERE code IN ('basic', 'pro') AND NOT (features ? 'assistant');
UPDATE plans SET features = features || '{"assistant": true}'::jsonb WHERE code = 'chain' AND NOT (features ? 'assistant');
