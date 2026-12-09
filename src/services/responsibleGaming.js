/**
 * Per-player responsible gambling limits.
 *
 * The site-wide `gambling_limits` row is the operator's floor and ceiling. This module is the
 * other half of the same idea: limits the player sets on their own account. Two rules make it
 * a real control rather than a preference:
 *
 *   - A limit that is set is enforced on the server, in the deposit and bet paths, not only in
 *     the form that collected it.
 *   - A self-exclusion can be extended but never shortened. Once an account has asked for a
 *     break, a later request cannot undo it while the break is still running.
 *
 * Usage is counted from settled money movements, not a cached counter: deposits from the
 * ledger (`balance_transactions`), wagers from `casino_bets`. A counter can drift after a
 * refund or a failed row; a sum over the rows cannot.
 */

const pool = require('../config/db');

const MAX_LIMIT_USD = 10_000_000;
const MAX_EXCLUSION_HOURS = 24 * 365;

function numOrNull(value) {
    if (value === undefined || value === null || value === '') return null;
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return null;
    return Math.min(MAX_LIMIT_USD, Math.round(n * 100) / 100);
}

function intOrNull(value) {
    if (value === undefined || value === null || value === '') return null;
    const n = Math.round(Number(value));
    if (!Number.isFinite(n) || n < 1) return null;
    return Math.min(720, n);
}

