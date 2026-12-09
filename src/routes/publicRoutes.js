const express = require('express');
const router = express.Router();
const pool = require('../config/db');
const identity = require('../services/identity');
const oauthLinking = require('../services/oauthLinking');
const oauthAuth = require('../services/oauthAuth');
const cryptoTicker = require('../services/cryptoTicker');
const bonusHub = require('../services/bonusHub');
const didit = require('../services/didit');
const supportTickets = require('../services/supportTickets');
const roles = require('../services/roles');
const requireAuth = require('../middlewares/requireAuth');
const { rateLimitByIp } = require('../services/security');
const { register: registerMethod } = require('./methodRegistry');

// Public, unauthenticated routes. The casino lobby, account area and payment webhooks are
// mounted elsewhere; the offer catalog and postback endpoints were removed with the
// casino-only cleanup in migration 059.

// ---------------------------------------------------------------------------
// OAuth account-link callbacks
// ---------------------------------------------------------------------------

/**
 * The provider redirects the browser here, not an authenticated fetch. The account is
 * identified by the one-time state row created by the authenticated start endpoint, never by
 * a user id or token in the query string.
 */
router.get('/api/user/account-settings/oauth/:provider/callback', async (req, res) => {
    const origin = `${req.protocol}://${req.get('host')}`;
    const target = new URL('/account/settings', origin);
    let result;
    try {
        result = await oauthLinking.completeCallback(
            String(req.params.provider || ''),
            String(req.query.code || ''),
            String(req.query.state || '')
        );
    } catch (error) {
        console.error('OAuth callback error:', error.message);
        result = { ok: false, error: 'The provider connection could not be completed.' };
    }
    if (result.ok) {
        // Redirect to the app the reader is already on, not to the origin of the callback
        // override. Those can differ when the provider callback is served by an alternate
        // host; using the override's origin would send the browser to a host that may not
        // serve the account page at all.
        const destination = new URL('/account/settings', origin);
        destination.searchParams.set('linked', result.provider);
        res.set('Cache-Control', 'no-store');
        return res.redirect(302, destination.toString());
    }
    // Carry the provider's own explanation back to Settings. It is the signed-in player's
    // own browser and their own failed connection; a generic "something went wrong" leaves
    // them with no way to tell an expired link from a rejected consent screen.
    target.searchParams.set('link_error', String(result?.error || '1').slice(0, 200));
    res.set('Cache-Control', 'no-store');
    return res.redirect(302, target.toString());
});

// ---------------------------------------------------------------------------
// Provider webhook
// ---------------------------------------------------------------------------

/**
 * Didit posts a signed status change here. The body is not trusted: the simple signature
 * proves the request came from Didit, and the decision is then fetched from Didit's API.
 * That means a forged or replayed body cannot verify an account.
 *
 * A 2xx tells Didit to stop retrying. A provider/network failure answers 5xx so it does
 * retry, because the alternative is a player whose check completed while their account
 * stayed pending forever.
 */
router.post('/api/kyc/didit/webhook', async (req, res) => {
    if (!didit.isConfigured()) {
        return res.status(503).json({ error: 'Verification provider is not configured.' });
    }
    const verdict = didit.verifyWebhook(req);
    if (!verdict.ok) {
        const status = verdict.code === 'WEBHOOK_NOT_CONFIGURED' ? 503 : 401;
        return res.status(status).json({ error: 'Invalid verification webhook.', code: verdict.code });
    }
    const result = await didit.refreshFromWebhook(verdict.sessionId, req);
    if (!result.ok) {
        console.error('Didit webhook decision failed:', result.code, result.error);
        return res.status(502).json({ error: 'Could not record the verification decision.' });
    }
    res.set('Cache-Control', 'no-store');
    return res.json({ ok: true, ignored: result.ignored === true });
});

// ---------------------------------------------------------------------------
// Banned account details
// ---------------------------------------------------------------------------

