const crypto = require('crypto');
const pool = require('../config/db');
const accountSettings = require('./accountSettings');
const { resolvePublicBaseUrl } = require('./publicBaseUrl');

/**
 * Account linking uses OAuth 2.0 authorization-code redirects, not a label typed into a
 * dialog. The linked account is whatever the provider says it is; nothing the browser sends
 * back is trusted except the one-time state token and the authorization code.
 *
 * Google is a confidential client with a client secret. X uses PKCE as well, because that is
 * required by its OAuth 2.0 authorization-code flow. The PKCE verifier lives in the state row
 * and never reaches the browser.
 */

const PROVIDERS = {
    google: {
        label: 'Google',
        clientIdEnv: 'GOOGLE_CLIENT_ID',
        clientSecretEnv: 'GOOGLE_CLIENT_SECRET',
        authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
        tokenUrl: 'https://oauth2.googleapis.com/token',
        scope: 'openid email profile'
    },
    x: {
        label: 'X.com',
        clientIdEnv: 'X_CLIENT_ID',
        clientSecretEnv: 'X_CLIENT_SECRET',
        authorizeUrl: 'https://x.com/i/oauth2/authorize',
        tokenUrl: 'https://api.x.com/2/oauth2/token',
        userUrl: 'https://api.x.com/2/users/me?user.fields=username,name',
        scope: 'tweet.read users.read'
    }
};

const STATE_TTL_MS = 10 * 60 * 1000;

let ready = false;
let readyPromise = null;

function ensureStateTable() {
    if (ready) return Promise.resolve();
    if (!readyPromise) {
        readyPromise = (async () => {
            await pool.query(`
                CREATE TABLE IF NOT EXISTS oauth_link_states (
                    state TEXT PRIMARY KEY,
                    user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
                    provider VARCHAR(16) NOT NULL CHECK (provider IN ('google', 'x')),
                    code_verifier TEXT,
                    redirect_uri TEXT NOT NULL,
                    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                    expires_at TIMESTAMPTZ NOT NULL
                );
                CREATE INDEX IF NOT EXISTS oauth_link_states_expiry_idx
                    ON oauth_link_states (expires_at);
            `);
            ready = true;
        })().finally(() => {
            readyPromise = null;
        });
    }
    return readyPromise;
}

function providerCredentials(provider) {
    const config = PROVIDERS[provider];
    if (!config) return null;
    const clientId = String(process.env[config.clientIdEnv] || '').trim();
    const clientSecret = String(process.env[config.clientSecretEnv] || '').trim();
    if (!clientId || !clientSecret) return null;
    return { config, clientId, clientSecret };
}

