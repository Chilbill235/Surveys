-- The payment provider's customer identity, kept locally.
--
-- NOWPayments' Payment API has no customer object. A payment carries `order_id` and
-- `order_description` and nothing else about who paid, and the OpenAPI spec has no
-- `/v1/customer` path. Their Customer Management product (Custody sub-partners) does have
-- accounts, but:
--
--   * the only identity field is `name` -- "a unique user identifier ... but NOT an email";
--   * a `POST /v1/sub-partner/payment` deposit lands in that sub-account's own custody
--     balance, not the master balance this app credits and pays withdrawals from;
--   * it needs JWT credentials and Extended Custody enabled on the merchant account.
--
-- So the record of who the payer is lives here, created the first time they deposit and not
-- rewritten afterwards: it is who they were when they first paid, which is the version a
-- support query or a provider dispute needs. `provider_customer_id` is filled in when a
-- sub-partner has been created for them (requires `NOWPAYMENTS_CUSTOMERS=true`), and its
-- absence is a normal state rather than an error.
--
-- The snapshot columns are deliberately not read through a join to `users`: an email or a
-- username can be changed later, and the point of this row is what they were at first deposit.

BEGIN;

CREATE TABLE IF NOT EXISTS nowpayments_customers (
    user_id BIGINT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    -- The provider's only identity field. Unique per player, 30 characters max, never an email.
    customer_name VARCHAR(30) NOT NULL,
    provider_customer_id VARCHAR(64),
    status TEXT NOT NULL DEFAULT 'pending',
    last_error TEXT,
    email TEXT,
    username TEXT,
    display_name TEXT,
    first_deposit_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    -- When the provider last accepted (or last answered about) this customer. Used as a
    -- cooldown so a merchant account without Extended Custody is not asked again on every
    -- deposit.
    attempted_at TIMESTAMPTZ,
    synced_at TIMESTAMPTZ
);

ALTER TABLE nowpayments_customers DROP CONSTRAINT IF EXISTS nowpayments_customers_status_check;
ALTER TABLE nowpayments_customers
    ADD CONSTRAINT nowpayments_customers_status_check
    CHECK (status IN ('pending', 'created', 'disabled', 'unavailable', 'failed'));

CREATE UNIQUE INDEX IF NOT EXISTS nowpayments_customers_provider_id_idx
    ON nowpayments_customers (provider_customer_id)
    WHERE provider_customer_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS nowpayments_customers_status_idx
    ON nowpayments_customers (status, updated_at DESC);

COMMIT;
