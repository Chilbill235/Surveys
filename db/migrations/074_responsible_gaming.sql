-- 074: per-player responsible gambling limits.
--
-- These are the player's own limits, not the site-wide `gambling_limits` row. Every column
-- is NULL when the player has not set that limit, so "off" and "zero" never need to be told
-- apart. `self_exclusion_until` is a hard stop: while it is in the future the account cannot
-- deposit or wager, and the value can only be extended, never shortened, by the API.

CREATE TABLE IF NOT EXISTS responsible_gaming (
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    daily_deposit_limit NUMERIC(12, 2) CHECK (daily_deposit_limit IS NULL OR daily_deposit_limit > 0),
    weekly_deposit_limit NUMERIC(12, 2) CHECK (weekly_deposit_limit IS NULL OR weekly_deposit_limit > 0),
    daily_wager_limit NUMERIC(12, 2) CHECK (daily_wager_limit IS NULL OR daily_wager_limit > 0),
    weekly_wager_limit NUMERIC(12, 2) CHECK (weekly_wager_limit IS NULL OR weekly_wager_limit > 0),
    session_minutes INTEGER CHECK (session_minutes IS NULL OR session_minutes BETWEEN 1 AND 720),
    self_exclusion_until TIMESTAMPTZ,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS responsible_gaming_exclusion_idx
    ON responsible_gaming (self_exclusion_until)
    WHERE self_exclusion_until IS NOT NULL;
