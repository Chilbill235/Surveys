-- 035: chosen username and referral capture
--
-- Two changes, both about who is who, and both about a rule that has to hold forever rather than
-- only for as long as the application is careful.
--
-- ## `username`
--
-- The column has always been `NOT NULL UNIQUE`, and it has always been written by the server as
-- `member_<uuid>`. That made it immutable in the weakest possible sense: not because the database
-- refused a change, but because nothing ever offered to make one. This migration makes it real in
-- both directions:
--
--   * the reader may now *choose* it at registration, so it stops being an internal handle they
--     have never seen and starts being the name other people refer to them by;
--   * the database refuses to change it afterwards, by trigger rather than by convention.
--
-- The trigger is the point. An immutability rule enforced in application code is a rule that
-- holds for every endpoint that remembered it, and this codebase has more than one path that can
-- write a user row -- the profile route, an operator repair tool, a migration. A trigger holds for
-- all of them, including a future one written by somebody who never reads this file.
--
-- Existing accounts keep the generated name they already have. There is no backfill: inventing a
-- different value would change an identifier something outside this database may already hold.
--
-- `display_name` (migration 023) is deliberately unaffected. It is presentation only -- the name
-- somebody is called -- and stays freely editable. `username` is the stable identifier and does
-- not move. The distinction is the reason they are separate columns, and collapsing them would mean
-- renaming an account the moment somebody changed their display name.
--
-- ## Referral capture
--
-- `referral_code` is what an existing account shares, and `referred_by` records who was credited
-- with bringing a new account. Both are recorded at registration and never written again: an
-- attribution that can be changed later is not an attribution. There is no earnings column here on
-- purpose -- nothing in this migration credits anybody, and a balance column that is always zero
-- would be a promise this file cannot keep.
--
-- `referred_by` is a self-referencing foreign key with `ON DELETE SET NULL`, so deleting the
-- referring account cannot leave a signup row pointing at nothing, and cannot block the delete
-- either.

BEGIN;

-- ---------------------------------------------------------------------------------------
-- The chosen username
-- ---------------------------------------------------------------------------------------

-- Existing rows already carry a server-generated value, so `NOT NULL` costs nothing here and is
-- left exactly as the baseline declared it. What is new is the constraint on the shape, which is
-- a CHECK rather than left to the application: a name that is not 3-32 characters of
-- alphanumerics, underscore or hyphen cannot be produced by the route, but it could be produced by
-- a bad migration, and the column is the last place that can say no.
--
-- `~` anchors the whole string. Without it, `^[a-z0-9_-]{3,32}$` matches any 3-32 character window
-- anywhere in the text, so `../../etc/passwd` would pass.
--
-- The upper bound is 32 rather than the 20 that would suit a chosen name on its own, because the
-- generator that filled this column before anybody could choose one emits `member_` plus 16 hex
-- characters -- 23. A tighter bound would fail the migration against 20 existing accounts, and the
-- only way to make it fit would be to rewrite an identifier those accounts already have.
ALTER TABLE users
    DROP CONSTRAINT IF EXISTS username_shape;

ALTER TABLE users
    ADD CONSTRAINT username_shape
    CHECK (username ~ '^[A-Za-z0-9_-]{3,32}$');

-- Case-insensitive uniqueness. The column's own UNIQUE index is case-sensitive, so it happily
-- accepts both `Sam` and `sam` -- two accounts that are indistinguishable to a reader and
-- distinct to the database, which is the worst outcome for a name that exists to be read aloud.
-- The lower() expression index is what closes that.
CREATE UNIQUE INDEX IF NOT EXISTS users_username_lower_uniq ON users (LOWER(username));

-- ---------------------------------------------------------------------------------------
-- Immutability
-- ---------------------------------------------------------------------------------------

-- Guarded rather than unconditional. A trigger that fires on every UPDATE would also block the
-- writes this table legitimately takes -- balance, `token_version`, `display_name`,
-- `last_login_at` -- so the rule is "the username column may not move" and nothing else.
--
-- `IS DISTINCT FROM` rather than `<>` because a no-op write that sets the same value must not be
-- treated as an attempt to change it. Several code paths write a row without naming this column
-- at all, and those have to keep working.
CREATE OR REPLACE FUNCTION users_username_is_immutable()
RETURNS TRIGGER AS $$
BEGIN
    IF NEW.username IS DISTINCT FROM OLD.username THEN
        RAISE EXCEPTION
            'username is set once at registration and cannot be changed (user %)', OLD.id
            USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN NEW;
