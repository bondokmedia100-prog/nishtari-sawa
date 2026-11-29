INSERT INTO feature_flags (key, enabled, config) VALUES ('buyer_cart', true, '{}') ON CONFLICT DO NOTHING;
