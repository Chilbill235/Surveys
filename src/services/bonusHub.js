/**
 * Crypto-casino bonus hub.
 *
 * Everything here is a real, server-authoritative feature: every claim is written in one
 * transaction that inserts the claim row, moves the balance, and appends the same
 * `balance_transactions` row every other credit in the app writes. The unique keys on the
 * claim tables are the anti-abuse control, not the read-then-write check in front of them,
 * so a repeated request or two racing tabs cannot pay twice.
 *
 * The read side (`getHub`) is one call so the lobby renders every tile from one snapshot
 * instead of a dozen independent requests, which is the request storm the client was
 * complaining about.
 */

const crypto = require('crypto');
const pool = require('../config/db');

/* -------------------------------------------------------------------------- */
/* Configuration                                                              */
/* -------------------------------------------------------------------------- */

const DAILY_BASE = 0.5;
const DAILY_STEP = 0.25;
const DAILY_MAX = 5;

const SPIN_PRIZES = [
    { upTo: 50, amount: 0.25 },
    { upTo: 75, amount: 0.5 },
    { upTo: 90, amount: 1 },
    { upTo: 97, amount: 2.5 },
    { upTo: 99, amount: 5 },
    { upTo: 100, amount: 10 }
];

const RAIN_POOL = 25;
const RAIN_SHARE = 0.5;
const RAIN_WINDOW_MS = 30 * 60 * 1000;

const LOTTERY_POOL = 100;
const JACKPOT_BASE = 1000;
const JACKPOT_RATE = 0.01;
const JACKPOT_MAX = 100000;

const CASHBACK_RATE = 0.05;
const CASHBACK_CAP = 50;
const CASHBACK_MIN = 0.01;

const MISSIONS = [
    { code: 'daily_10_bets', title: 'Warm up', description: 'Place 10 bets today', metric: 'bets', target: 10, reward: 1 },
    { code: 'daily_wager_50', title: 'High roller', description: 'Wager $50 today', metric: 'wagered', target: 50, reward: 3 },
    { code: 'daily_3_wins', title: 'On a run', description: 'Win 3 bets today', metric: 'wins', target: 3, reward: 2 },
    { code: 'daily_5x', title: 'Big multiplier', description: 'Hit a 5x win today', metric: 'bestMultiplier', target: 5, reward: 5 },
    { code: 'daily_3_games', title: 'Explorer', description: 'Play 3 different games today', metric: 'games', target: 3, reward: 2 }
];

/* -------------------------------------------------------------------------- */
/* Schema                                                                     */
/* -------------------------------------------------------------------------- */

let ready = false;
let readyPromise = null;

function ensureTables() {
    if (ready) return Promise.resolve();
    if (!readyPromise) {
        readyPromise = (async () => {
            await pool.query(`
                CREATE TABLE IF NOT EXISTS casino_bonus_claims (
                    id BIGSERIAL PRIMARY KEY,
                    user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
                    kind VARCHAR(24) NOT NULL,
                    period_key TEXT NOT NULL,
                    amount NUMERIC(12, 2) NOT NULL DEFAULT 0,
                    meta JSONB,
                    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                    UNIQUE (user_id, kind, period_key)
                );
                CREATE INDEX IF NOT EXISTS casino_bonus_claims_user_idx
                    ON casino_bonus_claims (user_id, created_at DESC);

                CREATE TABLE IF NOT EXISTS casino_missions_today (
                    user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
                    mission_code VARCHAR(40) NOT NULL,
                    period_key TEXT NOT NULL,
                    claimed_at TIMESTAMPTZ,
                    PRIMARY KEY (user_id, mission_code, period_key)
                );

                CREATE TABLE IF NOT EXISTS casino_rain_rounds (
                    round_key TEXT PRIMARY KEY,
                    pool_remaining NUMERIC(12, 2) NOT NULL DEFAULT ${RAIN_POOL},
                    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
                );
                CREATE TABLE IF NOT EXISTS casino_rain_claims (
                    id BIGSERIAL PRIMARY KEY,
                    user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
                    round_key TEXT NOT NULL,
                    amount NUMERIC(12, 2) NOT NULL,
                    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                    UNIQUE (user_id, round_key)
                );

                CREATE TABLE IF NOT EXISTS casino_lottery_tickets (
                    id BIGSERIAL PRIMARY KEY,
                    user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
                    period_key TEXT NOT NULL,
                    number INTEGER NOT NULL CHECK (number BETWEEN 1 AND 100),
                    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                    UNIQUE (user_id, period_key)
                );
                CREATE TABLE IF NOT EXISTS casino_lottery_draws (
                    period_key TEXT PRIMARY KEY,
                    winning_number INTEGER NOT NULL CHECK (winning_number BETWEEN 1 AND 100),
                    winners INTEGER NOT NULL DEFAULT 0,
                    prize_each NUMERIC(12, 2) NOT NULL DEFAULT 0,
                    settled_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
                );
            `);
            ready = true;
        })().finally(() => {
            readyPromise = null;
        });
    }
    return readyPromise;
}

