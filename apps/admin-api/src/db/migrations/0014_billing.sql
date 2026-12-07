-- Phase 4 billing (spec §5, §7). Money is integer minor units; no float column.
-- One gapless counter per calendar year (B6); the row lock serialises issuers.
CREATE TABLE IF NOT EXISTS invoice_number_counter (
  year integer PRIMARY KEY CHECK (year BETWEEN 2000 AND 9999),
  last integer NOT NULL CHECK (last >= 0)
);
CREATE TABLE IF NOT EXISTS invoice (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  number text NOT NULL UNIQUE,
  reference text NOT NULL UNIQUE CHECK (reference ~ '^[0-9]{11}$'),
  client_id uuid NOT NULL REFERENCES client(id),
  subscription_id uuid NOT NULL REFERENCES subscription(id),
  period_start timestamptz NOT NULL,
  period_end timestamptz NOT NULL,
  issue_date date NOT NULL,
  due_date date NOT NULL,
  currency text NOT NULL CHECK (currency IN ('RSD', 'EUR')),
  vat_rate_bp integer NOT NULL CHECK (vat_rate_bp BETWEEN 0 AND 10000),
  vat_note text,
  net_minor bigint NOT NULL CHECK (net_minor > 0),
  vat_minor bigint NOT NULL CHECK (vat_minor >= 0),
  total_minor bigint NOT NULL,
  status text NOT NULL DEFAULT 'issued' CHECK (status IN ('issued', 'paid', 'void')),
  paid_at timestamptz,
  voided_at timestamptz,
  void_reason text,
  -- Copied at issue time: an issued invoice must not change with the client record.
  buyer jsonb NOT NULL,
  seller jsonb NOT NULL,
  sef_status text NOT NULL CHECK (sef_status IN ('not_applicable', 'pending', 'sending', 'sent', 'failed')),
  sef_id text,
  sef_error text,
  sef_claimed_at timestamptz,
  pdf_status text NOT NULL DEFAULT 'pending' CHECK (pdf_status IN ('pending', 'sending', 'ready', 'failed')),
  pdf_ref text,
  pdf_error text,
  pdf_claimed_at timestamptz,
  email_status text NOT NULL CHECK (email_status IN ('not_applicable', 'pending', 'sending', 'sent', 'failed')),
  email_error text,
  email_claimed_at timestamptz,
  created_by uuid REFERENCES operator(id),
  CHECK (period_end > period_start),
  CHECK (total_minor = net_minor + vat_minor),
  CHECK ((status = 'paid') = (paid_at IS NOT NULL)),
  CHECK ((status = 'void') = (voided_at IS NOT NULL)),
  CHECK (vat_rate_bp > 0 OR vat_note IS NOT NULL)
);
-- One live invoice per subscription period: the worker and a manual POST cannot both bill it.
CREATE UNIQUE INDEX IF NOT EXISTS invoice_one_live_per_period ON invoice (subscription_id, period_start) WHERE status <> 'void';
CREATE INDEX IF NOT EXISTS invoice_created_idx ON invoice (created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS invoice_client_created_idx ON invoice (client_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS invoice_open_due_idx ON invoice (due_date) WHERE status = 'issued';
CREATE INDEX IF NOT EXISTS invoice_delivery_idx ON invoice (created_at)
  WHERE sef_status IN ('pending', 'sending') OR pdf_status IN ('pending', 'sending') OR email_status IN ('pending', 'sending');
CREATE TABLE IF NOT EXISTS invoice_line (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  invoice_id uuid NOT NULL REFERENCES invoice(id),
  position integer NOT NULL CHECK (position >= 1),
  description text NOT NULL,
  quantity integer NOT NULL CHECK (quantity > 0),
  unit_price_minor bigint NOT NULL CHECK (unit_price_minor >= 0),
  net_minor bigint NOT NULL CHECK (net_minor >= 0),
  plan_id uuid REFERENCES plan(id),
  UNIQUE (invoice_id, position)
);
CREATE TABLE IF NOT EXISTS bank_import (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid NOT NULL REFERENCES operator(id),
  filename text NOT NULL,
  file_sha256 text NOT NULL UNIQUE,
  line_count integer NOT NULL,
  credit_count integer NOT NULL,
  skipped_debits integer NOT NULL,
  duplicates integer NOT NULL
);
CREATE INDEX IF NOT EXISTS bank_import_created_idx ON bank_import (created_at DESC, id DESC);
CREATE TABLE IF NOT EXISTS bank_statement_line (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  import_id uuid NOT NULL REFERENCES bank_import(id),
  line_no integer NOT NULL,
  booked_on date NOT NULL,
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  currency text NOT NULL CHECK (currency IN ('RSD', 'EUR')),
  payer_name text NOT NULL DEFAULT '',
  payer_account text NOT NULL DEFAULT '',
  reference text NOT NULL DEFAULT '',
  purpose text NOT NULL DEFAULT '',
  bank_tx_id text,
  fingerprint text NOT NULL,
  status text NOT NULL CHECK (status IN ('unmatched', 'suggested', 'posted', 'ignored', 'duplicate')),
  suggested_invoice_id uuid REFERENCES invoice(id),
  match_exact boolean NOT NULL DEFAULT false,
  UNIQUE (import_id, line_no)
);
-- A bank line counts once across overlapping exports (B15).
CREATE UNIQUE INDEX IF NOT EXISTS bank_line_fingerprint_uq ON bank_statement_line (fingerprint) WHERE status <> 'duplicate';
CREATE TABLE IF NOT EXISTS payment (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  client_id uuid NOT NULL REFERENCES client(id),
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  currency text NOT NULL CHECK (currency IN ('RSD', 'EUR')),
  received_on date NOT NULL,
  source text NOT NULL CHECK (source IN ('manual', 'bank_import')),
  bank_line_id uuid REFERENCES bank_statement_line(id),
  reference text NOT NULL DEFAULT '',
  note text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'posted' CHECK (status IN ('posted', 'reversed')),
  reversed_at timestamptz,
  reverse_reason text,
  created_by uuid NOT NULL REFERENCES operator(id),
  CHECK ((source = 'bank_import') = (bank_line_id IS NOT NULL)),
  CHECK ((status = 'reversed') = (reversed_at IS NOT NULL))
);
-- A bank line backs at most one live payment (B12 lets it be posted again after a reversal).
CREATE UNIQUE INDEX IF NOT EXISTS payment_bank_line_live_uq ON payment (bank_line_id) WHERE status = 'posted';
CREATE INDEX IF NOT EXISTS payment_created_idx ON payment (created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS payment_client_created_idx ON payment (client_id, created_at DESC, id DESC);
CREATE TABLE IF NOT EXISTS payment_allocation (
  payment_id uuid NOT NULL REFERENCES payment(id),
  invoice_id uuid NOT NULL REFERENCES invoice(id),
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  PRIMARY KEY (payment_id, invoice_id)
);
CREATE INDEX IF NOT EXISTS payment_allocation_invoice_idx ON payment_allocation (invoice_id);
-- Reminder log (B19); the unique day key stops a restarted worker from sending twice.
CREATE TABLE IF NOT EXISTS invoice_notice (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  invoice_id uuid NOT NULL REFERENCES invoice(id),
  kind text NOT NULL CHECK (kind IN ('reminder')),
  day date NOT NULL,
  error text,
  UNIQUE (invoice_id, kind, day)
);
INSERT INTO permission (key) VALUES ('invoice.write') ON CONFLICT (key) DO NOTHING;
INSERT INTO role_permission (role_id, permission_id)
  SELECT r.id, p.id FROM role r, permission p
  WHERE r.key IN ('owner', 'finance') AND p.key = 'invoice.write'
  ON CONFLICT DO NOTHING;
