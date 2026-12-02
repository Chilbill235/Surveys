-- Lets a user cancel a deposit they started but never paid.
--
-- The status column has always been closed to exactly five values: pending, confirming, confirmed,
-- failed, expired. Cancellation did not fit in any of them, and each candidate was wrong in a way
-- that would have surfaced in the interface:
--
--   expired   the deposit did not lapse, the user stopped it deliberately. Labelling a cancel as
--             an expiry reports a cause that did not happen, and it would also arm the
--             "your deposit expired" notice and email for a row nobody should be told to worry
--             about.
--   failed    worse. It asserts the provider tried and rejected a payment that was never made.
--   pending   a lie about progress. A cancelled address stays cancelled; leaving it `pending`
--             makes the reused-deposit lookup in `paymentController` hand the abandoned address
--             back to the next request for that asset.
--
-- So the constraint widens by one value rather than the code lying in one of the five.
--
-- Written as DROP-then-ADD rather than an inline `IN` list edit: there is no ALTER CONSTRAINT for
-- a CHECK, and re-stating the full list is the only way to change one. The other four values are
-- reproduced exactly so this migration can only ever add `cancelled` and cannot quietly drop
-- another status if the original definition is ever edited.
ALTER TABLE deposits DROP CONSTRAINT IF EXISTS deposits_status_check;

ALTER TABLE deposits
    ADD CONSTRAINT deposits_status_check
    CHECK (status IN ('pending', 'confirming', 'confirmed', 'failed', 'expired', 'cancelled'));

-- Cancellation is a terminal state, so it should carry the moment it happened, the way `credited_at`
-- marks the moment a deposit succeeded. Nullable, because the four original statuses do not all
-- have a terminal timestamp and this column must not force one on them.
ALTER TABLE deposits
    ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ;

-- The list queries filter and sort by recency; a cancelled row is read as often as any other, and
-- without this a cancellation would not move the deposit history the way any other write does.
CREATE INDEX IF NOT EXISTS deposits_user_status_idx
    ON deposits (user_id, status);