/* -------------------------------------------------------------------------- */
/* Date helpers                                                               */
/* -------------------------------------------------------------------------- */

function dateKey(date = new Date()) {
    return date.toISOString().slice(0, 10);
}

function yesterdayKey(date = new Date()) {
    const copy = new Date(date.getTime());
    copy.setUTCDate(copy.getUTCDate() - 1);
    return dateKey(copy);
}

function weekKey(date = new Date()) {
    const copy = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
    const day = copy.getUTCDay() || 7;
    copy.setUTCDate(copy.getUTCDate() - day + 1);
    return `week:${dateKey(copy)}`;
}

function weekStart(date = new Date()) {
    const copy = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
    const day = copy.getUTCDay() || 7;
    copy.setUTCDate(copy.getUTCDate() - day + 1);
    return copy;
}

function dayStart(date = new Date()) {
    return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

function roundKey(date = new Date()) {
    return String(Math.floor(date.getTime() / RAIN_WINDOW_MS));
}

function roundMoney(value) {
    return Math.round((Number(value) || 0) * 100) / 100;
}

/* -------------------------------------------------------------------------- */
/* Credits                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Moves `amount` into the cash balance and records why, inside the caller's transaction.
 * The caller has already claimed a unique row, so this is never the thing preventing a
 * double payout; it is only the bookkeeping that keeps the ledger explainable.
 */
async function creditBalance(client, userId, amount, sourceId, description) {
    const updated = await client.query(
        'UPDATE users SET balance = balance + $1 WHERE id = $2 RETURNING balance',
        [roundMoney(amount), userId]
    );
    if (updated.rows.length === 0) throw new Error('Account not found.');
    await client.query(
        `INSERT INTO balance_transactions (user_id, amount, transaction_type, source_id, description)
         VALUES ($1, $2, 'adjustment', $3, $4)`,
        [userId, roundMoney(amount), sourceId, description]
    );
    return Number(updated.rows[0].balance);
}

/** Runs a claim in one transaction with the user row locked. */
async function withClaim(userId, work) {
    const client = await pool.connect();
    let settled = false;
    try {
        await client.query('BEGIN');
        await client.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [userId]);
        const result = await work(client);
        await client.query('COMMIT');
        settled = true;
        return result;
    } catch (error) {
        if (!settled) {
            try { await client.query('ROLLBACK'); } catch { /* connection already gone */ }
        }
        throw error;
    } finally {
        client.release();
    }
}

async function previousClaim(client, userId, kind) {
    const result = await client.query(
        `SELECT period_key, amount, meta, created_at
           FROM casino_bonus_claims
          WHERE user_id = $1 AND kind = $2
          ORDER BY created_at DESC
          LIMIT 1`,
        [userId, kind]
    );
    return result.rows[0] || null;
}

/* -------------------------------------------------------------------------- */
/* Daily bonus                                                                */
/* -------------------------------------------------------------------------- */

async function claimDaily(userId) {
    await ensureTables();
    const today = dateKey();
    return withClaim(userId, async (client) => {
        const existing = await client.query(
            'SELECT id FROM casino_bonus_claims WHERE user_id = $1 AND kind = $2 AND period_key = $3',
            [userId, 'daily', today]
        );
        if (existing.rows.length > 0) {
            return { ok: false, status: 409, error: 'Your daily bonus is already claimed. Come back tomorrow.' };
        }
        const previous = await previousClaim(client, userId, 'daily');
        let streak = 1;
        if (previous && previous.period_key === yesterdayKey()) {
            streak = Math.max(1, Number(previous.meta?.streak) || 1) + 1;
        }
        const amount = roundMoney(Math.min(DAILY_MAX, DAILY_BASE + DAILY_STEP * (streak - 1)));
        await client.query(
            `INSERT INTO casino_bonus_claims (user_id, kind, period_key, amount, meta)
             VALUES ($1, 'daily', $2, $3, $4)`,
            [userId, today, amount, JSON.stringify({ streak })]
        );
        const newBalance = await creditBalance(
            client, userId, amount,
            `bonus:daily:${today}`,
            `Daily bonus claimed (day ${streak} streak)`
        );
        return { ok: true, amount, streak, newBalance };
    });
}

