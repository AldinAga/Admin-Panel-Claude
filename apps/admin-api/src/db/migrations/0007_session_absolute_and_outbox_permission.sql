-- 0007_session_absolute_and_outbox_permission
-- 1) Sessions could only be extended by logging in again, and a renewal
--    endpoint with no ceiling would let one stolen token live forever. The
--    absolute lifetime (24 h from login) is stored on the session and copied
--    to every renewed session; the idle expiry (12 h) keeps moving but is
--    capped by it. Existing rows are backfilled with their current expiry so
--    they cannot outlive what they were already promised.
ALTER TABLE operator_session ADD COLUMN IF NOT EXISTS absolute_expires_at timestamptz;
--> statement-breakpoint
UPDATE operator_session SET absolute_expires_at = expires_at WHERE absolute_expires_at IS NULL;
--> statement-breakpoint
ALTER TABLE operator_session ALTER COLUMN absolute_expires_at SET NOT NULL;
--> statement-breakpoint
-- 2) outbox.manage guards the outbox operator endpoints (retry/discard of
--    stuck events). Replaying or dropping events changes what customers
--    receive, so only the owner role holds it.
INSERT INTO permission (key) VALUES ('outbox.manage') ON CONFLICT (key) DO NOTHING;
--> statement-breakpoint
INSERT INTO role_permission (role_id, permission_id)
SELECT r.id, p.id FROM role r, permission p
WHERE r.key = 'owner' AND p.key = 'outbox.manage'
ON CONFLICT DO NOTHING;
