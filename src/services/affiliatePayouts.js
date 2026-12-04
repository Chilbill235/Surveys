const pool = require('../config/db');
const { formatUsd } = require('./money');

// Biweekly schedule anchored to Friday, Jan 2, 2026 at 12:00 PM ET (17:00 UTC).
// Fires every 14 days on Friday.
const BIWEEKLY_MS = 14 * 24 * 3600 * 1000;
const BIWEEKLY_ANCHOR_MS = Date.UTC(2026, 0, 2, 17, 0, 0, 0);

let tableEnsured = false;
async function ensureAffiliatePayoutsTable() {
    if (tableEnsured) return;
    await pool.query(`
        CREATE TABLE IF NOT EXISTS affiliate_payouts (
            id BIGSERIAL PRIMARY KEY,
            user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
            amount NUMERIC(12, 2) NOT NULL CHECK (amount > 0),
            period_key VARCHAR(32) NOT NULL,
            paid_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            UNIQUE (user_id, period_key)
        );
        CREATE INDEX IF NOT EXISTS affiliate_payouts_user_idx
            ON affiliate_payouts (user_id, paid_at DESC);
    `);
    tableEnsured = true;
}

/**
 * Returns the current biweekly period key (the most recent scheduled Friday <= now)
 * and the next scheduled biweekly Friday Date.
 */
function getBiweeklySchedule(nowMs = Date.now()) {
    const elapsed = nowMs - BIWEEKLY_ANCHOR_MS;
    const cycleIndex = Math.floor(elapsed / BIWEEKLY_MS);
    const currentPayoutMs = BIWEEKLY_ANCHOR_MS + cycleIndex * BIWEEKLY_MS;
    const nextPayoutMs = currentPayoutMs + BIWEEKLY_MS;
    const currentDate = new Date(currentPayoutMs);
    const nextDate = new Date(nextPayoutMs);
    const periodKey = currentDate.toISOString().slice(0, 10);

    return {
        periodKey,
        currentPayoutAt: currentDate.toISOString(),
        nextPayoutAt: nextDate.toISOString(),
        scheduleLabel: 'Every 2 weeks on Friday'
    };
}

/**
 * Returns affiliate payout summary for a user (totalEarned, paidOut, pendingPayout, schedule).
 */
async function getAffiliateSummary(userId) {
    await ensureAffiliatePayoutsTable();
    const [userRes, paidRes, referralRes] = await Promise.all([
        pool.query('SELECT COALESCE(referral_earnings, 0) AS total_earned FROM users WHERE id = $1', [userId]),
        pool.query('SELECT COALESCE(SUM(amount), 0) AS paid_out FROM affiliate_payouts WHERE user_id = $1', [userId]),
        pool.query(
            `SELECT COUNT(*)::int AS total,
                    COUNT(email_verified_at)::int AS verified
               FROM users
              WHERE referred_by = $1`,
            [userId]
        )
    ]);
    const totalEarned = Math.round(Number(userRes.rows[0]?.total_earned || 0) * 100) / 100;
    const paidOut = Math.round(Number(paidRes.rows[0]?.paid_out || 0) * 100) / 100;
    const pendingPayout = Math.max(0, Math.round((totalEarned - paidOut) * 100) / 100);
    const schedule = getBiweeklySchedule();

    return {
        totalEarned,
        paidOut,
        pendingPayout,
        referralCount: Number(referralRes.rows[0]?.total || 0),
        verifiedReferralCount: Number(referralRes.rows[0]?.verified || 0),
        ...schedule
    };
}

/**
 * Credits any unpaid affiliate earnings for the current (already-reached) biweekly Friday
 * payout window into users.balance + balance_transactions.
 * Idempotent per (user_id, period_key).
 */
async function processDueAffiliatePayouts(nowMs = Date.now()) {
    await ensureAffiliatePayoutsTable();
    const schedule = getBiweeklySchedule(nowMs);
    const candidates = await pool.query(`
        SELECT u.id,
               ROUND(COALESCE(u.referral_earnings, 0) - COALESCE(SUM(ap.amount), 0), 2) AS pending
          FROM users u
          LEFT JOIN affiliate_payouts ap ON ap.user_id = u.id
         GROUP BY u.id, u.referral_earnings
        HAVING COALESCE(u.referral_earnings, 0) - COALESCE(SUM(ap.amount), 0) >= 0.01
    `);

    let paidCount = 0;
    for (const row of candidates.rows) {
        const userId = Number(row.id);
        const amount = Math.round(Number(row.pending) * 100) / 100;
        if (!Number.isFinite(amount) || amount <= 0) continue;

        const client = await pool.connect();
        let settled = false;
        try {
            await client.query('BEGIN');
            const claim = await client.query(
                `INSERT INTO affiliate_payouts (user_id, amount, period_key)
                 VALUES ($1, $2, $3)
                 ON CONFLICT (user_id, period_key) DO NOTHING
                 RETURNING id`,
                [userId, amount, schedule.periodKey]
            );
            if (claim.rows.length === 0) {
                await client.query('ROLLBACK');
                continue;
            }
            await client.query('UPDATE users SET balance = balance + $1 WHERE id = $2', [amount, userId]);
            await client.query(
                `INSERT INTO balance_transactions (user_id, amount, transaction_type, source_id, description)
                 VALUES ($1, $2, 'adjustment', $3, $4)`,
                [userId, amount, `affiliate:${schedule.periodKey}:${userId}`, `Biweekly affiliate auto-payout (${formatUsd(amount)})`]
            );
            await client.query('COMMIT');
            settled = true;
            paidCount += 1;
        } catch (err) {
            if (!settled) {
                try { await client.query('ROLLBACK'); } catch {}
            }
            console.error(`Affiliate auto-payout failed for user ${userId}:`, err.message);
        } finally {
            client.release();
        }
    }
    return { periodKey: schedule.periodKey, paidCount };
}

module.exports = {
    getBiweeklySchedule,
    getAffiliateSummary,
    processDueAffiliatePayouts
};
