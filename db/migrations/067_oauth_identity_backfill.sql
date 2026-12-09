-- 067: make linked accounts and sign-in identities one source of truth.
--
-- Before this migration, Settings wrote `linked_accounts` while provider sign-in read
-- `oauth_identities`. An X account connected from Settings therefore looked connected
-- and could never sign in: the row the sign-in lookup needs was never written.
--
-- Linking now writes both. This migration removes the rows that were never backed by an
-- identity, so Settings shows "Connect" instead of a connection that cannot work. It
-- cannot invent the provider id of an old link -- only a fresh OAuth round trip can --
-- which is why those rows are removed rather than guessed at.
--
-- Google is included for the same reason even though Google sign-in still succeeds via
-- its verified email: a link with no identity is not a link the provider sign-in path can
-- use, and pretending otherwise is the bug this migration exists to end.

BEGIN;

CREATE TABLE IF NOT EXISTS oauth_identities (
    id BIGSERIAL PRIMARY KEY,
    provider VARCHAR(16) NOT NULL CHECK (provider IN ('google', 'x')),
    provider_user_id TEXT NOT NULL,
    user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    email TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_used_at TIMESTAMPTZ,
    UNIQUE (provider, provider_user_id)
);

CREATE INDEX IF NOT EXISTS oauth_identities_user_idx ON oauth_identities (user_id);

DELETE FROM linked_accounts la
 WHERE la.provider IN ('google', 'x')
   AND NOT EXISTS (
       SELECT 1
         FROM oauth_identities oi
        WHERE oi.user_id = la.user_id
          AND oi.provider = la.provider
   );

COMMIT;
