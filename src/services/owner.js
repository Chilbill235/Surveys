const pool = require('../config/db');
const { formatUsd } = require('./money');
const promoRequirements = require('./promoRequirements');

const OWNER_EMAIL = 'wakaflockaky@gmail.com';
const PROMO_CODE_PATTERN = /^[A-Z0-9_-]{2,64}$/;

const PROMO_COLUMNS = `id, code, amount, max_uses, uses_count, expires_at, active, created_at,
    min_deposit, min_level, min_account_age_days, max_account_age_days,
    require_verified_email`;

function mapPromoRow(row) {
    const requirements = promoRequirements.requirementsFromRow(row);
    return {
        id: Number(row.id),
        code: row.code,
        amount: Number(row.amount),
        maxUses: row.max_uses === null ? null : Number(row.max_uses),
        usesCount: Number(row.uses_count || 0),
        expiresAt: row.expires_at ? new Date(row.expires_at).toISOString() : null,
        active: Boolean(row.active),
        createdAt: row.created_at ? new Date(row.created_at).toISOString() : null,
        requirements,
        requirementLabels: promoRequirements.describeRequirements(requirements)
    };
}

/**
 * Checks whether an email address belongs to the configured platform owner.
 */
function isOwnerEmail(email) {
    return String(email || '').trim().toLowerCase() === OWNER_EMAIL;
}

/**
 * Express middleware that verifies the authenticated user is the platform owner.
 */
async function requireOwner(req, res, next) {
    try {
        if (!req.user || !req.user.id) {
            return res.status(401).json({ error: 'Authentication is required.' });
        }
        const result = await pool.query('SELECT id, email FROM users WHERE id = $1', [req.user.id]);
        const row = result.rows[0];
        if (!row || !isOwnerEmail(row.email)) {
            return res.status(403).json({ error: 'Owner access required.' });
        }
        req.ownerEmail = row.email;
        return next();
    } catch (error) {
        console.error('Owner Auth Error:', error);
        return res.status(500).json({ error: 'Could not verify owner permissions.' });
    }
}

/**
 * Returns platform overview metrics and the promo code list for the owner dashboard.
 */
async function getOwnerOverview() {
    await promoRequirements.ensureRequirementsSchema();
    const [statsRes, promosRes, limitsRes, siteFeatures] = await Promise.all([
        pool.query(`
            SELECT
                (SELECT COUNT(*)::int FROM users) AS total_users,
                (SELECT COUNT(*)::int FROM promo_codes) AS total_promos,
                (SELECT COUNT(*)::int FROM promo_codes
                  WHERE active = TRUE AND (expires_at IS NULL OR expires_at > NOW())) AS active_promos,
                (SELECT COUNT(*)::int FROM promo_redemptions) AS total_redemptions,
                (SELECT COUNT(*)::int FROM withdrawals WHERE status = 'pending') AS pending_withdrawals
        `),
        pool.query(`
            SELECT ${PROMO_COLUMNS}
              FROM promo_codes
             ORDER BY created_at DESC, id DESC
             LIMIT 100
        `),
        getGamblingLimits(),
        getSiteFeatures()
    ]);

    const stats = statsRes.rows[0] || {};
    return {
        stats: {
            totalUsers: Number(stats.total_users || 0),
            totalPromos: Number(stats.total_promos || 0),
            activePromos: Number(stats.active_promos || 0),
            totalRedemptions: Number(stats.total_redemptions || 0),
            pendingWithdrawals: Number(stats.pending_withdrawals || 0)
        },
        promos: promosRes.rows.map(mapPromoRow),
        gamblingLimits: limitsRes || null,
        siteFeatures: siteFeatures || {}
    };
}

/**
 * Creates a new promo code with optional maxUses and expiration.
 */
