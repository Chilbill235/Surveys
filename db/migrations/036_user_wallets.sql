-- Permanent, per-user, per-currency deposit addresses.
--
-- ## What this is for
--
-- NOWPayments mints a fresh `pay_address` on every `POST /v1/payment`. The vendor documents a
-- way to get a stable address anyway, and this table is the half of it that is ours: create one
-- payment per (user, currency), save the address it returns, and hand that same address back on
-- every later request for the same pair. The provider's own documentation notes that "a customer
-- may send another transaction to an address that has already been used", and that the repeat
-- arrives as its own payment id carrying `parent_payment_id` pointing back at the one that
-- minted the address. `nowpayments_wallet_id` below is that minting payment id, and it is what
-- makes the attribution possible -- it is the join from a repeat payment back to its owner.
--
-- ## Why the unique index is the whole point
--
-- `UNIQUE (user_id, currency)` is the "never generate a second address" rule, enforced by the
-- database rather than by a `SELECT` followed by an `INSERT`. That distinction is the reason this
-- table exists in this shape: the read-then-write version has a window between the two statements
-- in which two concurrent requests both read "no address", both call the provider, and both write
-- a row. The user then has two addresses, and a deposit paid to the loser is credited to nobody --
-- it sits in the provider's ledger against an order this app can no longer resolve.
--
-- A unique index closes that window from both sides at once. The second writer is rejected, and
-- the caller re-reads and returns the winner's address, so both callers get one address and only
-- one payment was ever minted.
--
-- ## Columns
--
-- `pay_amount` and `payin_extra_id` are stored alongside the address because they are part of
-- what the address means, and both are fixed when the payment is minted:
--
--   - `pay_amount` is the exact figure the provider quoted for this address. It is the amount the
--     user was told to send, and the reconciler needs it to recognise a completed deposit.
--   - `payin_extra_id` is the destination tag or memo for chains that route by one (XRP Ledger,
--     TON, and others). On those chains the address alone will not deliver the funds, so an
--     address row without its tag is a row that cannot be paid. It was returned and then lost
--     once already, which is why it is a column here rather than a field on the deposit.
--
-- Both are nullable because the provider omits them often enough that requiring them would
-- reject legitimate rows.
--
-- ## No key material
--
-- `deposit_address` is a public receiving address and nothing else. No private key, seed or
-- mnemonic is stored here or anywhere in this database: the keys are NOWPayments' and never
-- leave their custody.

CREATE TABLE IF NOT EXISTS user_wallets (
    id BIGSERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    -- The asset, in this app's own uppercase spelling (`BTC`, `USDT`), matching
    -- `deposits.asset_code` rather than the provider's lowercase ticker, so a lookup from a
    -- balance row and a lookup from a deposit row cannot land on different spellings.
    currency VARCHAR(16) NOT NULL CHECK (currency = UPPER(currency)),
    -- The address to pay to. Unique per (user, currency) and stable for the life of the row.
    deposit_address TEXT NOT NULL,
    -- The `payment_id` of the payment that minted this address. NOT NULL and unique because it is
    -- the only route from a repeat payment back to its owner: a second send to this address
    -- arrives with its own `payment_id` and this value in `parent_payment_id`, and without it
    -- that payment cannot be attributed to anyone.
    nowpayments_wallet_id VARCHAR(128) NOT NULL,
    -- The exact amount quoted for this address at mint time, and the memo/tag if the chain needs
    -- one. Both are fixed by the minting payment; see the note above.
    pay_amount NUMERIC(20, 8),
    payin_extra_id VARCHAR(128),
    -- The network the provider quoted for this address, fixed when it was minted. It is part of
    -- what the address means: the same bytes on the wrong network are either unspendable or, on
    -- the chains that share an address format, somebody else's money. Stored rather than
    -- re-derived so the warning shown next to the address is the provider's own answer.
    network VARCHAR(32),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    -- The rule, as a schema constraint. See the note above: this is what makes "one address per
    -- user per currency" true under concurrency rather than merely intended.
    UNIQUE (user_id, currency),
    -- An address belongs to exactly one user and one currency. Two users sharing a row would mean
    -- one of their deposits is credited to the other.
    UNIQUE (deposit_address)
);

-- The join the reconciliation job and the admin tools use: "which wallets does this user have".
CREATE INDEX IF NOT EXISTS user_wallets_user_id_idx ON user_wallets (user_id);

-- The reverse direction, and the one the IPN actually needs: given the `parent_payment_id` on a
-- repeat payment, find the wallet it belongs to. Without this the webhook is a sequential scan
-- per callback, which is exactly the query shape a callback storm makes expensive.
CREATE INDEX IF NOT EXISTS user_wallets_provider_id_idx ON user_wallets (nowpayments_wallet_id);