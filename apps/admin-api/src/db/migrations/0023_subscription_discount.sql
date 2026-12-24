-- Discount on a subscription: a percentage and an optional end date. Billing is switched off, so for now this is
-- data only; invoices do not read it yet (see docs/admin-api.md, "Subscription discount").
ALTER TABLE subscription
  ADD COLUMN IF NOT EXISTS discount_percent numeric(5, 2) NOT NULL DEFAULT 0
    CONSTRAINT subscription_discount_percent_range CHECK (discount_percent >= 0 AND discount_percent <= 100);
--> statement-breakpoint
ALTER TABLE subscription ADD COLUMN IF NOT EXISTS discount_until timestamptz;
