-- 049: IP bans.
--
-- A banned account is blocked everywhere by `users.is_banned`, but a determined user
-- can simply create a new account. This table lets the server also block the network
-- a banned account signs in from: a sign-in or registration attempt from a banned IP
-- is refused, and the IP is recorded here the first time a banned account tries to
-- get back in.

BEGIN;

CREATE TABLE IF NOT EXISTS banned_ips (
    ip          TEXT PRIMARY KEY,
    reason      TEXT,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMIT;