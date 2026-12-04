-- 044: eligibility requirements for promo codes.
--
-- A promo code used to be only "a code worth $X", so every code was claimable by everyone.
-- Operators need the opposite too: a code for players who have deposited, completed offers,
-- reached a level, or who are new. Each rule is its own nullable/defaulted column so the
-- database can enforce it and a code with no rules keeps its previous behaviour exactly.
--
-- Defaults are the permissive value for every column. `min_level` defaults to 1 because that
-- is the lowest real level, not because a level is required.

BEGIN;

ALTER TABLE promo_codes
    ADD COLUMN IF NOT EXISTS min_deposit NUMERIC(12, 2) NOT NULL DEFAULT 0
        CHECK (min_deposit >= 0),
    ADD COLUMN IF NOT EXISTS min_offers INTEGER NOT NULL DEFAULT 0
        CHECK (min_offers >= 0),
    ADD COLUMN IF NOT EXISTS min_level INTEGER NOT NULL DEFAULT 1
        CHECK (min_level >= 1 AND min_level <= 50),
    ADD COLUMN IF NOT EXISTS min_account_age_days INTEGER NOT NULL DEFAULT 0
        CHECK (min_account_age_days >= 0),
    ADD COLUMN IF NOT EXISTS max_account_age_days INTEGER
        CHECK (max_account_age_days IS NULL OR max_account_age_days > 0),
    ADD COLUMN IF NOT EXISTS require_verified_email BOOLEAN NOT NULL DEFAULT FALSE;

COMMIT;
