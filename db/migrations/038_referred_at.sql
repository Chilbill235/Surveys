-- Add referred_at column to track when a referral was set
-- This enables a 24-hour window for adding referral codes after signup

ALTER TABLE users
    ADD COLUMN IF NOT EXISTS referred_at TIMESTAMPTZ;

COMMENT ON COLUMN users.referred_at IS 'When the referral was set (at signup or within 24h window)';