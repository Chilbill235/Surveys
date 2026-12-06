'use strict';

const pool = require('../config/db');
const notificationService = require('./notificationService');
const accountEmails = require('./accountEmails');
const emailPreferences = require('./emailPreferences');

/**
 * The weekly race: a leaderboard that pays real money for the most wagering in a week.
 *
 * Points are not a separate counter. One race point is one dollar actually wagered, read
 * from `casino_bets`, the single table every settled bet is written to. A second tally
 * (its own points column, its own increment on each game) would be one more thing that can
 * silently stop incrementing when a new game is added, and the first evidence of it would
 * be a leaderboard that does not move. This way a game that can settle a bet is already
 * counted by it.
 *
 * The week runs Monday 00:00 UTC to Sunday 23:59:59 UTC. That boundary is stated once, in
 * `periodFor`, and every read and every payout derives from it, so a player looking at the
 * board and the settlement that pays them cannot disagree about which week they are in.
 *
 * Settlement is lazy, like the auto roulette table: there is no background worker on this
 * deployment, so the first leaderboard read after a week closes pays it out. A guard row per
 * period (unique on `period_key`) makes that safe however many readers arrive at once.
 *
 * Tables are created on first use so the feature works without a migration step; the DDL is
 * idempotent and matches `db/migrations/055_weekly_race.sql`.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

/** Race points are earned per dollar wagered. */
const POINTS_PER_DOLLAR = 1;

/** The pool paid out each week, overridable per deployment. */
const DEFAULT_PRIZE_POOL = 500;

/**
 * How the pool is split between the top ten.
 *
 * Sums to exactly 1, and `prizeTable` hands any rounding remainder to first place, so the
 * winners are paid the advertised pool and not a cent less. Ten places rather than three so
 * a player in eighth still has a reason to come back tomorrow.
 */
const PRIZE_SHARES = [0.30, 0.20, 0.15, 0.10, 0.08, 0.06, 0.045, 0.03, 0.02, 0.015];

/** Bounded catch-up: at most this many missed weeks are settled by one read. */
const MAX_SETTLE_BACKFILL = 4;

let tablesReady = false;
async function ensureTables() {
    if (tablesReady) return;
    await pool.query(`
        CREATE TABLE IF NOT EXISTS weekly_race_settlements (
            period_key TEXT PRIMARY KEY,
            prize_pool NUMERIC(14,2) NOT NULL,
            total_points BIGINT NOT NULL DEFAULT 0,
            winners INTEGER NOT NULL DEFAULT 0,
            settled_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )`);
    await pool.query(`
        CREATE TABLE IF NOT EXISTS weekly_race_payouts (
            id BIGSERIAL PRIMARY KEY,
            period_key TEXT NOT NULL,
            user_id BIGINT NOT NULL,
            rank INTEGER NOT NULL,
            points BIGINT NOT NULL,
            amount NUMERIC(14,2) NOT NULL,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            UNIQUE (period_key, user_id)
        )`);
    await pool.query('CREATE INDEX IF NOT EXISTS weekly_race_payouts_period_idx ON weekly_race_payouts (period_key, rank)');
    await pool.query('CREATE INDEX IF NOT EXISTS weekly_race_payouts_user_idx ON weekly_race_payouts (user_id, created_at DESC)');
    tablesReady = true;
}

function prizePool() {
    const configured = Number(process.env.WEEKLY_RACE_PRIZE_POOL);
    return Number.isFinite(configured) && configured > 0
        ? Math.round(configured * 100) / 100
        : DEFAULT_PRIZE_POOL;
}

function periodKey(date) {
    return new Date(date).toISOString().slice(0, 10);
}

/** The Monday 00:00 UTC that starts the week containing `date`. */
function weekStart(date = new Date()) {
    const d = new Date(date);
    const midnightUtc = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
    const weekday = (new Date(midnightUtc).getUTCDay() + 6) % 7; // Monday = 0
    return new Date(midnightUtc - weekday * DAY_MS);
}

/** The current period: when it opened, when it closes, and the key it is stored under. */
function periodFor(date = new Date()) {
    const start = weekStart(date);
    const end = new Date(start.getTime() + 7 * DAY_MS);
    return { key: periodKey(start), start, end };
}

