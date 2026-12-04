-- 050: a reason for an account status change.
--
-- When an owner freezes or bans an account, the user is told so (a notification and,
-- for a ban, a blocking screen). A bare "your account is banned" leaves them with no
-- idea why. This column stores the operator's reason so it can be shown to the user
-- in the ban screen and in the notification.

BEGIN;

ALTER TABLE users
    ADD COLUMN IF NOT EXISTS account_status_reason TEXT;

COMMIT;