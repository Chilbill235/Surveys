BEGIN;

-- Add account_status column for user restriction states.
-- Values: 'active' (default), 'frozen', 'under_investigation', 'banned'.
-- These are mutually exclusive: `is_banned` handles legacy banned state,
-- `account_status` is the new unified field used by the enforcement middleware.
ALTER TABLE users ADD COLUMN IF NOT EXISTS account_status TEXT NOT NULL DEFAULT 'active'
    CHECK (account_status IN ('active','frozen','under_investigation','banned'));

-- Migrate any existing `is_banned = true` users to the new status column.
UPDATE users SET account_status = 'banned' WHERE is_banned = TRUE AND account_status = 'active';

-- Ensure NOT NULL / default on all existing rows.
UPDATE users SET account_status = 'active' WHERE account_status IS NULL;

-- Drop the legacy is_banned column now that its meaning is captured in account_status.
-- NOTE: This step is intentionally left as a migration the operator runs when ready.
-- Uncomment the line below after confirming no code path still reads `is_banned` directly.
-- ALTER TABLE users DROP COLUMN is_banned;

COMMIT;