/** The period a stored key names, or null when the key is not a date. */
function periodByKey(key) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(key || ''))) return null;
    const start = new Date(`${key}T00:00:00.000Z`);
    if (Number.isNaN(start.getTime())) return null;
    return { key, start, end: new Date(start.getTime() + 7 * DAY_MS) };
}

function prizeTable(total = prizePool()) {
    const cents = Math.round(total * 100);
    const rows = PRIZE_SHARES.map((share, index) => ({
        rank: index + 1,
        amount: Math.round(cents * share) / 100
    }));
    const assigned = rows.reduce((sum, row) => sum + Math.round(row.amount * 100), 0);
    rows[0].amount = (Math.round(rows[0].amount * 100) + (cents - assigned)) / 100;
    return rows;
}

/**
 * Everyone who wagered in a period, ranked.
 *
 * The tie-break is who reached the total first, then user id, so the order is stable across
 * reads: two players on the same points must not swap places every refresh, and a prize
 * must not depend on which of them a query happened to return first.
 */
const STANDINGS_SQL = `
    WITH scored AS (
        SELECT cb.user_id,
               SUM(cb.bet) AS wagered,
               COUNT(*)::int AS bets,
               MIN(cb.created_at) AS first_bet_at
          FROM casino_bets cb
         WHERE cb.created_at >= $1 AND cb.created_at < $2
         GROUP BY cb.user_id
    ), ranked AS (
        SELECT s.user_id, s.wagered, s.bets,
               FLOOR(s.wagered)::bigint AS points,
               ROW_NUMBER() OVER (
                   ORDER BY FLOOR(s.wagered) DESC, s.first_bet_at ASC, s.user_id ASC
               ) AS rank
          FROM scored s
         WHERE FLOOR(s.wagered) >= 1
    )
    SELECT r.rank, r.points, r.wagered, r.bets, u.id AS user_id,
           COALESCE(NULLIF(u.display_name, ''), u.username) AS name,
           u.level
      FROM ranked r
      JOIN users u ON u.id = r.user_id
     ORDER BY r.rank ASC
     LIMIT $3`;

function mapEntry(row, prizeByRank) {
    const rank = Number(row.rank);
    return {
        rank,
        userId: Number(row.user_id),
        name: row.name,
        level: Number(row.level) || 1,
        points: Number(row.points),
        wagered: Number(row.wagered),
        bets: Number(row.bets),
        prize: prizeByRank.get(rank) || 0
    };
}

async function getLastSettled() {
    const latest = await pool.query(
        `SELECT period_key, prize_pool, total_points, winners, settled_at
           FROM weekly_race_settlements
          WHERE winners > 0
          ORDER BY period_key DESC
          LIMIT 1`
    );
    if (!latest.rowCount) return null;
    const row = latest.rows[0];
    const payouts = await pool.query(
        `SELECT p.rank, p.points, p.amount,
                COALESCE(NULLIF(u.display_name, ''), u.username) AS name,
                u.level
           FROM weekly_race_payouts p
           JOIN users u ON u.id = p.user_id
          WHERE p.period_key = $1
          ORDER BY p.rank ASC
          LIMIT 10`,
        [row.period_key]
    );
    return {
        periodKey: row.period_key,
        prizePool: Number(row.prize_pool),
        totalPoints: Number(row.total_points),
        winners: Number(row.winners),
        settledAt: row.settled_at,
        entries: payouts.rows.map((entry) => ({
            rank: Number(entry.rank),
            points: Number(entry.points),
            prize: Number(entry.amount),
            name: entry.name,
            level: Number(entry.level) || 1
        }))
    };
}

/**
 * The live board.
 *
 * `me` is reported even when the reader has not wagered, as a zero-point row with no rank,
 * so the page can say "you have not scored yet" instead of showing nothing next to a
 * leaderboard that looks like it does not know who they are.
 */
