-- 060: wager-based 100-level VIP progression and persistent account settings.
--
-- Levels used to be a by-product of every XP source (deposits, offers, referrals, tips).
-- The casino progression is now exactly the amount a player has wagered: $0 at level 1 and
-- $10,000,000 at level 100. `total_wagered` is maintained from settled casino bets and is
-- backfilled here from the ledger of those bets.
--
-- The curve is deliberately top-heavy. `power(..., 3.2)` keeps the early levels reachable
-- while making Legend require the full eight figures. The GREATEST term guarantees a
-- strictly increasing threshold even where rounding would otherwise repeat a value.

BEGIN;

ALTER TABLE users
    ADD COLUMN IF NOT EXISTS total_wagered NUMERIC(16, 2) NOT NULL DEFAULT 0
        CHECK (total_wagered >= 0);

UPDATE users u
   SET total_wagered = COALESCE((
       SELECT SUM(ABS(cb.bet))
         FROM casino_bets cb
        WHERE cb.user_id = u.id
   ), 0);

-- The old level check was created inline by migration 043 and by an earlier runtime ALTER.
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_level_check;
ALTER TABLE users
    ADD CONSTRAINT users_level_check CHECK (level >= 1 AND level <= 100);

ALTER TABLE level_thresholds DROP CONSTRAINT IF EXISTS level_thresholds_level_check;
ALTER TABLE level_thresholds DROP CONSTRAINT IF EXISTS level_thresholds_pkey;
ALTER TABLE level_thresholds
    ADD CONSTRAINT level_thresholds_pkey PRIMARY KEY (level);
ALTER TABLE level_thresholds
    ADD CONSTRAINT level_thresholds_level_check CHECK (level >= 1 AND level <= 100);

-- Ten tiers of ten levels. Level 1 starts in Rookie; level 91 enters Legend.
DELETE FROM level_thresholds;
INSERT INTO level_thresholds (level, xp_required, tier, tier_min_level, tier_max_level)
SELECT
    l.level,
    GREATEST(
        l.level - 1,
        ROUND(10000000 * POWER((l.level - 1)::numeric / 99, 3.2))::bigint
    ) AS xp_required,
    CASE
        WHEN l.level <= 10 THEN 'Rookie'
        WHEN l.level <= 20 THEN 'Scout'
        WHEN l.level <= 30 THEN 'Ranger'
        WHEN l.level <= 40 THEN 'Outlaw'
        WHEN l.level <= 50 THEN 'Raider'
        WHEN l.level <= 60 THEN 'Marauder'
        WHEN l.level <= 70 THEN 'Captain'
        WHEN l.level <= 80 THEN 'Warlord'
        WHEN l.level <= 90 THEN 'Overlord'
        ELSE 'Legend'
    END AS tier,
    ((l.level - 1) / 10) * 10 + 1 AS tier_min_level,
    ((l.level - 1) / 10) * 10 + 10 AS tier_max_level
FROM generate_series(1, 100) AS l(level);

-- Put every existing player on the level their real wager volume earned.
UPDATE users u
   SET level = LEAST(100, GREATEST(1, (
       SELECT COUNT(*)
         FROM level_thresholds lt
        WHERE lt.xp_required <= u.total_wagered
   )));

-- A level reward can be claimed once per level, so the claim row records which level it
-- paid for. Older rows have no level and simply count as already settled.
ALTER TABLE reward_claims ADD COLUMN IF NOT EXISTS level INTEGER;
CREATE UNIQUE INDEX IF NOT EXISTS reward_claims_user_level_idx
    ON reward_claims (user_id, level)
    WHERE level IS NOT NULL;

-- ---------------------------------------------------------------------------
-- Privacy and notification preferences
-- ---------------------------------------------------------------------------

ALTER TABLE users
    ADD COLUMN IF NOT EXISTS privacy_show_bets BOOLEAN NOT NULL DEFAULT TRUE,
    ADD COLUMN IF NOT EXISTS privacy_show_stats BOOLEAN NOT NULL DEFAULT TRUE,
    ADD COLUMN IF NOT EXISTS notify_deposits BOOLEAN NOT NULL DEFAULT TRUE,
    ADD COLUMN IF NOT EXISTS notify_wins BOOLEAN NOT NULL DEFAULT TRUE,
    ADD COLUMN IF NOT EXISTS notify_system BOOLEAN NOT NULL DEFAULT TRUE,
    ADD COLUMN IF NOT EXISTS notify_chat BOOLEAN NOT NULL DEFAULT TRUE,
    ADD COLUMN IF NOT EXISTS totp_secret TEXT,
    ADD COLUMN IF NOT EXISTS totp_enabled BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS totp_verified_at TIMESTAMPTZ;

-- Linked sign-in identities. A provider can only be linked once per account. The account
-- label is the masked address/username shown in Settings; it is never used as a credential.
CREATE TABLE IF NOT EXISTS linked_accounts (
    id BIGSERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    provider VARCHAR(16) NOT NULL CHECK (provider IN ('google', 'x', 'wallet')),
    account_label VARCHAR(160) NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (user_id, provider)
);
CREATE INDEX IF NOT EXISTS linked_accounts_user_idx ON linked_accounts (user_id);

-- Chat moderation list. Both sides reference real accounts, and a user cannot block
-- themselves.
CREATE TABLE IF NOT EXISTS blocked_users (
    id BIGSERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    blocked_user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (user_id, blocked_user_id),
    CHECK (user_id <> blocked_user_id)
);
CREATE INDEX IF NOT EXISTS blocked_users_user_idx ON blocked_users (user_id, created_at DESC);

COMMIT;
