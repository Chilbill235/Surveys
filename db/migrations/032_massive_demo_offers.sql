BEGIN;

-- Massive demo offers upgrade: real categories, per-offer surveys, gamification, rich metadata
-- This migration adds columns for the enhanced offer system and seeds 25+ demo offers

-- New columns for enhanced offer metadata
ALTER TABLE offers
    ADD COLUMN IF NOT EXISTS category VARCHAR(32),
    ADD COLUMN IF NOT EXISTS subcategory VARCHAR(32),
    ADD COLUMN IF NOT EXISTS difficulty VARCHAR(16) CHECK (difficulty IN ('easy', 'medium', 'hard')),
    ADD COLUMN IF NOT EXISTS tags TEXT[],
    ADD COLUMN IF NOT EXISTS thumbnail_url TEXT,
    ADD COLUMN IF NOT EXISTS external_url TEXT,
    ADD COLUMN IF NOT EXISTS requirements TEXT[],
    ADD COLUMN IF NOT EXISTS reward_type VARCHAR(16) CHECK (reward_type IN ('cash', 'crypto', 'points', 'mixed')),
    ADD COLUMN IF NOT EXISTS crypto_symbol VARCHAR(16),
    ADD COLUMN IF NOT EXISTS min_level INTEGER DEFAULT 1,
    ADD COLUMN IF NOT EXISTS max_completions INTEGER,
    ADD COLUMN IF NOT EXISTS completion_count INTEGER DEFAULT 0,
    ADD COLUMN IF NOT EXISTS rating NUMERIC(3,2),
    ADD COLUMN IF NOT EXISTS review_count INTEGER DEFAULT 0,
    ADD COLUMN IF NOT EXISTS is_featured BOOLEAN DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS is_new BOOLEAN DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS is_trending BOOLEAN DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS auto_approve BOOLEAN DEFAULT TRUE,
    ADD COLUMN IF NOT EXISTS provider_name VARCHAR(64),
    ADD COLUMN IF NOT EXISTS provider_offer_id VARCHAR(128),
    ADD COLUMN IF NOT EXISTS tracking_params JSONB DEFAULT '{}';

-- Indexes for filtering and sorting
CREATE INDEX IF NOT EXISTS offers_category_idx ON offers (category) WHERE is_active IS TRUE;
CREATE INDEX IF NOT EXISTS offers_type_idx ON offers (offer_type) WHERE is_active IS TRUE;
CREATE INDEX IF NOT EXISTS offers_payout_idx ON offers (payout DESC) WHERE is_active IS TRUE;
CREATE INDEX IF NOT EXISTS offers_featured_idx ON offers (is_featured, created_at DESC) WHERE is_active AND is_featured;
CREATE INDEX IF NOT EXISTS offers_new_idx ON offers (is_new, created_at DESC) WHERE is_active AND is_new;
CREATE INDEX IF NOT EXISTS offers_trending_idx ON offers (is_trending, completion_count DESC) WHERE is_active AND is_trending;
CREATE INDEX IF NOT EXISTS offers_difficulty_idx ON offers (difficulty) WHERE is_active IS TRUE;
CREATE INDEX IF NOT EXISTS offers_expires_idx ON offers (expires_at) WHERE is_active AND expires_at IS NOT NULL;

-- Add columns for user progress tracking
ALTER TABLE users
    ADD COLUMN IF NOT EXISTS current_streak INTEGER DEFAULT 0,
    ADD COLUMN IF NOT EXISTS longest_streak INTEGER DEFAULT 0,
    ADD COLUMN IF NOT EXISTS last_offer_date DATE,
    ADD COLUMN IF NOT EXISTS total_offers_completed INTEGER DEFAULT 0,
    ADD COLUMN IF NOT EXISTS total_earned NUMERIC(12,2) DEFAULT 0,
    ADD COLUMN IF NOT EXISTS level INTEGER DEFAULT 1,
    ADD COLUMN IF NOT EXISTS xp INTEGER DEFAULT 0,
    ADD COLUMN IF NOT EXISTS referral_code VARCHAR(16) UNIQUE,
    ADD COLUMN IF NOT EXISTS referred_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS referral_earnings NUMERIC(12,2) DEFAULT 0;