/* -------------------------------------------------------------------------- */
/* Free spin                                                                  */
/* -------------------------------------------------------------------------- */

async function claimSpin(userId) {
    await ensureTables();
    const today = dateKey();
    const roll = crypto.randomInt(0, 100);
    const prize = SPIN_PRIZES.find((entry) => roll < entry.upTo) || SPIN_PRIZES[SPIN_PRIZES.length - 1];
    return withClaim(userId, async (client) => {
        const inserted = await client.query(
            `INSERT INTO casino_bonus_claims (user_id, kind, period_key, amount)
             VALUES ($1, 'spin', $2, $3)
             ON CONFLICT (user_id, kind, period_key) DO NOTHING
             RETURNING id`,
            [userId, today, prize.amount]
        );
        if (inserted.rows.length === 0) {
            return { ok: false, status: 409, error: 'You have already used today\'s free spin.' };
        }
        const newBalance = await creditBalance(
            client, userId, prize.amount,
            `bonus:spin:${today}`,
            `Free spin prize ($${prize.amount.toFixed(2)})`
        );
        return { ok: true, amount: prize.amount, newBalance };
    });
}

/* -------------------------------------------------------------------------- */
/* Rain                                                                       */
/* -------------------------------------------------------------------------- */

async function claimRain(userId) {
    await ensureTables();
    const key = roundKey();
    return withClaim(userId, async (client) => {
        await client.query(
            `INSERT INTO casino_rain_rounds (round_key) VALUES ($1) ON CONFLICT (round_key) DO NOTHING`,
            [key]
        );
        const round = await client.query(
            'SELECT pool_remaining FROM casino_rain_rounds WHERE round_key = $1 FOR UPDATE',
            [key]
        );
        const remaining = Number(round.rows[0]?.pool_remaining || 0);
        if (remaining < RAIN_SHARE) {
            return { ok: false, status: 409, error: 'This rain round is empty. The next one starts in a few minutes.' };
        }
        const inserted = await client.query(
            `INSERT INTO casino_rain_claims (user_id, round_key, amount)
             VALUES ($1, $2, $3) ON CONFLICT (user_id, round_key) DO NOTHING RETURNING id`,
            [userId, key, RAIN_SHARE]
        );
        if (inserted.rows.length === 0) {
            return { ok: false, status: 409, error: 'You already caught this rain round.' };
        }
        await client.query(
            'UPDATE casino_rain_rounds SET pool_remaining = pool_remaining - $1 WHERE round_key = $2',
            [RAIN_SHARE, key]
        );
        const newBalance = await creditBalance(
            client, userId, RAIN_SHARE, `bonus:rain:${key}`, 'Crypto rain caught'
        );
        return { ok: true, amount: RAIN_SHARE, newBalance };
    });
}

/* -------------------------------------------------------------------------- */
/* Lottery                                                                    */
/* -------------------------------------------------------------------------- */

function lotteryNumberFor(periodKey) {
    const secret = process.env.LOTTERY_SECRET || process.env.JWT_SECRET || 'hoodbits-lottery';
    const digest = crypto.createHmac('sha256', secret).update(`lottery:${periodKey}`).digest();
    return (digest.readUInt32BE(0) % 100) + 1;
}

/**
 * Settles every past day that has tickets but no draw row.
 *
 * The draw row is inserted with `ON CONFLICT DO NOTHING` before any credit, so two requests
 * that arrive at midnight settle the same day once. Winners split the fixed pool; a day with
 * no winner is recorded with zero winners and the pool does not carry over, which is easier to
 * explain than a growing pot that nobody can see the history of.
 */