/**
 * The banned page needs to work for the one session ordinary auth refuses. It answers only
 * for the token's own account and only when that account is actually banned; an active
 * account gets `{ banned: false }` and no evidence.
 */
router.get('/api/auth/ban-status', requireAuth.allowBannedAuth, async (req, res) => {
    try {
        const result = await pool.query(
            `SELECT username, account_status, is_banned, account_status_reason,
                    account_status_changed_at, ban_reference, ban_details, kyc_status
               FROM users WHERE id = $1`,
            [req.user.id]
        );
        res.set('Cache-Control', 'no-store');
        if (result.rows.length === 0) {
            return res.status(401).json({ error: 'Unauthorized. Invalid token.', code: 'invalid_token' });
        }
        const row = result.rows[0];
        const banned = row.is_banned === true || row.account_status === 'banned';
        if (!banned) {
            return res.json({ banned: false, status: row.account_status || 'active', username: row.username });
        }
        let details = row.ban_details;
        if (typeof details === 'string') {
            try { details = JSON.parse(details); } catch { details = null; }
        }
        return res.json({
            banned: true,
            status: 'banned',
            username: row.username,
            kycStatus: row.kyc_status,
            reason: row.account_status_reason || details?.message || 'This account has been closed.',
            reference: row.ban_reference || details?.reference || null,
            changedAt: row.account_status_changed_at || details?.detectedAt || null,
            details: details || {
                code: 'ACCOUNT_CLOSED',
                title: 'Account closed',
                message: row.account_status_reason || 'This account can no longer access Hoodbits.'
            }
        });
    } catch (error) {
        console.error('Ban status error:', error.message);
        return res.status(503).json({ error: 'Could not load the account decision.' });
    }
});

registerMethod(/^\/api\/kyc\/didit\/webhook\/?$/, ['POST']);
registerMethod(/^\/api\/auth\/ban-status\/?$/, ['GET']);

// ---------------------------------------------------------------------------
// Referral links
// ---------------------------------------------------------------------------

/**
 * A shareable address for an account's referral code: `/r/CODE`.
 *
 * A code is only useful if it can be sent. Until this route existed the code lived on the
 * account page and nowhere else, so sharing it meant typing six to twelve characters into a
 * chat by hand -- and a code typed by hand is a code with a typo in it half the time. This
 * route turns the code into a URL, which is what copy-and-paste is for.
 *
 * The destination is the sign-in page with the code pre-filled. Registration is where a code
 * is spent, so the link does not need a landing page of its own: it takes the visitor to the
 * form, with the referral field already carrying the code and the "I was referred" box
 * ticked. A visitor who is already signed in is sent to their own account page, because the
 * code has already done its work for them and there is nothing to register with.
 *
 * A code that resolves to nothing is not an error. A link shared to a friend and a typo in
 * it should land the friend on a normal sign-in page, not on a page that says "this code is
 * invalid" -- the friend was never promised a referral, and refusing to let them sign up
 * because of a stranger's typo is the wrong trade. So an unknown code is ignored and the
 * visitor is sent to sign in with an empty referral field.
 *
 * The code is normalised the same way `resolveReferral` normalises it -- leading `@` dropped,
 * shape checked -- so a link written as `/r/@Funnymanmike` and one written as
 * `/r/Funnymanmike` resolve to the same account. The normalisation lives in `identity` and is
 * shared so the two cannot drift.
 */
router.get('/r/:code', async (req, res) => {
    const referrerId = await identity.resolveReferral(pool, req.params.code);
    // The destination is the *create account* form, not the sign-in one: a code is spent at
    // registration, and landing a referred visitor on "Sign in" with the code sitting in a
    // field that is not on screen makes the link look broken. `/identity/u/register` serves the same
    // document and tells it to open on the register tab.
    const location = referrerId
        ? `/identity/u/register?ref=${encodeURIComponent(req.params.code)}`
        : '/identity/u/register';
    // A redirect must not be cached: a shared link is a public address, and a proxy that cached
    // it would serve the same code to every visitor without re-resolving it. `no-store` is the
    // same answer every redirect in this app gives.
    res.set('Cache-Control', 'no-store');
    res.redirect(302, location);
});

