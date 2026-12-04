-- 045: platform-wide gambling limits.
--
-- Stores the operator-controlled limits for deposits, withdrawals, and wagering.
-- A single row holds the current limits; upsert semantics keep one canonical set.

BEGIN;

CREATE TABLE IF NOT EXISTS gambling_limits (
    id             INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
    min_deposit    NUMERIC(12, 2) NOT NULL DEFAULT 0     CHECK (min_deposit >= 0),
    min_withdrawal NUMERIC(12, 2) NOT NULL DEFAULT 0     CHECK (min_withdrawal >= 0),
    max_withdrawal NUMERIC(12, 2) NOT NULL DEFAULT 10000 CHECK (max_withdrawal >= 0),
    daily_wager    NUMERIC(12, 2) NOT NULL DEFAULT 0     CHECK (daily_wager >= 0),
    weekly_wager   NUMERIC(12, 2) NOT NULL DEFAULT 0     CHECK (weekly_wager >= 0),
    cooldown_secs  INTEGER NOT NULL DEFAULT 0            CHECK (cooldown_secs >= 0 AND cooldown_secs <= 3600),
    updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO gambling_limits (id, min_deposit, min_withdrawal, max_withdrawal, daily_wager, weekly_wager, cooldown_secs)
VALUES (1, 0, 0, 10000, 0, 0, 0)
ON CONFLICT (id) DO NOTHING;

COMMIT;
