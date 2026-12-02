-- Add withdrawal_code_required column to users table
-- When true, the 6-digit email code is required for withdrawals (default: true)
-- When false, the code is not required (user has opted out)

ALTER TABLE users
    ADD COLUMN IF NOT EXISTS withdrawal_code_required BOOLEAN NOT NULL DEFAULT true;

COMMENT ON COLUMN users.withdrawal_code_required IS 'Whether the 6-digit email verification code is required for withdrawals';