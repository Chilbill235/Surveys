const pool = require('../config/db');
const notificationService = require('./notificationService');

// Short-lived cache so the guard does not issue a DB query on every single
// request. Status changes take effect within this window (owner actions call
// `invalidateStatusCache` explicitly, so admin changes are immediate).
const STATUS_CACHE_TTL_MS = 10000;
const statusCache = new Map(); // userId -> { status, expiresAt }

function invalidateStatusCache(userId) {
    if (userId == null) statusCache.clear();
    else statusCache.delete(Number(userId));
}

/**
 * Reads the user's account_status from the database.
 * If the column doesn't exist yet (migration not applied), defaults to 'active'
 * so the site keeps working until the migration runs.
 * Uses a short TTL cache to avoid a DB query on every request.
 * @param {number} userId
 * @returns {Promise<string>} the status value, or 'active' if unknown/missing column.
 */
async function getUserAccountStatus(userId) {
    const cached = statusCache.get(userId);
    if (cached && cached.expiresAt > Date.now()) {
        return cached.status;
    }
    try {
        const result = await pool.query(
            `SELECT account_status FROM users WHERE id = $1`,
            [userId]
        );
        if (result.rows.length === 0) return 'active';
        const status = result.rows[0].account_status || 'active';
        statusCache.set(userId, { status, expiresAt: Date.now() + STATUS_CACHE_TTL_MS });
        return status;
    } catch (err) {
        const msg = String(err.message || '');
        if (/column "account_status" does not exist/i.test(msg)) {
            // Migration not yet applied: no restriction info available, allow everything.
            console.warn('account_status column missing; defaulting all users to active');
            return 'active';
        }
        throw err;
    }
}

/**
 * The operator's reason for the current status, or null.
 * Fails soft to null when the column is missing (migration not applied).
 */
async function getUserAccountStatusReason(userId) {
    try {
        const result = await pool.query(
            `SELECT account_status_reason FROM users WHERE id = $1`,
            [userId]
        );
        return result.rows[0]?.account_status_reason || null;
    } catch {
        return null;
    }
}

/**
 * Updates a user's account_status.
 * Only accept the four valid values.
 * @param {number} userId
 * @param {string} status - one of 'active','frozen','under_investigation','banned'
 * @returns {Promise<{ok: boolean, error?: string}>}
 */
async function setUserAccountStatus(userId, status, reason = null) {
    const allowed = ['active', 'frozen', 'under_investigation', 'banned'];
    if (!allowed.includes(status)) return { ok: false, error: `Invalid status: ${status}` };
    try {
        // Read the previous status so a change is announced once, not on every save.
        let previous = null;
        try {
            const prev = await pool.query('SELECT account_status FROM users WHERE id = $1', [userId]);
            previous = prev.rows[0]?.account_status || 'active';
        } catch {
            // Non-fatal: the update below is what matters.
        }

        // A reason is only meaningful while the account is restricted; reactivating clears it.
        const storedReason = status === 'active' ? null : (String(reason || '').trim() || null);

        // Keep the legacy `is_banned` column in step with `account_status`. Login,
        // registration, and `requireAuth` all key off `is_banned`, so a ban that only
        // set `account_status` left the door open: the user could still sign in and
        // reach every authenticated route. Writing both here is what makes a ban
        // actually stick everywhere.
        await pool.query(
            `UPDATE users
                SET account_status = $1,
                    is_banned = ($1 = 'banned'),
                    account_status_reason = $2
              WHERE id = $3`,
            [status, storedReason, userId]
        );
        invalidateStatusCache(userId);

        // Tell the user what happened, in the notification bell. A status change is
        // exactly the kind of event the user cannot see on their own: the account
        // simply stops working, and without this the first sign is a refused action.
        if (status !== previous) {
            const messages = {
                banned: {
                    tone: 'error',
                    title: 'Account banned',
                    message: 'Your account has been banned. You can no longer access offers, surveys, deposits, or withdrawals. Contact support if you believe this is a mistake.'
                },
                frozen: {
                    tone: 'warning',
                    title: 'Account frozen',
                    message: 'Your account has been frozen. You can still withdraw any positive balance, but all other actions are paused. Contact support for details.'
                },
                under_investigation: {
                    tone: 'warning',
                    title: 'Account under investigation',
                    message: 'Your account is under investigation. You can still withdraw any positive balance, but all other actions are paused while we review.'
                },
                active: {
                    tone: 'success',
                    title: 'Account reactivated',
                    message: 'Your account is active again. All features are restored.'
                }
            };
            const m = messages[status];
            if (m) {
                // Append the operator's reason so the user actually knows why.
                const message = storedReason ? `${m.message} Reason: ${storedReason}` : m.message;
                notificationService.recordInBackground({
                    userId,
                    category: 'account',
                    tone: m.tone,
                    title: m.title,
                    message,
                    href: '/account'
                });
            }
        }
        return { ok: true };
    } catch (err) {
        return { ok: false, error: err.message };
    }
}