function availability() {
    return {
        google: Boolean(providerCredentials('google')),
        x: Boolean(providerCredentials('x'))
    };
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

function originForRequest(req) {
    return `${req.protocol}://${req.get('host')}`;
}

function redirectUriFor(req, provider) {
    const override = String(process.env[`${provider.toUpperCase()}_REDIRECT_URI`] || '').trim();
    if (override) {
        try {
            const parsed = new URL(override);
            if (['http:', 'https:'].includes(parsed.protocol)) return parsed.toString();
        } catch { /* fall through to the derived origin */ }
    }
    const publicBase = resolvePublicBaseUrl();
    const origin = process.env.APP_BASE_URL && publicBase.ok
        ? publicBase.baseUrl.origin
        : originForRequest(req);
    return `${origin}/api/user/account-settings/oauth/${provider}/callback`;
}

async function createAuthorizationUrl(userId, provider, req) {
    const credentials = providerCredentials(provider);
    if (!credentials) {
        return {
            ok: false,
            status: 503,
            error: `${PROVIDERS[provider]?.label || 'That provider'} OAuth is not configured.`
        };
    }
    await ensureStateTable();
    // Abandoned starts never come back to delete their row; sweep them as new ones arrive.
    await pool.query('DELETE FROM oauth_link_states WHERE expires_at < NOW()');
    const state = base64url(crypto.randomBytes(32));
    const verifier = makeVerifier();
    const redirectUri = redirectUriFor(req, provider);
    await pool.query(
        `INSERT INTO oauth_link_states (state, user_id, provider, code_verifier, redirect_uri, expires_at)
         VALUES ($1, $2, $3, $4, $5, NOW() + INTERVAL '10 minutes')`,
        [state, userId, provider, verifier, redirectUri]
    );

    const url = new URL(credentials.config.authorizeUrl);
    url.searchParams.set('client_id', credentials.clientId);
    url.searchParams.set('redirect_uri', redirectUri);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('scope', credentials.config.scope);
    url.searchParams.set('state', state);
    if (provider === 'google') {
        url.searchParams.set('access_type', 'online');
        url.searchParams.set('prompt', 'select_account');
    } else {
        url.searchParams.set('code_challenge', challengeFor(verifier));
        url.searchParams.set('code_challenge_method', 'S256');
    }
    return { ok: true, url: url.toString() };
}

async function exchangeGoogle(credentials, code, redirectUri) {
    const tokenRes = await fetch(credentials.config.tokenUrl, {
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
    const token = await tokenRes.json().catch(() => ({}));
    if (!tokenRes.ok || !token.access_token) {
        throw new Error(token.error_description || 'Google did not return an access token.');
    }
    const userRes = await fetch('https://openidconnect.googleapis.com/v1/userinfo', {
        headers: { Authorization: `Bearer ${token.access_token}` },
        signal: AbortSignal.timeout(10000)
    });
    const user = await userRes.json().catch(() => ({}));
    if (!userRes.ok) throw new Error(user.error_description || 'Google did not return an account.');
    if (user.email_verified === false) throw new Error('Google did not confirm that email address.');
    if (!user.sub) throw new Error('Google did not return an account id.');
    return {
        label: user.email || user.name || `Google account ${user.sub}`,
        providerUserId: String(user.sub),
        email: user.email || null
    };
}

async function exchangeX(credentials, code, redirectUri, verifier) {
    const basic = Buffer.from(`${credentials.clientId}:${credentials.clientSecret}`).toString('base64');
    const tokenRes = await fetch(credentials.config.tokenUrl, {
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
    const token = await tokenRes.json().catch(() => ({}));
    if (!tokenRes.ok || !token.access_token) {
        throw new Error(token.error_description || token.error || 'X did not return an access token.');
    }
    const userRes = await fetch(credentials.config.userUrl, {
        headers: { Authorization: `Bearer ${token.access_token}` },
        signal: AbortSignal.timeout(10000)
    });
    const payload = await userRes.json().catch(() => ({}));
    if (!userRes.ok || !payload.data) {
        throw new Error(payload.detail || payload.title || 'X did not return an account.');
    }
    if (!payload.data.id) throw new Error('X did not return an account id.');
    return {
        label: payload.data.username ? `@${payload.data.username}` : (payload.data.name || 'X account'),
        providerUserId: String(payload.data.id),
        email: null
    };
}

/**
 * Completes a provider callback. The state row is deleted before the code is exchanged, so
 * replaying the callback cannot consume a second code or link a second account.
 */
async function completeCallback(provider, code, state) {
    if (!PROVIDERS[provider] || !code || !state) {
        return { ok: false, error: 'The sign-in response was incomplete.' };
    }
    // Reject malformed states before touching the database. The state this service issues is
    // 43 base64url characters; anything outside that shape is a probe, not a callback.
    if (!/^[A-Za-z0-9_-]{20,128}$/.test(state) || String(code).length > 2048) {
        return { ok: false, error: 'The sign-in response was not valid.' };
    }
    await ensureStateTable();
    const stateRes = await pool.query(
        `DELETE FROM oauth_link_states
          WHERE state = $1 AND provider = $2 AND expires_at > NOW()
          RETURNING user_id, code_verifier, redirect_uri`,
        [state, provider]
    );
    if (stateRes.rows.length === 0) {
        return { ok: false, error: 'This sign-in link expired. Start again from Settings.' };
    }
    const row = stateRes.rows[0];
    const credentials = providerCredentials(provider);
    if (!credentials) {
        return { ok: false, error: `${PROVIDERS[provider].label} OAuth is not configured.` };
    }

    let profile;
    try {
        profile = provider === 'google'
            ? await exchangeGoogle(credentials, code, row.redirect_uri)
            : await exchangeX(credentials, code, row.redirect_uri, row.code_verifier);
    } catch (error) {
        return { ok: false, error: error.message || 'The provider did not complete the connection.' };
    }

    await accountSettings.ensureSettingsTables();
    const userId = Number(row.user_id);

    // The provider identity is what sign-in reads. Without this row, Settings could say
    // "connected" while X sign-in answered "No account is linked to that X account". Write it
    // in the same request as the display row, and refuse to move an identity between users.
    const ownerRes = await pool.query(
        'SELECT user_id FROM oauth_identities WHERE provider = $1 AND provider_user_id = $2',
        [provider, profile.providerUserId]
    );
    if (ownerRes.rows.length > 0 && Number(ownerRes.rows[0].user_id) !== userId) {
        return { ok: false, error: `That ${PROVIDERS[provider].label} account is already connected to another player.` };
    }
    try {
        // One identity per provider and player. Connecting a different X account replaces the
        // old identity instead of leaving two rows that sign-in has to guess between.
        await pool.query('DELETE FROM oauth_identities WHERE user_id = $1 AND provider = $2', [userId, provider]);
        await pool.query(
            `INSERT INTO oauth_identities (provider, provider_user_id, user_id, email, last_used_at)
             VALUES ($1, $2, $3, $4, NOW())
             ON CONFLICT (provider, provider_user_id)
             DO UPDATE SET user_id = EXCLUDED.user_id, email = EXCLUDED.email, last_used_at = NOW()`,
            [provider, profile.providerUserId, userId, profile.email]
        );
    } catch (error) {
        console.error('OAuth identity save error:', error.message);
        return { ok: false, error: 'That provider account could not be saved. Try connecting it again.' };
    }

    const linked = await accountSettings.linkAccount(userId, provider, profile.label, {
        mask: provider !== 'x',
        oauthVerified: true
    });
    if (!linked.ok) {
        // Do not leave a sign-in identity behind for a link the player was told failed.
        await pool.query(
            'DELETE FROM oauth_identities WHERE provider = $1 AND provider_user_id = $2 AND user_id = $3',
            [provider, profile.providerUserId, userId]
        ).catch(() => {});
        return { ok: false, error: linked.error };
    }
    return {
        ok: true,
        provider,
        label: profile.label,
        userId,
        redirectUri: row.redirect_uri
    };
}

module.exports = {
    PROVIDERS,
    STATE_TTL_MS,
    availability,
    createAuthorizationUrl,
    completeCallback,
    ensureStateTable,
    challengeFor,
    makeVerifier,
    redirectUriFor,
    providerCredentials
};