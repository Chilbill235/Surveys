-- 057: casino rounds settle in the currency the player selected.
--
-- A bet has always been priced in USD: the table limits, XP and history are dollar figures. The
-- selected wallet currency changes the ledger the stake comes out of and the payout goes back
-- into, so the round records that currency and the coins moved. `coin_rate` is coins per USD at
-- the moment of the stake; using the same rate for the payout keeps a win from being worth more
-- or fewer coins than the stake because a balance read changed in between.

ALTER TABLE casino_bets
    ADD COLUMN IF NOT EXISTS currency TEXT NOT NULL DEFAULT 'USD',
    ADD COLUMN IF NOT EXISTS coin_bet NUMERIC(24, 8) NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS coin_payout NUMERIC(24, 8) NOT NULL DEFAULT 0;

ALTER TABLE casino_blackjack_hands
    ADD COLUMN IF NOT EXISTS currency TEXT NOT NULL DEFAULT 'USD',
    ADD COLUMN IF NOT EXISTS coin_rate NUMERIC(24, 12) NOT NULL DEFAULT 1;