/**
 * Checks whether a request path targets a withdrawal-creation route.
 * These are the only mutating actions allowed for frozen / under-investigation
 * users, and only when they have a positive balance.
 */
function isWithdrawalCreationPath(path) {
    if (!path) return false;
    const normalized = path.toLowerCase();
    // Router is mounted at /api/user, so req.path is the full pathname.
    return (
        normalized === '/api/user/withdraw' ||
        normalized === '/api/user/withdrawals' ||
        normalized === '/api/user/withdrawals/code'
    );
}

/**
 * Middleware that enforces account status restrictions for /api/user/* routes.
 * Placed after `requireAuth`, so req.user.id is available.
 *
 * Rules:
 * - 'banned'              †’ respond 403 for any request (site access denied).
 * - 'frozen'              †’ block all mutating methods (POST/PUT/PATCH/DELETE),
 *                            except withdrawal creation when the user has a
 *                            positive balance.
 * - 'under_investigation' †’ same as frozen.
 * - 'active'              †’ allow everything.
 *
 * Read-only GET requests are always allowed for restricted users so they can
 * view the site; they just cannot perform actions.
 */
async function checkAccountStatus(req, res, next) {
    const userId = req.user?.id;
    if (userId == null) return next(); // should never happen after requireAuth

    let status;
    try {
        status = await getUserAccountStatus(userId);
    } catch (err) {
        console.warn('checkAccountStatus read error, defaulting to active:', err.message);
        status = 'active';
    }

    if (status === 'banned') {
        const reason = await getUserAccountStatusReason(userId);
        return res.status(403).json({
            error: 'AccountDisabled',
            message: reason
                ? `This account has been banned and cannot access the site. Reason: ${reason}`
                : 'This account has been banned and cannot access the site.'
        });
    }

    const isRestricted = status === 'frozen' || status === 'under_investigation';
    if (!isRestricted) return next(); // active †’ allow everything

    // Read-only requests are always allowed for restricted users.
    const method = (req.method || '').toUpperCase();
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return next();

    // The only mutating action allowed while restricted is a withdrawal,
    // and only when the account actually has a positive balance.
    if (isWithdrawalCreationPath(req.path)) {
        let balance = 0;
        try {
            const result = await pool.query(
                `SELECT balance FROM users WHERE id = $1`,
                [userId]
            );
            balance = Number(result.rows[0]?.balance || 0);
        } catch (err) {
            console.error('checkAccountStatus balance read error:', err.message);
        }
        if (Number.isFinite(balance) && balance > 0) {
            return next();
        }
    }

    // All other actions are frozen.
    return res.status(403).json({
        error: 'AccountRestricted',
        message: `This account is currently ${status.replace('_', ' ')}. Withdrawals remain available when you have a balance; all other actions are restricted.`
    });
}

module.exports = {
    getUserAccountStatus,
    getUserAccountStatusReason,
    setUserAccountStatus,
    checkAccountStatus,
    invalidateStatusCache
};