const pool = require('../config/db');

// Short-lived cache so a blocked network does not hit the database on every request,
// while a new ban still takes effect within the window.
const CACHE_TTL_MS = 10000;
const cache = new Map(); // ip -> { banned, expiresAt }

function normalise(ip) {
    return String(ip || '').trim().toLowerCase();
}

/** Records an IP as banned. Idempotent. */
async function banIp(ip, reason = 'banned account') {
    const value = normalise(ip);
    if (!value || value === 'unknown') return { ok: false, error: 'No usable IP.' };
    try {
        await pool.query(
            `INSERT INTO banned_ips (ip, reason)
             VALUES ($1, $2)
             ON CONFLICT (ip) DO UPDATE SET reason = EXCLUDED.reason`,
            [value, String(reason || '').slice(0, 200)]
        );
        cache.set(value, { banned: true, expiresAt: Date.now() + CACHE_TTL_MS });
        return { ok: true };
    } catch (error) {
        console.error('[ipBan] could not ban IP:', error.message);
        return { ok: false, error: error.message };
    }
}

/** Whether an IP is currently banned. Fails open on a database error. */
async function isIpBanned(ip) {
    const value = normalise(ip);
    if (!value || value === 'unknown') return false;
    const cached = cache.get(value);
    if (cached && cached.expiresAt > Date.now()) return cached.banned;
    try {
        const result = await pool.query('SELECT 1 FROM banned_ips WHERE ip = $1 LIMIT 1', [value]);
        const banned = result.rows.length > 0;
        cache.set(value, { banned, expiresAt: Date.now() + CACHE_TTL_MS });
        return banned;
    } catch (error) {
        console.error('[ipBan] could not read IP ban:', error.message);
        return false;
    }
}

/** Drops a cached answer (or the whole cache when no IP is given). */
function invalidate(ip) {
    if (ip == null) cache.clear();
    else cache.delete(normalise(ip));
}

module.exports = { banIp, isIpBanned, invalidate };