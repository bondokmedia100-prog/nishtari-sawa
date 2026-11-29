CREATE TABLE IF NOT EXISTS site_options (
  key TEXT PRIMARY KEY,
  value JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
DO $$
DECLARE c TEXT;
BEGIN
  FOR c IN SELECT conname FROM pg_constraint WHERE conrelid = 'payments'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) ILIKE '%payment_method%' LOOP
    EXECUTE format('ALTER TABLE payments DROP CONSTRAINT %I', c);
  END LOOP;
  ALTER TABLE payments ADD CONSTRAINT payments_payment_method_slug CHECK (payment_method IS NULL OR payment_method ~ '^[a-z0-9_]{2,40}$');
END $$;
