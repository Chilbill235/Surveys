const pool = require('../config/db');
const { formatUsd } = require('./money');
const {
    getUserLevelInfo,
    getTierConfig,
    calculateRakeback,
    ensureTables: ensureLevelTables
} = require('./levels');

const REWARD_CONFIG = {
    daily_reload: {
        label: 'Daily Reload',
        cooldownMs: 24 * 3600 * 1000,
        baseAmount: 0.05
    },
    level_rewards: {
        label: 'Level Rewards',
        cooldownMs: 0,
        rate: 0.01
    },
    instant_rakeback: {
        label: 'Instant Rakeback',
        cooldownMs: 0,
        rate: 0.02
    },
    daily_rakeback: {
        label: 'Daily Rakeback',
        cooldownMs: 24 * 3600 * 1000,
        rate: 0.015
    },
    weekly_rakeback: {
        label: 'Weekly Rakeback',
        cooldownMs: 7 * 24 * 3600 * 1000,
        rate: 0.02
    },
    monthly_rakeback: {
        label: 'Monthly Rakeback',
        cooldownMs: 30 * 24 * 3600 * 1000,
        rate: 0.025
    }
};

const RAKEBACK_TYPES = ['instant_rakeback', 'daily_rakeback', 'weekly_rakeback', 'monthly_rakeback'];

let tableEnsured = false;
let tablesPromise = null;
async function ensureTables() {
    if (tableEnsured) return;
    if (!tablesPromise) {
        tablesPromise = (async () => {
            await pool.query(`
                CREATE TABLE IF NOT EXISTS reward_claims (
                    id BIGSERIAL PRIMARY KEY,
                    user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
                    reward_type VARCHAR(32) NOT NULL,
                    amount NUMERIC(12, 2) NOT NULL CHECK (amount >= 0),
                    claimed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
                );
                CREATE INDEX IF NOT EXISTS reward_claims_user_type_idx
                    ON reward_claims (user_id, reward_type, claimed_at DESC);

                CREATE TABLE IF NOT EXISTS rakeback_schedules (
                    id BIGSERIAL PRIMARY KEY,
                    user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
                    reward_type VARCHAR(32) NOT NULL,
                    period_start TIMESTAMPTZ NOT NULL,
                    period_end TIMESTAMPTZ NOT NULL,
                    wagered_volume NUMERIC(12, 2) NOT NULL DEFAULT 0.00,
                    calculated_amount NUMERIC(12, 2) NOT NULL DEFAULT 0.00,
                    claimed_amount NUMERIC(12, 2) NOT NULL DEFAULT 0.00,
                    claimed_at TIMESTAMPTZ,
                    status VARCHAR(16) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'calculated', 'claimed', 'expired')),
                    UNIQUE (user_id, reward_type, period_start)
                );
                CREATE INDEX IF NOT EXISTS rakeback_schedules_user_type_idx
                    ON rakeback_schedules (user_id, reward_type, period_start DESC);
            `);
            tableEnsured = true;
        })().finally(() => {
            // Cleared on failure so a later request can retry; success is short-circuited
            // by `tableEnsured` before this promise is consulted again.
            tablesPromise = null;
        });
    }
    await tablesPromise;
}

function getPeriodBounds(rewardType, now = new Date()) {
    const d = new Date(now);
    let periodStart, periodEnd;

    switch (rewardType) {
        case 'daily_rakeback':
            periodStart = new Date(d.getFullYear(), d.getMonth(), d.getDate());
            periodEnd = new Date(periodStart.getTime() + 24 * 3600 * 1000);
            break;
        case 'weekly_rakeback':
            // Week starts Monday
            const dayOfWeek = d.getDay();
            const diff = dayOfWeek === 0 ? -6 : 1 - dayOfWeek; // Monday = 1
            periodStart = new Date(d.getFullYear(), d.getMonth(), d.getDate() + diff);
            periodStart.setHours(0, 0, 0, 0);
            periodEnd = new Date(periodStart.getTime() + 7 * 24 * 3600 * 1000);
            break;
        case 'monthly_rakeback':
            periodStart = new Date(d.getFullYear(), d.getMonth(), 1);
            periodEnd = new Date(d.getFullYear(), d.getMonth() + 1, 1);
            break;
        case 'instant_rakeback':
            // Instant rakeback has no period - calculated on claim
            periodStart = new Date(0);
            periodEnd = new Date();
            break;
        default:
            periodStart = new Date(0);
            periodEnd = new Date();
    }

    return { periodStart, periodEnd };
}

