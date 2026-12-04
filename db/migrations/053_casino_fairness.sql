-- 053: provably-fair seed commitments, stored seed hashes, and unique round numbers.
--
-- The original verification migration (052) created the bet-number sequence *after*
-- backfilling existing rows, so the sequence started at 1 while numbers 1..N already
-- existed. New rounds reused old numbers, and a verifier asking for "round 4" could get
-- either of two different bets. This migration renumbers every round once, then moves the
-- sequence past the highest assigned number and makes the column unique.
--
-- It also adds the commitment half of commit/reveal fairness. A seed is generated before a
-- bet, its SHA-256 hash is shown to the player, and the seed itself is only revealed after
-- the bet settles. `casino_seed_commits` holds the unrevealed seed; `casino_bets` holds the
-- hash that was committed to, so a later verifier can prove the seed did not change.

BEGIN;

ALTER TABLE casino_bets
    ADD COLUMN IF NOT EXISTS server_seed_hash TEXT;

-- One stable, gap-free number per settled round, in the order the rounds happened.
WITH numbered AS (
    SELECT id, ROW_NUMBER() OVER (ORDER BY created_at ASC, id ASC) - 1 AS rn
    FROM casino_bets
)
UPDATE casino_bets cb
SET bet_number = n.rn
FROM numbered n
WHERE cb.id = n.id;

-- setval(..., false) makes the *next* nextval() return exactly this value. With an empty
-- table that is 0, so the first round is round 0.
SELECT setval(
    'casino_bets_bet_number_seq',
    COALESCE((SELECT MAX(bet_number) FROM casino_bets), -1) + 1,
    false
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_casino_bets_bet_number
    ON casino_bets (bet_number);

CREATE TABLE IF NOT EXISTS casino_seed_commits (
    id               BIGSERIAL PRIMARY KEY,
    user_id          BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    server_seed      TEXT NOT NULL,
    server_seed_hash TEXT NOT NULL,
    client_seed      TEXT NOT NULL,
    nonce            TEXT NOT NULL,
    used_bet_number  BIGINT,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    revealed_at      TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_casino_seed_commits_user
    ON casino_seed_commits (user_id, created_at DESC);

-- The "find an unused commitment for this user" query is the hot path.
CREATE INDEX IF NOT EXISTS idx_casino_seed_commits_open
    ON casino_seed_commits (user_id)
    WHERE used_bet_number IS NULL;

COMMIT;
