/**
 * Sign in / sign up with Google and X.
 *
 * This is deliberately separate from `oauthLinking`, which attaches a provider account to an
 * account that already exists. The two flows share the provider endpoints but not the trust
 * model: linking starts from an authenticated session and only ever touches that user, while
 * sign-in starts from a browser with no session and has to decide *which* account, if any, the
 * provider identity belongs to.
 *
 * The rules that make that safe:
 *
 *   - An identity is a `(provider, provider_user_id)` pair. `provider_user_id` is the
 *     provider's immutable id (`sub` for Google, `data.id` for X), never the email or handle,
 *     because both can change.
 *   - Google is the only provider whose email may be trusted, because the userinfo endpoint
 *     says `email_verified: true`. An X account has no verified email at all, so an X identity
 *     never links itself to an existing account by address. A mistaken link is account
 *     takeover, and "the address matches" is not proof for a provider that did not verify it.
 *   - Sign-up only creates an account when the provider gave a usable email (Google) or the
 *     visitor typed one into the create-account form (X). That typed address is marked
 *     unverified, exactly as a password registration is.
 *   - The state row is single-use and deleted before the code is exchanged, so replaying the
 *     callback cannot consume a second code.
 */

const crypto = require('crypto');
const pool = require('../config/db');
const { PROVIDERS, providerCredentials } = require('./oauthLinking');
const { resolvePublicBaseUrl } = require('./publicBaseUrl');
const identity = require('./identity');
const accountSettings = require('./accountSettings');
const { hashPassword } = require('../controllers/authController');

const STATE_TTL_MINUTES = 10;
const PROVIDER_KEYS = ['google', 'x'];

let ready = false;
let readyPromise = null;

function ensureTables() {
    if (ready) return Promise.resolve();
    if (!readyPromise) {
        readyPromise = (async () => {
            await pool.query(`
                CREATE TABLE IF NOT EXISTS oauth_login_states (
                    state TEXT PRIMARY KEY,
                    provider VARCHAR(16) NOT NULL CHECK (provider IN ('google', 'x')),
                    mode VARCHAR(12) NOT NULL DEFAULT 'login',
                    code_verifier TEXT,
                    redirect_uri TEXT NOT NULL,
                    next_path TEXT,
                    suggested_email TEXT,
                    suggested_username TEXT,
                    referral_code TEXT,
                    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                    expires_at TIMESTAMPTZ NOT NULL
                );
                CREATE INDEX IF NOT EXISTS oauth_login_states_expiry_idx
                    ON oauth_login_states (expires_at);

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
                CREATE INDEX IF NOT EXISTS oauth_identities_user_idx
                    ON oauth_identities (user_id);

                -- A provider sign-in that stopped at the authenticator step. The row holds
                -- no session: it is the promise that this browser already proved the first
                -- factor, and it is exchanged for a token only when the six digits match.
                CREATE TABLE IF NOT EXISTS oauth_login_challenges (
                    token_hash TEXT PRIMARY KEY,
                    user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
                    provider VARCHAR(16) NOT NULL,
                    next_path TEXT,
                    attempts INTEGER NOT NULL DEFAULT 0,
                    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                    expires_at TIMESTAMPTZ NOT NULL
                );
                CREATE INDEX IF NOT EXISTS oauth_login_challenges_expiry_idx
                    ON oauth_login_challenges (expires_at);
            `);
            ready = true;
        })().finally(() => {
            readyPromise = null;
        });
    }
    return readyPromise;
}

function availability() {
    const result = {};
    for (const key of PROVIDER_KEYS) result[key] = Boolean(providerCredentials(key));
    return result;
}

function base64url(value) {
    return Buffer.from(value).toString('base64url');
}

function makeVerifier() {
    return base64url(crypto.randomBytes(32));
}

function challengeFor(verifier) {
    return base64url(crypto.createHash('sha256').update(verifier).digest());
}

