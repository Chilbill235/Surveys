const pool = require('../config/db');
const { formatUsd } = require('./money');
const {
    getUserLevelInfo,
    getLevelReward,
    ensureTables: ensureLevelTables
} = require('./levels');

// Each rakeback product is a slice of the level's Rewards Share. The four slices add up to
// 100%, so a wager contributes its full rewards share across the products rather than four
// independent copies of it. Each product also looks at its own time window instead of the
// whole account history, which is what keeps the daily, weekly and monthly figures distinct:
// a daily card can only ever see the last 24 hours, a weekly card the last 7 days, and a
// monthly card the last 30 days. A first-time claim is therefore based on that window, not
// on every bet the account has ever placed.
const REWARD_CONFIG = {
    daily_reload: {
        label: 'Daily Reload',
        subtitle: 'Every day, from your level.',
        cooldownMs: 24 * 3600 * 1000
    },
    level_rewards: {
        label: 'Level Rewards',
        subtitle: 'Every level you reach pays.',
        cooldownMs: 0
    },
    instant_rakeback: {
        label: 'Instant Rakeback',
        subtitle: 'Claim it any time.',
        cooldownMs: 0,
        share: 0.20,
        windowMs: 30 * 24 * 3600 * 1000,
        windowLabel: 'Last 30 days'
    },
    daily_rakeback: {
        label: 'Daily Rakeback',
        subtitle: 'Claim once every 24 hours.',
        cooldownMs: 24 * 3600 * 1000,
        share: 0.30,
        windowMs: 24 * 3600 * 1000,
        windowLabel: 'Last 24 hours'
    },
    weekly_rakeback: {
        label: 'Weekly Rakeback',
        subtitle: 'Claim once every 7 days.',
        cooldownMs: 7 * 24 * 3600 * 1000,
        share: 0.25,
        windowMs: 7 * 24 * 3600 * 1000,
        windowLabel: 'Last 7 days'
    },
    monthly_rakeback: {
        label: 'Monthly Rakeback',
        subtitle: 'Claim once every 30 days.',
        cooldownMs: 30 * 24 * 3600 * 1000,
        share: 0.25,
        windowMs: 30 * 24 * 3600 * 1000,
        windowLabel: 'Last 30 days'
    }
};
const MIN_RAKEBACK_CLAIM = 0.01;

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
                    level INTEGER,
                    claimed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
                );
                ALTER TABLE reward_claims ADD COLUMN IF NOT EXISTS level INTEGER;
                CREATE INDEX IF NOT EXISTS reward_claims_user_type_idx
                    ON reward_claims (user_id, reward_type, claimed_at DESC);
                CREATE UNIQUE INDEX IF NOT EXISTS reward_claims_user_level_idx
                    ON reward_claims (user_id, level)
                    WHERE level IS NOT NULL;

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

// Rakeback is a share of what a player *wagered*, not of withdrawals, tips or
// conversions. It used to read balance_transactions, so a player who never withdrew
// accrued nothing no matter how much they played (and a big withdrawal paid rakeback).
// Every settled game writes to casino_bets -- including blackjack and auto roulette -- so
// that table is the single source of truth for wager volume.
async function calculateWageredVolume(client, userId, since) {
    const res = await client.query(
        `SELECT COALESCE(SUM(bet), 0) AS total
           FROM casino_bets
          WHERE user_id = $1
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
    if (!userInfo) return [];

    // Level Rewards pay every level reached since the last level claim. Recording the
    // highest claimed level is what prevents a replay, while summing the skipped levels
    // means a player who jumps several levels still receives all of them.
    const claimedRes = await client.query(
        `SELECT COALESCE(MAX(level), 0) AS claimed_level
           FROM reward_claims
          WHERE user_id = $1 AND level IS NOT NULL`,
        [userId]
    );
    const claimedLevel = Number(claimedRes.rows[0]?.claimed_level || 0);

    const now = Date.now();
    const items = [];

    for (const [type, cfg] of Object.entries(REWARD_CONFIG)) {
        const lastClaimed = lastClaims.get(type) || null;
        const lastMs = lastClaimed ? lastClaimed.getTime() : 0;
        const elapsedMs = lastMs > 0 ? Math.max(0, now - lastMs) : Infinity;
        const remainingMs = cfg.cooldownMs > 0 && Number.isFinite(elapsedMs)
            ? Math.max(0, cfg.cooldownMs - elapsedMs)
            : 0;

        let pending = 0;
        let claimable = false;
        let itemWindow = null;

        if (type === 'daily_reload') {
            // The card always shows what the next claim is worth. A countdown replaces the
            // button, not the amount, so a reload never reads as $0.00 while cooling down.
            pending = toMoney(userInfo.dailyReload || 0);
            claimable = pending > 0 && remainingMs === 0;
        } else if (type === 'level_rewards') {
            if (userInfo.level > claimedLevel) {
                for (let level = Math.max(1, claimedLevel + 1); level <= userInfo.level; level += 1) {
                    pending += getLevelReward(level);
                }
                pending = toMoney(pending);
                claimable = pending > 0;
            }
        } else if (RAKEBACK_TYPES.includes(type)) {
            // Each product accrues over its own window, capped by the previous claim of the
            // same product. Using the same lifetime volume for every card was why daily,
            // weekly and monthly could display an identical figure; the window is the part
            // that makes the cadence real.
            const dayMs = 24 * 3600 * 1000;
            const windowMs = Number(cfg.windowMs) || 30 * dayMs;
            const windowStart = Math.max(lastMs || 0, now - windowMs);
            const since = new Date(windowStart);
            const volume = await calculateWageredVolume(client, userId, since);
            const share = Math.max(0, Number(userInfo.rewardsShare) || 0) / 100;
            const rate = 0.01 * share * Number(cfg.share || 0);
            pending = toMoney(volume * rate);
            claimable = pending >= MIN_RAKEBACK_CLAIM && remainingMs === 0;
            itemWindow = {
                windowStart: since.toISOString(),
                windowEnd: new Date(now).toISOString(),
                windowLabel: cfg.windowLabel || '',
                wageredVolume: toMoney(volume),
                ratePercent: toMoney(rate * 100)
            };
        }

        const item = {
            type,
            label: cfg.label,
            subtitle: cfg.subtitle,
            pending,
            amount: pending,
            claimable: claimable && pending > 0,
            remainingMs,
            cooldownMs: cfg.cooldownMs
        };
        if (lastClaimed) item.lastClaimedAt = lastClaimed.toISOString();
        if (remainingMs > 0 && lastMs > 0) {
            item.nextClaimAt = new Date(lastMs + cfg.cooldownMs).toISOString();
        }
        if (type === 'level_rewards') item.level = userInfo.level;
        if (itemWindow) Object.assign(item, itemWindow);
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

        const claimLevel = rewardType === 'level_rewards' ? Number(target.level) || null : null;
        await client.query(
            `INSERT INTO reward_claims (user_id, reward_type, amount, level)
             VALUES ($1, $2, $3, $4)`,
            [userId, rewardType, target.pending, claimLevel]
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