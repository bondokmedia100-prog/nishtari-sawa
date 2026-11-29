INSERT INTO feature_flags (key, enabled, config) VALUES ('demo_joinable', true, '{}') ON CONFLICT DO NOTHING;