function safeNextPath(value) {
    if (typeof value !== 'string') return null;
    const candidate = value.trim();
    if (!candidate.startsWith('/') || candidate.startsWith('//') || candidate.startsWith('/\\')) return null;
    if (candidate.length > 2048) return null;
    return candidate;
}

function isLocalHost(host) {
    return /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(String(host || '').trim());
}

/**
 * Where the provider sends the browser back.
 *
 * The env override wins, with one exception: a request served from localhost always comes back
 * to localhost. A shared `.env` (or a copied production value) that points at the deployed site
 * otherwise sends a local browser to production mid-flow, so the local server never sees the
 * callback and the operator is left debugging a callback that ran on somebody else's host.
 */
function callbackUrlFor(req, provider) {
    const host = req.get('host') || '';
    const override = String(process.env[`${provider.toUpperCase()}_LOGIN_REDIRECT_URI`] || '').trim();
    if (override) {
        try {
            const parsed = new URL(override);
            if (['http:', 'https:'].includes(parsed.protocol)) {
                const localOverride = isLocalHost(parsed.host);
                if (!isLocalHost(host) || localOverride) return parsed.toString();
            }
        } catch { /* fall through to the derived origin */ }
    }
    const publicBase = resolvePublicBaseUrl();
    const origin = process.env.APP_BASE_URL && publicBase.ok
        ? publicBase.baseUrl.origin
        : `${req.protocol}://${req.get('host')}`;
    return `${origin}/api/auth/oauth/${provider}/callback`;
}

async function beginSignIn(provider, req, options = {}) {
    if (!PROVIDERS[provider]) {
        return { ok: false, status: 404, error: 'Unknown sign-in provider.' };
    }
    const credentials = providerCredentials(provider);
    if (!credentials) {
        return {
            ok: false,
            status: 503,
            error: `${PROVIDERS[provider].label} sign-in is not configured on this deployment.`
        };
    }
    await ensureTables();
    await pool.query('DELETE FROM oauth_login_states WHERE expires_at < NOW()');

    const mode = options.mode === 'register' ? 'register' : 'login';
    const state = base64url(crypto.randomBytes(32));
    const verifier = makeVerifier();
    const redirectUri = callbackUrlFor(req, provider);
    const nextPath = safeNextPath(options.next);
    await pool.query(
        `INSERT INTO oauth_login_states
            (state, provider, mode, code_verifier, redirect_uri, next_path,
             suggested_email, suggested_username, referral_code, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NOW() + ($10 || ' minutes')::interval)`,
        [
            state, provider, mode, verifier, redirectUri, nextPath,
            String(options.email || '').slice(0, 254) || null,
            String(options.username || '').slice(0, 20) || null,
            String(options.referralCode || '').slice(0, 16) || null,
            String(STATE_TTL_MINUTES)
        ]
    );

    const url = new URL(credentials.config.authorizeUrl);
    url.searchParams.set('client_id', credentials.clientId);
    url.searchParams.set('redirect_uri', redirectUri);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('state', state);
    if (provider === 'google') {
        url.searchParams.set('scope', 'openid email profile');
        url.searchParams.set('prompt', 'select_account');
        url.searchParams.set('access_type', 'online');
    } else {
        // Email is not part of X's scope. The typed address from the create-account form is
        // used for sign-up, and never for linking an existing account.
        //
        // `tweet.read` is requested alongside `users.read` because X's developer portal treats
        // the pair as the baseline for an app that calls /2/users/me: with `users.read` alone
        // the profile lookup comes back 403 Forbidden after a successful authorisation. The
        // linking flow has always sent both; this one did not, which is why "Continue with X"
        // failed at the last step while Settings' connect button worked.
        url.searchParams.set('scope', credentials.config.scope || 'tweet.read users.read');
        url.searchParams.set('code_challenge', challengeFor(verifier));
        url.searchParams.set('code_challenge_method', 'S256');
    }
    return { ok: true, url: url.toString() };
}