async function settleLottery() {
    await ensureTables();
    const pending = await pool.query(
        `SELECT DISTINCT t.period_key
           FROM casino_lottery_tickets t
           LEFT JOIN casino_lottery_draws d ON d.period_key = t.period_key
          WHERE d.period_key IS NULL AND t.period_key < $1
          ORDER BY t.period_key ASC
          LIMIT 14`,
        [dateKey()]
    );
    for (const row of pending.rows) {
        const key = row.period_key;
        const number = lotteryNumberFor(key);
        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            const claimed = await client.query(
                `INSERT INTO casino_lottery_draws (period_key, winning_number)
                 VALUES ($1, $2) ON CONFLICT (period_key) DO NOTHING RETURNING period_key`,
                [key, number]
            );
            if (claimed.rows.length === 0) {
                await client.query('COMMIT');
                continue;
            }
            const winners = await client.query(
                'SELECT user_id FROM casino_lottery_tickets WHERE period_key = $1 AND number = $2',
                [key, number]
            );
            const prize = winners.rows.length > 0 ? roundMoney(LOTTERY_POOL / winners.rows.length) : 0;
            for (const winner of winners.rows) {
                await creditBalance(
                    client, winner.user_id, prize,
                    `bonus:lottery:${key}`,
                    `Lucky number prize (${key})`
                );
            }
            await client.query(
                'UPDATE casino_lottery_draws SET winners = $1, prize_each = $2 WHERE period_key = $3',
                [winners.rows.length, prize, key]
            );
            await client.query('COMMIT');
        } catch (error) {
            try { await client.query('ROLLBACK'); } catch { /* already gone */ }
            console.error('Lottery settlement failed:', error.message);
        } finally {
            client.release();
        }
    }
}

async function claimLottery(userId, number) {
    await ensureTables();
    const pick = Number(number);
    if (!Number.isInteger(pick) || pick < 1 || pick > 100) {
        return { ok: false, status: 400, error: 'Pick a whole number between 1 and 100.' };
    }
    const today = dateKey();
    return withClaim(userId, async (client) => {
        const inserted = await client.query(
            `INSERT INTO casino_lottery_tickets (user_id, period_key, number)
             VALUES ($1, $2, $3) ON CONFLICT (user_id, period_key) DO NOTHING RETURNING id`,
            [userId, today, pick]
        );
        if (inserted.rows.length === 0) {
            return { ok: false, status: 409, error: 'You already have a ticket for today\'s draw.' };
        }
        return { ok: true, number: pick, periodKey: today, pool: LOTTERY_POOL };
    });
}

/* -------------------------------------------------------------------------- */
/* Missions                                                                   */
/* -------------------------------------------------------------------------- */

async function missionMetrics(client, userId) {
    const res = await client.query(
        `SELECT COUNT(*) AS bets,
                COALESCE(SUM(bet), 0) AS wagered,
                COUNT(*) FILTER (WHERE win) AS wins,
                COALESCE(MAX(multiplier), 0) AS best_multiplier,
                COUNT(DISTINCT game) AS games
           FROM casino_bets
          WHERE user_id = $1 AND created_at >= $2`,
        [userId, dayStart()]
    );
    const row = res.rows[0] || {};
    return {
        bets: Number(row.bets) || 0,
        wagered: Number(row.wagered) || 0,
        wins: Number(row.wins) || 0,
        bestMultiplier: Number(row.best_multiplier) || 0,
        games: Number(row.games) || 0
    };
}

async function getMissions(client, userId) {
    const metrics = await missionMetrics(client, userId);
    const today = dateKey();
    const claimed = await client.query(
        'SELECT mission_code FROM casino_missions_today WHERE user_id = $1 AND period_key = $2',
        [userId, today]
    );
    const claimedSet = new Set(claimed.rows.map((row) => row.mission_code));
    return MISSIONS.map((mission) => {
        const progress = Math.min(mission.target, Number(metrics[mission.metric]) || 0);
        return {
            ...mission,
            progress,
            percent: Math.round((progress / mission.target) * 100),
            complete: progress >= mission.target,
            claimed: claimedSet.has(mission.code)
        };
    });
}

async function claimMission(userId, code) {
    await ensureTables();
    const mission = MISSIONS.find((entry) => entry.code === code);
    if (!mission) return { ok: false, status: 404, error: 'Unknown mission.' };
    const today = dateKey();
    return withClaim(userId, async (client) => {
        const metrics = await missionMetrics(client, userId);
        if ((Number(metrics[mission.metric]) || 0) < mission.target) {
            return { ok: false, status: 400, error: 'That mission is not complete yet.' };
        }
        const inserted = await client.query(
            `INSERT INTO casino_missions_today (user_id, mission_code, period_key, claimed_at)
             VALUES ($1, $2, $3, NOW()) ON CONFLICT DO NOTHING RETURNING user_id`,
            [userId, code, today]
        );
        if (inserted.rows.length === 0) {
            return { ok: false, status: 409, error: 'That mission reward is already claimed today.' };
        }
        const newBalance = await creditBalance(
            client, userId, mission.reward,
            `bonus:mission:${code}:${today}`,
            `Mission reward: ${mission.title}`
        );
        return { ok: true, amount: mission.reward, newBalance };
    });
}

