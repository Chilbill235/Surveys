-- 036: a column for referral earnings, so the Affiliates panel can show the real number
--
-- Migration 035 deliberately left no earnings column: "a balance column that is always zero
-- would be a promise this file cannot keep." That is still true, and this migration does not
-- change it. What it does is give the number a place to live so the panel can render it from
-- the database rather than hardcoding a string.
--
-- The reasoning is about honesty, not optimism. A panel that shows "Total Earned" needs a
-- value to show, and a value that is written nowhere is a value that will silently disagree
-- with whatever the page says. Two ways that went wrong in the past:
--
--   - the panel said "you earn nothing today" in prose and showed no figure at all, which reads
--     as a feature that is not finished rather than one that is deliberately not paid;
--   - a figure hardcoded in the markup, which would keep reading $0.00 forever even if a payout
--     was wired up and somebody earned a cent -- the page would be lying and nobody would know.
--
-- This column is read by the profile endpoint and written by nothing. It stays 0.00 until a
-- payout is actually implemented, at which point the writer is one place to change and the
-- panel is already showing the right shape. The column's existence is the part that matters
-- today; the zero is the honest answer today.
--
-- NOT NULL with a default, rather than nullable: a nullable column invites the reader to wonder
-- whether the null means "zero" or "unknown", and here they are the same thing by policy.
ALTER TABLE users
    ADD COLUMN IF NOT EXISTS referral_earnings NUMERIC(12, 2) NOT NULL DEFAULT 0.00;

-- Indexed alongside `referred_by` so the panel's "who have I referred" list is a single indexed
-- lookup. The index on `referred_by` itself already exists (migration 035); this one serves the
-- ordered list, which sorts by signup date and paginates.
CREATE INDEX IF NOT EXISTS users_referred_by_signup_idx ON users (referred_by, created_at DESC);

COMMIT;