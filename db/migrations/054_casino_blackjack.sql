-- 054: playable blackjack hands.
--
-- Blackjack is the one table game here that cannot be settled in a single request: the
-- player hits, stands, or doubles after the deal. This table holds the in-flight hand so
-- the shoe, the bet, and the committed seed survive across those requests, and so the
-- settled hand can be written to `casino_bets` with the same verification data as every
-- other game.
--
-- The seed is generated before the deal and stored with the hand; its hash is what the
-- player sees. On settlement the hand row records the bet number of the settled round and
-- `casino_bets` keeps the revealed seed, so a blackjack round verifies like the rest.

BEGIN;

CREATE TABLE IF NOT EXISTS casino_blackjack_hands (
    id BIGSERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    bet NUMERIC(14,2) NOT NULL,
    total_wager NUMERIC(14,2) NOT NULL,
    server_seed TEXT NOT NULL,
    server_seed_hash TEXT NOT NULL,
    client_seed TEXT NOT NULL,
    nonce TEXT NOT NULL,
    commit_id BIGINT,
    deck_index INTEGER NOT NULL DEFAULT 0,
    player JSONB NOT NULL DEFAULT '[]'::jsonb,
    dealer JSONB NOT NULL DEFAULT '[]'::jsonb,
    actions JSONB NOT NULL DEFAULT '[]'::jsonb,
    status TEXT NOT NULL DEFAULT 'player',
    bet_number INTEGER,
    payout NUMERIC(14,2),
    multiplier NUMERIC(10,2),
    win BOOLEAN,
    push BOOLEAN,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_casino_blackjack_user_status
    ON casino_blackjack_hands (user_id, status);

COMMIT;