async function getLeaderboard({ userId = null, limit = 100 } = {}) {
    await ensureTables();
    const period = periodFor();
    const total = prizePool();
    const prizes = prizeTable(total);
    const prizeByRank = new Map(prizes.map((prize) => [prize.rank, prize.amount]));

    const result = await pool.query(STANDINGS_SQL, [period.start, period.end, 1000]);
    const all = result.rows.map((row) => mapEntry(row, prizeByRank));
    const me = userId
        ? all.find((entry) => entry.userId === Number(userId)) || {
            rank: null,
            userId: Number(userId),
            name: null,
            level: 1,
            points: 0,
            wagered: 0,
            bets: 0,
            prize: 0
        }
        : null;

    return {
        period: {
            key: period.key,
            start: period.start.toISOString(),
            end: period.end.toISOString(),
            prizePool: total,
            pointsPerDollar: POINTS_PER_DOLLAR,
            prizes,
            players: all.length,
            endsInMs: Math.max(0, period.end.getTime() - Date.now())
        },
        entries: all.slice(0, Math.max(1, Math.min(500, Number(limit) || 100))),
        me,
        lastSettled: await getLastSettled()
    };
}

/**
 * Pays one week. Returns null when it was already settled (or being settled right now).
 *
 * The guard row is inserted first and inside the same transaction as the credits, so a
 * second reader that arrives mid-settlement blocks on the unique key rather than paying the
 * same ten players twice.
 */
async function settlePeriod(key) {
    const period = periodByKey(key);
    if (!period) return null;
    const total = prizePool();
    const prizes = prizeTable(total);
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const guard = await client.query(
            `INSERT INTO weekly_race_settlements (period_key, prize_pool)
             VALUES ($1, $2)
             ON CONFLICT (period_key) DO NOTHING
             RETURNING period_key`,
            [key, total]
        );
        if (!guard.rowCount) {
            await client.query('ROLLBACK');
            return null;
        }

        const standings = await client.query(STANDINGS_SQL, [
            period.start,
            period.end,
            prizes.length
        ]);

        let paidWinners = 0;
        let totalPoints = 0;
        const prizesPaid = [];
        for (const row of standings.rows) {
            const rank = Number(row.rank);
            const prize = prizes.find((entry) => entry.rank === rank)?.amount || 0;
            totalPoints += Number(row.points);
            if (prize <= 0) continue;

            await client.query('UPDATE users SET balance = balance + $1 WHERE id = $2', [
                prize,
                row.user_id
            ]);
            await client.query(
                `INSERT INTO balance_transactions
                     (user_id, amount, transaction_type, source_id, description)
                 VALUES ($1, $2, 'adjustment', $3, $4)`,
                [
                    row.user_id,
                    prize,
                    // The ledger is unique on (transaction_type, source_id), so one id per
                    // *payout* rather than per period. A shared period id paid exactly one
                    // winner and rolled the whole settlement back on the second.
                    `weekly_race:${key}:${row.user_id}`,
                    `Weekly Race prize — rank #${rank} for the week of ${key}`
                ]
            );
            await client.query(
                `INSERT INTO weekly_race_payouts (period_key, user_id, rank, points, amount)
                 VALUES ($1, $2, $3, $4, $5)
                 ON CONFLICT (period_key, user_id) DO NOTHING`,
                [key, row.user_id, rank, Number(row.points), prize]
            );
            paidWinners += 1;
            prizesPaid.push({ userId: Number(row.user_id), rank, prize });
        }

        await client.query(
            'UPDATE weekly_race_settlements SET total_points = $1, winners = $2 WHERE period_key = $3',
            [totalPoints, paidWinners, key]
        );
        await client.query('COMMIT');

        // After the commit, never inside it: the bell is allowed to fail, and a failed insert
        // must not roll back a prize that has already been credited. `recordId` is the week, so
        // a retried settlement cannot post the same win twice.
        // Awaited, not fire-and-forget: a serverless invocation can be frozen the moment the
        // response is written, and a prize notification lost that way is the one message a
        // winner needs. `recordInBackground` swallows its own failure, so a broken bell still
        // cannot fail the settlement.
        for (const winner of prizesPaid) {
            await notificationService.recordInBackground({
                userId: winner.userId,
                category: 'weekly_race',
                tone: 'success',
                title: 'Weekly Race prize paid',
                message: `You finished #${winner.rank} and won $${winner.prize.toFixed(2)}. The money is in your balance.`,
                href: '/leaderboard',
                recordId: key
            });

            // A money email, so it respects the same opt-out as a deposit receipt. No address
            // or a switched-off inbox is not an error -- the in-app bell already has the news.
            try {
                const account = await pool.query(
                    'SELECT email, display_name, username, money_emails_enabled FROM users WHERE id = $1',
                    [winner.userId]
                );
                const player = account.rows[0];
                if (player?.email && emailPreferences.isMoneyEmailEnabled(player.money_emails_enabled)) {
                    await accountEmails.sendWeeklyRacePrizeEmail({
                        to: player.email,
                        name: player.display_name || player.username,
                        rank: winner.rank,
                        amount: winner.prize,
                        periodKey: key
                    });
                }
            } catch (error) {
                // The prize is paid. A missing email must not fail the settlement or make a
                // scheduler retry a week it has already paid.
                console.error('Weekly race prize email failed:', error.message);
            }
        }

        return { periodKey: key, winners: paidWinners, totalPoints, prizePool: total };
    } catch (error) {
        try { await client.query('ROLLBACK'); } catch { /* the original error is the useful one */ }
        throw error;
    } finally {
        client.release();
    }
}

