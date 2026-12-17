-- Credit notes (knjizno odobrenje). Once SEF holds an invoice, or money was allocated to it, a correction is a
-- credit note, not a void. Money is integer minor units. Idempotent: every statement can run twice.

-- Own gapless counter per calendar year, format YYYY-KNNNNN. Allocated in the insert's transaction (row lock).
CREATE TABLE IF NOT EXISTS credit_note_number_counter (
  year integer PRIMARY KEY CHECK (year BETWEEN 2000 AND 9999),
  last integer NOT NULL CHECK (last >= 0)
);

CREATE TABLE IF NOT EXISTS credit_note (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  number text NOT NULL UNIQUE CHECK (number ~ '^[0-9]{4}-K[0-9]{5}$'),
  invoice_id uuid NOT NULL REFERENCES invoice(id),
  client_id uuid NOT NULL REFERENCES client(id),
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 500),
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  currency text NOT NULL CHECK (currency = 'RSD'),
  sef_status text NOT NULL CHECK (sef_status IN ('not_applicable', 'pending', 'sending', 'sent', 'failed')),
  sef_id text,
  sef_error text,
  sef_claimed_at timestamptz,
  created_by uuid NOT NULL REFERENCES operator(id)
);
CREATE INDEX IF NOT EXISTS credit_note_invoice_idx ON credit_note (invoice_id, created_at, id);
CREATE INDEX IF NOT EXISTS credit_note_created_idx ON credit_note (created_at DESC, id DESC);

-- Sum of the invoice's credit notes. Kept on the invoice so every open-amount query reads one column; it is only
-- ever written together with the credit_note insert, under the invoice row lock.
ALTER TABLE invoice ADD COLUMN IF NOT EXISTS credited_minor bigint NOT NULL DEFAULT 0;
ALTER TABLE invoice DROP CONSTRAINT IF EXISTS invoice_credited_range;
ALTER TABLE invoice ADD CONSTRAINT invoice_credited_range CHECK (credited_minor >= 0 AND credited_minor <= total_minor);

-- 'credited': fully credited, closed. The inline CHECK of 0014 got its default name invoice_status_check.
ALTER TABLE invoice DROP CONSTRAINT IF EXISTS invoice_status_check;
ALTER TABLE invoice ADD CONSTRAINT invoice_status_check CHECK (status IN ('issued', 'paid', 'void', 'credited'));