// A trailing slash on a referral link is the same link, and a reader typing one by hand
// often ends it with one. `express.static` does not save it, so without this the canonical
// form and the typed form would be two different URLs for one code.
router.get('/r/:code/', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.redirect(302, `/r/${req.params.code}`);
});
registerMethod(/^\/r\/[^/]+\/?$/, ['GET']);

// ---------------------------------------------------------------------------
// Contact form
// ---------------------------------------------------------------------------

/**
 * Validates that a string is non-empty after trimming.
 */
function validateRequired(data, fields) {
    const errors = [];
    for (const field of fields) {
        if (!data[field] || String(data[field]).trim().length === 0) {
            errors.push(`Missing required field: ${field}`);
        }
    }
    return errors;
}

/** Rate-limit key for the contact endpoint. */
function contactRateLimitKey(req) {
    return req.ip || 'unknown';
}

/**
 * Submissions seen per address, per window.
 *
 * A Map rather than an object so a key is a key, and so the sweep below can
 * delete entries without walking a prototype chain.
 */
const contactRateLimits = new Map();

/**
 * Simple in-memory rate limiter: max 3 submissions per IP per 10 minutes.
 *
 * The window is swept on the way in, so the map holds the addresses seen in the
 * last ten minutes rather than every address the process has ever served.
 * Without that, nothing ever released an entry and the map grew for the life
 * of the instance.
 */
function contactRateLimit(req, res, next) {
    const key = contactRateLimitKey(req);
    const now = Date.now();
    const windowMs = 10 * 60 * 1000;

    for (const [address, bucket] of contactRateLimits) {
        if (now - bucket.first > windowMs) contactRateLimits.delete(address);
    }

    const bucket = contactRateLimits.get(key);
    if (!bucket) {
        contactRateLimits.set(key, { first: now, count: 1 });
        return next();
    }

    bucket.count += 1;
    if (bucket.count > 3) {
        // Written through the `res` this middleware was given. Reaching for
        // `req.res` instead made the refusal depend on a property Express does
        // not set, so the branch answered `null` and returned without calling
        // `next()` -- a request that hangs instead of one that is limited.
        return res.status(429).json({ error: 'Too many contact requests. Please try again later.' });
    }
    return next();
}

/** The facts every support notification carries, so the inbox sees one consistent record. */
function supportEmailFacts({ name, email, subject, ticket, accountId = null }) {
    return {
        items: [
            { label: 'From', value: name },
            { label: 'Reply to', value: email },
            { label: 'Subject', value: subject },
            { label: 'Reference', value: ticket.reference },
            { label: 'Priority', value: String(ticket.priority || 'normal').toUpperCase() },
            { label: 'Topic', value: supportTickets.topicConfig(ticket.topic).label },
            ...(accountId ? [{ label: 'Account', value: `#${accountId}` }] : []),
        ]
    };
}

