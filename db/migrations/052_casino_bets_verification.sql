-- 052: add verification fields and sequential bet number to casino_bets.
--
-- Stores server_seed, client_seed, nonce for provably-fair verification.
-- Adds bet_number for sitewide sequential numbering starting from 0.

BEGIN;

ALTER TABLE casino_bets
    ADD COLUMN IF NOT EXISTS server_seed  TEXT,
    ADD COLUMN IF NOT EXISTS client_seed  TEXT,
    ADD COLUMN IF NOT EXISTS nonce        TEXT,
    ADD COLUMN IF NOT EXISTS bet_number   BIGINT;

-- Backfill bet_number with sequential ordering by created_at
-- (Row_number - 1 to start from 0)
WITH numbered AS (
    SELECT id, ROW_NUMBER() OVER (ORDER BY created_at ASC) - 1 AS rn
    FROM casino_bets
    WHERE bet_number IS NULL
)
UPDATE casino_bets cb
SET bet_number = n.rn
FROM numbered n
WHERE cb.id = n.id;

-- Ensure future bets get sequential numbers
CREATE SEQUENCE IF NOT EXISTS casino_bets_bet_number_seq;

ALTER TABLE casino_bets
    ALTER COLUMN bet_number SET DEFAULT nextval('casino_bets_bet_number_seq');

COMMIT;