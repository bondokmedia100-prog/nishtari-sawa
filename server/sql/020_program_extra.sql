CREATE TABLE IF NOT EXISTS program_extra (
  singleton BOOLEAN PRIMARY KEY DEFAULT true CHECK (singleton),
  support_phone TEXT CHECK (support_phone IS NULL OR support_phone ~ '^[0-9+]{8,16}$'),
  support_hours TEXT CHECK (support_hours IS NULL OR length(support_hours) <= 80),
  referral_discount_percent INTEGER NOT NULL DEFAULT 0 CHECK (referral_discount_percent BETWEEN 0 AND 60),
  referral_reward_egp INTEGER NOT NULL DEFAULT 20 CHECK (referral_reward_egp BETWEEN 0 AND 1000),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
INSERT INTO program_extra (singleton) VALUES (true) ON CONFLICT (singleton) DO NOTHING;
ALTER TABLE deal_memberships ADD COLUMN IF NOT EXISTS referral_discount_minor BIGINT NOT NULL DEFAULT 0;
ALTER TABLE deal_memberships ADD COLUMN IF NOT EXISTS referral_partner_id UUID REFERENCES users(id) ON DELETE SET NULL;
