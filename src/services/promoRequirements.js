const pool = require('../config/db');
const { formatUsd } = require('./money');

/**
 * Eligibility rules for promo codes.
 *
 * A promo code used to be "a code worth $X". That is fine for a public bonus but useless for
 * the thing operators actually want: a code only the players who did something should be able
 * to claim. The rules live in columns on `promo_codes` rather than in a JSON blob so they can
 * be validated by the database, indexed later, and read by anything that speaks SQL.
 *
 * Every rule is additive and defaults to "no restriction", so an existing code keeps its old
 * behaviour exactly.
 */

// Schema setup is one-time and promise-guarded for the same reason the level tables are:
// running `ALTER TABLE promo_codes` on every redemption would take an ACCESS EXCLUSIVE lock
// against a transaction that is holding a row lock on the same table. The callers await this
// before they open a transaction.
let schemaReady = false;
let schemaPromise = null;

async function ensureRequirementsSchema() {
    if (schemaReady) return;
    if (!schemaPromise) {
        schemaPromise = (async () => {
            await pool.query(`
                ALTER TABLE promo_codes
                    ADD COLUMN IF NOT EXISTS min_deposit NUMERIC(12, 2) NOT NULL DEFAULT 0
                        CHECK (min_deposit >= 0),
                    ADD COLUMN IF NOT EXISTS min_offers INTEGER NOT NULL DEFAULT 0
                        CHECK (min_offers >= 0),
                    ADD COLUMN IF NOT EXISTS min_level INTEGER NOT NULL DEFAULT 1
                        CHECK (min_level >= 1 AND min_level <= 50),
                    ADD COLUMN IF NOT EXISTS min_account_age_days INTEGER NOT NULL DEFAULT 0
                        CHECK (min_account_age_days >= 0),
                    ADD COLUMN IF NOT EXISTS max_account_age_days INTEGER
                        CHECK (max_account_age_days IS NULL OR max_account_age_days > 0),
                    ADD COLUMN IF NOT EXISTS require_verified_email BOOLEAN NOT NULL DEFAULT FALSE
            `);
            schemaReady = true;
        })().finally(() => {
            schemaPromise = null;
        });
    }
    await schemaPromise;
}

const DEFAULTS = Object.freeze({
    minDeposit: 0,
    minOffers: 0,
    minLevel: 1,
    minAccountAgeDays: 0,
    maxAccountAgeDays: null,
    requireVerifiedEmail: false
});

function roundMoney(value) {
    return Math.round(Number(value) * 100) / 100;
}

function readInt(value, fallback) {
    if (value === undefined || value === null || String(value).trim() === '') return fallback;
    const number = Number(value);
    return Number.isInteger(number) ? number : NaN;
}

/**
 * Validates and normalises a requirement payload from the owner console.
 * Returns `{ ok: true, requirements }` or `{ ok: false, error }`.
 */
