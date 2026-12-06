-- 062: remove the affiliate payout ledger.
--
-- Referral earnings are credited directly to the referrer's balance when they accrue, so
-- this second, biweekly payout table is a leftover from the affiliate-task program. No code
-- reads or writes it any more, and keeping it would leave an offer-wall table in a casino-only
-- database.

BEGIN;

DROP TABLE IF EXISTS affiliate_payouts;

COMMIT;