/**
 * Settles the most recent finished week, and any older week that was missed.
 *
 * It walks backwards only until it reaches a period that already has a settlement row: that
 * row means this boundary has been handled before, so everything older has too. Answering
 * rather than throwing is deliberate -- a failed payout must not take the leaderboard down
 * with it, because a board that loads is what brings players back to be paid next week.
 */
async function settleDue() {
    await ensureTables();
    const settled = [];
    let cursor = new Date(periodFor().start.getTime() - 7 * DAY_MS);
    for (let attempt = 0; attempt < MAX_SETTLE_BACKFILL; attempt += 1) {
        const key = periodKey(cursor);
        const handled = await pool.query(
            'SELECT 1 FROM weekly_race_settlements WHERE period_key = $1',
            [key]
        );
        if (handled.rowCount) break;
        try {
            const result = await settlePeriod(key);
            if (result) settled.push(result);
        } catch (error) {
            console.error('Weekly race settlement failed:', pool.describeError(error));
            break;
        }
        cursor = new Date(cursor.getTime() - 7 * DAY_MS);
    }
    return settled;
}

/**
 * Past settlements and who they paid, for an operator.
 *
 * Read-only and guarded by the maintenance secret (the same gate as the payout endpoints).
 * It exists because the only other place these rows surface is a player's own prize email:
 * an operator auditing "did week X pay, and to whom" had no view at all.
 */
async function getHistory({ limit = 12 } = {}) {
    await ensureTables();
    const take = Math.max(1, Math.min(52, Number(limit) || 12));
    const settlements = await pool.query(
        `SELECT period_key, prize_pool, total_points, winners, settled_at
           FROM weekly_race_settlements
          ORDER BY period_key DESC
          LIMIT $1`,
        [take]
    );
    const keys = settlements.rows.map((row) => row.period_key);
    const payouts = keys.length
        ? await pool.query(
            `SELECT p.period_key, p.rank, p.points, p.amount, p.created_at,
                    u.id AS user_id, u.username,
                    COALESCE(NULLIF(u.display_name, ''), u.username) AS name
               FROM weekly_race_payouts p
               JOIN users u ON u.id = p.user_id
              WHERE p.period_key = ANY($1::text[])
              ORDER BY p.period_key DESC, p.rank ASC`,
            [keys]
        )
        : { rows: [] };

    return {
        settlements: settlements.rows.map((row) => ({
            periodKey: row.period_key,
            prizePool: Number(row.prize_pool),
            totalPoints: Number(row.total_points),
            winners: Number(row.winners),
            settledAt: row.settled_at
        })),
        payouts: payouts.rows.map((row) => ({
            periodKey: row.period_key,
            rank: Number(row.rank),
            points: Number(row.points),
            amount: Number(row.amount),
            userId: Number(row.user_id),
            username: row.username,
            name: row.name,
            paidAt: row.created_at
        }))
    };
}

module.exports = {
    POINTS_PER_DOLLAR,
    PRIZE_SHARES,
    ensureTables,
    prizePool,
    prizeTable,
    periodFor,
    periodByKey,
    getLeaderboard,
    getLastSettled,
    getHistory,
    settlePeriod,
    settleDue
};
