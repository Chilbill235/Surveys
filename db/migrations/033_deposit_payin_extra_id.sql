-- Deposits: the provider's destination tag or memo, when the chain routes by one.
--
-- XRP Ledger and TON will not deliver funds on the address alone -- the tag is part of the
-- delivery, and a payment sent without it lands at the exchange's shared address with nothing
-- connecting it to an order. NOWPayments reports it as `payin_extra_id` and the deposit flow
-- already reads and writes it.
--
-- This column existed in the running database before any migration created it, so every other
-- table in the schema was covered by a file in this directory and this one was not. That is the
-- worst shape a schema difference can take: invisible locally, because the column is there, and
-- a failed INSERT or UPDATE for every crypto deposit on the first deploy against a clean
-- database. Found by comparing `information_schema` against these files rather than by reading
-- the code, because reading the code only shows that the column is used -- never that nothing
-- adds it.
--
-- `ADD COLUMN IF NOT EXISTS` rather than `CREATE TABLE IF NOT EXISTS`: the table already exists
-- and the migration runner applies files in filename order, so the only thing this needs to get
-- right is being a no-op on a database that already has the column.
--
-- `TEXT` and nullable, matching how the response handler stores it. The provider sends it for
-- some networks and omits it for others, and a value it did not send cannot be represented by
-- anything else.
ALTER TABLE deposits
    ADD COLUMN IF NOT EXISTS payin_extra_id TEXT;

COMMENT ON COLUMN deposits.payin_extra_id IS
    'Destination tag or memo the provider assigned to this deposit. Required for delivery on chains that route by one (XRP, TON); the address alone is insufficient there.';