function normalizeRequirements(input = {}) {
    const source = input && typeof input === 'object' ? input : {};

    const minDepositRaw = source.minDeposit ?? source.min_deposit;
    let minDeposit = 0;
    if (minDepositRaw !== undefined && minDepositRaw !== null && String(minDepositRaw).trim() !== '') {
        const parsed = Number(minDepositRaw);
        if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1000000) {
            return { ok: false, error: 'Minimum deposit must be between $0 and $1,000,000.' };
        }
        minDeposit = roundMoney(parsed);
    }

    const minOffers = readInt(source.minOffers ?? source.min_offers, 0);
    if (!Number.isFinite(minOffers) || minOffers < 0 || minOffers > 1000000) {
        return { ok: false, error: 'Completed offers must be a whole number between 0 and 1,000,000.' };
    }

    const minLevel = readInt(source.minLevel ?? source.min_level, 1);
    if (!Number.isFinite(minLevel) || minLevel < 1 || minLevel > 50) {
        return { ok: false, error: 'Minimum level must be a whole number between 1 and 50.' };
    }

    const minAccountAgeDays = readInt(source.minAccountAgeDays ?? source.min_account_age_days, 0);
    if (!Number.isFinite(minAccountAgeDays) || minAccountAgeDays < 0 || minAccountAgeDays > 36500) {
        return { ok: false, error: 'Minimum account age must be between 0 and 36,500 days.' };
    }

    const maxAgeRaw = source.maxAccountAgeDays ?? source.max_account_age_days;
    let maxAccountAgeDays = null;
    if (maxAgeRaw !== undefined && maxAgeRaw !== null && String(maxAgeRaw).trim() !== '') {
        const parsed = readInt(maxAgeRaw, null);
        if (!Number.isFinite(parsed) || parsed < 1 || parsed > 36500) {
            return { ok: false, error: 'Maximum account age must be between 1 and 36,500 days.' };
        }
        if (parsed < minAccountAgeDays) {
            return { ok: false, error: 'Maximum account age cannot be lower than the minimum account age.' };
        }
        maxAccountAgeDays = parsed;
    }

    const requireVerifiedEmail = source.requireVerifiedEmail === true
        || source.require_verified_email === true;

    return {
        ok: true,
        requirements: {
            minDeposit,
            minOffers,
            minLevel,
            minAccountAgeDays,
            maxAccountAgeDays,
            requireVerifiedEmail
        }
    };
}

/** Reads the requirement columns from a `promo_codes` row. */
function requirementsFromRow(row) {
    if (!row) return { ...DEFAULTS };
    return {
        minDeposit: roundMoney(Number(row.min_deposit ?? 0)),
        minOffers: Math.max(0, Number(row.min_offers ?? 0)),
        minLevel: Math.min(50, Math.max(1, Number(row.min_level ?? 1))),
        minAccountAgeDays: Math.max(0, Number(row.min_account_age_days ?? 0)),
        maxAccountAgeDays: row.max_account_age_days === null || row.max_account_age_days === undefined
            ? null
            : Math.max(1, Number(row.max_account_age_days)),
        requireVerifiedEmail: Boolean(row.require_verified_email)
    };
}

/** Whether a requirement set restricts anything at all. */
function hasRequirements(requirements) {
    if (!requirements) return false;
    return Number(requirements.minDeposit) > 0
        || Number(requirements.minOffers) > 0
        || Number(requirements.minLevel) > 1
        || Number(requirements.minAccountAgeDays) > 0
        || (requirements.maxAccountAgeDays !== null && requirements.maxAccountAgeDays !== undefined)
        || requirements.requireVerifiedEmail === true;
}

/** Human sentences for an unmet (or configured) requirement set. */
function describeRequirements(requirements) {
    const labels = [];
    if (!requirements) return labels;
    if (Number(requirements.minDeposit) > 0) {
        labels.push(`Deposit at least $${formatUsd(requirements.minDeposit)}`);
    }
    if (Number(requirements.minOffers) > 0) {
        labels.push(`Complete at least ${requirements.minOffers} offer${requirements.minOffers === 1 ? '' : 's'}`);
    }
    if (Number(requirements.minLevel) > 1) {
        labels.push(`Reach level ${requirements.minLevel}`);
    }
    if (Number(requirements.minAccountAgeDays) > 0) {
        labels.push(`Account at least ${requirements.minAccountAgeDays} day${requirements.minAccountAgeDays === 1 ? '' : 's'} old`);
    }
    if (requirements.maxAccountAgeDays !== null && requirements.maxAccountAgeDays !== undefined) {
        labels.push(`Account no more than ${requirements.maxAccountAgeDays} day${Number(requirements.maxAccountAgeDays) === 1 ? '' : 's'} old`);
    }
    if (requirements.requireVerifiedEmail) {
        labels.push('Verify your email address');
    }
    return labels;
}

/**
 * Reads the facts a requirement is checked against, in one round trip.
 * `level` is derived from XP as well as read from the column so a drifted row cannot make a
 * player ineligible for a level they have actually reached.
 */
