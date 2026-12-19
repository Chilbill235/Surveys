-- "Show bets publicly" preference used by the public Live Bets feeds.
-- Null/false rows render the player as "Hidden" in public feeds.
ALTER TABLE users
    ADD COLUMN IF NOT EXISTS privacy_show_bets BOOLEAN NOT NULL DEFAULT TRUE;
