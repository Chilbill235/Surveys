-- 063: one-time OAuth state for Google and X.com account linking.
--
-- The state token is the only thing the provider echoes back that ties a callback to the
-- account that started it. It is random, expires after ten minutes, and is deleted on first
-- use, so a callback cannot be replayed. The PKCE verifier stays server-side until the token
-- exchange; it is never sent to the browser or stored in a cookie.

BEGIN;

CREATE TABLE IF NOT EXISTS oauth_link_states (
    state TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    provider VARCHAR(16) NOT NULL CHECK (provider IN ('google', 'x')),
    code_verifier TEXT,
    redirect_uri TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS oauth_link_states_expiry_idx
    ON oauth_link_states (expires_at);

COMMIT;
