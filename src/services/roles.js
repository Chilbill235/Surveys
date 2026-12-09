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

function roleFromRow(email, storedRole) {
    if (isOwnerEmail(email)) return 'owner';
    const role = String(storedRole || '').trim().toLowerCase();
    if (role === 'owner') return 'owner';
    if (role === 'moderator' || moderatorEmails().has(String(email || '').trim().toLowerCase())) {
        return 'moderator';
    }
    return 'member';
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
                role
           FROM users
          WHERE id = $1`,
        [userId]
    );
    const row = result.rows[0];
    if (!row) return { ...describeRole('member'), name: '' };
    const role = roleFromRow(row.email, row.role);
    return { ...describeRole(role), name: row.display_name || 'Staff' };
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
    describeRole
};
