-- 0008_owner_invite: one-time invites for the owner of a child product's account.
-- A child product (POS) creates the restaurant itself when it sees a new
-- subscription, but the restaurant's owner must set their own password. The
-- operator issues an invite for the subscription (owner e-mail -> a code shown
-- once); the child reads the invite's hash, lets the owner prove the code and
-- then claims the invite. Only the sha256 of the code is stored, never the code.
-- A new invite for the same subscription supersedes the older ones (expires
-- them), so the newest row per subscription is the only one that can be claimed.
CREATE TABLE IF NOT EXISTS owner_invite (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at      timestamptz NOT NULL DEFAULT now(),
  subscription_id uuid NOT NULL REFERENCES subscription (id),
  email           text NOT NULL,
  code_hash       bytea NOT NULL UNIQUE,
  expires_at      timestamptz NOT NULL,
  used_at         timestamptz
);
CREATE INDEX IF NOT EXISTS owner_invite_subscription_idx ON owner_invite (subscription_id, created_at DESC);
