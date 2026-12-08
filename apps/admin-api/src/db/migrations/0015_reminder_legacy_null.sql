-- 0015_reminder_legacy_null: reminders now sit at error = 'sending' until the mailer returned, and NULL
-- means "sent". A NULL left by the older code only says a claim was written, not that a mail went out,
-- so it must not count toward the 3 reminders. Whether it was sent is unknown: it still holds the 7-day gap.
UPDATE invoice_notice SET error = 'outcome_unknown' WHERE kind = 'reminder' AND error IS NULL;