async function sendSupportNotification({ ticket, name, email, subject, message, accountId = null, followUp = false }) {
    const { sendEmail, isEmailConfigured } = require('../services/mailer');
    const { renderEmail, renderEmailText } = require('../services/emailLayout');
    if (!isEmailConfigured()) {
        return { sent: false, reason: 'email is not configured', notConfigured: true };
    }

    const recipient = process.env.CONTACT_EMAIL || process.env.EMAIL_FROM;
    const intro = followUp
        ? `New player message on ${ticket.reference}. Reply to this email to answer them.`
        : `New support request ${ticket.reference}. Reply to this email to answer ${name}.`;
    const blocks = [
        supportEmailFacts({ name, email, subject, ticket, accountId }),
        // Only an urgent request gets a coloured callout. Everything else is a normal internal
        // notification, not a warning, and `neutral` in the email layout renders with warning
        // colours -- which made every ordinary support email look like something had gone wrong.
        ticket.priority === 'urgent'
            ? { type: 'callout', tone: 'danger', text: intro }
            : { type: 'paragraph', text: intro },
        { type: 'paragraph', text: message }
    ];
    return sendEmail({
        to: recipient,
        subject: `[${ticket.reference}] ${followUp ? 'Re: ' : ''}${subject}`,
        html: renderEmail({
            blocks,
            heading: `${followUp ? 'New reply from' : 'New message from'} ${name}`,
            preheader: `${ticket.reference}: ${subject}`,
            action: { label: 'Reply to this message', url: `mailto:${email}` },
            footerNote: 'Sent from the HoodBits support desk. Replying goes straight to the player.'
        }),
        text: renderEmailText({
            blocks,
            action: { label: 'Reply to this message', url: `mailto:${email}` }
        }),
        replyTo: email
    });
}

/** Emails a staff reply to the player, on the address the request was opened with. */
async function sendPlayerSupportReply({ ticket, staffName, message }) {
    const { sendEmail, isEmailConfigured } = require('../services/mailer');
    const { renderEmail, renderEmailText } = require('../services/emailLayout');
    if (!isEmailConfigured()) {
        return { sent: false, reason: 'email is not configured', notConfigured: true };
    }
    const appUrl = String(process.env.APP_URL || process.env.PUBLIC_BASE_URL || 'https://hoodbits.com').replace(/\/$/, '');
    const blocks = [
        { type: 'paragraph', text: `Hi ${ticket.name || 'there'},` },
        { type: 'paragraph', text: message },
        {
            type: 'details',
            items: [
                { label: 'Reference', value: ticket.reference },
                { label: 'Subject', value: ticket.subject },
                { label: 'Handled by', value: staffName || 'Hoodbits Support' }
            ]
        },
        {
            type: 'paragraph',
            text: 'Reply to this email if you need to add anything. Your request and this conversation stay attached to the reference above.'
        }
    ];
    return sendEmail({
        to: ticket.email,
        subject: `Re: [${ticket.reference}] ${ticket.subject}`,
        html: renderEmail({
            blocks,
            heading: 'Hoodbits Support',
            preheader: `${ticket.reference}: a reply from our support team`,
            action: { label: 'Open your account', url: `${appUrl}/account` },
            footerNote: 'You are receiving this because you contacted Hoodbits support.'
        }),
        text: renderEmailText({ blocks, action: { label: 'Open your account', url: `${appUrl}/account` } }),
        replyTo: process.env.CONTACT_EMAIL || process.env.EMAIL_FROM
    });
}

/**
 * Creates a support request and its reference.
 *
 * The request is the record, not the email. It is written first and kept even when the
 * notification copy cannot be sent, because staff answer it live in the support queue. A
 * signed-in caller is attached to the request; an anonymous caller receives a one-time
 * token that lets them add follow-ups and refresh the thread.
 */
