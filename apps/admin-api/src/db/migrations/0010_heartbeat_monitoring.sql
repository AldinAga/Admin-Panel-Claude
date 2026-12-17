-- Phase 3 monitoring. Raw heartbeats are high volume (one per installation per
-- 5 min), hence a bigserial key and no uuid default.
ALTER TABLE installation ADD COLUMN IF NOT EXISTS protocol_version integer;
ALTER TABLE installation ADD COLUMN IF NOT EXISTS last_backup_at timestamptz;
ALTER TABLE installation ADD COLUMN IF NOT EXISTS last_update_result jsonb;
ALTER TABLE installation ADD COLUMN IF NOT EXISTS silent_since timestamptz;
CREATE INDEX IF NOT EXISTS installation_status_heartbeat_idx ON installation (status, last_heartbeat_at);
CREATE TABLE IF NOT EXISTS heartbeat (
  id bigserial PRIMARY KEY,
  installation_id uuid NOT NULL REFERENCES installation(id),
  received_at timestamptz NOT NULL DEFAULT now(),
  version text NOT NULL,
  protocol_version integer,
  uptime_sec bigint,
  services jsonb,
  last_backup_at timestamptz,
  error_count integer,
  update_result jsonb,
  metrics jsonb NOT NULL DEFAULT '{}',
  metrics_dropped integer NOT NULL DEFAULT 0 CHECK (metrics_dropped >= 0)
);
CREATE INDEX IF NOT EXISTS heartbeat_installation_received_idx ON heartbeat (installation_id, received_at DESC);
CREATE INDEX IF NOT EXISTS heartbeat_received_idx ON heartbeat (received_at);
-- Kept 2 years (Ruling 7); one row per installation and UTC day.
CREATE TABLE IF NOT EXISTS heartbeat_daily (
  installation_id uuid NOT NULL REFERENCES installation(id),
  day date NOT NULL,
  beats integer NOT NULL CHECK (beats >= 0),
  error_count integer NOT NULL DEFAULT 0,
  last_version text NOT NULL,
  last_backup_at timestamptz,
  PRIMARY KEY (installation_id, day)
);
-- In-app alert channel (Ruling 5). notify_error records the honest Noop failure.
CREATE TABLE IF NOT EXISTS silent_event (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  installation_id uuid NOT NULL REFERENCES installation(id),
  kind text NOT NULL CHECK (kind IN ('silent', 'recovered')),
  last_heartbeat_at timestamptz,
  notify_error text
);
CREATE INDEX IF NOT EXISTS silent_event_created_idx ON silent_event (created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS silent_event_installation_idx ON silent_event (installation_id, created_at DESC);
