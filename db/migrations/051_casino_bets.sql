-- 051: casino game history.
--
-- Every settled round (one bet -> one result) is recorded so the player can review
-- past plays and a round can be audited against its provably-fair seed/nonce.

BEGIN;

CREATE TABLE IF NOT EXISTS casino_bets (
    id          BIGSERIAL PRIMARY KEY,
    user_id     BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    game        TEXT NOT NULL,
    bet         NUMERIC(18, 8) NOT NULL,
    payout      NUMERIC(18, 8) NOT NULL DEFAULT 0,
    multiplier  NUMERIC(18, 8) NOT NULL DEFAULT 0,
    win         BOOLEAN NOT NULL DEFAULT FALSE,
    detail      JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_casino_bets_user ON casino_bets (user_id, created_at DESC);

COMMIT;