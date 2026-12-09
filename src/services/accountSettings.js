const crypto = require('crypto');
const QRCode = require('qrcode');
const pool = require('../config/db');

const PREFERENCE_COLUMNS = {
    privacy_show_bets: 'privacyShowBets',
    privacy_show_stats: 'privacyShowStats',
    notify_deposits: 'notifyDeposits',
    notify_wins: 'notifyWins',
    notify_system: 'notifySystem',
    notify_chat: 'notifyChat'
};

const LINKED_PROVIDERS = new Set(['google', 'x', 'wallet']);
const PROVIDER_LABELS = { google: 'Google', x: 'X.com', wallet: 'Wallet' };

let ready = false;
let readyPromise = null;

function ensureSettingsTables() {
    if (ready) return Promise.resolve();
    if (!readyPromise) {
        readyPromise = (async () => {
            await pool.query(`
                ALTER TABLE users
                    ADD COLUMN IF NOT EXISTS privacy_show_bets BOOLEAN NOT NULL DEFAULT TRUE,
                    ADD COLUMN IF NOT EXISTS privacy_show_stats BOOLEAN NOT NULL DEFAULT TRUE,
                    ADD COLUMN IF NOT EXISTS notify_deposits BOOLEAN NOT NULL DEFAULT TRUE,
                    ADD COLUMN IF NOT EXISTS notify_wins BOOLEAN NOT NULL DEFAULT TRUE,
                    ADD COLUMN IF NOT EXISTS notify_system BOOLEAN NOT NULL DEFAULT TRUE,
                    ADD COLUMN IF NOT EXISTS notify_chat BOOLEAN NOT NULL DEFAULT TRUE,
                    ADD COLUMN IF NOT EXISTS totp_secret TEXT,
                    ADD COLUMN IF NOT EXISTS totp_enabled BOOLEAN NOT NULL DEFAULT FALSE,
                    ADD COLUMN IF NOT EXISTS totp_verified_at TIMESTAMPTZ;

                CREATE TABLE IF NOT EXISTS linked_accounts (
                    id BIGSERIAL PRIMARY KEY,
                    user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
                    provider VARCHAR(16) NOT NULL,
                    account_label VARCHAR(160) NOT NULL,
                    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                    UNIQUE (user_id, provider, account_label)
                );

                -- Older installations were created with one row per provider. Dropping that
                -- constraint is what allows a second wallet address to be saved at all; the
                -- three-column uniqueness below still keeps a provider identity single-row.
                ALTER TABLE linked_accounts
                    DROP CONSTRAINT IF EXISTS linked_accounts_user_id_provider_key;
                CREATE UNIQUE INDEX IF NOT EXISTS linked_accounts_user_provider_label_key
                    ON linked_accounts (user_id, provider, account_label);
                CREATE INDEX IF NOT EXISTS linked_accounts_wallet_idx
                    ON linked_accounts (user_id, created_at)
                    WHERE provider = 'wallet';

                -- Provider sign-in reads this table. Settings reads linked_accounts. A link
                -- that exists in only one of them is not a link: it either cannot sign in or
                -- silently disappears on the next page load. Both are written together now.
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
                CREATE INDEX IF NOT EXISTS oauth_identities_user_idx ON oauth_identities (user_id);

                CREATE TABLE IF NOT EXISTS blocked_users (
                    id BIGSERIAL PRIMARY KEY,
                    user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
                    blocked_user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
                    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                    UNIQUE (user_id, blocked_user_id)
                );
            `);
            ready = true;
        })().finally(() => {
            readyPromise = null;
        });
    }
    return readyPromise;
}

function maskLabel(value) {
    const text = String(value || '').trim();
    if (!text) return 'Linked account';
    if (text.includes('@')) {
        const [name, domain] = text.split('@');
        const visible = name.slice(0, Math.min(3, name.length));
        return `${visible}***@${domain}`;
    }
    if (text.length > 12) return `${text.slice(0, 6)}…${text.slice(-4)}`;
    return text;
}

/**
 * A wallet label is an address, not a free-form name. Accepting arbitrary text made "wallet
 * connected" mean nothing: the row could hold any string and no chain could ever use it.
 * EVM addresses are 0x + 40 hex; Solana addresses are base58 and 32-44 characters.
 */
function isWalletAddress(value) {
    const text = String(value || '').trim();
    return /^0x[a-fA-F0-9]{40}$/.test(text) || /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(text);
}

function walletChain(value) {
    const text = String(value || '').trim();
    if (/^0x[a-fA-F0-9]{40}$/.test(text)) return 'evm';
    if (/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(text)) return 'solana';
    return '';
}

