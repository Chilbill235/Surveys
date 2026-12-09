'use strict';

/**
 * Site roles.
 *
 * The owner is still recognised by the configured owner address. Moderators are either
 * stored on `users.role` or listed in MODERATOR_EMAILS, which lets an operator grant the
 * support queue without a database edit. Nothing here trusts a client-supplied role.
 */

const pool = require('../config/db');
const { isOwnerEmail } = require('./owner');

let ensurePromise = null;

function moderatorEmails() {
    return new Set(
        String(process.env.MODERATOR_EMAILS || process.env.MOD_EMAILS || '')
            .split(',')
            .map((email) => email.trim().toLowerCase())
            .filter(Boolean)
    );
}

/** Adds the role column on databases that have not run migration 071 yet. */
function ensureRoleColumn() {
    if (!ensurePromise) {
        ensurePromise = pool.query(`
            ALTER TABLE users
                ADD COLUMN IF NOT EXISTS role TEXT NOT NULL DEFAULT 'member'
        `).catch((error) => {
            ensurePromise = null;
            throw error;
        });
    }
    return ensurePromise;
}

function roleFromRow(email, storedRole, kycStatus = 'verified') {
    // Owner is decided by the configured email only. A database row that says "owner" is
    // not enough: a mistaken role edit must not hand anyone the owner tools. The owner is
    // exempt from identity verification, so this check deliberately runs before KYC.
    if (isOwnerEmail(email)) return 'owner';
    const role = String(storedRole || '').trim().toLowerCase();
    const wantsModerator = role === 'moderator'
        || moderatorEmails().has(String(email || '').trim().toLowerCase());
    // A moderator is staff only after their own identity is verified. The role row may be
    // written first -- that is how an operator prepares a promotion -- but every staff gate
    // resolves the effective role, so an unverified moderator cannot read player tickets or
    // approve somebody else's identity while their own is still pending.
    if (wantsModerator && String(kycStatus || '').toLowerCase() === 'verified') return 'moderator';
    return 'member';
}

/**
 * Promotes or demotes a stored role. Moderator promotion requires a verified identity;
 * the owner address can never be demoted and cannot receive a stored role.
 */
async function setStoredRole(targetUserId, requestedRole) {
    await ensureRoleColumn();
    const role = String(requestedRole || '').toLowerCase();
    if (role !== 'moderator' && role !== 'member') {
        return { ok: false, status: 400, error: 'Role must be moderator or member.' };
    }
    const found = await pool.query('SELECT id, email, kyc_status FROM users WHERE id = $1', [targetUserId]);
    const target = found.rows[0];
    if (!target) return { ok: false, status: 404, error: 'User not found.' };
    if (isOwnerEmail(target.email)) {
        return { ok: false, status: 400, error: 'The owner role is fixed and cannot be changed here.' };
    }
    if (role === 'moderator' && String(target.kyc_status || '') !== 'verified') {
        return { ok: false, status: 409, error: 'This account must be identity-verified before it can become a moderator.' };
    }
    await pool.query('UPDATE users SET role = $1 WHERE id = $2', [role, targetUserId]);
    return { ok: true, role };
}

function describeRole(role) {
    return {
        role,
        isOwner: role === 'owner',
        isModerator: role === 'moderator',
        isStaff: role === 'owner' || role === 'moderator'
    };
}

async function getRole(userId) {
    await ensureRoleColumn();
    const result = await pool.query(
        `SELECT id, email, COALESCE(NULLIF(display_name, ''), username, 'Staff') AS display_name,
                role, kyc_status
           FROM users
          WHERE id = $1`,
        [userId]
    );
    const row = result.rows[0];
    if (!row) return { ...describeRole('member'), name: '' };
    const wantsModerator = String(row.role || '').trim().toLowerCase() === 'moderator'
        || moderatorEmails().has(String(row.email || '').trim().toLowerCase());
    const role = roleFromRow(row.email, row.role, row.kyc_status);
    return {
        ...describeRole(role),
        id: Number(row.id),
        name: row.display_name || 'Staff',
        kycStatus: row.kyc_status || 'unverified',
        // Present but not yet staff. The interface can explain the missing requirement
        // instead of silently hiding the workspace they were promised.
        moderatorPending: wantsModerator && role !== 'moderator' && !isOwnerEmail(row.email)
    };
}

/** Express middleware for anything that answers player support requests. */
async function requireStaff(req, res, next) {
    try {
        if (!req.user?.id) {
            return res.status(401).json({ error: 'Authentication is required.' });
        }
        const access = await getRole(req.user.id);
        if (!access.isStaff) {
            return res.status(403).json({ error: 'Support access required.' });
        }
        req.staff = access;
        return next();
    } catch (error) {
        console.error('Staff Auth Error:', error.message);
        return res.status(500).json({ error: 'Could not verify support permissions.' });
    }
}

module.exports = {
    ensureRoleColumn,
    getRole,
    requireStaff,
    roleFromRow,
    setStoredRole,
    describeRole,
    moderatorEmails
};
