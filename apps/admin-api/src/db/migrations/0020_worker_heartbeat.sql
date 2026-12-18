-- One row the worker touches every minute, so an operator can tell a dead or hung worker from an idle one.
CREATE TABLE IF NOT EXISTS worker_heartbeat (
  id text PRIMARY KEY,
  beat_at timestamptz NOT NULL
);