async function getOrCreateRakebackSchedule(client, userId, rewardType, now = new Date()) {
    const { periodStart, periodEnd } = getPeriodBounds(rewardType, now);

    // For instant rakeback, we don't use schedules
    if (rewardType === 'instant_rakeback') {
        return null;
    }

    // Try to get existing schedule
    let res = await client.query(
        `SELECT * FROM rakeback_schedules
           WHERE user_id = $1 AND reward_type = $2 AND period_start = $3`,
        [userId, rewardType, periodStart]
    );

    if (res.rows.length > 0) {
        return res.rows[0];
    }

    // Create new schedule
    res = await client.query(
        `INSERT INTO rakeback_schedules (user_id, reward_type, period_start, period_end, status)
         VALUES ($1, $2, $3, $4, 'pending')
         RETURNING *`,
        [userId, rewardType, periodStart, periodEnd]
    );

    return res.rows[0];
}

async function calculateWageredVolume(client, userId, since) {
    const res = await client.query(
        `SELECT COALESCE(SUM(amount), 0) AS total
           FROM balance_transactions
          WHERE user_id = $1
            AND amount < 0
            AND transaction_type IN ('conversion', 'withdrawal', 'tip_sent', 'adjustment')
            AND created_at > $2`,
        [userId, since]
    );
    return Math.abs(Number(res.rows[0]?.total || 0));
}

function toMoney(value) {
    const number = Number(value);
    if (!Number.isFinite(number)) return 0;
    return Math.round(number * 100) / 100;
}

