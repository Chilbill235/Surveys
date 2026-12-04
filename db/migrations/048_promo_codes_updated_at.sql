-- 048: track when a promo code last changed so an open page can repaint live.
--
-- The live `/updates` poll derives its version from `updated_at` timestamps. The
-- owner console can flip a promo code's active flag or change its uses at any
-- time, and without a timestamp on the row that change was invisible to the poll:
-- it answered 304 and the open wallet/account page kept showing the old status
-- until a reload. Adding `updated_at` (and bumping it on every write) makes a
-- promo change move the version, so the change is applied in real time.

BEGIN;

ALTER TABLE promo_codes
    ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

COMMIT;