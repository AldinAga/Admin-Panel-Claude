-- 0009_owner_invite_attempts: supersede marker, attempt counter, one live invite.
-- (a) voided_at: a superseded or locked invite used to be marked by pulling
-- expires_at forward, and "the newest" was found by created_at, which is the
-- transaction START time; two parallel issues could leave the live invite older
-- than the voided one. A dedicated marker plus the partial unique index below
-- makes "exactly one live invite per subscription" a database fact, not a
-- reading of timestamps.
-- (b) failed_attempts: the invite code is the only credential in front of an
-- owner account, so wrong guesses are counted per invite and the invite is
-- voided at the fifth (see OwnerInviteService.claim).
ALTER TABLE owner_invite ADD COLUMN IF NOT EXISTS voided_at timestamptz;
ALTER TABLE owner_invite ADD COLUMN IF NOT EXISTS failed_attempts integer NOT NULL DEFAULT 0;
CREATE UNIQUE INDEX IF NOT EXISTS owner_invite_one_live_idx
  ON owner_invite (subscription_id)
  WHERE used_at IS NULL AND voided_at IS NULL;