async function exchangeProfile(provider, credentials, code, redirectUri, verifier) {
    let token;
    if (provider === 'google') {
        const response = await fetch(credentials.config.tokenUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
                code,
                client_id: credentials.clientId,
                client_secret: credentials.clientSecret,
                redirect_uri: redirectUri,
                grant_type: 'authorization_code'
            }),
            signal: AbortSignal.timeout(10000)
        });
        token = await response.json().catch(() => ({}));
        if (!response.ok || !token.access_token) {
            throw new Error(token.error_description || 'Google did not return an access token.');
        }
        const userResponse = await fetch('https://openidconnect.googleapis.com/v1/userinfo', {
            headers: { Authorization: `Bearer ${token.access_token}` },
            signal: AbortSignal.timeout(10000)
        });
        const profile = await userResponse.json().catch(() => ({}));
        if (!userResponse.ok || !profile.sub) {
            throw new Error(profile.error_description || 'Google did not return an account.');
        }
        return {
            providerUserId: String(profile.sub),
            email: profile.email ? String(profile.email).toLowerCase() : null,
            emailVerified: profile.email_verified === true,
            label: profile.email || profile.name || `Google account ${profile.sub}`,
            displayName: profile.name || null
        };
    }

    const basic = Buffer.from(`${credentials.clientId}:${credentials.clientSecret}`).toString('base64');
    const tokenResponse = await fetch(credentials.config.tokenUrl, {
        method: 'POST',
        headers: {
            Authorization: `Basic ${basic}`,
            'Content-Type': 'application/x-www-form-urlencoded'
        },
        body: new URLSearchParams({
            code,
            grant_type: 'authorization_code',
            redirect_uri: redirectUri,
            code_verifier: verifier
        }),
        signal: AbortSignal.timeout(10000)
    });
    token = await tokenResponse.json().catch(() => ({}));
    if (!tokenResponse.ok || !token.access_token) {
        throw new Error(token.error_description || token.error || 'X did not return an access token.');
    }
    const profileResponse = await fetch(credentials.config.userUrl, {
        headers: { Authorization: `Bearer ${token.access_token}` },
        signal: AbortSignal.timeout(10000)
    });
    const payload = await profileResponse.json().catch(() => ({}));
    if (!profileResponse.ok || !payload.data?.id) {
        if (profileResponse.status === 403) {
            // The authorisation succeeded and the token is good, so a 403 here is about what
            // the app is allowed to read, not about the visitor's account. Saying "X refused"
            // without saying why sent people looking for a bug in their own login.
            throw new Error('X refused the profile request (403 Forbidden). The X app needs the tweet.read and users.read scopes, and the callback URL registered must match this deployment.');
        }
        throw new Error(payload.detail || payload.title || 'X did not return an account.');
    }
    return {
        providerUserId: String(payload.data.id),
        email: null,
        emailVerified: false,
        label: payload.data.username ? `@${payload.data.username}` : (payload.data.name || 'X account'),
        displayName: payload.data.name || payload.data.username || null
    };
}

async function uniqueUsername(client, preferred, email) {
    const raw = String(preferred || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 20)
        || String(email || '').split('@')[0].replace(/[^A-Za-z0-9_-]/g, '').slice(0, 16)
        || 'player';
    let candidate = raw.length >= 3 ? raw : `${raw}player`;
    for (let attempt = 0; attempt < 50; attempt += 1) {
        const suffix = attempt === 0 ? '' : String(crypto.randomInt(10, 9999));
        const trimmed = `${candidate.slice(0, 20 - suffix.length)}${suffix}`;
        const taken = await client.query('SELECT 1 FROM users WHERE LOWER(username) = LOWER($1) LIMIT 1', [trimmed]);
        if (taken.rows.length === 0) return trimmed;
    }
    return `player${crypto.randomInt(10000, 999999)}`;
}

