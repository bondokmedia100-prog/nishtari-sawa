ALTER TABLE users ADD COLUMN IF NOT EXISTS referral_code TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS referred_by UUID REFERENCES users(id) ON DELETE SET NULL;
CREATE UNIQUE INDEX IF NOT EXISTS users_referral_code_uidx ON users (referral_code) WHERE referral_code IS NOT NULL;
ALTER TABLE payments ADD COLUMN IF NOT EXISTS refund_status TEXT CHECK (refund_status IS NULL OR refund_status IN ('done'));
ALTER TABLE payments ADD COLUMN IF NOT EXISTS refund_note TEXT;
ALTER TABLE payments ADD COLUMN IF NOT EXISTS refunded_at TIMESTAMPTZ;