router.post('/api/contact', contactRateLimit, requireAuth.optionalAuth, async (req, res) => {
    const errors = validateRequired(req.body, ['name', 'email', 'subject', 'message']);
    if (errors.length > 0) {
        return res.status(400).json({ error: errors[0] });
    }

    const name = String(req.body.name).trim();
    const email = String(req.body.email).trim();
    const subject = String(req.body.subject).trim();
    const message = String(req.body.message).trim();
    const topic = String(req.body.topic || 'other').trim().toLowerCase();

    if (message.length > 5000 || subject.length > 200 || name.length > 200 || email.length > 254) {
        return res.status(400).json({ error: 'Field length exceeds limit.' });
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
        return res.status(400).json({ error: 'Enter an email address we can reply to.' });
    }

    try {
        const created = await supportTickets.createTicket({
            userId: req.user?.id || null,
            name,
            email,
            subject,
            topic,
            message
        });
        if (!created.ok) return res.status(created.status).json({ error: created.error });

        const delivery = await sendSupportNotification({
            ticket: created.ticket,
            name,
            email,
            subject,
            message,
            accountId: req.user?.id || null
        });

        if (!delivery.sent) {
            console.warn(`Support request ${created.ticket.reference} is in the live queue; notification copy was not sent (${delivery.reason}).`);
        }

        res.set('Cache-Control', 'no-store');
        return res.status(201).json({
            success: true,
            message: 'Request received. A staff member can reply here in the support panel.',
            emailSent: delivery.sent === true,
            ticket: {
                reference: created.ticket.reference,
                status: created.ticket.status,
                priority: created.ticket.priority,
                topic: created.ticket.topic,
                subject: created.ticket.subject,
                createdAt: created.ticket.createdAt,
                accessToken: created.ticket.accessToken
            }
        });
    } catch (error) {
        console.error('Contact form error:', error.message);
        return res.status(500).json({ error: 'Failed to send message. Please try again later.' });
    }
});

/** Adds a follow-up to a request when the caller presents its token. */
router.post('/api/support/tickets/:reference/messages', contactRateLimit, requireAuth.optionalAuth, async (req, res) => {
    const reference = String(req.params.reference || '').trim().toUpperCase();
    const message = String(req.body?.message || '').trim();
    const accessToken = String(req.body?.accessToken || '').trim();
    if (!reference || !message) return res.status(400).json({ error: 'Write a message first.' });
    if (message.length > 5000) return res.status(400).json({ error: 'Message length exceeds limit.' });

    try {
        const added = await supportTickets.addMessage({
            reference, accessToken, message, userId: req.user?.id || null
        });
        if (!added.ok) return res.status(added.status).json({ error: added.error });

        const delivery = await sendSupportNotification({
            ticket: added.ticket,
            name: added.ticket.name,
            email: added.ticket.email,
            subject: added.ticket.subject,
            message: added.body,
            accountId: req.user?.id || null,
            followUp: true
        });
        if (!delivery.sent) {
            console.warn(`Support follow-up ${reference} is live in the queue; notification copy was not sent (${delivery.reason}).`);
        }
        return res.status(201).json({
            success: true,
            message: 'Reply added.',
            reference,
            emailSent: delivery.sent === true
        });
    } catch (error) {
        console.error('Support follow-up error:', error.message);
        return res.status(500).json({ error: 'Failed to send your reply. Please try again later.' });
    }
});

/** The signed-in player's recent requests. */
router.get('/api/support/tickets', requireAuth, async (req, res) => {
    try {
        const tickets = await supportTickets.listForUser(req.user.id);
        res.set('Cache-Control', 'no-store');
        return res.json({ tickets });
    } catch (error) {
        console.error('Support ticket list error:', error.message);
        return res.status(500).json({ error: 'Could not load your support requests.' });
    }
});

/**
 * Live thread refresh. POST keeps the anonymous access token out of URLs; a signed-in
 * owner needs no token at all.
 */
router.post('/api/support/tickets/:reference/thread', requireAuth.optionalAuth, async (req, res) => {
    try {
        const ticket = await supportTickets.getForAccess({
            userId: req.user?.id || null,
            reference: req.params.reference,
            accessToken: String(req.body?.accessToken || '').trim()
        });
        if (!ticket) return res.status(404).json({ error: 'Support request not found.' });
        res.set('Cache-Control', 'no-store');
        return res.json({ ticket });
    } catch (error) {
        console.error('Support live thread error:', error.message);
        return res.status(500).json({ error: 'Could not refresh this request.' });
    }
});

/** One request thread, scoped to the signed-in owner. */
router.get('/api/support/tickets/:reference', requireAuth, async (req, res) => {
    try {
        const ticket = await supportTickets.getForUser(req.user.id, req.params.reference);
        if (!ticket) return res.status(404).json({ error: 'Support request not found.' });
        res.set('Cache-Control', 'no-store');
        return res.json({ ticket });
    } catch (error) {
        console.error('Support ticket lookup error:', error.message);
        return res.status(500).json({ error: 'Could not load this support request.' });
    }
});