function toIsoOrNull(value) {
    if (value === null || value === undefined) return null;
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

async function computeRewardsState(client, userId) {
    const claimsRes = await client.query(
        `SELECT reward_type, MAX(claimed_at) AS last_claimed_at
           FROM reward_claims
          WHERE user_id = $1
          GROUP BY reward_type`,
        [userId]
    );
    const lastClaims = new Map();
    for (const row of claimsRes.rows) {
        lastClaims.set(row.reward_type, row.last_claimed_at ? new Date(row.last_claimed_at) : null);
    }

    const userInfo = await getUserLevelInfo(userId);
    const now = Date.now();
    const items = [];

    for (const [type, cfg] of Object.entries(REWARD_CONFIG)) {
        const lastClaimed = lastClaims.get(type) || null;
        const lastMs = lastClaimed ? lastClaimed.getTime() : 0;

        let nextClaimMs = 0;
        let remainingMs = 0;
        let pending = 0;
        let claimable = false;
        let nextClaimAt = null;
        let schedule = null;
        let periodEnd = null;

        if (type === 'daily_reload') {
            // Daily reload: available once per 24h. `nextClaimAt` is always derived from
            // the same value as `remainingMs`, so the API can never say "20 hours to go"
            // while also saying there is no next claim time.
            nextClaimMs = cfg.cooldownMs > 0 && lastMs > 0 ? lastMs + cfg.cooldownMs : 0;
            remainingMs = Math.max(0, nextClaimMs - now);
            pending = remainingMs === 0 ? cfg.baseAmount : 0;
            claimable = pending > 0;
            if (remainingMs > 0) {
                nextClaimAt = new Date(nextClaimMs).toISOString();
                periodEnd = nextClaimAt;
            }
        } else if (type === 'level_rewards') {
            // Level rewards accrue from the XP earned since the previous level-reward claim,
            // not from lifetime XP. Reading lifetime XP here made the same amount claimable
            // over and over: the claim row was written but the next calculation still saw
            // the full lifetime total. Level-up bonus rows are excluded so the bonus cannot
            // generate more bonus XP.
            if (userInfo) {
                const since = lastClaimed || new Date(0);
                const xpRes = await client.query(
                    `SELECT COALESCE(SUM(amount), 0) AS total
                       FROM xp_transactions
                      WHERE user_id = $1
                        AND created_at > $2
                        AND source <> 'level_up_bonus'`,
                    [userId, since]
                );
                const earnedXp = Math.max(0, Number(xpRes.rows[0]?.total || 0));
                const tierMultiplier = userInfo.tierConfig?.rakebackMultiplier || 1.0;
                pending = toMoney(earnedXp * cfg.rate * tierMultiplier / 100000);
            }
            claimable = pending > 0;
        } else if (type === 'instant_rakeback') {
            // Instant rakeback is the one rakeback type with no schedule row: it accrues
            // from wagers since the previous instant claim and is always claimable as soon
            // as it is worth anything. It used to fall into the schedule branch below,
            // which returned no schedule for this type and therefore reported zero forever.
            const since = lastClaimed || new Date(0);
            const volume = await calculateWageredVolume(client, userId, since);
            pending = toMoney(await calculateRakeback(userId, type, volume));
            claimable = pending > 0;
        } else if (RAKEBACK_TYPES.includes(type)) {
            // Rakeback rewards: based on wagered volume during period
            schedule = await getOrCreateRakebackSchedule(client, userId, type);
            if (schedule) {
                const endMs = new Date(schedule.period_end).getTime();
                periodEnd = toIsoOrNull(schedule.period_end);

                if (schedule.status === 'claimed') {
                    // Already claimed this period. The next chance is when the period ends.
                    pending = toMoney(schedule.claimed_amount);
                    claimable = false;
                    remainingMs = Number.isFinite(endMs) ? Math.max(0, endMs - now) : 0;
                    nextClaimAt = remainingMs > 0 ? periodEnd : null;
                } else if (schedule.status === 'calculated') {
                    // Calculated and waiting for the user. This is claimable now; the period
                    // end is informational only, and showing a countdown instead would hide
                    // the button for money the API already says can be claimed.
                    pending = toMoney(schedule.calculated_amount);
                    claimable = pending > 0;
                } else {
                    // Need to calculate
                    const since = new Date(schedule.period_start);
                    const volume = await calculateWageredVolume(client, userId, since);
                    pending = toMoney(await calculateRakeback(userId, type, volume));
                    claimable = false;
                    remainingMs = Number.isFinite(endMs) ? Math.max(0, endMs - now) : 0;
                    nextClaimAt = remainingMs > 0 ? periodEnd : null;

                    // Update schedule with calculated amount
                    await client.query(
                        `UPDATE rakeback_schedules
                            SET wagered_volume = $1, calculated_amount = $2, status = 'calculated'
                          WHERE id = $3`,
                        [volume, pending, schedule.id]
                    );
                }
            }
        } else {
            // Fallback for any other types
            const since = lastClaimed ? lastClaimed : new Date(0);
            const volRes = await client.query(
                `SELECT COALESCE(SUM(amount), 0) AS total
                   FROM balance_transactions
                  WHERE user_id = $1
                    AND amount > 0
                    AND transaction_type IN ('conversion', 'deposit')
                    AND created_at > $2`,
                [userId, since]
            );
            const volume = Number(volRes.rows[0]?.total || 0);
            pending = toMoney(volume * cfg.rate);
            claimable = pending > 0;
        }

        // Only include optional fields when they actually apply. A `null` nextClaimAt or
        // scheduleId is not information -- it is a missing value -- and returning it made
        // the payload look broken for rewards that have no cooldown or no schedule row.
        const item = {
            type,
            label: cfg.label,
            pending,
            claimable,
            remainingMs
        };
        if (nextClaimAt) item.nextClaimAt = nextClaimAt;
        if (periodEnd) item.periodEnd = periodEnd;
        if (schedule) {
            item.scheduleId = schedule.id;
            item.scheduleStatus = schedule.status;
        }
        items.push(item);
    }

    return items;
}

async function getUserRewards(userId) {
    await ensureTables();
    // Warm the level tables before any transaction is open. `getUserLevelInfo` runs its
    // schema setup on the shared pool; doing that while this request holds a `FOR UPDATE`
    // row lock on `users` is a deadlock, because `ALTER TABLE users` wants an ACCESS
    // EXCLUSIVE lock that the row lock will not release.
    await ensureLevelTables();
    const client = await pool.connect();
    try {
        const items = await computeRewardsState(client, userId);
        return { items };
    } finally {
        client.release();
    }
}

async function claimUserReward(userId, rewardType) {
    const cfg = REWARD_CONFIG[rewardType];
    if (!cfg) {
        return { ok: false, status: 400, error: 'Unknown reward type.' };
    }
    await ensureTables();
    // Both schema sets must be ready before BEGIN. See the note in `getUserRewards`.
    await ensureLevelTables();

    const client = await pool.connect();
    let settled = false;
    try {
        await client.query('BEGIN');
        await client.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [userId]);

        const items = await computeRewardsState(client, userId);
        const target = items.find((i) => i.type === rewardType);
        if (!target) {
            await client.query('ROLLBACK');
            return { ok: false, status: 400, error: 'Reward not found.' };
        }
        // The state and the claim rule must agree: a reward reported as claimable has to be
        // accepted here, and one that is not claimable has to be refused even when it has a
        // pending figure (a claimed rakeback period keeps its amount for display).
        if (!target.claimable || target.pending <= 0) {
            await client.query('ROLLBACK');
            if (target.remainingMs > 0) {
                const mins = Math.ceil(target.remainingMs / 60000);
                return { ok: false, status: 400, error: `${cfg.label} available in ${mins} minute(s).` };
            }
            return { ok: false, status: 400, error: `No pending ${cfg.label} available to claim yet.` };
        }

        const updated = await client.query(
            'UPDATE users SET balance = balance + $1 WHERE id = $2 RETURNING balance',
            [target.pending, userId]
        );

        await client.query(
            'INSERT INTO reward_claims (user_id, reward_type, amount) VALUES ($1, $2, $3)',
            [userId, rewardType, target.pending]
        );

        await client.query(
            `INSERT INTO balance_transactions (user_id, amount, transaction_type, source_id, description)
             VALUES ($1, $2, 'adjustment', $3, $4)`,
            [userId, target.pending, `reward:${rewardType}:${Date.now()}`, `${cfg.label} claimed (${formatUsd(target.pending)})`]
        );

        // Update rakeback schedule if applicable
        if (RAKEBACK_TYPES.includes(rewardType) && target.scheduleId) {
            await client.query(
                `UPDATE rakeback_schedules
                    SET claimed_amount = $1, claimed_at = NOW(), status = 'claimed'
                  WHERE id = $2`,
                [target.pending, target.scheduleId]
            );
        }

        await client.query('COMMIT');
        settled = true;

        return {
            ok: true,
            rewardType,
            amount: target.pending,
            newBalance: Number(updated.rows[0]?.balance || 0),
            message: `Claimed ${formatUsd(target.pending)} from ${cfg.label}.`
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

// Calculate and update rakeback schedules (called periodically or on wager)
async function updateRakebackSchedules(userId) {
    await ensureTables();
    await ensureLevelTables();
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        for (const type of RAKEBACK_TYPES) {
            if (type === 'instant_rakeback') continue;
            const schedule = await getOrCreateRakebackSchedule(client, userId, type);
            if (schedule && schedule.status !== 'claimed') {
                const since = new Date(schedule.period_start);
                const volume = await calculateWageredVolume(client, userId, since);
                const amount = await calculateRakeback(userId, type, volume);
                await client.query(
                    `UPDATE rakeback_schedules
                        SET wagered_volume = $1, calculated_amount = $2, status = 'calculated'
                      WHERE id = $3`,
                    [volume, amount, schedule.id]
                );
            }
        }
        await client.query('COMMIT');
    } catch (error) {
        try { await client.query('ROLLBACK'); } catch {}
        throw error;
    } finally {
        client.release();
    }
}

module.exports = {
    getUserRewards,
    claimUserReward,
    updateRakebackSchedules,
    REWARD_CONFIG,
    RAKEBACK_TYPES,
    getPeriodBounds
};