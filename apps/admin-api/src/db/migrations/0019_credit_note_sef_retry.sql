-- Credit note SEF delivery is retried by the worker with a bounded number of attempts: count them per note.
-- A SEF delivery column, so the credit_note_guard trigger of 0018 lets it move. Safe to run twice.
ALTER TABLE credit_note ADD COLUMN IF NOT EXISTS sef_attempts integer NOT NULL DEFAULT 0 CHECK (sef_attempts >= 0);