function base32Encode(buffer) {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
    let bits = 0;
    let value = 0;
    let output = '';
    for (const byte of buffer) {
        value = (value << 8) | byte;
        bits += 8;
        while (bits >= 5) {
            output += alphabet[(value >>> (bits - 5)) & 31];
            bits -= 5;
        }
    }
    if (bits > 0) output += alphabet[(value << (5 - bits)) & 31];
    return output;
}

function base32Decode(input) {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
    let bits = 0;
    let value = 0;
    const bytes = [];
    for (const char of String(input || '').toUpperCase().replace(/=+$/g, '')) {
        const index = alphabet.indexOf(char);
        if (index === -1) continue;
        value = (value << 5) | index;
        bits += 5;
        if (bits >= 8) {
            bytes.push((value >>> (bits - 8)) & 0xff);
            bits -= 8;
        }
    }
    return Buffer.from(bytes);
}

function generateTotp(secret, timestamp = Date.now()) {
    const key = base32Decode(secret);
    if (key.length === 0) return '';
    const counter = Math.floor(timestamp / 30000);
    const buffer = Buffer.alloc(8);
    buffer.writeBigUInt64BE(BigInt(counter));
    const digest = crypto.createHmac('sha1', key).update(buffer).digest();
    const offset = digest[digest.length - 1] & 0x0f;
    const binary = ((digest[offset] & 0x7f) << 24)
        | ((digest[offset + 1] & 0xff) << 16)
        | ((digest[offset + 2] & 0xff) << 8)
        | (digest[offset + 3] & 0xff);
    return String(binary % 1_000_000).padStart(6, '0');
}

function verifyTotp(secret, token, window = 1) {
    const code = String(token || '').replace(/\s+/g, '');
    if (!/^\d{6}$/.test(code)) return false;
    const now = Date.now();
    for (let offset = -window; offset <= window; offset += 1) {
        if (generateTotp(secret, now + offset * 30000) === code) return true;
    }
    return false;
}

function buildOtpAuthUrl(secret, email) {
    const issuer = 'Hoodbits';
    const account = email || 'player';
    return `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(account)}`
        + `?secret=${encodeURIComponent(secret)}&issuer=${encodeURIComponent(issuer)}`
        + '&algorithm=SHA1&digits=6&period=30';
}

async function getAccountSettings(userId) {
    await ensureSettingsTables();
    const userRes = await pool.query(
        `SELECT privacy_show_bets, privacy_show_stats,
                notify_deposits, notify_wins, notify_system, notify_chat,
                totp_enabled, email
           FROM users
          WHERE id = $1`,
        [userId]
    );
    if (userRes.rows.length === 0) return null;
    const user = userRes.rows[0];

    const [linkedRes, blockedRes] = await Promise.all([
        pool.query(
            `SELECT la.provider, la.account_label, la.created_at,
                    (la.provider = 'wallet' OR EXISTS (
                        SELECT 1 FROM oauth_identities oi
                         WHERE oi.user_id = la.user_id AND oi.provider = la.provider
                    )) AS identity_backed
               FROM linked_accounts la
              WHERE la.user_id = $1
              ORDER BY la.created_at ASC`,
            [userId]
        ),
        pool.query(
            `SELECT bu.id, bu.blocked_user_id, bu.created_at,
                    COALESCE(NULLIF(u.display_name, ''), u.username, 'Player') AS username,
                    u.username AS handle,
                    u.avatar_data
               FROM blocked_users bu
               JOIN users u ON u.id = bu.blocked_user_id
              WHERE bu.user_id = $1
              ORDER BY bu.created_at DESC`,
            [userId]
        )
    ]);

    return {
        preferences: {
            privacyShowBets: user.privacy_show_bets !== false,
            privacyShowStats: user.privacy_show_stats !== false,
            notifyDeposits: user.notify_deposits !== false,
            notifyWins: user.notify_wins !== false,
            notifySystem: user.notify_system !== false,
            notifyChat: user.notify_chat !== false
        },
        twoFactor: {
            enabled: user.totp_enabled === true,
            available: true
        },
        // A provider row without an oauth_identities row is the old broken link: it was
        // written by Settings only, so provider sign-in can never find it. Do not report it
        // as connected. Wallets have no OAuth identity and are always backed by their row.
        linkedAccounts: linkedRes.rows
            .filter((row) => row.provider === 'wallet' || row.identity_backed === true)
            .map((row) => ({
                provider: row.provider,
                label: row.account_label,
                providerLabel: PROVIDER_LABELS[row.provider] || row.provider,
                chain: row.provider === 'wallet' ? walletChain(row.account_label) : null,
                connected: true,
                connectedAt: row.created_at
            })),
        blockedUsers: blockedRes.rows.map((row) => ({
            id: Number(row.id),
            userId: Number(row.blocked_user_id),
            username: row.username,
            handle: row.handle || '',
            avatarData: row.avatar_data || null,
            blockedAt: row.created_at
        }))
    };
}

