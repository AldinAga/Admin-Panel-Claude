-- Cash paid in EUR (BILLING_EUR_CASH). The payment stays an RSD payment: amount_minor is the RSD amount derived
-- from the EUR amount and the NBS middle rate the operator entered. The two columns are the record of that
-- conversion and are never cleared, not even by a reversal. Both set or both null.
ALTER TABLE payment ADD COLUMN IF NOT EXISTS eur_minor bigint;
ALTER TABLE payment ADD COLUMN IF NOT EXISTS nbs_rate numeric(7, 4);
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'payment_eur_cash_chk' AND conrelid = 'payment'::regclass) THEN
    ALTER TABLE payment ADD CONSTRAINT payment_eur_cash_chk CHECK (
      (eur_minor IS NULL AND nbs_rate IS NULL)
      OR (eur_minor > 0 AND nbs_rate >= 50 AND nbs_rate <= 300 AND currency = 'RSD' AND source = 'manual')
    );
  END IF;
END
$$;