async function createPromoCode({
    code: rawCode,
    amount: rawAmount,
    maxUses: rawMaxUses,
    expiresHours: rawHours,
    active = true,
    requirements: rawRequirements
}) {
    const code = String(rawCode || '').trim().toUpperCase();
    if (!code || !PROMO_CODE_PATTERN.test(code)) {
        return { ok: false, status: 400, error: 'Code must be 2-64 characters using A-Z, 0-9, _ or -.' };
    }

    const amount = Number(rawAmount);
    if (!Number.isFinite(amount) || amount <= 0 || amount > 10000) {
        return { ok: false, status: 400, error: 'Reward amount must be between $0.01 and $10,000.00.' };
    }
    const roundedAmount = Math.round(amount * 100) / 100;

    let maxUses = null;
    if (rawMaxUses !== undefined && rawMaxUses !== null && String(rawMaxUses).trim() !== '') {
        maxUses = Number(rawMaxUses);
        if (!Number.isInteger(maxUses) || maxUses <= 0 || maxUses > 1000000) {
            return { ok: false, status: 400, error: 'Max uses must be a whole number between 1 and 1,000,000.' };
        }
    }

    let expiresAt = null;
    if (rawHours !== undefined && rawHours !== null && String(rawHours).trim() !== '') {
        const hours = Number(rawHours);
        if (!Number.isFinite(hours) || hours <= 0 || hours > 87600) {
            return { ok: false, status: 400, error: 'Expiration hours must be between 1 and 87,600.' };
        }
        expiresAt = new Date(Date.now() + hours * 3600 * 1000);
    }

    const normalized = promoRequirements.normalizeRequirements(rawRequirements || {});
    if (!normalized.ok) {
        return { ok: false, status: 400, error: normalized.error };
    }
    const req = normalized.requirements;

    try {
        await promoRequirements.ensureRequirementsSchema();
        const result = await pool.query(
            `INSERT INTO promo_codes (
                 code, amount, max_uses, expires_at, active,
                 min_deposit, min_level, min_account_age_days,
                 max_account_age_days, require_verified_email
             )
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
             RETURNING ${PROMO_COLUMNS}`,
            [
                code,
                roundedAmount,
                maxUses,
                expiresAt,
                Boolean(active),
                req.minDeposit,
                req.minLevel,
                req.minAccountAgeDays,
                req.maxAccountAgeDays,
                req.requireVerifiedEmail
            ]
        );
        return {
            ok: true,
            status: 201,
            promo: mapPromoRow(result.rows[0])
        };
    } catch (error) {
        if (error && error.code === '23505') {
            return { ok: false, status: 409, error: `Promo code "${code}" already exists.` };
        }
        throw error;
    }
}

/**
 * Updates an existing promo code's active state or maxUses.
 */
async function updatePromoCode(id, patch) {
    const promoId = Number(id);
    if (!Number.isInteger(promoId) || promoId <= 0) {
        return { ok: false, status: 400, error: 'Invalid promo code id.' };
    }
    if (typeof patch?.active !== 'boolean') {
        return { ok: false, status: 400, error: 'Provide active: true or false.' };
    }
    await promoRequirements.ensureRequirementsSchema();
    const result = await pool.query(
        `UPDATE promo_codes
            SET active = $2,
                updated_at = NOW()
          WHERE id = $1
          RETURNING ${PROMO_COLUMNS}`,
        [promoId, patch.active]
    );
    if (result.rows.length === 0) {
        return { ok: false, status: 404, error: 'Promo code not found.' };
    }
    return {
        ok: true,
        promo: mapPromoRow(result.rows[0])
    };
}

/**
 * Deletes a promo code by id.
 */
async function deletePromoCode(id) {
    const promoId = Number(id);
    if (!Number.isInteger(promoId) || promoId <= 0) {
        return { ok: false, status: 400, error: 'Invalid promo code id.' };
    }
    const result = await pool.query('DELETE FROM promo_codes WHERE id = $1 RETURNING id', [promoId]);
    if (result.rows.length === 0) {
        return { ok: false, status: 404, error: 'Promo code not found.' };
    }
    return { ok: true };
}

/**
 * Searches accounts by username or email for owner management.
 */
async function searchUsers(query) {
    const term = String(query || '').trim();
    const result = term
        ? await pool.query(
            `SELECT id, username, email, display_name, balance, account_status, role, kyc_status, created_at
               FROM users
              WHERE LOWER(COALESCE(username, '')) LIKE LOWER($1)
                 OR LOWER(COALESCE(email, '')) LIKE LOWER($1)
              ORDER BY id DESC
              LIMIT 20`,
            [`%${term}%`]
        )
        : await pool.query(
            `SELECT id, username, email, display_name, balance, account_status, role, kyc_status, created_at
               FROM users
              ORDER BY id DESC
              LIMIT 20`
        );

    return result.rows.map((row) => ({
        id: Number(row.id),
        username: row.username || null,
        email: row.email || null,
        displayName: row.display_name || null,
        balance: Number(row.balance || 0),
        accountStatus: row.account_status || 'active',
        role: isOwnerEmail(row.email) ? 'owner' : (row.role || 'member'),
        kycStatus: row.kyc_status || 'unverified',
        isOwner: isOwnerEmail(row.email),
        createdAt: row.created_at ? new Date(row.created_at).toISOString() : null
    }));
}

/**
 * Credits or adjusts a user's USD balance as the platform owner inside a transaction.
 */
