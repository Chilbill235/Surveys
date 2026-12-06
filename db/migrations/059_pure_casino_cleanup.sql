-- 059: remove the offer-wall/demo-survey platform.
--
-- The product is casino-only now. These tables are the old offer catalog, click and
-- postback tracking, per-offer surveys, demo tasks, bounties, achievements, daily login
-- rewards, and provider configuration. None of the casino game paths read them. Dropping
-- them with CASCADE also removes their indexes, foreign keys and dependent sequences.
--
-- The migration is intentionally forward-only: the original migrations stay in history so
-- an old database can still be rebuilt and then cleaned by this file.

BEGIN;

DROP TABLE IF EXISTS offer_task_steps CASCADE;
DROP TABLE IF EXISTS survey_questions CASCADE;
DROP TABLE IF EXISTS conversions CASCADE;
DROP TABLE IF EXISTS clicks CASCADE;
DROP TABLE IF EXISTS external_offers CASCADE;
DROP TABLE IF EXISTS offer_analytics CASCADE;
DROP TABLE IF EXISTS offers CASCADE;
DROP TABLE IF EXISTS bounty_submissions CASCADE;
DROP TABLE IF EXISTS bounties CASCADE;
DROP TABLE IF EXISTS user_bounties CASCADE;
DROP TABLE IF EXISTS provider_configs CASCADE;
DROP TABLE IF EXISTS user_achievements CASCADE;
DROP TABLE IF EXISTS achievements CASCADE;
DROP TABLE IF EXISTS user_daily_logins CASCADE;
DROP TABLE IF EXISTS daily_rewards CASCADE;

-- Offer completion requirement on promo codes was part of the same economy. Casino promo
-- requirements (deposit, level, account age) remain.
ALTER TABLE promo_codes DROP COLUMN IF EXISTS min_offers;

-- The offers feature flag has no feature to gate after this migration.
DELETE FROM site_features WHERE name = 'offers';

COMMIT;
