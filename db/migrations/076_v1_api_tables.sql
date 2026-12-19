-- Tables for the /api/v1 surface: favorites, provably-fair seed history, and idempotency keys.

CREATE TABLE IF NOT EXISTS user_favorites (
    user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    game_slug VARCHAR(32) NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (user_id, game_slug)
);

CREATE TABLE IF NOT EXISTS fairness_seeds (
    id BIGSERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    server_seed_hex CHAR(64) NOT NULL,
    server_seed_hash CHAR(64) NOT NULL,
    client_seed VARCHAR(128) NOT NULL,
    nonce BIGINT NOT NULL DEFAULT 0,
    status VARCHAR(16) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'ROTATED')),
    rotated_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_fairness_seeds_one_active
    ON fairness_seeds (user_id) WHERE status = 'ACTIVE';
CREATE INDEX IF NOT EXISTS idx_fairness_seeds_user
    ON fairness_seeds (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS idempotency_keys (
    key TEXT PRIMARY KEY,
    route TEXT NOT NULL,
    request_hash CHAR(64) NOT NULL,
    status INTEGER,
    body_json TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_idempotency_keys_created
    ON idempotency_keys (created_at DESC);