async function adjustUserBalance({ ownerId, targetUserId, amount: rawAmount, reason }) {
    const userId = Number(targetUserId);
    if (!Number.isInteger(userId) || userId <= 0) {
        return { ok: false, status: 400, error: 'Invalid user id.' };
    }
    const amount = Number(rawAmount);
    if (!Number.isFinite(amount) || amount === 0 || Math.abs(amount) > 10000) {
        return { ok: false, status: 400, error: 'Adjustment amount must be non-zero and within �$10,000.00.' };
    }
    const rounded = Math.round(amount * 100) / 100;
    const desc = String(reason || '').trim().slice(0, 140)
        || (rounded > 0 ? `Owner bonus (${formatUsd(rounded)})` : `Owner adjustment (${formatUsd(rounded)})`);

    const client = await pool.connect();
    let settled = false;
    try {
        await client.query('BEGIN');
        const userRes = await client.query(
            'SELECT id, username, balance FROM users WHERE id = $1 FOR UPDATE',
            [userId]
        );
        if (userRes.rows.length === 0) {
            await client.query('ROLLBACK');
            return { ok: false, status: 404, error: 'User not found.' };
        }
        const current = Number(userRes.rows[0].balance || 0);
        if (current + rounded < 0) {
            await client.query('ROLLBACK');
            return { ok: false, status: 400, error: 'Adjustment would result in a negative balance.' };
        }

        const updated = await client.query(
            'UPDATE users SET balance = balance + $1 WHERE id = $2 RETURNING balance',
            [rounded, userId]
        );
        await client.query(
            `INSERT INTO balance_transactions (user_id, amount, transaction_type, source_id, description)
             VALUES ($1, $2, 'adjustment', $3, $4)`,
            [userId, rounded, `owner:${ownerId}:${Date.now()}`, desc]
        );
        await client.query('COMMIT');
        settled = true;

        return {
            ok: true,
            username: userRes.rows[0].username || null,
            newBalance: Number(updated.rows[0].balance || 0),
            amount: rounded,
            message: `${rounded > 0 ? 'Credited' : 'Adjusted'} ${formatUsd(Math.abs(rounded))} ${rounded > 0 ? 'to' : 'from'} ${userRes.rows[0].username || `User #${userId}`}.`
        };
    } catch (error) {
        if (!settled) {
            try { await client.query('ROLLBACK'); } catch {}
        }
        throw error;
    } finally {
        client.release();
    }
}

/**
 * Reads the single canonical gambling-limits row.
 */
async function getGamblingLimits() {
    const result = await pool.query(
        `SELECT min_deposit, min_withdrawal, max_withdrawal,
                daily_wager, weekly_wager, cooldown_secs, updated_at
           FROM gambling_limits
          WHERE id = 1`
    );
    if (result.rows.length === 0) return null;
    const row = result.rows[0];
    return {
        minDeposit: Number(row.min_deposit || 0),
        minWithdrawal: Number(row.min_withdrawal || 0),
        maxWithdrawal: Number(row.max_withdrawal || 0),
        dailyLimit: Number(row.daily_wager || 0),
        weeklyLimit: Number(row.weekly_wager || 0),
        cooldownSeconds: Number(row.cooldown_secs || 0),
        updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : null
    };
}

/**
 * Upserts the platform-wide gambling limits. There is exactly one row (id = 1).
 */
