-- 0003_audit_seq: give audit_event a monotonic insert sequence.
-- GET /admin/v1/audit used to order by (created_at, id). created_at is
-- now() and therefore identical for every event written in one transaction,
-- and id is a random uuid, so two events from one transaction came back in an
-- arbitrary order. seq is assigned at insert time and only ever grows, so
-- "newest first" is exactly reverse insert order. GENERATED ALWAYS keeps
-- callers from supplying a value. Adding the column rewrites the table
-- without firing the append-only row trigger; pre-existing rows get numbers
-- in physical order, which is the best ordering information they have.
ALTER TABLE audit_event ADD COLUMN IF NOT EXISTS seq bigint GENERATED ALWAYS AS IDENTITY;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'audit_event_seq_key') THEN
    ALTER TABLE audit_event ADD CONSTRAINT audit_event_seq_key UNIQUE (seq);
  END IF;
END
$$;
