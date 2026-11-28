CREATE TABLE IF NOT EXISTS payment_settings (
  id BOOLEAN PRIMARY KEY DEFAULT true CHECK (id),
  manual_phone TEXT CHECK (manual_phone IS NULL OR manual_phone ~ '^[0-9+]{8,16}$'),
  updated_by UUID REFERENCES users(id),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
INSERT INTO payment_settings (id) VALUES (true) ON CONFLICT DO NOTHING;
