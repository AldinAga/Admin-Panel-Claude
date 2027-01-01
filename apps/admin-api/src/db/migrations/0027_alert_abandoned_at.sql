-- Keep alerts abandoned during a tick visible even when a later job in that tick delivers another alert.
ALTER TABLE alert_state ADD COLUMN abandoned_at_ms bigint;
