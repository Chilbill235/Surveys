-- 046: platform-wide feature toggles.
--
-- Stores the operator-controlled on/off switches for site-wide features.
-- One row per feature; the owner console writes these live and the server
-- enforces them when validating actions.

BEGIN;

CREATE TABLE IF NOT EXISTS site_features (
    name      TEXT NOT NULL UNIQUE,
    enabled   BOOLEAN NOT NULL DEFAULT TRUE,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO site_features (name, enabled)
VALUES
    ('offers', TRUE),
    ('deposits', TRUE),
    ('withdrawals', TRUE),
    ('tipping', TRUE),
    ('referrals', TRUE),
    ('registration', TRUE)
ON CONFLICT (name) DO NOTHING;

COMMIT;
