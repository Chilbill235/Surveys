-- 069: keep the player's device with the provider session.
--
-- A decision can arrive by callback (the player's browser) or by webhook (Didit's
-- server). An underage ban applied from the webhook must still name the device the
-- player used, not the provider's own request. Capture it when the session starts,
-- where the request is definitely the player's.

BEGIN;

ALTER TABLE kyc_verifications
    ADD COLUMN IF NOT EXISTS device_id TEXT,
    ADD COLUMN IF NOT EXISTS device_user_agent TEXT,
    ADD COLUMN IF NOT EXISTS device_ip TEXT,
    ADD COLUMN IF NOT EXISTS device_country CHAR(2);

COMMIT;
