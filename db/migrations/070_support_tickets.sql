-- 070: support tickets
--
-- The help desk used to be a form that sent one email. Nothing was stored, so the site
-- could not tell a player their request existed, could not show a reference, and could not
-- keep a follow-up with the original conversation. These two tables make a request a real
-- record while leaving email as the reply channel.

CREATE TABLE IF NOT EXISTS support_tickets (
    id BIGSERIAL PRIMARY KEY,
    reference TEXT NOT NULL UNIQUE,
    -- Nullable because a visitor can ask for help before signing in. A signed-in ticket is
    -- still owned by the account even if the email on the form is changed later.
    user_id INTEGER REFERENCES users (id) ON DELETE SET NULL,
    name TEXT NOT NULL,
    email TEXT NOT NULL,
    subject TEXT NOT NULL,
    topic TEXT NOT NULL DEFAULT 'other',
    priority TEXT NOT NULL DEFAULT 'normal'
        CHECK (priority IN ('low', 'normal', 'high', 'urgent')),
    status TEXT NOT NULL DEFAULT 'open'
        CHECK (status IN ('open', 'pending', 'resolved', 'closed')),
    -- Hash of the bearer token returned once at creation. The token lets an anonymous
    -- visitor add a follow-up without an account, and a database dump must not hand that
    -- ability to anyone holding it.
    access_token_hash TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS support_tickets_user_created_idx
    ON support_tickets (user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS support_tickets_email_created_idx
    ON support_tickets (lower(email), created_at DESC);

CREATE TABLE IF NOT EXISTS support_ticket_messages (
    id BIGSERIAL PRIMARY KEY,
    ticket_id BIGINT NOT NULL REFERENCES support_tickets (id) ON DELETE CASCADE,
    author TEXT NOT NULL CHECK (author IN ('player', 'support')),
    body TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS support_ticket_messages_ticket_idx
    ON support_ticket_messages (ticket_id, created_at ASC);

COMMIT;
