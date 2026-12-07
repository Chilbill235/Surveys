-- 065: Cross the Road as a round, not a single shot.
--
-- The game used to resolve the whole lane sequence at bet time, so the player had chosen a
-- cash-out lane before the first step and the reveal could only replay a result that was
-- already paid. That is why the runner moved on its own. A round now holds the stake until
-- the player stops, and each step asks the server for the next lane.
--
-- The seed is generated when the round opens and revealed only when it settles, so the lane
-- sequence is fixed before the first step and cannot depend on when the player cashes out.
-- One row per in-flight round; the settled round lands in `casino_bets` like every other game.

BEGIN;

CREATE TABLE IF NOT EXISTS casino_cross_road_rounds (
    id BIGSERIAL PRIMARY KEY,
    user_id BIGINT NOT NULL,
    bet NUMERIC(18, 2) NOT NULL,
    currency TEXT NOT NULL DEFAULT 'USD',
    rate NUMERIC(24, 10) NOT NULL DEFAULT 1,
    coin_bet NUMERIC(24, 10) NOT NULL DEFAULT 0,
    mode TEXT NOT NULL DEFAULT 'medium',
    server_seed TEXT NOT NULL,
    server_seed_hash TEXT NOT NULL,
    client_seed TEXT NOT NULL,
    nonce TEXT NOT NULL,
    step INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'active',
    payout NUMERIC(18, 2) NOT NULL DEFAULT 0,
    bet_number BIGINT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- One active round per player. A second start has to settle the first, never shadow it.
CREATE UNIQUE INDEX IF NOT EXISTS casino_cross_road_rounds_one_active
    ON casino_cross_road_rounds (user_id)
    WHERE status = 'active';

CREATE INDEX IF NOT EXISTS casino_cross_road_rounds_user_status
    ON casino_cross_road_rounds (user_id, status);

COMMIT;
