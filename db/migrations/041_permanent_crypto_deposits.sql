-- Permanent crypto deposit ledger fields for repeated deposits & full auditability.
--
-- Adds parent_payment_id, user_wallet_id, usd_credited, and raw_payload to `deposits`
-- so every settled deposit to a permanent `user_wallets` address records:
--   - `provider_payment_id` (UNIQUE) to prevent double-crediting on IPN retries
--   - `parent_payment_id` (indexed) linking repeated deposits back to initial minting payment
--   - `user_wallet_id` (indexed) referencing `user_wallets(id)`
--   - `actually_paid` (exact crypto amount received, already added in migration 026)
--   - `usd_credited` (exact USD amount credited from live crypto-to-USD rate)
--   - `raw_payload` (JSONB of the raw IPN payload for audit/debugging)

BEGIN;

ALTER TABLE deposits ADD COLUMN IF NOT EXISTS parent_payment_id VARCHAR(128);
ALTER TABLE deposits ADD COLUMN IF NOT EXISTS user_wallet_id BIGINT REFERENCES user_wallets(id) ON DELETE SET NULL;
ALTER TABLE deposits ADD COLUMN IF NOT EXISTS usd_credited NUMERIC(20, 8);
ALTER TABLE deposits ADD COLUMN IF NOT EXISTS raw_payload JSONB;

CREATE INDEX IF NOT EXISTS deposits_parent_payment_id_idx
    ON deposits (parent_payment_id)
    WHERE parent_payment_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS deposits_user_wallet_id_idx
    ON deposits (user_wallet_id)
    WHERE user_wallet_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS user_wallets_pay_address_idx
    ON user_wallets (deposit_address);

COMMIT;