async function getEligibilitySnapshot(client, userId) {
    const runner = client || pool;
    const res = await runner.query(
        `SELECT u.created_at,
                u.email_verified_at,
                COALESCE(u.level, 1) AS stored_level,
                COALESCE(u.xp, 0) AS xp,
                COALESCE((
                    SELECT SUM(d.amount)
                      FROM deposits d
                     WHERE d.user_id = u.id
                       AND d.credited_at IS NOT NULL
                ), 0) AS deposited,
                COALESCE((
                    SELECT COUNT(*)
                      FROM conversions c
                      JOIN clicks cl ON cl.click_id = c.click_id
                     WHERE cl.user_id = u.id
                       AND c.status = 'approved'
                ), 0) AS offers
           FROM users u
          WHERE u.id = $1`,
        [userId]
    );
    if (res.rows.length === 0) return null;
    const row = res.rows[0];
    const createdAt = row.created_at ? new Date(row.created_at) : null;
    const ageMs = createdAt && !Number.isNaN(createdAt.getTime())
        ? Math.max(0, Date.now() - createdAt.getTime())
        : 0;
    const xpLevel = Math.min(50, Math.max(1, Math.floor(Number(row.xp || 0) / 1000) + 1));
    return {
        deposited: roundMoney(Number(row.deposited || 0)),
        offers: Number(row.offers || 0),
        level: Math.max(Number(row.stored_level || 1), xpLevel),
        accountAgeDays: Math.floor(ageMs / 86400000),
        verifiedEmail: Boolean(row.email_verified_at)
    };
}

/**
 * Compares a snapshot against a requirement set.
 * Returns `{ ok: true, unmet: [] }` or `{ ok: false, unmet: ['...'] }`.
 */
function evaluateEligibility(snapshot, requirements) {
    if (!hasRequirements(requirements)) return { ok: true, unmet: [] };
    if (!snapshot) return { ok: false, unmet: ['Sign in to redeem this code'] };

    const unmet = [];
    if (Number(requirements.minDeposit) > 0 && snapshot.deposited < Number(requirements.minDeposit)) {
        const remaining = roundMoney(Number(requirements.minDeposit) - snapshot.deposited);
        unmet.push(`Deposit $${formatUsd(remaining)} more (total deposits $${formatUsd(snapshot.deposited)} of $${formatUsd(requirements.minDeposit)})`);
    }
    if (Number(requirements.minOffers) > 0 && snapshot.offers < Number(requirements.minOffers)) {
        unmet.push(`Complete ${Number(requirements.minOffers) - snapshot.offers} more offer${Number(requirements.minOffers) - snapshot.offers === 1 ? '' : 's'}`);
    }
    if (Number(requirements.minLevel) > 1 && snapshot.level < Number(requirements.minLevel)) {
        unmet.push(`Reach level ${requirements.minLevel} (you are level ${snapshot.level})`);
    }
    if (Number(requirements.minAccountAgeDays) > 0 && snapshot.accountAgeDays < Number(requirements.minAccountAgeDays)) {
        unmet.push(`Wait ${Number(requirements.minAccountAgeDays) - snapshot.accountAgeDays} more day${Number(requirements.minAccountAgeDays) - snapshot.accountAgeDays === 1 ? '' : 's'} (account age requirement)`);
    }
    if (requirements.maxAccountAgeDays !== null
        && requirements.maxAccountAgeDays !== undefined
        && snapshot.accountAgeDays > Number(requirements.maxAccountAgeDays)) {
        unmet.push('This code is for newer accounts only');
    }
    if (requirements.requireVerifiedEmail && !snapshot.verifiedEmail) {
        unmet.push('Verify your email address');
    }

    return { ok: unmet.length === 0, unmet };
}

module.exports = {
    DEFAULTS,
    ensureRequirementsSchema,
    normalizeRequirements,
    requirementsFromRow,
    hasRequirements,
    describeRequirements,
    getEligibilitySnapshot,
    evaluateEligibility
};
