-- 0006_outbox_backoff: let the outbox worker back off between attempts.
-- Without a timestamp of the last attempt a failing event is eligible again on
-- the very next poll, so a persistent failure (say, a missing signing key)
-- burns the whole 10-attempt budget in seconds and the event is abandoned
-- before anyone can fix the cause. The worker now selects only rows whose
-- last attempt is older than min(2^attempts, 3600) seconds.
-- NULL = never attempted (or processed), so existing rows stay eligible.
ALTER TABLE outbox_event ADD COLUMN IF NOT EXISTS last_attempt_at timestamptz;
