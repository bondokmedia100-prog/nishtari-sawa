CREATE TABLE IF NOT EXISTS wheel_config (
  singleton BOOLEAN PRIMARY KEY DEFAULT true CHECK (singleton),
  enabled BOOLEAN NOT NULL DEFAULT false,
  title TEXT NOT NULL DEFAULT 'عجلة الحظ',
  prizes JSONB NOT NULL DEFAULT '[{"label":"خصم 5%","percent":5,"weight":40},{"label":"خصم 10%","percent":10,"weight":20},{"label":"خصم 15%","percent":15,"weight":5},{"label":"حظ أوفر المرة الجاية","percent":0,"weight":35}]'::jsonb,
  max_discount_egp INT NOT NULL DEFAULT 30 CHECK (max_discount_egp BETWEEN 1 AND 1000),
  validity_hours INT NOT NULL DEFAULT 72 CHECK (validity_hours BETWEEN 1 AND 720)
);
INSERT INTO wheel_config (singleton) VALUES (true) ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS wheel_spins (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  contact TEXT NOT NULL UNIQUE,
  ip TEXT,
  prize_label TEXT NOT NULL,
  percent INT NOT NULL,
  coupon_code TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS wheel_spins_ip_idx ON wheel_spins (ip, created_at);
