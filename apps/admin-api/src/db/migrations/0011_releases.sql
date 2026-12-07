-- Phase 3 releases: what CI published and what the operator wants installed.
CREATE TABLE IF NOT EXISTS release (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  product_id uuid NOT NULL REFERENCES product(id),
  version text NOT NULL,
  channel text NOT NULL CHECK (channel IN ('stable', 'beta')),
  artifacts jsonb NOT NULL,
  protocol_min integer NOT NULL CHECK (protocol_min >= 1),
  protocol_max integer NOT NULL,
  manifest jsonb,
  notes text NOT NULL DEFAULT '',
  published_by uuid REFERENCES service_token(id),
  CHECK (protocol_min <= protocol_max),
  UNIQUE (product_id, version)
);
CREATE INDEX IF NOT EXISTS release_product_created_idx ON release (product_id, created_at DESC, id DESC);
-- One target per installation, or per (product, channel) (Ruling 6). Window is
-- local HH:MM in window_tz (Ruling 2); both null means any time.
CREATE TABLE IF NOT EXISTS release_target (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  product_id uuid NOT NULL REFERENCES product(id),
  installation_id uuid REFERENCES installation(id),
  channel text CHECK (channel IN ('stable', 'beta')),
  release_id uuid NOT NULL REFERENCES release(id),
  window_start text CHECK (window_start ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  window_end text CHECK (window_end ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  window_tz text NOT NULL DEFAULT 'Europe/Belgrade',
  created_by uuid NOT NULL REFERENCES operator(id),
  CHECK ((installation_id IS NULL) <> (channel IS NULL)),
  CHECK ((window_start IS NULL) = (window_end IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS release_target_installation_uq ON release_target (installation_id) WHERE installation_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS release_target_channel_uq ON release_target (product_id, channel) WHERE channel IS NOT NULL;
-- release.target guards setting and clearing targets and the channel switch.
INSERT INTO permission (key) VALUES ('release.target') ON CONFLICT (key) DO NOTHING;
INSERT INTO role_permission (role_id, permission_id)
  SELECT r.id, p.id FROM role r, permission p
  WHERE r.key IN ('owner', 'support') AND p.key = 'release.target'
  ON CONFLICT DO NOTHING;
