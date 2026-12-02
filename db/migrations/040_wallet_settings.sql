-- Add wallet settings columns to users table
-- When the column does not exist yet, defaults are applied by the frontend fallback logic.

ALTER TABLE users
    ADD COLUMN IF NOT EXISTS show_fiat_values BOOLEAN NOT NULL DEFAULT true;

ALTER TABLE users
    ADD COLUMN IF NOT EXISTS hide_empty_balances BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE users
    ADD COLUMN IF NOT EXISTS sounds_enabled BOOLEAN NOT NULL DEFAULT false;

COMMENT ON COLUMN users.show_fiat_values IS 'Whether to show USD value beside each coin amount in the wallet';
COMMENT ON COLUMN users.hide_empty_balances IS 'Whether to hide coins with a zero balance in the wallet';
COMMENT ON COLUMN users.sounds_enabled IS 'Whether to play sounds when money arrives or leaves';
