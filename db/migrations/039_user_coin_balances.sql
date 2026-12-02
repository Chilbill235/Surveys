-- 039: per-coin holdings
--
-- What the account holds of each coin, as a running total, and what the provider credited for it.
--
-- Why this is not derived from `deposits` on every read:
--
--   - `deposits` rows are receipts, not balances. A reader who made six deposits of the same coin
--     has six rows and one holding, and the header's cluster wants the one. Aggregating on every
--     balance read would put a `GROUP BY` over the whole deposit history in the path of the header
--     on every page load.
--   - The USD figure is not `SUM(deposits.amount)`. That is what the app *credited*, and for a coin
--     it is the only number here that is not a market rate -- which matters, because this
--     application has no exchange-rate source and inventing one would print a figure that moves
--     between loads. Hence `fiat_amount`, populated at credit time and stored.
--
-- Primary key on (user_id, asset_code) rather than an id, so "the holding in BTC" is one row by
-- construction and two concurrent credits for the same coin both land rather than one silently
-- replacing the other. The upsert that maintains it is additive.
--
-- `fiat_amount` is nullable and defaults to null rather than 0: "no rate was ever established for
-- this coin" and "this coin is worth nothing" are different facts, and the list renders them
-- differently.
--
-- Backfilled from the deposits that have already been credited, so an account with history does
-- not start at zero. The provider figure is used rather than the app's own amount, because the
-- provider's is the number that actually reached the balance.
CREATE TABLE IF NOT EXISTS user_coin_balances (
    user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    asset_code TEXT NOT NULL,
    -- NUMERIC(24, 8): coin quantities run to eight decimal places and eight is what the providers
    -- quote. NUMERIC(12, 2) would silently round a Bitcoin balance to cents.
    amount NUMERIC(24, 8) NOT NULL DEFAULT 0 CHECK (amount >= 0),
    -- What the provider credited, in USD, summed. Null until a credit establishes a rate for this
    -- coin for this account.
    fiat_amount NUMERIC(18, 2),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (user_id, asset_code)
);

-- The header cluster lists every coin the deployment offers and looks each one up. Without this
-- that read is a scan of the table per coin on every page load.
CREATE INDEX IF NOT EXISTS user_coin_balances_user_idx ON user_coin_balances (user_id);

-- Backfill from the deposits already credited. `SUM` per (user, asset) because an account has
-- many deposit rows and one holding, and `MAX(updated_at)` rather than `NOW()` so a row that
-- predates this migration does not claim to have been touched today.
INSERT INTO user_coin_balances (user_id, asset_code, amount, fiat_amount, updated_at)
SELECT
    user_id,
    UPPER(asset_code),
    SUM(COALESCE(actually_paid, pay_amount, 0)),
    SUM(amount),
    MAX(COALESCE(credited_at, created_at))
FROM deposits
WHERE status = 'confirmed' AND asset_code IS NOT NULL
GROUP BY user_id, UPPER(asset_code)
ON CONFLICT (user_id, asset_code) DO NOTHING;

COMMIT;