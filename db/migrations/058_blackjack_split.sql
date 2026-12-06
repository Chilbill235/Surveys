-- 058: split hands for blackjack.
--
-- A round used to be exactly one player hand. Splitting creates two or more hands that
-- share one dealer and one seed, so the complete set is stored as JSON rather than being
-- spread across a child table that would need its own settlement transaction.
--
-- `player` and `dealer` stay in place: they are the first hand and the dealer, still used
-- by the history page and by any hand opened before this migration.

BEGIN;

ALTER TABLE casino_blackjack_hands
    ADD COLUMN IF NOT EXISTS hands JSONB,
    ADD COLUMN IF NOT EXISTS active_index INTEGER NOT NULL DEFAULT 0;

COMMIT;
