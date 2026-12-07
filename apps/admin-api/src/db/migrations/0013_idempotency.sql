-- Optional idempotency keys: heartbeat seq per installation, crash report id per (installation, report_id).
ALTER TABLE installation ADD COLUMN IF NOT EXISTS last_heartbeat_seq bigint;
ALTER TABLE crash_report ADD COLUMN IF NOT EXISTS report_id uuid;
CREATE UNIQUE INDEX IF NOT EXISTS crash_report_installation_report_id_idx ON crash_report (installation_id, report_id);