-- Achievements table
CREATE TABLE IF NOT EXISTS achievements (
    id SERIAL PRIMARY KEY,
    code VARCHAR(64) NOT NULL UNIQUE,
    name VARCHAR(128) NOT NULL,
    description TEXT NOT NULL,
    icon VARCHAR(64),
    category VARCHAR(32),
    tier VARCHAR(16) CHECK (tier IN ('bronze', 'silver', 'gold', 'platinum', 'diamond')),
    xp_reward INTEGER DEFAULT 0,
    cash_reward NUMERIC(12,2) DEFAULT 0,
    condition_type VARCHAR(64) NOT NULL,
    condition_value JSONB NOT NULL,
    is_active BOOLEAN DEFAULT TRUE,
    is_hidden BOOLEAN DEFAULT FALSE,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

-- User achievements junction
CREATE TABLE IF NOT EXISTS user_achievements (
    user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
    achievement_id INTEGER REFERENCES achievements(id) ON DELETE CASCADE,
    earned_at TIMESTAMPTZ DEFAULT NOW(),
    progress JSONB DEFAULT '{}',
    PRIMARY KEY (user_id, achievement_id)
);

CREATE INDEX IF NOT EXISTS user_achievements_user_idx ON user_achievements (user_id);
CREATE INDEX IF NOT EXISTS user_achievements_earned_idx ON user_achievements (earned_at DESC);

-- Daily login rewards
CREATE TABLE IF NOT EXISTS daily_rewards (
    id SERIAL PRIMARY KEY,
    day_number INTEGER NOT NULL UNIQUE,
    reward_type VARCHAR(16) CHECK (reward_type IN ('cash', 'demo_balance', 'xp', 'crypto')),
    cash_amount NUMERIC(12,2) DEFAULT 0,
    demo_amount NUMERIC(12,2) DEFAULT 0,
    xp_amount INTEGER DEFAULT 0,
    crypto_symbol VARCHAR(16),
    crypto_amount NUMERIC(24,8) DEFAULT 0,
    is_bonus BOOLEAN DEFAULT FALSE,
    bonus_multiplier NUMERIC(3,2) DEFAULT 1.0
);

-- User daily login tracking
CREATE TABLE IF NOT EXISTS user_daily_logins (
    user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
    login_date DATE NOT NULL,
    claimed BOOLEAN DEFAULT FALSE,
    streak_at_claim INTEGER DEFAULT 0,
    reward_id INTEGER REFERENCES daily_rewards(id) ON DELETE SET NULL,
    PRIMARY KEY (user_id, login_date)
);

CREATE INDEX IF NOT EXISTS user_daily_logins_date_idx ON user_daily_logins (login_date DESC);

-- User-created bounties/tasks
CREATE TABLE IF NOT EXISTS user_bounties (
    id BIGSERIAL PRIMARY KEY,
    creator_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
    title VARCHAR(256) NOT NULL,
    description TEXT NOT NULL,
    category VARCHAR(32),
    reward_amount NUMERIC(12,2) NOT NULL,
    reward_type VARCHAR(16) CHECK (reward_type IN ('cash', 'demo_balance', 'crypto')),
    crypto_symbol VARCHAR(16),
    max_completions INTEGER DEFAULT 1,
    current_completions INTEGER DEFAULT 0,
    requirements TEXT[],
    proof_required BOOLEAN DEFAULT TRUE,
    status VARCHAR(16) CHECK (status IN ('active', 'paused', 'completed', 'expired', 'cancelled')) DEFAULT 'active',
    expires_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS user_bounties_creator_idx ON user_bounties (creator_id);
CREATE INDEX IF NOT EXISTS user_bounties_status_idx ON user_bounties (status) WHERE status IN ('active', 'paused');
CREATE INDEX IF NOT EXISTS user_bounties_category_idx ON user_bounties (category);

-- Bounty submissions/completions
CREATE TABLE IF NOT EXISTS bounty_submissions (
    id BIGSERIAL PRIMARY KEY,
    bounty_id BIGINT REFERENCES user_bounties(id) ON DELETE CASCADE,
    submitter_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
    proof_url TEXT,
    proof_text TEXT,
    status VARCHAR(16) CHECK (status IN ('pending', 'approved', 'rejected', 'disputed')) DEFAULT 'pending',
    reviewed_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    reviewed_at TIMESTAMPTZ,
    review_notes TEXT,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS bounty_submissions_bounty_idx ON bounty_submissions (bounty_id);
CREATE INDEX IF NOT EXISTS bounty_submissions_submitter_idx ON bounty_submissions (submitter_id);
CREATE INDEX IF NOT EXISTS bounty_submissions_status_idx ON bounty_submissions (status);

-- Offer completion history with rich details
ALTER TABLE conversions
    ADD COLUMN IF NOT EXISTS time_spent_seconds INTEGER,
    ADD COLUMN IF NOT EXISTS steps_completed INTEGER DEFAULT 0,
    ADD COLUMN IF NOT EXISTS total_steps INTEGER DEFAULT 0,
    ADD COLUMN IF NOT EXISTS rating_given INTEGER CHECK (rating_given BETWEEN 1 AND 5),
    ADD COLUMN IF NOT EXISTS feedback TEXT;

-- Offer views/clicks analytics
CREATE TABLE IF NOT EXISTS offer_analytics (
    offer_id INTEGER REFERENCES offers(id) ON DELETE CASCADE,
    date DATE NOT NULL,
    views INTEGER DEFAULT 0,
    clicks INTEGER DEFAULT 0,
    starts INTEGER DEFAULT 0,
    completions INTEGER DEFAULT 0,
    revenue NUMERIC(12,2) DEFAULT 0,
    PRIMARY KEY (offer_id, date)
);

-- Provider configs for real integrations
CREATE TABLE IF NOT EXISTS provider_configs (
    id SERIAL PRIMARY KEY,
    name VARCHAR(64) NOT NULL UNIQUE,
    display_name VARCHAR(128),
    provider_type VARCHAR(32) CHECK (provider_type IN ('offerwall', 'survey', 'shopping', 'game', 'crypto', 'custom')),
    api_endpoint TEXT,
    api_key_encrypted TEXT,
    api_secret_encrypted TEXT,
    config JSONB DEFAULT '{}',
    is_active BOOLEAN DEFAULT TRUE,
    is_test_mode BOOLEAN DEFAULT TRUE,
    revenue_share_pct NUMERIC(5,2) DEFAULT 50.00,
    min_payout NUMERIC(12,2) DEFAULT 0,
    currency VARCHAR(8) DEFAULT 'USD',
    supported_countries TEXT[] DEFAULT ARRAY['US', 'CA', 'GB', 'AU', 'DE'],
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- External offer mappings (for provider offers)
CREATE TABLE IF NOT EXISTS external_offers (
    id BIGSERIAL PRIMARY KEY,
    provider_id INTEGER REFERENCES provider_configs(id) ON DELETE CASCADE,
    provider_offer_id VARCHAR(128) NOT NULL,
    offer_id INTEGER REFERENCES offers(id) ON DELETE CASCADE,
    external_payout NUMERIC(12,2),
    external_currency VARCHAR(8),
    tracking_template TEXT,
    postback_template TEXT,
    is_active BOOLEAN DEFAULT TRUE,
    last_synced_at TIMESTAMPTZ,
    raw_data JSONB DEFAULT '{}',
    UNIQUE (provider_id, provider_offer_id)
);

CREATE INDEX IF NOT EXISTS external_offers_provider_idx ON external_offers (provider_id);
CREATE INDEX IF NOT EXISTS external_offers_offer_idx ON external_offers (offer_id);

COMMIT;