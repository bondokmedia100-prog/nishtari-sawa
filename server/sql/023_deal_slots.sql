CREATE TABLE IF NOT EXISTS deal_slots (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  title TEXT NOT NULL,
  start_min INT NOT NULL CHECK (start_min BETWEEN 0 AND 1439),
  end_min INT NOT NULL CHECK (end_min BETWEEN 1 AND 1440),
  enabled BOOLEAN NOT NULL DEFAULT true,
  sort INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS deal_slot_items (
  slot_id UUID NOT NULL REFERENCES deal_slots(id) ON DELETE CASCADE,
  deal_id UUID NOT NULL REFERENCES deals(id) ON DELETE CASCADE,
  PRIMARY KEY (slot_id, deal_id)
);
