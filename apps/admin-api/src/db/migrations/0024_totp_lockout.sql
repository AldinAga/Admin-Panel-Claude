-- Counts wrong X-TOTP codes per operator so a stolen session or key cannot guess a code (see docs/admin-api.md, "TOTP lockout").
ALTER TABLE operator ADD COLUMN IF NOT EXISTS totp_fail_count integer NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE operator ADD COLUMN IF NOT EXISTS totp_fail_window_start timestamptz;
--> statement-breakpoint
ALTER TABLE operator ADD COLUMN IF NOT EXISTS totp_locked_until timestamptz;