async function createUserForProfile(client, profile, state) {
    const email = profile.email || state.suggested_email;
    const username = await uniqueUsername(client, state.suggested_username, email);
    const passwordHash = await hashPassword(base64url(crypto.randomBytes(32)));
    let referredBy = null;
    if (state.referral_code) {
        const referrer = await client.query(
            'SELECT id FROM users WHERE LOWER(referral_code) = LOWER($1) LIMIT 1',
            [state.referral_code]
        );
        if (referrer.rows.length > 0) referredBy = referrer.rows[0].id;
    }
    const inserted = await client.query(
        `INSERT INTO users (username, email, password_hash, email_verified_at, referral_code, referred_by, referral_earnings)
         VALUES ($1, $2, $3, $4, $5, $6, 0)
         RETURNING id, username, referral_code, email, balance, demo_balance, token_version`,
        [
            username,
            email || null,
            passwordHash,
            // A Google address has been proven by Google. An address typed into the sign-up
            // form alongside "continue with X" has not been proven by anybody, so it stays
            // unverified and the normal confirmation flow applies.
            profile.emailVerified ? new Date() : null,
            identity.referralCodeFor(username),
            referredBy
        ]
    );
    return inserted.rows[0];
}

async function completeSignIn(provider, code, state) {
    if (!PROVIDERS[provider] || !code || !state) {
        return { ok: false, error: 'The sign-in response was incomplete.' };
    }
    if (!/^[A-Za-z0-9_-]{20,128}$/.test(state) || String(code).length > 2048) {
        return { ok: false, error: 'The sign-in response was not valid.' };
    }
    await ensureTables();
    // `linked_accounts` belongs to the settings service and is created lazily there. A brand
    // new account that signs up through a provider has never opened Settings, so without this
    // the "record the provider as a linked account" insert below would run against a table
    // that does not exist yet.
    await accountSettings.ensureSettingsTables();
    const stateRes = await pool.query(
        `DELETE FROM oauth_login_states
          WHERE state = $1 AND provider = $2 AND expires_at > NOW()
          RETURNING mode, code_verifier, redirect_uri, next_path,
                    suggested_email, suggested_username, referral_code`,
        [state, provider]
    );
    if (stateRes.rows.length === 0) {
        return { ok: false, error: 'This sign-in link expired. Please start again.' };
    }
    const row = stateRes.rows[0];
    const credentials = providerCredentials(provider);
    if (!credentials) {
        return { ok: false, error: `${PROVIDERS[provider].label} sign-in is not configured.` };
    }

    let profile;
    try {
        profile = await exchangeProfile(provider, credentials, code, row.redirect_uri, row.code_verifier);
    } catch (error) {
        return { ok: false, error: error.message || 'The provider did not complete the sign-in.' };
    }

    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        const existingIdentity = await client.query(
            `SELECT user_id FROM oauth_identities WHERE provider = $1 AND provider_user_id = $2`,
            [provider, profile.providerUserId]
        );

        let user = null;
        if (existingIdentity.rows.length > 0) {
            const found = await client.query(
                `SELECT id, username, referral_code, email, balance, demo_balance, token_version, totp_enabled, totp_secret
                   FROM users WHERE id = $1`,
                [existingIdentity.rows[0].user_id]
            );
            user = found.rows[0] || null;
            if (!user) {
                await client.query('ROLLBACK');
                return { ok: false, error: 'That linked account no longer exists.' };
            }
        } else if (profile.email && profile.emailVerified) {
            // Google proved this address, so the person signing in is the person who owns the
            // account registered under it. Any other provider reaching this branch would be an
            // account takeover, which is why `emailVerified` is part of the condition.
            const byEmail = await client.query(
                `SELECT id, username, referral_code, email, balance, demo_balance, token_version, totp_enabled, totp_secret
                   FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1`,
                [profile.email]
            );
            user = byEmail.rows[0] || null;
        }

        if (!user) {
            if (row.mode !== 'register') {
                await client.query('ROLLBACK');
                return {
                    ok: false,
                    error: provider === 'x'
                        ? 'No account is linked to that X account. Sign in another way, then connect X in Settings.'
                        : 'No account is linked to that Google account. Create an account to continue.'
                };
            }
            if (!profile.email && !row.suggested_email) {
                await client.query('ROLLBACK');
                return {
                    ok: false,
                    error: 'X does not share an email address. Type your email in the create-account form and try again.'
                };
            }
            // X does not verify the address the visitor typed, so it must never attach to an
            // existing account by address. Refusing the collision is the safe half of that: the
            // visitor is told to sign in with the account they already own.
            if (!profile.email && row.suggested_email) {
                const collision = await client.query(
                    'SELECT 1 FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1',
                    [row.suggested_email]
                );
                if (collision.rows.length > 0) {
                    await client.query('ROLLBACK');
                    return {
                        ok: false,
                        error: 'An account with that email already exists. Sign in with it, then connect X in Settings.'
                    };
                }
            }
            user = await createUserForProfile(client, profile, row);
        }

        await client.query(
            `INSERT INTO oauth_identities (provider, provider_user_id, user_id, email, last_used_at)
             VALUES ($1, $2, $3, $4, NOW())
             ON CONFLICT (provider, provider_user_id)
             DO UPDATE SET user_id = EXCLUDED.user_id, email = EXCLUDED.email, last_used_at = NOW()`,
            [provider, profile.providerUserId, user.id, profile.email || null]
        );

        // Keep the settings panel honest: a sign-in provider is also a linked account.
        await client.query(
            `INSERT INTO linked_accounts (user_id, provider, account_label)
             VALUES ($1, $2, $3)
             ON CONFLICT (user_id, provider)
             DO UPDATE SET account_label = EXCLUDED.account_label, created_at = NOW()`,
            [user.id, provider, provider === 'x' ? profile.label.slice(0, 160) : String(profile.email || profile.label).slice(0, 160)]
        );

        // An authenticator app is a second factor, and a provider redirect proves only the
        // first one. The provider identity above is a fact and is recorded either way; what is
        // withheld is the session. A challenge row carries the last step, and the six digits
        // are exchanged for a token by `verifySignInChallenge` -- so "Continue with Google"
        // no longer skips the code that password sign-in requires, and it no longer dead-ends
        // on the sign-in screen either.
        if (user?.totp_enabled === true && user.totp_secret) {
            const challenge = base64url(crypto.randomBytes(32));
            await client.query(`DELETE FROM oauth_login_challenges WHERE expires_at < NOW()`);
            await client.query(
                `INSERT INTO oauth_login_challenges (token_hash, user_id, provider, next_path, expires_at)
                 VALUES ($1, $2, $3, $4, NOW() + interval '10 minutes')`,
                [hashChallenge(challenge), user.id, provider, row.next_path || null]
            );
            await client.query('COMMIT');
            return { ok: true, pending2fa: true, challenge, provider, nextPath: row.next_path || null };
        }

        await client.query('COMMIT');

        const { issueToken } = require('../controllers/authController');
        const token = issueToken(user);
        if (!token) return { ok: false, error: 'Sign-in is not configured on this deployment.' };

        return {
            ok: true,
            provider,
            token,
            nextPath: row.next_path || null,
            created: Boolean(row.mode === 'register'),
            user: {
                id: user.id,
                username: user.username,
                email: user.email,
                balance: user.balance,
                demoBalance: user.demo_balance
            }
        };
    } catch (error) {
        try { await client.query('ROLLBACK'); } catch { /* already gone */ }
        console.error('OAuth sign-in error:', error.message);
        return { ok: false, error: 'Could not complete that sign-in. Please try again.' };
    } finally {
        client.release();
    }
}