// ---------------------------------------------------------------------------
// Staff support queue
// ---------------------------------------------------------------------------

router.get('/api/staff/support/tickets', requireAuth, roles.requireStaff, async (req, res) => {
    try {
        const tickets = await supportTickets.listForStaff({
            status: req.query?.status,
            query: req.query?.q
        });
        res.set('Cache-Control', 'no-store');
        return res.json({ tickets, staff: req.staff });
    } catch (error) {
        console.error('Staff ticket list error:', error.message);
        return res.status(500).json({ error: 'Could not load the support queue.' });
    }
});

router.get('/api/staff/support/tickets/:reference', requireAuth, roles.requireStaff, async (req, res) => {
    try {
        const ticket = await supportTickets.getForStaff(req.params.reference);
        if (!ticket) return res.status(404).json({ error: 'Support request not found.' });
        res.set('Cache-Control', 'no-store');
        return res.json({ ticket });
    } catch (error) {
        console.error('Staff ticket lookup error:', error.message);
        return res.status(500).json({ error: 'Could not load this support request.' });
    }
});

router.post('/api/staff/support/tickets/:reference/reply', requireAuth, roles.requireStaff, async (req, res) => {
    const message = String(req.body?.message || '').trim();
    if (!message) return res.status(400).json({ error: 'Write a reply first.' });
    if (message.length > 5000) return res.status(400).json({ error: 'Message length exceeds limit.' });
    try {
        const replied = await supportTickets.replyAsStaff({
            reference: req.params.reference,
            staffUserId: req.user.id,
            message,
            status: req.body?.status
        });
        if (!replied.ok) return res.status(replied.status).json({ error: replied.error });

        // The support desk is live now. Email is an optional copy, not the delivery path:
        // a staff reply is in the player's thread immediately and their open support panel
        // refreshes it. Only send mail when the staff member explicitly asks for a copy.
        let delivery = { sent: false, skipped: true };
        if (req.body?.notifyEmail === true) {
            delivery = await sendPlayerSupportReply({
                ticket: replied.ticket,
                staffName: req.staff.name,
                message: replied.body
            });
        }
        res.set('Cache-Control', 'no-store');
        return res.status(201).json({
            success: true,
            reference: replied.ticket.reference,
            status: replied.ticket.status,
            live: true,
            emailSkipped: delivery.skipped === true,
            emailSent: delivery.sent === true,
            emailError: delivery.sent ? null : (delivery.skipped ? null : (delivery.reason || 'The email could not be sent.'))
        });
    } catch (error) {
        console.error('Staff ticket reply error:', error.message);
        return res.status(500).json({ error: 'Could not send this reply.' });
    }
});

router.patch('/api/staff/support/tickets/:reference', requireAuth, roles.requireStaff, async (req, res) => {
    try {
        const result = await supportTickets.updateStaff(req.params.reference, {
            status: req.body?.status,
            priority: req.body?.priority,
            assignedTo: req.body?.assignedTo,
            staffUserId: req.user.id
        });
        if (!result.ok) return res.status(result.status).json({ error: result.error });
        return res.json({ success: true, ticket: result.ticket });
    } catch (error) {
        console.error('Staff ticket update error:', error.message);
        return res.status(500).json({ error: 'Could not update this request.' });
    }
});

router.post('/api/staff/support/tickets/:reference/note', requireAuth, roles.requireStaff, async (req, res) => {
    try {
        const result = await supportTickets.addStaffNote({
            reference: req.params.reference,
            staffUserId: req.user.id,
            note: req.body?.note
        });
        if (!result.ok) return res.status(result.status).json({ error: result.error });
        return res.status(201).json({ success: true, note: result.note });
    } catch (error) {
        console.error('Staff ticket note error:', error.message);
        return res.status(500).json({ error: 'Could not save that note.' });
    }
});

