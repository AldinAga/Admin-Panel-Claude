-- Automation keys (MCP server and other tools) that act for the operator who made them.
-- Only the SHA-256 of the key is stored, like operator_session.token_hash: a database leak cannot be replayed.
-- No row is ever deleted; revoked_at closes a key, so the audit trail keeps pointing at something.
CREATE TABLE IF NOT EXISTS api_key (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at   timestamptz NOT NULL DEFAULT now(),
  operator_id  uuid NOT NULL REFERENCES operator (id),
  name         text NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  key_hash     bytea NOT NULL UNIQUE,
  -- The first characters of the key, for recognising it in a list. Not enough to use it.
  key_prefix   text NOT NULL,
  scope        text[] NOT NULL CHECK (cardinality(scope) > 0 AND scope <@ ARRAY['read', 'write', 'sensitive']::text[]),
  expires_at   timestamptz NOT NULL,
  revoked_at   timestamptz,
  last_used_at timestamptz
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS api_key_operator_idx ON api_key (operator_id);
