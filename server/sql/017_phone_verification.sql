ALTER TABLE users ADD COLUMN IF NOT EXISTS phone_verified_at TIMESTAMPTZ;
-- Existing accounts are not asked to verify.
UPDATE users SET phone_verified_at = now() WHERE phone_verified_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS users_verified_phone_uidx ON users (phone) WHERE phone_verified_at IS NOT NULL AND phone IS NOT NULL;
CREATE TABLE IF NOT EXISTS phone_verifications (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  phone TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_sent_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  window_start TIMESTAMPTZ NOT NULL DEFAULT now(),
  sends_in_window INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS wa_send_log (
  id BIGSERIAL PRIMARY KEY,
  ts TIMESTAMPTZ NOT NULL DEFAULT now(),
  kind TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS wa_send_log_ts_idx ON wa_send_log (ts);
ALTER TABLE notification_outbox DROP CONSTRAINT IF EXISTS notification_outbox_channel_check;
ALTER TABLE notification_outbox ADD CONSTRAINT notification_outbox_channel_check CHECK (channel IN ('n8n', 'push', 'wa'));
