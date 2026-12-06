-- Weekly race: leaderboard payouts.
--
-- Points are not stored. A player's score is the dollars they wagered in the week, read
-- from `casino_bets`, so every game that can settle a bet is counted without adding a
-- second counter that can drift or stop incrementing.
--
-- `weekly_race_settlements` is both the record of what was paid and the guard that stops
-- the same week being paid twice: `period_key` is the Monday that opened the week, and the
-- service inserts it inside the payout transaction.

CREATE TABLE IF NOT EXISTS weekly_race_settlements (
    period_key TEXT PRIMARY KEY,
    prize_pool NUMERIC(14,2) NOT NULL,
    total_points BIGINT NOT NULL DEFAULT 0,
    winners INTEGER NOT NULL DEFAULT 0,
    settled_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS weekly_race_payouts (
    id BIGSERIAL PRIMARY KEY,
    period_key TEXT NOT NULL,
    user_id BIGINT NOT NULL,
    rank INTEGER NOT NULL,
    points BIGINT NOT NULL,
    amount NUMERIC(14,2) NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (period_key, user_id)
);

CREATE INDEX IF NOT EXISTS weekly_race_payouts_period_idx
    ON weekly_race_payouts (period_key, rank);

CREATE INDEX IF NOT EXISTS weekly_race_payouts_user_idx
    ON weekly_race_payouts (user_id, created_at DESC);