function asIso(value) {
    if (!value) return null;
    const date = value instanceof Date ? value : new Date(value);
    return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

async function readRow(userId) {
    const result = await pool.query(
        `SELECT daily_deposit_limit, weekly_deposit_limit,
                daily_wager_limit, weekly_wager_limit,
                session_minutes, self_exclusion_until, updated_at
           FROM responsible_gaming
          WHERE user_id = $1`,
        [userId]
    );
    return result.rows[0] || null;
}

/**
 * Deposited USD today / this week, from the ledger. Only successful credits count; a pending
 * or failed deposit has not moved money and must not eat into the player's allowance.
 */
async function depositUsage(userId) {
    const result = await pool.query(
        `SELECT
            COALESCE(SUM(CASE WHEN created_at >= date_trunc('day', NOW()) THEN amount ELSE 0 END), 0) AS today,
            COALESCE(SUM(CASE WHEN created_at >= date_trunc('week', NOW()) THEN amount ELSE 0 END), 0) AS week
           FROM balance_transactions
          WHERE user_id = $1
            AND transaction_type = 'deposit'
            AND amount > 0`,
        [userId]
    );
    return {
        today: Number(result.rows[0]?.today || 0),
        week: Number(result.rows[0]?.week || 0)
    };
}

/** Wagered USD today / this week, from the settled bet rows. */
async function wagerUsage(userId) {
    const result = await pool.query(
        `SELECT
            COALESCE(SUM(CASE WHEN created_at >= date_trunc('day', NOW()) THEN bet ELSE 0 END), 0) AS today,
            COALESCE(SUM(CASE WHEN created_at >= date_trunc('week', NOW()) THEN bet ELSE 0 END), 0) AS week
           FROM casino_bets
          WHERE user_id = $1`,
        [userId]
    );
    return {
        today: Number(result.rows[0]?.today || 0),
        week: Number(result.rows[0]?.week || 0)
    };
}

/** The account's limits, current usage, and the active exclusion in one document. */
async function getSnapshot(userId) {
    const [row, deposits, wagers] = await Promise.all([
        readRow(userId),
        depositUsage(userId),
        wagerUsage(userId)
    ]);
    const exclusionUntil = row?.self_exclusion_until ? asIso(row.self_exclusion_until) : null;
    const exclusionActive = Boolean(exclusionUntil && Date.parse(exclusionUntil) > Date.now());
    return {
        limits: {
            dailyDeposit: row?.daily_deposit_limit != null ? Number(row.daily_deposit_limit) : null,
            weeklyDeposit: row?.weekly_deposit_limit != null ? Number(row.weekly_deposit_limit) : null,
            dailyWager: row?.daily_wager_limit != null ? Number(row.daily_wager_limit) : null,
            weeklyWager: row?.weekly_wager_limit != null ? Number(row.weekly_wager_limit) : null,
            sessionMinutes: row?.session_minutes != null ? Number(row.session_minutes) : null
        },
        usage: {
            deposits: { today: deposits.today, week: deposits.week },
            wagers: { today: wagers.today, week: wagers.week }
        },
        selfExclusion: {
            until: exclusionUntil,
            active: exclusionActive
        },
        updatedAt: asIso(row?.updated_at)
    };
}

/**
 * Save the player's limits.
 *
 * `null` in any field clears that limit. A self-exclusion already in force cannot be moved
 * earlier: the new value is the later of the stored instant and the requested one, so the
 * control only ever lengthens a break.
 */
async function saveLimits(userId, input = {}) {
    const current = await readRow(userId);
    const now = Date.now();
    const currentUntil = current?.self_exclusion_until ? new Date(current.self_exclusion_until).getTime() : 0;

    let nextUntil = currentUntil > now ? currentUntil : null;
    const hours = Number(input.exclusionHours);
    if (Number.isFinite(hours) && hours > 0) {
        const requested = now + Math.min(MAX_EXCLUSION_HOURS, Math.round(hours)) * 3600 * 1000;
        nextUntil = Math.max(currentUntil || 0, requested);
    } else if (input.clearExclusion === true && !(currentUntil > now)) {
        nextUntil = null;
    }

    const values = [
        numOrNull(input.dailyDeposit),
        numOrNull(input.weeklyDeposit),
        numOrNull(input.dailyWager),
        numOrNull(input.weeklyWager),
        intOrNull(input.sessionMinutes),
        nextUntil ? new Date(nextUntil) : null
    ];

    await pool.query(
        `INSERT INTO responsible_gaming (
            user_id, daily_deposit_limit, weekly_deposit_limit,
            daily_wager_limit, weekly_wager_limit,
            session_minutes, self_exclusion_until, updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())
         ON CONFLICT (user_id) DO UPDATE SET
            daily_deposit_limit = EXCLUDED.daily_deposit_limit,
            weekly_deposit_limit = EXCLUDED.weekly_deposit_limit,
            daily_wager_limit = EXCLUDED.daily_wager_limit,
            weekly_wager_limit = EXCLUDED.weekly_wager_limit,
            session_minutes = EXCLUDED.session_minutes,
            self_exclusion_until = EXCLUDED.self_exclusion_until,
            updated_at = NOW()`,
        [userId, ...values]
    );

    return getSnapshot(userId);
}

function blocked(status, code, error, details) {
    return { ok: false, status, code, error, ...(details || {}) };
}

function money(value) {
    return `$${Number(value).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/**
 * Whether a deposit may be created. `amountUsd` is optional because a crypto deposit address
 * is permanent and the arrival amount is decided by what the player sends -- in that case only
 * the exclusion is checked here, and the daily/weekly limits are checked again when the money
 * is credited by the reconciliation path.
 */
async function assertDepositAllowed(userId, amountUsd) {
    const snapshot = await getSnapshot(userId);
    if (snapshot.selfExclusion.active) {
        return blocked(403, 'SELF_EXCLUSION',
            `Deposits are paused until ${new Date(snapshot.selfExclusion.until).toLocaleString()}. You can lift it from Account → Limits once that time has passed.`);
    }
    const amount = Number(amountUsd);
    const { dailyDeposit, weeklyDeposit } = snapshot.limits;
    if (!Number.isFinite(amount) || amount <= 0) {
        // A permanent crypto address does not carry an amount, but an exhausted limit still
        // has to stop a new deposit being started. The arrival itself is always credited --
        // money already sent cannot be refused -- which is why the check here is "may another
        // deposit begin" rather than "may this credit post".
        if (dailyDeposit != null && snapshot.usage.deposits.today >= dailyDeposit) {
            return blocked(403, 'DEPOSIT_LIMIT',
                `Your daily deposit limit of ${money(dailyDeposit)} is used up. It resets at midnight UTC.`);
        }
        if (weeklyDeposit != null && snapshot.usage.deposits.week >= weeklyDeposit) {
            return blocked(403, 'DEPOSIT_LIMIT',
                `Your weekly deposit limit of ${money(weeklyDeposit)} is used up. It resets at the start of next week.`);
        }
        return { ok: true };
    }
    if (dailyDeposit != null && snapshot.usage.deposits.today + amount > dailyDeposit) {
        return blocked(403, 'DEPOSIT_LIMIT',
            `That would pass your daily deposit limit of ${money(dailyDeposit)}. You have ${money(Math.max(0, dailyDeposit - snapshot.usage.deposits.today))} left today.`);
    }
    if (weeklyDeposit != null && snapshot.usage.deposits.week + amount > weeklyDeposit) {
        return blocked(403, 'DEPOSIT_LIMIT',
            `That would pass your weekly deposit limit of ${money(weeklyDeposit)}. You have ${money(Math.max(0, weeklyDeposit - snapshot.usage.deposits.week))} left this week.`);
    }
    return { ok: true, snapshot };
}

/** Whether a bet of `betUsd` may be placed. */
async function assertWagerAllowed(userId, betUsd) {
    const snapshot = await getSnapshot(userId);
    if (snapshot.selfExclusion.active) {
        return blocked(403, 'SELF_EXCLUSION',
            `Play is paused until ${new Date(snapshot.selfExclusion.until).toLocaleString()}.`);
    }
    const bet = Number(betUsd);
    if (!Number.isFinite(bet) || bet <= 0) return { ok: true };

    const { dailyWager, weeklyWager } = snapshot.limits;
    if (dailyWager != null && snapshot.usage.wagers.today + bet > dailyWager) {
        const left = Math.max(0, dailyWager - snapshot.usage.wagers.today);
        return blocked(403, 'WAGER_LIMIT',
            `Your daily wager limit is ${money(dailyWager)}. You have ${money(left)} left today${left <= 0 ? ' -- the limit resets at midnight UTC' : ''}.`);
    }
    if (weeklyWager != null && snapshot.usage.wagers.week + bet > weeklyWager) {
        const left = Math.max(0, weeklyWager - snapshot.usage.wagers.week);
        return blocked(403, 'WAGER_LIMIT',
            `Your weekly wager limit is ${money(weeklyWager)}. You have ${money(left)} left this week.`);
    }
    return { ok: true, snapshot };
}

module.exports = {
    getSnapshot,
    saveLimits,
    assertDepositAllowed,
    assertWagerAllowed
};
