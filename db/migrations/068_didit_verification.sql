-- 068: Real identity verification through Didit, plus the evidence an age refusal needs.
--
-- The previous flow could verify a player from metadata they typed themselves. That is
-- not identity verification: a made-up document number passed it. The provider session id
-- and decision below are the proof that an ID document, a live selfie and a face match
-- were actually checked.
--
-- `ban_details` is deliberately on `users` rather than only in the audit table. A banned
-- player can still hold a valid session; the banned page has to be able to explain the
-- refusal without reading the operator-only review queue.

BEGIN;

ALTER TABLE users
    ADD COLUMN IF NOT EXISTS account_status_changed_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS ban_reference TEXT,
    ADD COLUMN IF NOT EXISTS ban_details JSONB;

ALTER TABLE kyc_verifications
    ADD COLUMN IF NOT EXISTS provider_session_id TEXT,
    ADD COLUMN IF NOT EXISTS provider_status TEXT,
    ADD COLUMN IF NOT EXISTS provider_decision JSONB,
    ADD COLUMN IF NOT EXISTS provider_checked_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS country_name TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS kyc_verifications_provider_session_idx
    ON kyc_verifications (provider_session_id)
    WHERE provider_session_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS kyc_verifications_provider_status_idx
    ON kyc_verifications (provider, provider_status);

COMMIT;
