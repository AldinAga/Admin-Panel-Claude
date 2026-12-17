-- Credit note VAT split (SEF needs the tax base and the VAT of a credit document) and the same protection
-- the invoice number has. Every statement is safe to run twice.

ALTER TABLE credit_note ADD COLUMN IF NOT EXISTS net_minor bigint;
ALTER TABLE credit_note ADD COLUMN IF NOT EXISTS vat_minor bigint;
ALTER TABLE credit_note ADD COLUMN IF NOT EXISTS vat_rate_bp integer;

-- Notes issued before this migration: the invoice's VAT in proportion to the credited amount, half up. This runs
-- before the guard trigger below exists, and matches no row on a second run.
UPDATE credit_note c
SET vat_minor = floor((2 * c.amount_minor::numeric * i.vat_minor + i.total_minor) / (2 * i.total_minor::numeric))::bigint,
    vat_rate_bp = i.vat_rate_bp
FROM invoice i
WHERE i.id = c.invoice_id AND c.vat_minor IS NULL;
UPDATE credit_note SET net_minor = amount_minor - vat_minor WHERE net_minor IS NULL;

ALTER TABLE credit_note ALTER COLUMN net_minor SET NOT NULL;
ALTER TABLE credit_note ALTER COLUMN vat_minor SET NOT NULL;
ALTER TABLE credit_note ALTER COLUMN vat_rate_bp SET NOT NULL;
ALTER TABLE credit_note DROP CONSTRAINT IF EXISTS credit_note_vat_split;
ALTER TABLE credit_note ADD CONSTRAINT credit_note_vat_split CHECK (
  net_minor >= 0 AND vat_minor >= 0 AND net_minor + vat_minor = amount_minor AND vat_rate_bp BETWEEN 0 AND 10000
);

-- A credit note is part of a gapless series: it cannot be deleted, and nothing the document says can change.
-- Only the SEF delivery columns move after issue. (TRUNCATE is not a row delete and stays available to the harness.)
CREATE OR REPLACE FUNCTION credit_note_guard() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'a credit note cannot be deleted' USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW.number IS DISTINCT FROM OLD.number
     OR NEW.invoice_id IS DISTINCT FROM OLD.invoice_id
     OR NEW.client_id IS DISTINCT FROM OLD.client_id
     OR NEW.reason IS DISTINCT FROM OLD.reason
     OR NEW.amount_minor IS DISTINCT FROM OLD.amount_minor
     OR NEW.net_minor IS DISTINCT FROM OLD.net_minor
     OR NEW.vat_minor IS DISTINCT FROM OLD.vat_minor
     OR NEW.vat_rate_bp IS DISTINCT FROM OLD.vat_rate_bp
     OR NEW.currency IS DISTINCT FROM OLD.currency
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'an issued credit note cannot be changed' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END
$fn$;
DROP TRIGGER IF EXISTS credit_note_guard ON credit_note;
CREATE TRIGGER credit_note_guard BEFORE UPDATE OR DELETE ON credit_note FOR EACH ROW EXECUTE FUNCTION credit_note_guard();
