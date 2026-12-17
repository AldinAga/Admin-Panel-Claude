-- Generic crash intake (Ruling 1), 90-day retention by the worker.
CREATE TABLE IF NOT EXISTS crash_report (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  installation_id uuid NOT NULL REFERENCES installation(id),
  product text NOT NULL,
  version text NOT NULL,
  occurred_at timestamptz NOT NULL,
  message text NOT NULL,
  stack text,
  context jsonb NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS crash_report_created_idx ON crash_report (created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS crash_report_installation_idx ON crash_report (installation_id, created_at DESC);