// ---------------------------------------------------------------------------
// Sign in with Google / X
// ---------------------------------------------------------------------------

/**
 * Which providers this deployment can actually start. The sign-in page asks before it paints
 * the buttons: a "Continue with Google" button that always answers 503 is worse than no button,
 * because the visitor concludes their account is broken rather than that the operator has not
 * configured a client yet.
 */
router.get(['/api/auth/oauth/providers', '/api/auth/oauth/providers/'], (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ providers: oauthAuth.availability() });
});

router.get('/api/auth/oauth/:provider/start', async (req, res) => {
    const provider = String(req.params.provider || '').toLowerCase();
    const mode = req.query.mode === 'register' ? 'register' : 'login';
    const result = await oauthAuth.beginSignIn(provider, req, {
        mode,
        next: req.query.next,
        email: req.query.email,
        username: req.query.username,
        referralCode: req.query.ref
    }).catch((error) => {
        console.error('OAuth start error:', error.message);
        return { ok: false, status: 500, error: 'Could not start that sign-in.' };
    });
    if (!result.ok) {
        const target = new URL('/identity/u/login', `${req.protocol}://${req.get('host')}`);
        target.searchParams.set('oauth_error', result.error || 'That sign-in is unavailable.');
        res.set('Cache-Control', 'no-store');
        return res.redirect(302, target.toString());
    }
    res.set('Cache-Control', 'no-store');
    return res.redirect(302, result.url);
});

/**
 * The provider redirects the browser here. The session token is delivered in the URL fragment,
 * not the query string: a fragment is never sent to the server and never appears in an access
 * log or a `Referer`, which is the same reason magic links use it. The login page consumes it,
 * stores it, and replaces the history entry before anything can copy it.
 */
router.get('/api/auth/oauth/:provider/callback', async (req, res) => {
    const provider = String(req.params.provider || '').toLowerCase();
    const result = await oauthAuth.completeSignIn(
        provider,
        String(req.query.code || ''),
        String(req.query.state || '')
    ).catch((error) => {
        console.error('OAuth sign-in callback error:', error.message);
        return { ok: false, error: 'The provider sign-in could not be completed.' };
    });
    res.set('Cache-Control', 'no-store');
    const target = new URL('/identity/u/login', `${req.protocol}://${req.get('host')}`);
    if (!result.ok) {
        target.searchParams.set('oauth_error', result.error || 'Sign-in failed.');
        return res.redirect(302, target.toString());
    }
    // The provider proved the first factor; the account also wants an authenticator code. No
    // session token is issued here -- the challenge goes into the fragment and the sign-in
    // page asks for the six digits before `completeSignIn` is ever called on the client.
    if (result.pending2fa) {
        const pending = new URLSearchParams({ twofactor: result.challenge });
        if (result.provider) pending.set('provider', result.provider);
        if (result.nextPath) pending.set('next', result.nextPath);
        return res.redirect(302, `${target.pathname}#${pending.toString()}`);
    }
    const fragment = new URLSearchParams({ oauth: result.token });
    if (result.nextPath) fragment.set('next', result.nextPath);
    return res.redirect(302, `${target.pathname}#${fragment.toString()}`);
});

/**
 * The second step of a provider sign-in.
 *
 * Same shape as the password form's 2FA: a code is posted, and only a matching code produces
 * a token. The challenge is single use and expires in ten minutes, so a dismissed dialog leaves
 * nothing that can be exchanged later. Limited per address because this is the one endpoint an
 * unauthenticated caller can use to guess six digits.
 */
const oauth2faLimit = rateLimitByIp({ name: 'oauth-2fa', maxAttempts: 20, windowSeconds: 15 * 60 });

