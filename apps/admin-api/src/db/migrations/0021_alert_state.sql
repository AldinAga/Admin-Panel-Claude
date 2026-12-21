-- What the alert channel has already told the owner, so a worker restart does not repeat an alert.
-- One row per alert key (for example stale:<installation id>, worker:heartbeat). Times are epoch milliseconds.
CREATE TABLE IF NOT EXISTS alert_state (
  key text PRIMARY KEY,
  sent_at_ms bigint,
  attempts integer NOT NULL DEFAULT 0,
  next_try_at_ms bigint,
  gave_up boolean NOT NULL DEFAULT false,
  claimed_until_ms bigint
);
