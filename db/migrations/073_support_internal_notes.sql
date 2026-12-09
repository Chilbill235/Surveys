-- 073: staff-only internal notes on support tickets
--
-- A note is a message row with author `note`. It is joined to the staff member who wrote
-- it and is excluded from every player-facing thread query. Keeping it in the same table
-- means a note appears in chronological context for staff without a second timeline.

BEGIN;

ALTER TABLE support_ticket_messages
    DROP CONSTRAINT IF EXISTS support_ticket_messages_author_check;

ALTER TABLE support_ticket_messages
    ADD CONSTRAINT support_ticket_messages_author_check
    CHECK (author IN ('player', 'support', 'note'));

COMMIT;