router.post(['/api/auth/oauth/2fa', '/api/auth/oauth/2fa/'], oauth2faLimit, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const result = await oauthAuth.verifySignInChallenge(
        req.body?.token,
        req.body?.code
    ).catch((error) => {
        console.error('OAuth 2FA error:', error.message);
        return { ok: false, error: 'Could not check that code. Please try again.' };
    });
    if (!result.ok) {
        return res.status(result.requiresTwoFactor ? 401 : 400).json({
            error: result.error || 'That code could not be verified.',
            requiresTwoFactor: Boolean(result.requiresTwoFactor)
        });
    }
    return res.json({ token: result.token, user: result.user, nextPath: result.nextPath || null });
});

router.post(['/api/auth/oauth/2fa/cancel', '/api/auth/oauth/2fa/cancel/'], async (req, res) => {
    res.set('Cache-Control', 'no-store');
    await oauthAuth.cancelSignInChallenge(req.body?.token);
    return res.json({ ok: true });
});

registerMethod(/^\/api\/auth\/oauth\/2fa\/?$/, ['POST']);
registerMethod(/^\/api\/auth\/oauth\/2fa\/cancel\/?$/, ['POST']);

// ---------------------------------------------------------------------------
// Crypto market strip, hot games and the big-win feed
// ---------------------------------------------------------------------------

// Prices are display only and shared by every visitor, so the response is cacheable for the
// same window the service itself caches for. The browser then makes at most one request per
// minute and a half per tab instead of polling an exchange.
router.get(['/api/casino/prices', '/api/casino/prices/'], async (req, res) => {
    try {
        const snapshot = await cryptoTicker.getPrices();
        res.set('Cache-Control', 'public, max-age=60');
        res.json(snapshot);
    } catch (error) {
        console.error('Price feed error:', error.message);
        res.status(503).json({ error: 'Prices are unavailable right now.' });
    }
});

router.get(['/api/casino/hot-games', '/api/casino/hot-games/'], async (req, res) => {
    try {
        const games = await bonusHub.getHotGames(req.query.limit);
        res.set('Cache-Control', 'public, max-age=60');
        res.json({ games });
    } catch (error) {
        console.error('Hot games error:', error.message);
        res.status(500).json({ error: 'Could not load hot games.' });
    }
});

router.get(['/api/casino/big-wins', '/api/casino/big-wins/'], async (req, res) => {
    try {
        const wins = await bonusHub.getBigWins(req.query.limit);
        res.set('Cache-Control', 'public, max-age=30');
        res.json({ wins });
    } catch (error) {
        console.error('Big wins error:', error.message);
        res.status(500).json({ error: 'Could not load recent wins.' });
    }
});

registerMethod(/^\/api\/auth\/oauth\/providers\/?$/, ['GET']);
registerMethod(/^\/api\/auth\/oauth\/[a-z]+\/start\/?$/, ['GET']);
registerMethod(/^\/api\/auth\/oauth\/[a-z]+\/callback\/?$/, ['GET']);
registerMethod(/^\/api\/casino\/prices\/?$/, ['GET']);
registerMethod(/^\/api\/casino\/hot-games\/?$/, ['GET']);
registerMethod(/^\/api\/casino\/big-wins\/?$/, ['GET']);
// POST-only, so a browser opening the address bar link gets 405 naming the verb rather than
// the catch-all 404 that says the contact form does not exist.
registerMethod(/^\/api\/contact\/?$/, ['POST']);
registerMethod(/^\/api\/support\/tickets\/?$/, ['GET']);
registerMethod(/^\/api\/support\/tickets\/[^/]+\/?$/, ['GET']);
registerMethod(/^\/api\/support\/tickets\/[^/]+\/messages\/?$/, ['POST']);
registerMethod(/^\/api\/staff\/support\/tickets\/?$/, ['GET']);
registerMethod(/^\/api\/staff\/support\/tickets\/[^/]+\/?$/, ['GET', 'PATCH']);
registerMethod(/^\/api\/staff\/support\/tickets\/[^/]+\/reply\/?$/, ['POST']);

module.exports = router;