/* -------------------------------------------------------------------------- */
/* Cashback                                                                   */
/* -------------------------------------------------------------------------- */

async function cashbackState(client, userId) {
    const res = await client.query(
        `SELECT COALESCE(SUM(bet), 0) AS wagered,
                COALESCE(SUM(payout), 0) AS paid
           FROM casino_bets
          WHERE user_id = $1 AND created_at >= NOW() - INTERVAL '7 days'`,
        [userId]
    );
    const wagered = Number(res.rows[0]?.wagered) || 0;
    const paid = Number(res.rows[0]?.paid) || 0;
    const net = roundMoney(paid - wagered);
    const amount = net < 0 ? Math.min(CASHBACK_CAP, roundMoney(-net * CASHBACK_RATE)) : 0;
    const key = weekKey();
    const claimed = await client.query(
        'SELECT id FROM casino_bonus_claims WHERE user_id = $1 AND kind = $2 AND period_key = $3',
        [userId, 'cashback', key]
    );
    return {
        wagered: roundMoney(wagered),
        net,
        amount,
        claimable: amount >= CASHBACK_MIN && claimed.rows.length === 0,
        claimed: claimed.rows.length > 0,
        periodKey: key
    };
}

async function claimCashback(userId) {
    await ensureTables();
    return withClaim(userId, async (client) => {
        const state = await cashbackState(client, userId);
        if (state.claimed) return { ok: false, status: 409, error: 'Cashback is already claimed for this week.' };
        if (state.amount < CASHBACK_MIN) {
            return { ok: false, status: 400, error: 'No cashback to claim yet. Cashback is 5% of a losing week.' };
        }
        const inserted = await client.query(
            `INSERT INTO casino_bonus_claims (user_id, kind, period_key, amount)
             VALUES ($1, 'cashback', $2, $3) ON CONFLICT DO NOTHING RETURNING id`,
            [userId, state.periodKey, state.amount]
        );
        if (inserted.rows.length === 0) {
            return { ok: false, status: 409, error: 'Cashback is already claimed for this week.' };
        }
        const newBalance = await creditBalance(
            client, userId, state.amount,
            `bonus:cashback:${state.periodKey}`,
            'Weekly cashback claimed'
        );
        return { ok: true, amount: state.amount, newBalance };
    });
}

/* -------------------------------------------------------------------------- */
/* Read model                                                                 */
/* -------------------------------------------------------------------------- */

async function jackpotPool() {
    const res = await pool.query('SELECT COALESCE(SUM(bet), 0) AS wagered FROM casino_bets');
    const wagered = Number(res.rows[0]?.wagered) || 0;
    return roundMoney(Math.min(JACKPOT_MAX, JACKPOT_BASE + wagered * JACKPOT_RATE));
}

async function accountSnapshot(client, userId) {
    const userRes = await client.query(
        `SELECT u.id, u.username, u.balance, u.referral_earnings, u.level, u.total_wagered,
                (SELECT COUNT(*) FROM users r WHERE r.referred_by = u.id) AS referrals
           FROM users u WHERE u.id = $1`,
        [userId]
    );
    return userRes.rows[0] || null;
}

async function personalRace(client, userId) {
    const start = weekStart();
    const res = await client.query(
        `SELECT COALESCE(SUM(bet), 0) AS points
           FROM casino_bets WHERE user_id = $1 AND created_at >= $2`,
        [userId, start]
    );
    const points = Number(res.rows[0]?.points) || 0;
    const ahead = await client.query(
        `SELECT COUNT(*) AS total FROM (
            SELECT user_id, SUM(bet) AS w FROM casino_bets
             WHERE created_at >= $1 GROUP BY user_id
         ) t WHERE t.w > $2`,
        [start, points]
    );
    return {
        points: roundMoney(points),
        rank: points > 0 ? Number(ahead.rows[0]?.total || 0) + 1 : null
    };
}