async function saveGamblingLimits({
    minDeposit,
    minWithdrawal,
    maxWithdrawal,
    dailyLimit,
    weeklyLimit,
    cooldownSeconds
}) {
    const md = Number(minDeposit);
    const mw = Number(minWithdrawal);
    const mxw = Number(maxWithdrawal);
    const dl = Number(dailyLimit);
    const wl = Number(weeklyLimit);
    const cd = Number(cooldownSeconds);

    if (!Number.isFinite(md) || md < 0 || md > 1000000) {
        return { ok: false, status: 400, error: 'Minimum deposit must be between $0 and $1,000,000.' };
    }
    if (!Number.isFinite(mw) || mw < 0 || mw > 1000000) {
        return { ok: false, status: 400, error: 'Minimum withdrawal must be between $0 and $1,000,000.' };
    }
    if (!Number.isFinite(mxw) || mxw < 0 || mxw > 1000000) {
        return { ok: false, status: 400, error: 'Maximum withdrawal must be between $0 and $1,000,000.' };
    }
    if (mxw > 0 && mw > 0 && mxw < mw) {
        return { ok: false, status: 400, error: 'Maximum withdrawal must be at least the minimum withdrawal.' };
    }
    if (!Number.isFinite(dl) || dl < 0 || dl > 10000000) {
        return { ok: false, status: 400, error: 'Daily wager limit must be between $0 and $10,000,000.' };
    }
    if (!Number.isFinite(wl) || wl < 0 || wl > 10000000) {
        return { ok: false, status: 400, error: 'Weekly wager limit must be between $0 and $10,000,000.' };
    }
    if (!Number.isFinite(cd) || cd < 0 || cd > 3600) {
        return { ok: false, status: 400, error: 'Spin cooldown must be between 0 and 3600 seconds.' };
    }

    const result = await pool.query(
        `INSERT INTO gambling_limits (
             id, min_deposit, min_withdrawal, max_withdrawal,
             daily_wager, weekly_wager, cooldown_secs, updated_at
         )
         VALUES (1, $1, $2, $3, $4, $5, $6, NOW())
         ON CONFLICT (id) DO UPDATE SET
             min_deposit = EXCLUDED.min_deposit,
             min_withdrawal = EXCLUDED.min_withdrawal,
             max_withdrawal = EXCLUDED.max_withdrawal,
             daily_wager = EXCLUDED.daily_wager,
             weekly_wager = EXCLUDED.weekly_wager,
             cooldown_secs = EXCLUDED.cooldown_secs,
             updated_at = NOW()
         RETURNING min_deposit, min_withdrawal, max_withdrawal, daily_wager, weekly_wager, cooldown_secs, updated_at`,
        [md, mw, mxw, dl, wl, cd]
    );
    const row = result.rows[0];
    return {
        ok: true,
        status: 200,
        limits: {
            minDeposit: Number(row.min_deposit),
            minWithdrawal: Number(row.min_withdrawal),
            maxWithdrawal: Number(row.max_withdrawal),
            dailyLimit: Number(row.daily_wager),
            weeklyLimit: Number(row.weekly_wager),
            cooldownSeconds: Number(row.cooldown_secs),
            updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : null
        }
    };
}

/**
 * Reads all site feature flags.
 */
async function getSiteFeatures() {
    const result = await pool.query(
        `SELECT name, enabled
           FROM site_features`
    );
    const features = {};
    for (const row of result.rows) {
        features[row.name] = Boolean(row.enabled);
    }
    return features;
}

/**
 * Returns recent balance adjustments (credit grants and removals) across all users,
 * for the owner dashboard. Includes actor (owner/admin/system) parsed from source_id,
 * user info, amount, reason, and timestamp.
 */
async function getRecentAdjustments() {
    const result = await pool.query(
        `SELECT bt.id, bt.user_id, bt.amount, bt.source_id, bt.description, bt.is_demo, bt.created_at,
                u.username, u.display_name
           FROM balance_transactions bt
           JOIN users u ON u.id = bt.user_id
          WHERE bt.transaction_type = 'adjustment'
          ORDER BY bt.id DESC
          LIMIT 100`
    );
    return result.rows.map((row) => {
        const s = String(row.source_id || '');
        let actor = 'Unknown';
        if (s.startsWith('owner:')) actor = 'Owner';
        else if (s.startsWith('reward:') ||
            s.startsWith('instant_rakeback:') || s.startsWith('daily_rakeback:') ||
            s.startsWith('weekly_rakeback:') || s.startsWith('monthly_rakeback:') ||
            s.startsWith('daily_reload:')) actor = 'System';
        else if (/^\d+:/.test(s)) actor = 'Admin';

        return {
            id: Number(row.id),
            userId: Number(row.user_id),
            username: row.username || null,
            displayName: row.display_name || null,
            amount: Number(row.amount),
            actor,
            reason: row.description || null,
            isDemo: Boolean(row.is_demo),
            createdAt: row.created_at ? new Date(row.created_at).toISOString() : null
        };
    });
}

/**
 * Updates a single site feature flag.
 */
async function updateSiteFeature(name, enabled) {
    const result = await pool.query(
        `UPDATE site_features
            SET enabled = $1,
                updated_at = NOW()
          WHERE name = $2
        RETURNING name, enabled, updated_at`,
        [enabled, name]
    );
    if (result.rows.length === 0) {
        return { ok: false, status: 404, error: `Feature not found: ${name}` };
    }
    const row = result.rows[0];
    return {
        ok: true,
        status: 200,
        feature: {
            name: row.name,
            enabled: Boolean(row.enabled),
            updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : null
        }
    };
}

module.exports = {
    OWNER_EMAIL,
    isOwnerEmail,
    requireOwner,
    getOwnerOverview,
    getGamblingLimits,
    saveGamblingLimits,
    getSiteFeatures,
    updateSiteFeature,
    createPromoCode,
    updatePromoCode,
    deletePromoCode,
    searchUsers,
    adjustUserBalance,
    getRecentAdjustments
};
