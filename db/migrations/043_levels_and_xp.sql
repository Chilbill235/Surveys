-- 043: Level system with XP
--
-- Adds user levels, XP, and XP sources. Levels are permanent (never decrease).
-- XP is earned from deposits, offer completions, survey completions, referrals, and tips.
-- Each level has a tier name (Bronze, Silver, Gold, Platinum, Diamond) for gambling features.

BEGIN;

-- ---------------------------------------------------------------------------------------
-- User levels and XP
-- ---------------------------------------------------------------------------------------

ALTER TABLE users
    ADD COLUMN IF NOT EXISTS level INTEGER NOT NULL DEFAULT 1 CHECK (level >= 1 AND level <= 100);

ALTER TABLE users
    ADD COLUMN IF NOT EXISTS xp BIGINT NOT NULL DEFAULT 0 CHECK (xp >= 0);

ALTER TABLE users
    ADD COLUMN IF NOT EXISTS lifetime_xp BIGINT NOT NULL DEFAULT 0 CHECK (lifetime_xp >= 0);

-- XP transaction log for audit trail and debugging
CREATE TABLE IF NOT EXISTS xp_transactions (
    id BIGSERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    amount BIGINT NOT NULL,
    source VARCHAR(32) NOT NULL,  -- 'deposit', 'offer', 'survey', 'referral', 'tip', 'daily_login', 'level_up_bonus'
    source_id TEXT,               -- offer_id, deposit_id, etc.
    description TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS xp_transactions_user_created_idx
    ON xp_transactions (user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS xp_transactions_source_idx
    ON xp_transactions (source);

-- Level thresholds: XP required for each level
-- Formula: level * 1000 XP (so level 10 = 10,000 XP, level 50 = 50,000 XP)
-- This can be adjusted in the service layer
CREATE TABLE IF NOT EXISTS level_thresholds (
    level INTEGER PRIMARY KEY CHECK (level >= 1 AND level <= 100),
    xp_required BIGINT NOT NULL CHECK (xp_required >= 0),
    tier VARCHAR(16) NOT NULL,  -- 'Bronze', 'Silver', 'Gold', 'Platinum', 'Diamond'
    tier_min_level INTEGER NOT NULL,
    tier_max_level INTEGER NOT NULL
);

-- Pre-populate level thresholds (idempotent)
INSERT INTO level_thresholds (level, xp_required, tier, tier_min_level, tier_max_level)
SELECT
    l.level,
    l.level * 1000 AS xp_required,
    CASE
        WHEN l.level <= 10 THEN 'Bronze'
        WHEN l.level <= 25 THEN 'Silver'
        WHEN l.level <= 50 THEN 'Gold'
        WHEN l.level <= 80 THEN 'Platinum'
        ELSE 'Diamond'
    END AS tier,
    CASE
        WHEN l.level <= 10 THEN 1
        WHEN l.level <= 25 THEN 11
        WHEN l.level <= 50 THEN 26
        WHEN l.level <= 80 THEN 51
        ELSE 81
    END AS tier_min_level,
    CASE
        WHEN l.level <= 10 THEN 10
        WHEN l.level <= 25 THEN 25
        WHEN l.level <= 50 THEN 50
        WHEN l.level <= 80 THEN 80
        ELSE 100
    END AS tier_max_level
FROM generate_series(1, 100) AS l(level)
ON CONFLICT (level) DO NOTHING;

-- ---------------------------------------------------------------------------------------
-- Rakeback schedule tracking (per-user, per-reward-type)
-- ---------------------------------------------------------------------------------------

-- This replaces the simple cooldown logic with proper scheduling
CREATE TABLE IF NOT EXISTS rakeback_schedules (
    id BIGSERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    reward_type VARCHAR(32) NOT NULL,  -- 'daily_rakeback', 'weekly_rakeback', 'monthly_rakeback', 'instant_rakeback'
    period_start TIMESTAMPTZ NOT NULL,
    period_end TIMESTAMPTZ NOT NULL,
    wagered_volume NUMERIC(12, 2) NOT NULL DEFAULT 0.00,
    calculated_amount NUMERIC(12, 2) NOT NULL DEFAULT 0.00,
    claimed_amount NUMERIC(12, 2) NOT NULL DEFAULT 0.00,
    claimed_at TIMESTAMPTZ,
    status VARCHAR(16) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'calculated', 'claimed', 'expired')),
    UNIQUE (user_id, reward_type, period_start)
);

CREATE INDEX IF NOT EXISTS rakeback_schedules_user_type_idx
    ON rakeback_schedules (user_id, reward_type, period_start DESC);

-- ---------------------------------------------------------------------------------------
-- Daily Reload claim tracking (separate from reward_claims for clarity)
-- ---------------------------------------------------------------------------------------

-- Already covered by reward_claims table, but adding a dedicated tracking for daily reload
-- to allow showing "next available at" timestamps
-- No new table needed - reward_claims covers this

COMMIT;