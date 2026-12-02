-- 037: tipping between accounts
--
-- A tip is money moved from one balance to another inside this app, with no withdrawal, no provider
-- and no payout address. That is the whole difference from a withdrawal, and it is why it gets its
-- own table rather than being a withdrawal to a wallet we happen to control.
--
-- The two directions are stored as two rows in `balance_transactions` rather than one, because
-- that table is the account's own history and a reader looking at either party must be able to
-- see what happened to them without knowing that a transfer exists. The pairing is `tip_id`, which
-- is why the unique constraint on it is partial: a send has exactly one outgoing row and a receive
-- has exactly one incoming row, and neither may ever appear twice.
--
-- `status` is here rather than inferred, because a tip is the one transfer in this app that can
-- fail after the sender's row is written: the recipient has to exist and have a usable balance, and
-- a credit that cannot land must be recorded as failed rather than silently dropped. There is no
-- pending state because there is no provider to wait for -- the transfer is one database
-- transaction, so it either happens or it does not.
--
-- The send row is written before the credit, deliberately. If the credit fails the send is already
-- recorded as failed, which is the state a support conversation needs to start from; the reverse
-- order would leave a balance credited with no explanation anywhere on the other account.
CREATE TABLE IF NOT EXISTS tips (
    id BIGSERIAL PRIMARY KEY,
    sender_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    recipient_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    amount NUMERIC(12, 2) NOT NULL CHECK (amount > 0),
    -- Only `completed` and `failed`. See the note above on why there is no pending state.
    status TEXT NOT NULL DEFAULT 'completed' CHECK (status IN ('completed', 'failed')),
    failure_reason TEXT,
    note TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    -- A tip is instant and final: there is no provider to wait for and nothing to cancel, because
    -- the money has already moved between two internal balances in the same transaction. Clawing
    -- one back would need a reversal entry in both accounts' histories, which is a different
    -- feature and is not implied by having this column.
    settled_at TIMESTAMPTZ
);

-- The sender's history row. `transaction_type` needed `tip` added to its CHECK, which is why this
-- is a migration rather than a code change.
--
-- The existing check is found by its *definition* rather than by name. Postgres auto-generates
-- `balance_transactions_transaction_type_check` for a `CHECK (transaction_type IN (...))`, so an
-- earlier version of this file guarded on `IF NOT EXISTS (SELECT ... WHERE conname = ...)`. That
-- guard is always true -- the row always exists -- so it skipped the work every time, the two new
-- types were never added, and the first tip died on a constraint violation at the ledger insert
-- with nothing in the logs naming the column. It also dropped `chargeback` from the list, which
-- the table's own definition already carried.
DO $$
DECLARE
    target TEXT;
BEGIN
    SELECT quote_ident(conname) INTO target
      FROM pg_constraint
     WHERE conrelid = 'balance_transactions'::regclass
       AND contype = 'c'
       AND pg_get_constraintdef(oid) LIKE '%transaction_type%'
     LIMIT 1;

    IF target IS NOT NULL THEN
        EXECUTE 'ALTER TABLE balance_transactions DROP CONSTRAINT ' || target;
    END IF;

    ALTER TABLE balance_transactions
        ADD CONSTRAINT balance_transactions_transaction_type_check
        CHECK (transaction_type IN ('conversion', 'chargeback', 'withdrawal', 'deposit', 'refund', 'adjustment', 'tip', 'tip_received'));
END $$;

-- One outgoing row per tip. Partial, so a tip can never produce two debits however the endpoint
-- is retried.
CREATE UNIQUE INDEX IF NOT EXISTS tips_send_unique ON balance_transactions ((source_id))
    WHERE transaction_type = 'tip' AND source_id LIKE 'tip:%';

-- And one incoming row. Separate, because the constraint is on a different column of the same
-- table and the first one says nothing about this side.
CREATE UNIQUE INDEX IF NOT EXISTS tips_receive_unique ON balance_transactions ((source_id))
    WHERE transaction_type = 'tip_received' AND source_id LIKE 'tip:%';

-- The index the recipient's history reads. Without it, "what have I been tipped" is a sequential
-- scan of every ledger row in the database.
CREATE INDEX IF NOT EXISTS balance_transactions_tip_lookup
    ON balance_transactions (user_id, transaction_type, created_at DESC);

-- The sender's tip history, which the panel pages through newest-first.
CREATE INDEX IF NOT EXISTS tips_sender_idx ON tips (sender_id, created_at DESC);

-- The recipient's, for the reverse view. Separate from the above because the two sides are
-- looked up independently and a composite index leading with `sender_id` cannot serve a query
-- that filters on `recipient_id`.
CREATE INDEX IF NOT EXISTS tips_recipient_idx ON tips (recipient_id, created_at DESC);

COMMIT;