async function getHub(userId) {
    await ensureTables();
    await settleLottery();
    const today = dateKey();
    const client = await pool.connect();
    try {
        const account = await accountSnapshot(client, userId);
        if (!account) return null;

        // Sequential on purpose. A `pg` client is one connection: issuing several queries at
        // once queues them internally, logs a deprecation warning, and makes the ordering of
        // the answers something the driver decides. `Promise.all` here bought nothing -- each
        // read is a single indexed lookup -- and cost a console full of warnings.
        const dailyRow = await client.query(
            'SELECT amount, meta FROM casino_bonus_claims WHERE user_id = $1 AND kind = $2 AND period_key = $3',
            [userId, 'daily', today]
        );
        const spinRow = await client.query(
            'SELECT amount FROM casino_bonus_claims WHERE user_id = $1 AND kind = $2 AND period_key = $3',
            [userId, 'spin', today]
        );
        const rainRow = await client.query(
            'SELECT amount FROM casino_rain_claims WHERE user_id = $1 AND round_key = $2',
            [userId, roundKey()]
        );
        const ticketRow = await client.query(
            'SELECT number FROM casino_lottery_tickets WHERE user_id = $1 AND period_key = $2',
            [userId, today]
        );
        const lastDraw = await client.query('SELECT * FROM casino_lottery_draws ORDER BY period_key DESC LIMIT 1');
        const missions = await getMissions(client, userId);
        const cashback = await cashbackState(client, userId);
        const race = await personalRace(client, userId);
        const jackpot = await jackpotPool();
        const round = await client.query(
            'SELECT COALESCE(pool_remaining, $2) AS remaining FROM casino_rain_rounds WHERE round_key = $1',
            [roundKey(), RAIN_POOL]
        );

        const previous = await previousClaim(client, userId, 'daily');
        let nextStreak = 1;
        if (previous && previous.period_key === yesterdayKey()) {
            nextStreak = Math.max(1, Number(previous.meta?.streak) || 1) + 1;
        }

        return {
            daily: {
                claimed: dailyRow.rows.length > 0,
                claimedAmount: dailyRow.rows[0] ? Number(dailyRow.rows[0].amount) : null,
                nextAmount: roundMoney(Math.min(DAILY_MAX, DAILY_BASE + DAILY_STEP * (nextStreak - 1))),
                streak: nextStreak
            },
            spin: {
                used: spinRow.rows.length > 0,
                won: spinRow.rows[0] ? Number(spinRow.rows[0].amount) : null,
                topPrize: SPIN_PRIZES[SPIN_PRIZES.length - 1].amount
            },
            rain: {
                roundKey: roundKey(),
                remaining: Number(round.rows[0]?.remaining ?? RAIN_POOL),
                pool: RAIN_POOL,
                share: RAIN_SHARE,
                claimed: rainRow.rows.length > 0,
                claimedAmount: rainRow.rows[0] ? Number(rainRow.rows[0].amount) : null,
                nextRoundInSeconds: Math.max(0, Math.ceil((RAIN_WINDOW_MS - (Date.now() % RAIN_WINDOW_MS)) / 1000))
            },
            lottery: {
                number: ticketRow.rows[0]?.number || null,
                pool: LOTTERY_POOL,
                today,
                lastDraw: lastDraw.rows[0]
                    ? {
                        periodKey: lastDraw.rows[0].period_key,
                        winningNumber: Number(lastDraw.rows[0].winning_number),
                        winners: Number(lastDraw.rows[0].winners),
                        prizeEach: Number(lastDraw.rows[0].prize_each)
                    }
                    : null
            },
            missions,
            cashback,
            jackpot: { pool: jackpot, rate: JACKPOT_RATE },
            race,
            level: {
                level: Number(account.level) || 1,
                totalWagered: Number(account.total_wagered) || 0
            },
            referrals: {
                earnings: Number(account.referral_earnings) || 0,
                count: Number(account.referrals) || 0
            },
            balance: Number(account.balance) || 0,
            serverTime: new Date().toISOString()
        };
    } finally {
        client.release();
    }
}

/* -------------------------------------------------------------------------- */
/* Stats, hot games, big wins, export                                         */
/* -------------------------------------------------------------------------- */

