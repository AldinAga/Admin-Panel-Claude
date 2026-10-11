-- 0005_signing_key_retire_after: separate "last instant a key may sign" from
-- "when it leaves the published key set".
-- SPEC 5 gives active_until the meaning "last instant the key may have signed",
-- so a retiring key's active_until must be the rotation instant itself. How long
-- the key stays in the published set (so licences it already issued keep
-- verifying until their lease and grace run out) is a different date, and
-- overloading active_until for both made the old key's signing window as long as
-- the licences it had issued. retire_after holds that second date.
-- The partial unique index makes "at most one active key" a database fact, so a
-- bug or a race cannot leave two keys both believing they sign new licences.
ALTER TABLE signing_key ADD COLUMN IF NOT EXISTS retire_after timestamptz;

CREATE UNIQUE INDEX IF NOT EXISTS signing_key_single_active
  ON signing_key ((status)) WHERE status = 'active';

-- Rows retired before this column existed carry only active_until; without a
-- backfill they would never leave the published set.
UPDATE signing_key SET retire_after = active_until WHERE status = 'retiring' AND retire_after IS NULL;