function hashChallenge(value) {
    return crypto.createHash('sha256').update(String(value)).digest('base64url');
}

function publicUser(user) {
    return {
        id: user.id,
        username: user.username,
        email: user.email,
        balance: user.balance,
        demoBalance: user.demo_balance
    };
}

/**
 * Exchanges an authenticator code for the session a provider sign-in withheld.
 *
 * The challenge is single use: it is deleted the moment the code matches, so a captured code
 * cannot be replayed against a row that no longer exists. Wrong codes are counted, and five of
 * them retire the challenge -- the same policy as the password form, which also cannot be
 * driven indefinitely.
 */
async function verifySignInChallenge(challenge, code) {
    const value = String(challenge || '').trim();
    if (!value) return { ok: false, error: 'Start the sign-in again.' };
    if (!/^[A-Za-z0-9_-]{20,128}$/.test(value)) {
        return { ok: false, error: 'This sign-in link is not valid. Start again.' };
    }
    const digits = String(code || '').replace(/\s+/g, '');
    if (!/^\d{6}$/.test(digits)) {
        return { ok: false, requiresTwoFactor: true, error: 'Enter the six-digit code from your authenticator app.' };
    }

    await ensureTables();
    const hash = hashChallenge(value);
    const found = await pool.query(
        `SELECT c.user_id, c.attempts, c.next_path, u.totp_secret, u.totp_enabled
           FROM oauth_login_challenges c
           JOIN users u ON u.id = c.user_id
          WHERE c.token_hash = $1 AND c.expires_at > NOW()`,
        [hash]
    );
    if (found.rows.length === 0) {
        return { ok: false, error: 'This sign-in expired. Start again.' };
    }
    const row = found.rows[0];
    if (row.totp_enabled !== true || !row.totp_secret) {
        await pool.query('DELETE FROM oauth_login_challenges WHERE token_hash = $1', [hash]);
        return { ok: false, error: 'Two-factor authentication is no longer on for this account. Sign in again.' };
    }
    if (row.attempts >= 5) {
        await pool.query('DELETE FROM oauth_login_challenges WHERE token_hash = $1', [hash]);
        return { ok: false, error: 'Too many codes were tried. Start the sign-in again.' };
    }
    if (!accountSettings.verifyTotp(row.totp_secret, digits)) {
        await pool.query('UPDATE oauth_login_challenges SET attempts = attempts + 1 WHERE token_hash = $1', [hash]);
        return { ok: false, requiresTwoFactor: true, error: 'That authenticator code is not valid. Try the next code.' };
    }

    await pool.query('DELETE FROM oauth_login_challenges WHERE token_hash = $1', [hash]);
    const userRes = await pool.query(
        `SELECT id, username, email, balance, demo_balance, token_version
           FROM users WHERE id = $1`,
        [row.user_id]
    );
    const user = userRes.rows[0];
    if (!user) return { ok: false, error: 'That account no longer exists.' };
    const { issueToken } = require('../controllers/authController');
    const token = issueToken(user);
    if (!token) return { ok: false, error: 'Sign-in is not configured on this deployment.' };
    return { ok: true, token, user: publicUser(user), nextPath: row.next_path || null };
}

/** Abandons a pending challenge. Used by the cancel button, so it cannot sit around either. */
async function cancelSignInChallenge(challenge) {
    const value = String(challenge || '').trim();
    if (!/^[A-Za-z0-9_-]{20,128}$/.test(value)) return { ok: true };
    try {
        await ensureTables();
        await pool.query('DELETE FROM oauth_login_challenges WHERE token_hash = $1', [hashChallenge(value)]);
    } catch (error) {
        console.error('OAuth challenge cancel error:', error.message);
    }
    return { ok: true };
}

module.exports = {
    ensureTables,
    availability,
    beginSignIn,
    completeSignIn,
    verifySignInChallenge,
    cancelSignInChallenge
};