async function getStats(userId) {
    const summary = await pool.query(
        `SELECT COUNT(*) AS bets,
                COALESCE(SUM(bet), 0) AS wagered,
                COALESCE(SUM(payout), 0) AS paid,
                COUNT(*) FILTER (WHERE win) AS wins,
                COALESCE(MAX(payout), 0) AS biggest_win,
                COALESCE(MAX(multiplier), 0) AS best_multiplier
           FROM casino_bets WHERE user_id = $1`,
        [userId]
    );
    const favourite = await pool.query(
        `SELECT game, COUNT(*) AS plays FROM casino_bets
          WHERE user_id = $1 GROUP BY game ORDER BY plays DESC LIMIT 1`,
        [userId]
    );
    const recent = await pool.query(
        `SELECT game, bet, multiplier, payout, win, created_at
           FROM casino_bets WHERE user_id = $1 ORDER BY created_at DESC LIMIT 10`,
        [userId]
    );
    const row = summary.rows[0] || {};
    const wagered = Number(row.wagered) || 0;
    const paid = Number(row.paid) || 0;
    return {
        bets: Number(row.bets) || 0,
        wagered: roundMoney(wagered),
        paid: roundMoney(paid),
        net: roundMoney(paid - wagered),
        wins: Number(row.wins) || 0,
        losses: Math.max(0, (Number(row.bets) || 0) - (Number(row.wins) || 0)),
        biggestWin: roundMoney(row.biggest_win),
        bestMultiplier: Number(row.best_multiplier) || 0,
        rtp: wagered > 0 ? Math.round((paid / wagered) * 10000) / 100 : 0,
        favouriteGame: favourite.rows[0]?.game || null,
        recent: recent.rows.map((entry) => ({
            game: entry.game,
            bet: Number(entry.bet),
            multiplier: Number(entry.multiplier),
            payout: Number(entry.payout),
            win: entry.win,
            createdAt: entry.created_at
        }))
    };
}

async function getHotGames(limit = 8) {
    const capped = Math.min(20, Math.max(1, Number(limit) || 8));
    const res = await pool.query(
        `SELECT game, COUNT(*) AS bets, COALESCE(SUM(bet), 0) AS volume,
                COALESCE(SUM(payout), 0) AS paid
           FROM casino_bets
          WHERE created_at >= NOW() - INTERVAL '24 hours'
          GROUP BY game
          ORDER BY bets DESC
          LIMIT $1`,
        [capped]
    );
    return res.rows.map((row) => ({
        game: row.game,
        bets: Number(row.bets),
        volume: roundMoney(row.volume),
        paid: roundMoney(row.paid)
    }));
}

async function getBigWins(limit = 20) {
    const capped = Math.min(50, Math.max(1, Number(limit) || 20));
    const res = await pool.query(
        `SELECT cb.game, cb.bet, cb.multiplier, cb.payout, cb.created_at,
                COALESCE(NULLIF(u.display_name, ''), u.username, 'Player') AS player
           FROM casino_bets cb
           JOIN users u ON u.id = cb.user_id
          WHERE cb.win = TRUE AND cb.payout >= 50
          ORDER BY cb.created_at DESC
          LIMIT $1`,
        [capped]
    );
    return res.rows.map((row) => ({
        game: row.game,
        player: row.player,
        bet: Number(row.bet),
        multiplier: Number(row.multiplier),
        payout: Number(row.payout),
        createdAt: row.created_at
    }));
}

function csvCell(value) {
    const text = value === null || value === undefined ? '' : String(value);
    return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

async function exportBetsCsv(userId) {
    const res = await pool.query(
        `SELECT bet_number, game, bet, multiplier, payout, win, created_at
           FROM casino_bets WHERE user_id = $1 ORDER BY created_at DESC LIMIT 5000`,
        [userId]
    );
    const header = ['bet_number', 'game', 'bet_usd', 'multiplier', 'payout_usd', 'win', 'created_at'];
    const lines = [header.join(',')];
    for (const row of res.rows) {
        lines.push([
            row.bet_number ?? '',
            row.game,
            row.bet,
            row.multiplier,
            row.payout,
            row.win ? 'win' : 'loss',
            row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at
        ].map(csvCell).join(','));
    }
    return lines.join('\n');
}

module.exports = {
    ensureTables,
    getHub,
    claimDaily,
    claimSpin,
    claimRain,
    claimLottery,
    claimMission,
    claimCashback,
    settleLottery,
    getStats,
    getHotGames,
    getBigWins,
    exportBetsCsv,
    MISSIONS
};
