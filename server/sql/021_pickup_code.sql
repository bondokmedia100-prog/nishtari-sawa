ALTER TABLE deal_memberships ADD COLUMN IF NOT EXISTS pickup_code TEXT;
UPDATE deal_memberships SET pickup_code = lpad(floor(random() * 1000000)::int::text, 6, '0') WHERE pickup_code IS NULL;
ALTER TABLE deal_memberships ALTER COLUMN pickup_code SET DEFAULT lpad(floor(random() * 1000000)::int::text, 6, '0');
