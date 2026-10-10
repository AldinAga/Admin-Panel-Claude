-- 0001_init: the whole admin-panel schema (operators and RBAC, audit trail,
-- clients, the product catalogue, subscriptions, installations, licenses, key
-- management, service tokens and the outbox/change feeds).
--
-- Why it exists: every later task builds on these tables, so the invariants
-- that must never depend on application code live here - the append-only audit
-- trail (trigger), one live subscription per client and product (partial unique
-- index), single-use codes and tokens (unique hashes), and the role/permission
-- seed that the authorization layer reads.
--
-- Hand-written on purpose (no drizzle-kit); src/db/schema.ts must mirror it and
-- schema.spec.ts fails on drift. Every statement is guarded so a re-run is safe.

CREATE EXTENSION IF NOT EXISTS citext;
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ---------------------------------------------------------------- operators

CREATE TABLE IF NOT EXISTS operator (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at    timestamptz NOT NULL DEFAULT now(),
  email         citext NOT NULL UNIQUE,
  display_name  text NOT NULL,
  password_hash text NOT NULL,
  -- NULL until the operator enrols a second factor.
  totp_secret   text,
  status        text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled'))
);

CREATE TABLE IF NOT EXISTS role (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  key        text NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS permission (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  key        text NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS role_permission (
  role_id       uuid NOT NULL REFERENCES role (id),
  permission_id uuid NOT NULL REFERENCES permission (id),
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (role_id, permission_id)
);

CREATE TABLE IF NOT EXISTS operator_role (
  operator_id uuid NOT NULL REFERENCES operator (id),
  role_id     uuid NOT NULL REFERENCES role (id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (operator_id, role_id)
);
CREATE INDEX IF NOT EXISTS operator_role_role_idx ON operator_role (role_id);

CREATE TABLE IF NOT EXISTS operator_session (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at  timestamptz NOT NULL DEFAULT now(),
  operator_id uuid NOT NULL REFERENCES operator (id),
  -- Only the hash of the session token is stored, so a DB leak cannot be replayed.
  token_hash  bytea NOT NULL UNIQUE,
  expires_at  timestamptz NOT NULL,
  revoked_at  timestamptz
);
CREATE INDEX IF NOT EXISTS operator_session_operator_idx ON operator_session (operator_id);

-- -------------------------------------------------------------------- audit

CREATE TABLE IF NOT EXISTS audit_event (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at  timestamptz NOT NULL DEFAULT now(),
  actor_type  text NOT NULL CHECK (actor_type IN ('operator', 'system', 'service')),
  -- NULL for the system actor; no foreign key so history survives any cleanup.
  actor_id    uuid,
  action      text NOT NULL,
  entity_type text NOT NULL,
  -- text, not uuid: some audited entities (signing keys) are keyed by a string.
  entity_id   text,
  before      jsonb,
  after       jsonb,
  ip          text,
  -- Only the system actor may be anonymous; an operator/service event must say who.
  CONSTRAINT audit_event_actor_check CHECK (actor_type = 'system' OR actor_id IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS audit_event_entity_idx ON audit_event (entity_type, entity_id);
CREATE INDEX IF NOT EXISTS audit_event_created_idx ON audit_event (created_at);

-- Shared guard for tables that only ever grow. A row trigger (not a REVOKE)
-- because the application connects as the table owner and could undo a REVOKE.
CREATE OR REPLACE FUNCTION forbid_mutation() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS audit_event_append_only ON audit_event;
CREATE TRIGGER audit_event_append_only
  BEFORE UPDATE OR DELETE ON audit_event
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

-- ------------------------------------------------------------------ clients

CREATE TABLE IF NOT EXISTS client (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at          timestamptz NOT NULL DEFAULT now(),
  name                text NOT NULL,
  legal_name          text,
  pib                 text,
  registration_number text,
  address             text,
  contact_email       text,
  sef_id              text,
  status              text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  notes               text
);

-- ---------------------------------------------------------------- catalogue

CREATE TABLE IF NOT EXISTS product (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at          timestamptz NOT NULL DEFAULT now(),
  key                 text NOT NULL UNIQUE CHECK (key ~ '^[a-z][a-z0-9_]{1,31}$'),
  name                text NOT NULL,
  status              text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  default_expiry_mode text NOT NULL DEFAULT 'hard_lock' CHECK (default_expiry_mode IN ('hard_lock', 'safe_mode')),
  delivery_kinds      text[] NOT NULL DEFAULT ARRAY['on_prem', 'hosted']::text[]
                      CONSTRAINT product_delivery_kinds_check
                      CHECK (cardinality(delivery_kinds) > 0 AND delivery_kinds <@ ARRAY['on_prem', 'hosted']::text[]),
  lease_days          integer NOT NULL DEFAULT 30 CHECK (lease_days > 0),
  grace_days          integer NOT NULL DEFAULT 7 CHECK (grace_days >= 0)
);

CREATE TABLE IF NOT EXISTS product_manifest (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  product_id uuid NOT NULL REFERENCES product (id),
  version    text NOT NULL,
  content    jsonb NOT NULL,
  UNIQUE (product_id, version)
);

CREATE TABLE IF NOT EXISTS product_module (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at          timestamptz NOT NULL DEFAULT now(),
  product_id          uuid NOT NULL REFERENCES product (id),
  key                 text NOT NULL,
  name                text NOT NULL,
  depends_on          text[] NOT NULL DEFAULT '{}',
  core                boolean NOT NULL DEFAULT false,
  remote_toggle       boolean NOT NULL DEFAULT false,
  required_by_profile text[] NOT NULL DEFAULT '{}',
  deprecated          boolean NOT NULL DEFAULT false,
  UNIQUE (product_id, key)
);

CREATE TABLE IF NOT EXISTS product_limit_type (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  product_id uuid NOT NULL REFERENCES product (id),
  key        text NOT NULL,
  name       text NOT NULL,
  unit       text NOT NULL,
  UNIQUE (product_id, key)
);

CREATE TABLE IF NOT EXISTS plan (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at  timestamptz NOT NULL DEFAULT now(),
  product_id  uuid NOT NULL REFERENCES product (id),
  name        text NOT NULL,
  modules     text[] NOT NULL DEFAULT '{}',
  limits      jsonb NOT NULL DEFAULT '{}',
  -- Integer minor units, never floats.
  price_minor bigint NOT NULL CHECK (price_minor >= 0),
  currency    text NOT NULL CHECK (currency IN ('RSD', 'EUR')),
  period      text NOT NULL CHECK (period IN ('month', 'year')),
  trial_days  integer NOT NULL DEFAULT 0 CHECK (trial_days >= 0),
  active      boolean NOT NULL DEFAULT true,
  -- Target of the composite FK from subscription, so a subscription can never
  -- point at a plan that belongs to another product.
  UNIQUE (id, product_id)
);
CREATE INDEX IF NOT EXISTS plan_product_idx ON plan (product_id);

-- ------------------------------------------------------------ subscriptions

CREATE TABLE IF NOT EXISTS subscription (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at           timestamptz NOT NULL DEFAULT now(),
  client_id            uuid NOT NULL REFERENCES client (id),
  product_id           uuid NOT NULL REFERENCES product (id),
  plan_id              uuid NOT NULL,
  extra_modules        text[] NOT NULL DEFAULT '{}',
  removed_modules      text[] NOT NULL DEFAULT '{}',
  limit_overrides      jsonb NOT NULL DEFAULT '{}',
  status               text NOT NULL CHECK (status IN ('trial', 'active', 'past_due', 'suspended', 'cancelled')),
  current_period_start timestamptz NOT NULL,
  current_period_end   timestamptz NOT NULL,
  -- Scheduled cancellation (spec 5); NULL = none.
  cancel_at            timestamptz,
  CONSTRAINT subscription_period_check CHECK (current_period_end > current_period_start),
  CONSTRAINT subscription_plan_product_fk FOREIGN KEY (plan_id, product_id) REFERENCES plan (id, product_id),
  -- Target of the composite FK from subscription_change.
  UNIQUE (id, client_id, product_id)
);
CREATE INDEX IF NOT EXISTS subscription_product_idx ON subscription (product_id);
CREATE INDEX IF NOT EXISTS subscription_plan_idx ON subscription (plan_id);
-- One live subscription per client and product, enforced by the database so two
-- concurrent creates cannot both win; a cancelled one frees the slot.
CREATE UNIQUE INDEX IF NOT EXISTS subscription_one_live_per_client_product
  ON subscription (client_id, product_id) WHERE status <> 'cancelled';

CREATE TABLE IF NOT EXISTS installation (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at        timestamptz NOT NULL DEFAULT now(),
  subscription_id   uuid NOT NULL REFERENCES subscription (id),
  kind              text NOT NULL CHECK (kind IN ('on_prem', 'hosted')),
  name              text NOT NULL,
  -- NULL while pending: the installation supplies its key at activation.
  public_key        text,
  status            text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'active', 'revoked')),
  version           text,
  last_heartbeat_at timestamptz,
  release_channel   text NOT NULL DEFAULT 'stable' CHECK (release_channel IN ('stable', 'beta'))
);
CREATE INDEX IF NOT EXISTS installation_subscription_idx ON installation (subscription_id);

CREATE TABLE IF NOT EXISTS activation_code (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at      timestamptz NOT NULL DEFAULT now(),
  installation_id uuid NOT NULL REFERENCES installation (id),
  -- Hash only; the plaintext code is shown once to the operator.
  code_hash       bytea NOT NULL UNIQUE,
  expires_at      timestamptz NOT NULL,
  -- Claimed by a conditional UPDATE ... WHERE used_at IS NULL, never check-then-write.
  used_at         timestamptz
);
CREATE INDEX IF NOT EXISTS activation_code_installation_idx ON activation_code (installation_id);

CREATE TABLE IF NOT EXISTS signing_key (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at   timestamptz NOT NULL DEFAULT now(),
  key_id       text NOT NULL UNIQUE,
  public_key   text NOT NULL,
  active_from  timestamptz NOT NULL,
  active_until timestamptz,
  status       text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'retiring', 'retired'))
);

CREATE TABLE IF NOT EXISTS license (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at      timestamptz NOT NULL DEFAULT now(),
  installation_id uuid NOT NULL REFERENCES installation (id),
  revision        integer NOT NULL,
  payload         jsonb NOT NULL,
  envelope        jsonb NOT NULL,
  key_id          text NOT NULL REFERENCES signing_key (key_id),
  issued_at       timestamptz NOT NULL,
  valid_until     timestamptz NOT NULL,
  CONSTRAINT license_revision_check CHECK (revision >= 1),
  UNIQUE (installation_id, revision)
);

-- Issued licenses are history (spec 5): a new revision is a new row.
DROP TRIGGER IF EXISTS license_append_only ON license;
CREATE TRIGGER license_append_only
  BEFORE UPDATE OR DELETE ON license
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

-- ----------------------------------------------------------------- key mgmt

-- Every signed key set ever published; only ever appended to.
CREATE TABLE IF NOT EXISTS key_set (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  issued_at  timestamptz NOT NULL UNIQUE,
  envelope   jsonb NOT NULL
);

DROP TRIGGER IF EXISTS key_set_append_only ON key_set;
CREATE TRIGGER key_set_append_only
  BEFORE UPDATE OR DELETE ON key_set
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

CREATE TABLE IF NOT EXISTS service_token (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  product_id uuid NOT NULL REFERENCES product (id),
  role       text NOT NULL CHECK (role IN ('product_publisher', 'hosted_service')),
  name       text NOT NULL,
  token_hash bytea NOT NULL UNIQUE,
  revoked_at timestamptz
);
CREATE INDEX IF NOT EXISTS service_token_product_idx ON service_token (product_id);

-- ------------------------------------------------------- replay and feeds

-- A seen (installation, nonce) pair rejects a replayed signed request.
CREATE TABLE IF NOT EXISTS request_nonce (
  installation_id uuid NOT NULL REFERENCES installation (id),
  nonce           text NOT NULL,
  seen_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (installation_id, nonce)
);
CREATE INDEX IF NOT EXISTS request_nonce_seen_idx ON request_nonce (seen_at);

CREATE TABLE IF NOT EXISTS outbox_event (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at   timestamptz NOT NULL DEFAULT now(),
  seq          bigserial NOT NULL UNIQUE,
  kind         text NOT NULL CHECK (kind IN ('subscription.changed', 'installation.revoked')),
  payload      jsonb NOT NULL,
  processed_at timestamptz,
  attempts     integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error   text
);
CREATE INDEX IF NOT EXISTS outbox_event_pending_idx ON outbox_event (seq) WHERE processed_at IS NULL;

-- Ordered change feed that hosted services poll by seq.
CREATE TABLE IF NOT EXISTS subscription_change (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at      timestamptz NOT NULL DEFAULT now(),
  seq             bigserial NOT NULL UNIQUE,
  product_id      uuid NOT NULL REFERENCES product (id),
  client_id       uuid NOT NULL REFERENCES client (id),
  subscription_id uuid NOT NULL,
  kind            text NOT NULL CHECK (kind IN ('created', 'updated', 'cancelled')),
  -- The change must name the subscription's real client and product.
  FOREIGN KEY (subscription_id, client_id, product_id) REFERENCES subscription (id, client_id, product_id)
);
CREATE INDEX IF NOT EXISTS subscription_change_subscription_idx ON subscription_change (subscription_id);
CREATE INDEX IF NOT EXISTS subscription_change_product_idx ON subscription_change (product_id, seq);

-- --------------------------------------------------------------------- seed
-- Roles, permissions and the role -> permission matrix (permissions table of
-- the plan, Ruling R2). Idempotent so a repaired database can be re-seeded.

INSERT INTO role (key) VALUES ('owner'), ('sales'), ('support'), ('finance'), ('readonly')
  ON CONFLICT (key) DO NOTHING;

INSERT INTO permission (key) VALUES
  ('client.read'), ('subscription.read'), ('installation.read'), ('product.read'), ('plan.read'), ('audit.read'),
  ('client.write'), ('subscription.write'), ('installation.create'),
  ('installation.revoke'),
  ('product.write'), ('plan.write'), ('service_token.manage'), ('key.rotate'), ('operator.manage')
  ON CONFLICT (key) DO NOTHING;

INSERT INTO role_permission (role_id, permission_id)
SELECT r.id, p.id
FROM (VALUES
  -- read permissions: every role
  ('owner', 'client.read'), ('owner', 'subscription.read'), ('owner', 'installation.read'),
  ('owner', 'product.read'), ('owner', 'plan.read'), ('owner', 'audit.read'),
  ('sales', 'client.read'), ('sales', 'subscription.read'), ('sales', 'installation.read'),
  ('sales', 'product.read'), ('sales', 'plan.read'), ('sales', 'audit.read'),
  ('support', 'client.read'), ('support', 'subscription.read'), ('support', 'installation.read'),
  ('support', 'product.read'), ('support', 'plan.read'), ('support', 'audit.read'),
  ('finance', 'client.read'), ('finance', 'subscription.read'), ('finance', 'installation.read'),
  ('finance', 'product.read'), ('finance', 'plan.read'), ('finance', 'audit.read'),
  ('readonly', 'client.read'), ('readonly', 'subscription.read'), ('readonly', 'installation.read'),
  ('readonly', 'product.read'), ('readonly', 'plan.read'), ('readonly', 'audit.read'),
  -- owner + sales
  ('owner', 'client.write'), ('owner', 'subscription.write'), ('owner', 'installation.create'),
  ('sales', 'client.write'), ('sales', 'subscription.write'), ('sales', 'installation.create'),
  -- owner + support
  ('owner', 'installation.revoke'), ('support', 'installation.revoke'),
  -- owner only
  ('owner', 'product.write'), ('owner', 'plan.write'), ('owner', 'service_token.manage'),
  ('owner', 'key.rotate'), ('owner', 'operator.manage')
) AS m (role_key, permission_key)
JOIN role r ON r.key = m.role_key
JOIN permission p ON p.key = m.permission_key
ON CONFLICT DO NOTHING;