async function updatePreferences(userId, preferences) {
    await ensureSettingsTables();
    const sets = [];
    const values = [];
    for (const [column, key] of Object.entries(PREFERENCE_COLUMNS)) {
        if (!Object.prototype.hasOwnProperty.call(preferences || {}, key)) continue;
        if (typeof preferences[key] !== 'boolean') {
            return { ok: false, status: 400, error: `${key} must be true or false.` };
        }
        values.push(preferences[key]);
        sets.push(`${column} = $${values.length}`);
    }
    if (sets.length === 0) {
        return { ok: false, status: 400, error: 'No preferences to update.' };
    }
    values.push(userId);
    await pool.query(`UPDATE users SET ${sets.join(', ')} WHERE id = $${values.length}`, values);
    return { ok: true, settings: await getAccountSettings(userId) };
}

async function setupTwoFactor(userId) {
    await ensureSettingsTables();
    const userRes = await pool.query('SELECT email, totp_enabled FROM users WHERE id = $1', [userId]);
    if (userRes.rows.length === 0) return { ok: false, status: 404, error: 'Account not found.' };
    if (userRes.rows[0].totp_enabled) {
        return { ok: false, status: 409, error: 'Two-factor authentication is already enabled.' };
    }

    const secret = base32Encode(crypto.randomBytes(20));
    await pool.query(
        'UPDATE users SET totp_secret = $1, totp_enabled = FALSE, totp_verified_at = NULL WHERE id = $2',
        [secret, userId]
    );
    const otpauthUrl = buildOtpAuthUrl(secret, userRes.rows[0].email);
    const qrCodeDataUrl = await QRCode.toDataURL(otpauthUrl, {
        margin: 1,
        width: 220,
        color: { dark: '#04130d', light: '#f8fafc' }
    });
    return { ok: true, secret, otpauthUrl, qrCodeDataUrl };
}

async function enableTwoFactor(userId, code) {
    await ensureSettingsTables();
    const userRes = await pool.query('SELECT totp_secret, totp_enabled FROM users WHERE id = $1', [userId]);
    if (userRes.rows.length === 0) return { ok: false, status: 404, error: 'Account not found.' };
    if (userRes.rows[0].totp_enabled) return { ok: false, status: 409, error: 'Two-factor authentication is already enabled.' };
    if (!userRes.rows[0].totp_secret) {
        return { ok: false, status: 400, error: 'Start authenticator setup before entering a code.' };
    }
    if (!verifyTotp(userRes.rows[0].totp_secret, code)) {
        return { ok: false, status: 400, error: 'That code is not valid. Check the clock on your device and try again.' };
    }
    await pool.query(
        'UPDATE users SET totp_enabled = TRUE, totp_verified_at = NOW() WHERE id = $1',
        [userId]
    );
    return { ok: true, settings: await getAccountSettings(userId) };
}

async function disableTwoFactor(userId, code) {
    await ensureSettingsTables();
    const userRes = await pool.query('SELECT totp_secret, totp_enabled FROM users WHERE id = $1', [userId]);
    if (userRes.rows.length === 0) return { ok: false, status: 404, error: 'Account not found.' };
    if (!userRes.rows[0].totp_enabled) return { ok: true, settings: await getAccountSettings(userId) };
    if (!verifyTotp(userRes.rows[0].totp_secret, code)) {
        return { ok: false, status: 400, error: 'Enter the current six-digit code to turn off two-factor authentication.' };
    }
    await pool.query(
        'UPDATE users SET totp_enabled = FALSE, totp_secret = NULL, totp_verified_at = NULL WHERE id = $1',
        [userId]
    );
    return { ok: true, settings: await getAccountSettings(userId) };
}

