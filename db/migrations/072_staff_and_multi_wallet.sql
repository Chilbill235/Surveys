-- 071: staff roles, support queue ownership, and more than one wallet per account
--
-- 1. `users.role` is the site-side role. The owner address stays owner by email, so an
--    existing deployment needs no data change to keep working.
-- 2. `linked_accounts` used to be unique per (user, provider), which made a second wallet
--    address impossible to save. The uniqueness now includes the label, so a player can
--    link an EVM wallet and a Solana wallet (and more than one of each) while Google/X
--    still have exactly one row because their label is their verified identity.
-- 3. A ticket can name the staff member assigned to it, and a reply can name who sent it.
--    The message author stays `support`, so the player-facing thread and the existing
--    email notification keep working unchanged.

BEGIN;

ALTER TABLE users ADD COLUMN IF NOT EXISTS role TEXT NOT NULL DEFAULT 'member';
DO $$
BEGIN
    ALTER TABLE users ADD CONSTRAINT users_role_check
        CHECK (role IN ('member', 'moderator', 'owner'));
EXCEPTION
    WHEN duplicate_object THEN NULL;
END $$;

ALTER TABLE linked_accounts
    DROP CONSTRAINT IF EXISTS linked_accounts_user_id_provider_key;

CREATE UNIQUE INDEX IF NOT EXISTS linked_accounts_user_provider_label_key
    ON linked_accounts (user_id, provider, account_label);

CREATE INDEX IF NOT EXISTS linked_accounts_wallet_idx
    ON linked_accounts (user_id, created_at)
    WHERE provider = 'wallet';

ALTER TABLE support_tickets
    ADD COLUMN IF NOT EXISTS assigned_to INTEGER REFERENCES users (id) ON DELETE SET NULL;

ALTER TABLE support_ticket_messages
    ADD COLUMN IF NOT EXISTS staff_user_id INTEGER REFERENCES users (id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS support_tickets_status_updated_idx
    ON support_tickets (status, updated_at DESC);

CREATE INDEX IF NOT EXISTS support_tickets_assigned_idx
    ON support_tickets (assigned_to, updated_at DESC);

COMMIT;
