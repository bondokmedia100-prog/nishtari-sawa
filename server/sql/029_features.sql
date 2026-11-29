CREATE TABLE IF NOT EXISTS feature_flags (
  key TEXT PRIMARY KEY,
  enabled BOOLEAN NOT NULL DEFAULT false,
  config JSONB NOT NULL DEFAULT '{}'::jsonb
);
INSERT INTO feature_flags (key, enabled, config) VALUES
  ('tier_pricing', false, '{}'),
  ('share_deal', false, '{}'),
  ('cod_lock', false, '{"maxFailed":2}'),
  ('seller_ratings', false, '{}'),
  ('telegram_report', false, '{}'),
  ('loyalty_tiers', false, '{"tiers":[{"name":"برونزي","minPoints":0,"bonusPercent":0},{"name":"فضي","minPoints":2000,"bonusPercent":5},{"name":"ذهبي","minPoints":10000,"bonusPercent":10}]}'),
  ('seller_payouts', false, '{"feePercent":0,"minEgp":100}')
ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS deal_price_tiers (
  deal_id UUID NOT NULL REFERENCES deals(id) ON DELETE CASCADE,
  min_qty INTEGER NOT NULL CHECK (min_qty > 1),
  unit_price_minor BIGINT NOT NULL CHECK (unit_price_minor > 0),
  PRIMARY KEY (deal_id, min_qty)
);
CREATE TABLE IF NOT EXISTS tier_credits (
  membership_id UUID PRIMARY KEY REFERENCES deal_memberships(id) ON DELETE CASCADE,
  credited_minor BIGINT NOT NULL DEFAULT 0
);
