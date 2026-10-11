-- 0002_totp_last_step: remember the newest TOTP time step an operator has used.
-- A TOTP code is valid for about 90 s (+-1 step); without this, a code seen on
-- the wire or over a shoulder could be replayed inside that window. Login and
-- fresh-TOTP checks accept a code only if its step is newer than this value,
-- claimed with a conditional UPDATE so two simultaneous uses cannot both win.
ALTER TABLE operator ADD COLUMN IF NOT EXISTS totp_last_step bigint;
