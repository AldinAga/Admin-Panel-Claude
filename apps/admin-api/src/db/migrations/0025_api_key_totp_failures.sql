-- Wrong X-TOTP codes sent with one API key, for the key's whole life. The 5th revokes the key (see docs/admin-api.md, "TOTP lockout").
ALTER TABLE api_key ADD COLUMN IF NOT EXISTS totp_fail_count integer NOT NULL DEFAULT 0;