-- `END;` is on this line rather than on its own because the migration runner strips any line that
-- is exactly `BEGIN;`/`COMMIT;`/`END;` as its own transaction wrapper, and taking this one out
-- would leave the function body unterminated.
END; $$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS users_username_immutable ON users;
CREATE TRIGGER users_username_immutable
    BEFORE UPDATE OF username ON users
    FOR EACH ROW EXECUTE FUNCTION users_username_is_immutable();

-- ---------------------------------------------------------------------------------------
-- Referral
-- ---------------------------------------------------------------------------------------

-- The code this account shares. Nullable, because most accounts never go looking for one.
ALTER TABLE users
    ADD COLUMN IF NOT EXISTS referral_code TEXT;

ALTER TABLE users
    DROP CONSTRAINT IF EXISTS referral_code_shape;

ALTER TABLE users
    ADD CONSTRAINT referral_code_shape
    CHECK (referral_code IS NULL OR referral_code ~ '^[A-Za-z0-9]{6,16}$');

-- Case-insensitive unique, and nullable: SQL treats NULLs as distinct, so this constrains only
-- the rows that actually have a code and does not force every account to have one.
CREATE UNIQUE INDEX IF NOT EXISTS users_referral_code_lower_uniq ON users (LOWER(referral_code));

-- Who credited this signup. Nullable so a self-referral or an account created before referrals
-- existed stays legal, and `ON DELETE SET NULL` so deleting the referrer keeps the signup.
ALTER TABLE users
    ADD COLUMN IF NOT EXISTS referred_by INTEGER REFERENCES users(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS users_referred_by_idx ON users (referred_by);

-- A new account cannot credit itself. Enforced here as well as in the route because the route's
-- check is "is this my own code", and this constraint is the one that holds if the two ever
-- disagree. `IS NULL` is false for `referred_by`, so it only bites on a value that is actually set.
ALTER TABLE users
    DROP CONSTRAINT IF EXISTS no_self_referral;

ALTER TABLE users
    ADD CONSTRAINT no_self_referral
    CHECK (referred_by IS NULL OR referred_by <> id);

-- Set once, at creation, by trigger -- for the same reason as the username, and because this file
-- already claims in prose that attribution is never revised. A claim in a comment that nothing
-- enforces is worse than no claim: the next reader takes it at face value.
--
-- `ON DELETE SET NULL` is the subtlety here. A referential action is *implemented* as an UPDATE
-- on the referencing row, so deleting a referrer fires this trigger -- and an unconditional rule
-- would make every referrer undeletable, with the signup pointing at them stranded by a foreign
-- key the trigger itself blocked. `pg_trigger_depth() > 1` identifies exactly those writes: this
-- trigger running at depth 1 is a deliberate `UPDATE ... SET referred_by`, and at any greater
-- depth it is the database cleaning up after a `DELETE`.
--
-- An account whose referrer was deleted is a normal thing to have, not a tampered row.
--
-- The escape hatch for a genuine correction is to drop the trigger, which needs a migration and
-- therefore review. That is the intended cost of an attribution rule.
CREATE OR REPLACE FUNCTION users_referral_is_immutable()
RETURNS TRIGGER AS $$
BEGIN
    IF pg_trigger_depth() > 1 THEN
        RETURN NEW;
    END IF;
    IF NEW.referred_by IS DISTINCT FROM OLD.referred_by THEN
        RAISE EXCEPTION
            'referred_by is set once at registration and cannot be changed (user %)', OLD.id
            USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN NEW;
-- See the note on the trigger above: `END;` shares a line so the migration runner's
-- transaction-wrapper strip does not take the function's own terminator out.
END; $$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS users_referral_immutable ON users;
CREATE TRIGGER users_referral_immutable
    BEFORE UPDATE OF referred_by ON users
    FOR EACH ROW EXECUTE FUNCTION users_referral_is_immutable();

COMMIT;