-- 066: Identity verification (KYC) and access-risk records.
--
-- The platform needs one durable answer to "has this person proven who they are",
-- checked before any money moves or any bet is placed. The answer lives on
-- `users.kyc_status` so a gate can read it without a join, and the evidence behind
-- it lives in `kyc_verifications`.
--
-- Nothing in here stores a raw identity document number. `document_hash` is a
-- peppered SHA-256 used only to spot the same document opening a second account;
-- `document_last4` is shown back to the player so they can recognise the document
-- they submitted. That pair is enough for fraud detection and not enough to leak a
-- passport number from a database dump.
--
-- The `device_fingerprints` table backs the multi-account check: one browser
-- fingerprint seen on two verified accounts is a flag, not a conviction. The
-- `access_risk_events` table is the audit trail the operator reviews when a
-- verification is held or rejected.

BEGIN;

CREATE TABLE IF NOT EXISTS kyc_verifications (
    id                    BIGSERIAL PRIMARY KEY,
    user_id               INTEGER NOT NULL UNIQUE REFERENCES users (id) ON DELETE CASCADE,
    status                TEXT NOT NULL DEFAULT 'unverified'
        CHECK (status IN ('unverified', 'pending', 'verified', 'rejected')),
    legal_name            TEXT,
    date_of_birth         DATE,
    country               CHAR(2),
    document_type         TEXT
        CHECK (document_type IN ('passport', 'drivers_license', 'national_id')),
    -- Last four characters only. The full number never reaches this database.
    document_last4        TEXT,
    selfie_checked        BOOLEAN NOT NULL DEFAULT FALSE,
    risk_level            TEXT NOT NULL DEFAULT 'low'
        CHECK (risk_level IN ('low', 'medium', 'high')),
    risk_flags            JSONB NOT NULL DEFAULT '[]'::jsonb,
    provider              TEXT NOT NULL DEFAULT 'internal',
    provider_ref          TEXT,
    rejection_reason      TEXT,
    attempts              INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    submitted_at          TIMESTAMPTZ,
    reviewed_at           TIMESTAMPTZ,
    created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- One document opens one account. Primary key rather than a unique index because
-- this table is only ever read by that key.
CREATE TABLE IF NOT EXISTS kyc_documents (
    document_hash   TEXT PRIMARY KEY,
    user_id         INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    document_last4  TEXT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS kyc_documents_user_idx ON kyc_documents (user_id);

ALTER TABLE users ADD COLUMN IF NOT EXISTS kyc_status TEXT NOT NULL DEFAULT 'unverified'
    CHECK (kyc_status IN ('unverified', 'pending', 'verified', 'rejected'));
ALTER TABLE users ADD COLUMN IF NOT EXISTS kyc_verified_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS users_kyc_status_idx ON users (kyc_status);

-- A browser fingerprint bound to an account. `visitor_id` is generated client-side
-- from stable device characteristics plus a per-browser random value; it is an
-- identifier, not a secret, and it is only meaningful in combination with the
-- account it is attached to.
CREATE TABLE IF NOT EXISTS device_fingerprints (
    id          BIGSERIAL PRIMARY KEY,
    user_id     INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    visitor_id  TEXT NOT NULL,
    ip          TEXT,
    user_agent  TEXT,
    first_seen  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_seen   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (user_id, visitor_id)
);

CREATE INDEX IF NOT EXISTS device_fingerprints_visitor_idx ON device_fingerprints (visitor_id);

-- Access-risk audit. One row per decision-relevant observation: a country
-- mismatch, a proxy hit, a shared device, a duplicate document.
CREATE TABLE IF NOT EXISTS access_risk_events (
    id          BIGSERIAL PRIMARY KEY,
    user_id     INTEGER REFERENCES users (id) ON DELETE SET NULL,
    ip          TEXT,
    country     CHAR(2),
    event       TEXT NOT NULL,
    severity    TEXT NOT NULL DEFAULT 'info'
        CHECK (severity IN ('info', 'warning', 'critical')),
    detail      TEXT,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS access_risk_events_user_idx ON access_risk_events (user_id, created_at DESC);

COMMIT;
