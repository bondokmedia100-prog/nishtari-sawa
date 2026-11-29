-- Internal marker for seeded accounts. 'demo' = showcase merchants (not loginable, deals cannot be joined).
-- 'tester' = login accounts handed to the owner for testing. Both are removed by the admin wipe action.
ALTER TABLE users ADD COLUMN IF NOT EXISTS seed_tag TEXT CHECK (seed_tag IN ('demo', 'tester'));
CREATE INDEX IF NOT EXISTS users_seed_tag_idx ON users (seed_tag) WHERE seed_tag IS NOT NULL;
