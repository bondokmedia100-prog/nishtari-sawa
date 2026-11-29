CREATE TABLE IF NOT EXISTS couriers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  phone TEXT NOT NULL DEFAULT '',
  company TEXT NOT NULL DEFAULT '',
  is_active BOOLEAN NOT NULL DEFAULT true,
  user_id UUID UNIQUE REFERENCES users(id) ON DELETE SET NULL,
  is_available BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TYPE user_role ADD VALUE IF NOT EXISTS 'courier';
CREATE TABLE IF NOT EXISTS delivery_assignments (
  membership_id UUID PRIMARY KEY REFERENCES deal_memberships(id) ON DELETE CASCADE,
  token TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL CHECK (kind IN ('freelance','company')),
  courier_id UUID REFERENCES couriers(id) ON DELETE SET NULL,
  courier_name TEXT NOT NULL,
  courier_phone TEXT NOT NULL DEFAULT '',
  company_name TEXT NOT NULL DEFAULT '',
  external_ref TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'assigned' CHECK (status IN ('offered','assigned','picked_up','on_the_way','delivered','failed','no_courier')),
  note TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS delivery_offers (
  id BIGSERIAL PRIMARY KEY,
  membership_id UUID NOT NULL REFERENCES deal_memberships(id) ON DELETE CASCADE,
  courier_id UUID NOT NULL REFERENCES couriers(id) ON DELETE CASCADE,
  outcome TEXT NOT NULL DEFAULT 'offered' CHECK (outcome IN ('offered','accepted','rejected','expired','cancelled')),
  offered_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  responded_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS delivery_offers_order_idx ON delivery_offers (membership_id);
INSERT INTO feature_flags (key, enabled, config) VALUES
  ('courier_dispatch', true, '{"companies":["بوسطة","ميلريز","أرامكس","مندوب خاص"],"offerMinutes":10}')
ON CONFLICT DO NOTHING;