async function linkAccount(userId, provider, accountLabel, options = {}) {
    await ensureSettingsTables();
    const key = String(provider || '').toLowerCase();
    if (!LINKED_PROVIDERS.has(key)) {
        return { ok: false, status: 400, error: 'Choose Google, X.com, or a wallet to link.' };
    }
    const label = String(accountLabel || '').trim();
    if (!label) return { ok: false, status: 400, error: 'Enter the account or wallet address to link.' };
    if (label.length > 160) return { ok: false, status: 400, error: 'That account label is too long.' };
    if (key === 'wallet' && !isWalletAddress(label)) {
        return { ok: false, status: 400, error: 'Enter a valid wallet address (0x… for EVM, or a Solana address).' };
    }
    // Google and X are proven by an OAuth round trip. A typed label is not proof: it cannot
    // produce the provider id sign-in looks up, so it would create exactly the false
    // "connected" state this endpoint is meant to avoid.
    if ((key === 'google' || key === 'x') && options.oauthVerified !== true) {
        return {
            ok: false,
            status: 400,
            error: `Use the Connect ${PROVIDER_LABELS[key]} button so we can verify that account.`
        };
    }

    // OAuth providers already return a public handle (X) or a verified mailbox (Google).
    // The mailbox is masked at rest; a public handle is stored as returned. A wallet is
    // different: its address is the value the cashier uses, so it must stay whole. A label
    // shown in Settings is shortened when it is painted, not when it is saved.
    const stored = key === 'wallet'
        ? label
        : (options.mask === false ? label.slice(0, 160) : maskLabel(label));
    if (key === 'wallet') {
        const count = await pool.query(
            'SELECT COUNT(*)::int AS total FROM linked_accounts WHERE user_id = $1 AND provider = $2',
            [userId, key]
        );
        if (Number(count.rows[0]?.total || 0) >= 8) {
            return { ok: false, status: 400, error: 'You can link up to 8 wallets. Remove one first.' };
        }
    }
    await pool.query(
        `INSERT INTO linked_accounts (user_id, provider, account_label)
         VALUES ($1, $2, $3)
         ON CONFLICT (user_id, provider, account_label)
         DO UPDATE SET created_at = NOW()`,
        [userId, key, stored]
    );
    return { ok: true, settings: await getAccountSettings(userId) };
}

async function unlinkAccount(userId, provider, accountLabel = '') {
    await ensureSettingsTables();
    const key = String(provider || '').toLowerCase();
    if (!LINKED_PROVIDERS.has(key)) {
        return { ok: false, status: 400, error: 'Unknown linked account.' };
    }
    const address = String(accountLabel || '').trim();
    if (key === 'wallet' && address) {
        const removed = await pool.query(
            `DELETE FROM linked_accounts
              WHERE user_id = $1 AND provider = 'wallet' AND LOWER(account_label) = LOWER($2)
              RETURNING id`,
            [userId, address]
        );
        if (removed.rows.length === 0) return { ok: false, status: 404, error: 'That wallet is not linked.' };
        return { ok: true, settings: await getAccountSettings(userId) };
    }
    // Disconnecting has to revoke sign-in too. Deleting only linked_accounts leaves the
    // oauth_identities row behind, so the provider can still sign in to an account the player
    // just disconnected -- and the next sign-in silently re-creates the Settings row.
    if (key === 'google' || key === 'x') {
        await pool.query('DELETE FROM oauth_identities WHERE user_id = $1 AND provider = $2', [userId, key]);
    }
    const result = await pool.query(
        'DELETE FROM linked_accounts WHERE user_id = $1 AND provider = $2 RETURNING id',
        [userId, key]
    );
    if (result.rows.length === 0) return { ok: false, status: 404, error: 'That account is not linked.' };
    return { ok: true, settings: await getAccountSettings(userId) };
}

async function blockUser(userId, username) {
    await ensureSettingsTables();
    const handle = String(username || '').trim();
    if (!handle) return { ok: false, status: 400, error: 'Enter a username to block.' };
    const targetRes = await pool.query(
        `SELECT id FROM users
          WHERE LOWER(username) = LOWER($1) OR LOWER(display_name) = LOWER($1)
          LIMIT 1`,
        [handle]
    );
    if (targetRes.rows.length === 0) return { ok: false, status: 404, error: 'No player with that username.' };
    const targetId = Number(targetRes.rows[0].id);
    if (targetId === Number(userId)) return { ok: false, status: 400, error: 'You cannot block yourself.' };

    await pool.query(
        `INSERT INTO blocked_users (user_id, blocked_user_id)
         VALUES ($1, $2)
         ON CONFLICT (user_id, blocked_user_id) DO NOTHING`,
        [userId, targetId]
    );
    return { ok: true, settings: await getAccountSettings(userId) };
}

async function unblockUser(userId, blockId) {
    await ensureSettingsTables();
    const id = Number(blockId);
    if (!Number.isSafeInteger(id) || id <= 0) {
        return { ok: false, status: 400, error: 'Unknown blocked player.' };
    }
    const result = await pool.query(
        'DELETE FROM blocked_users WHERE user_id = $1 AND blocked_user_id = $2 RETURNING id',
        [userId, id]
    );
    if (result.rows.length === 0) return { ok: false, status: 404, error: 'That player is not blocked.' };
    return { ok: true, settings: await getAccountSettings(userId) };
}

module.exports = {
    getAccountSettings,
    updatePreferences,
    setupTwoFactor,
    enableTwoFactor,
    disableTwoFactor,
    linkAccount,
    unlinkAccount,
    blockUser,
    unblockUser,
    generateTotp,
    verifyTotp,
    ensureSettingsTables
};
