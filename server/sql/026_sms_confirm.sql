CREATE TABLE IF NOT EXISTS sms_settings (
  singleton BOOLEAN PRIMARY KEY DEFAULT true CHECK (singleton),
  enabled BOOLEAN NOT NULL DEFAULT false,
  secret TEXT,
  sender_filter TEXT NOT NULL DEFAULT 'vodafone',
  window_minutes INT NOT NULL DEFAULT 30 CHECK (window_minutes BETWEEN 5 AND 240)
);
INSERT INTO sms_settings (singleton) VALUES (true) ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS sms_log (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  sms_id TEXT NOT NULL UNIQUE,
  sender TEXT,
  body TEXT,
  amount_minor BIGINT,
  status TEXT NOT NULL,
  membership_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE payments ADD COLUMN IF NOT EXISTS sms_claimed_at TIMESTAMPTZ;
