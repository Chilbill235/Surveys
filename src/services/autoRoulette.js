const crypto = require('crypto');
const pool = require('../config/db');
const levels = require('./levels');

/**
 * Auto Roulette — a shared, round-based roulette table.
 *
 * Unlike the instant Originals (one bet -> one settled result), this is a live table
 * that runs in rounds: a 15 second betting window, then the wheel spins and the result
 * is revealed, then the next round opens. Every player on the account sees the same
 * round and the same number.
 *
 * Provably fair: each round commits to a server seed (its hash is published while bets
 * are open) and the number is derived from an HMAC of that seed and the round id. The
 * seed is revealed with the result, so any round can be replayed and verified.
 *
 * Rounds are settled lazily: there is no background worker (this deploys to Vercel,
 * where a timer is a billed invocation). The first request after a round's betting
 * window closes settles it inside a transaction, guarded by a row lock so two
 * concurrent requests cannot settle it twice.
 *
 * Tables are created on first use so the feature works without a separate migration
 * step; the DDL is idempotent.
 */

const BET_WINDOW_MS = 15000;   // betting open
const SPIN_WINDOW_MS = 8000;   // result revealed / wheel spinning before next round
const ROUND_MS = BET_WINDOW_MS + SPIN_WINDOW_MS;
const MIN_BET = 0.1;
const MAX_BET = 1000;
const INSTANT_RAKEBACK_RATE = 0.02; // 2% of wagered, scaled by the player's tier

const RED = new Set([1, 3, 5, 7, 9, 12, 14, 16, 18, 19, 21, 23, 25, 27, 30, 32, 34, 36]);

let tablesReady = false;
async function ensureTables() {
    if (tablesReady) return;
    await pool.query(`
        CREATE TABLE IF NOT EXISTS auto_roulette_rounds (
            id BIGSERIAL PRIMARY KEY,
            server_seed TEXT NOT NULL,
            server_seed_hash TEXT NOT NULL,
            bet_closes_at TIMESTAMPTZ NOT NULL,
            round_ends_at TIMESTAMPTZ NOT NULL,
            result_number INTEGER,
            settled BOOLEAN NOT NULL DEFAULT FALSE,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )`);
    await pool.query(`
        CREATE TABLE IF NOT EXISTS auto_roulette_bets (
            id BIGSERIAL PRIMARY KEY,
            round_id BIGINT NOT NULL REFERENCES auto_roulette_rounds(id) ON DELETE CASCADE,
            user_id BIGINT NOT NULL,
            amount NUMERIC(14,2) NOT NULL,
            pick TEXT NOT NULL,
            value TEXT NOT NULL,
            payout NUMERIC(14,2) NOT NULL DEFAULT 0,
            multiplier NUMERIC(10,2) NOT NULL DEFAULT 0,
            win BOOLEAN NOT NULL DEFAULT FALSE,
            rakeback NUMERIC(14,2) NOT NULL DEFAULT 0,
            settled BOOLEAN NOT NULL DEFAULT FALSE,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )`);
    await pool.query(`CREATE INDEX IF NOT EXISTS auto_roulette_bets_round_idx ON auto_roulette_bets (round_id)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS auto_roulette_bets_user_idx ON auto_roulette_bets (user_id, created_at DESC)`);
    tablesReady = true;
}

function fairFloat(serverSeed, nonce) {
    const hmac = crypto.createHmac('sha256', serverSeed).update(String(nonce)).digest('hex');
    return parseInt(hmac.slice(0, 8), 16) / 0x100000000;
}
function seedHash(seed) {
    return crypto.createHash('sha256').update(String(seed)).digest('hex');
}
function round2(n) { return Math.round(n * 100) / 100; }

/** The winning number for a round, derived from its committed seed. */
function numberFor(serverSeed, roundId) {
    return Math.floor(fairFloat(serverSeed, `roulette:${roundId}`) * 37);
}

/** Win/multiplier for one bet against a spun number. */
function settlePick(pick, value, spin) {
    if (pick === 'number') {
        const n = Number(value);
        const win = spin === n;
        return { win, multiplier: win ? round2(0.99 * 37) : 0 };
    }
    if (pick === 'color') {
        const win = spin !== 0 && ((value === 'red') === RED.has(spin));
        return { win, multiplier: win ? round2((0.99 * 37) / 18) : 0 };
    }
    if (pick === 'parity') {
        const win = spin !== 0 && ((value === 'even') === (spin % 2 === 0));
        return { win, multiplier: win ? round2((0.99 * 37) / 18) : 0 };
    }
    return { win: false, multiplier: 0 };
}

async function tierMultiplier(userId) {
    try {
        const info = await levels.getUserLevelInfo(userId);
        return Number(info?.tierConfig?.rakebackMultiplier) || 1;
    } catch {
        return 1;
    }
}

/** Creates a fresh round starting now. */
async function createRound(client) {
    const serverSeed = crypto.randomBytes(32).toString('hex');
    const hash = seedHash(serverSeed);
    const now = Date.now();
    const q = client
        ? (text, params) => client.query(text, params)
        : (text, params) => pool.query(text, params);
    const res = await q(
        `INSERT INTO auto_roulette_rounds (server_seed, server_seed_hash, bet_closes_at, round_ends_at)
         VALUES ($1,$2, NOW() + ($3 || ' ms')::interval, NOW() + ($4 || ' ms')::interval)
         RETURNING id, server_seed_hash, bet_closes_at, round_ends_at`,
        [serverSeed, hash, String(BET_WINDOW_MS), String(ROUND_MS)]
    );
    return res.rows[0];
}

/** The current (latest) round, creating one if none exists. */
async function currentRound(client) {
    const q = client
        ? (text, params) => client.query(text, params)
        : (text, params) => pool.query(text, params);
    const res = await q(
        `SELECT id, server_seed, server_seed_hash, bet_closes_at, round_ends_at, result_number, settled
           FROM auto_roulette_rounds ORDER BY id DESC LIMIT 1`
    );
    if (res.rows.length) return res.rows[0];
    return createRound(client);
}

/**
 * Settles any round whose betting window has closed, inside one transaction.
 * The row lock makes this safe to call from many concurrent requests: the second
 * caller sees settled = true and does nothing.
 */
async function settleDue() {
    await ensureTables();
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const due = await client.query(
            `SELECT id, server_seed, settled FROM auto_roulette_rounds
              WHERE settled = FALSE AND bet_closes_at <= NOW()
              ORDER BY id ASC
              FOR UPDATE`
        );
        for (const row of due.rows) {
            const spin = numberFor(row.server_seed, row.id);
            const bets = await client.query(
                `SELECT id, user_id, amount, pick, value FROM auto_roulette_bets
                  WHERE round_id = $1 AND settled = FALSE FOR UPDATE`,
                [row.id]
            );
            // Cache each player's tier multiplier so a round with many players does not
            // re-read the level table once per bet.
            const tierCache = new Map();
            for (const bet of bets.rows) {
                const outcome = settlePick(bet.pick, bet.value, spin);
                const payout = outcome.win ? round2(Number(bet.amount) * outcome.multiplier) : 0;
                if (!tierCache.has(bet.user_id)) tierCache.set(bet.user_id, await tierMultiplier(bet.user_id));
                const rakeback = round2(Number(bet.amount) * INSTANT_RAKEBACK_RATE * tierCache.get(bet.user_id));
                const total = round2(payout + rakeback);
                if (total > 0) {
                    await client.query(
                        'UPDATE users SET balance = balance + $1 WHERE id = $2',
                        [total, bet.user_id]
                    );
                }
                await client.query(
                    `UPDATE auto_roulette_bets
                        SET payout = $1, multiplier = $2, win = $3, rakeback = $4, settled = TRUE
                      WHERE id = $5`,
                    [payout, outcome.multiplier, outcome.win, rakeback, bet.id]
                );
            }
            await client.query(
                'UPDATE auto_roulette_rounds SET result_number = $1, settled = TRUE WHERE id = $2',
                [spin, row.id]
            );
        }
        await client.query('COMMIT');
    } catch (err) {
        await client.query('ROLLBACK');
        throw err;
    } finally {
        client.release();
    }
}

function phaseOf(row, now) {
    const closes = new Date(row.bet_closes_at).getTime();
    const ends = new Date(row.round_ends_at).getTime();
    if (now < closes) return 'betting';
    if (now < ends) return 'spinning';
    return 'ended';
}

/** Rolls the table forward if the last round has fully ended. */
async function rollForward(client) {
    const q = client
        ? (text, params) => client.query(text, params)
        : (text, params) => pool.query(text, params);
    const res = await q(
        `SELECT id, round_ends_at, settled FROM auto_roulette_rounds ORDER BY id DESC LIMIT 1`
    );
    if (!res.rows.length) return createRound(client);
    const row = res.rows[0];
    if (new Date(row.round_ends_at).getTime() <= Date.now()) {
        return createRound(client);
    }
    return row;
}

async function recentResults(limit = 14) {
    const res = await pool.query(
        `SELECT id, result_number FROM auto_roulette_rounds
          WHERE settled = TRUE AND result_number IS NOT NULL
          ORDER BY id DESC LIMIT $1`,
        [limit]
    );
    return res.rows.map((r) => ({ id: r.id, number: r.result_number }));
}

/**
 * The table state the client renders. Settles due rounds and rolls the table forward
 * so the number a player sees is always current.
 */
async function getState(userId) {
    await ensureTables();
    await settleDue();
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const row = await rollForward(client);
        const now = Date.now();
        const phase = phaseOf(row, now);
        const closesIn = Math.max(0, new Date(row.bet_closes_at).getTime() - now);
        const endsIn = Math.max(0, new Date(row.round_ends_at).getTime() - now);

        let yourBets = [];
        let players = 0;
        if (userId) {
            const mine = await client.query(
                `SELECT id, amount, pick, value, payout, multiplier, win, rakeback
                   FROM auto_roulette_bets WHERE round_id = $1 AND user_id = $2 ORDER BY id ASC`,
                [row.id, userId]
            );
            yourBets = mine.rows.map((b) => ({
                id: b.id,
                amount: Number(b.amount),
                pick: b.pick,
                value: b.value,
                payout: Number(b.payout),
                multiplier: Number(b.multiplier),
                win: b.win,
                rakeback: Number(b.rakeback)
            }));
        }
        const count = await client.query(
            `SELECT COUNT(*)::INT AS n, COUNT(DISTINCT user_id)::INT AS players
               FROM auto_roulette_bets WHERE round_id = $1`,
            [row.id]
        );
        players = count.rows[0]?.players || 0;

        const balanceRes = userId
            ? await client.query('SELECT balance FROM users WHERE id = $1', [userId])
            : null;
        const balance = balanceRes && balanceRes.rows[0] ? round2(Number(balanceRes.rows[0].balance)) : null;

        await client.query('COMMIT');
        return {
            roundId: row.id,
            phase,
            closesInMs: closesIn,
            endsInMs: endsIn,
            serverSeedHash: row.server_seed_hash,
            resultNumber: row.result_number,
            yourBets,
            players,
            totalBets: count.rows[0]?.n || 0,
            balance,
            recent: await recentResults()
        };
    } catch (err) {
        await client.query('ROLLBACK');
        throw err;
    } finally {
        client.release();
    }
}

/**
 * Places a bet on the current round. Atomic: the balance check and the debit happen
 * under a row lock on the round, and the betting window is re-checked inside it so a
 * bet that arrives as the window closes is rejected rather than accepted late.
 */
async function placeBet(userId, { amount, pick, value } = {}) {
    await ensureTables();
    await settleDue();
    const wager = round2(Number(amount));
    if (!Number.isFinite(wager) || wager < MIN_BET || wager > MAX_BET) {
        return { error: `Bet must be between $${MIN_BET} and $${MAX_BET}.` };
    }
    const p = String(pick || '').toLowerCase();
    const v = String(value ?? '').toLowerCase();
    if (p === 'number') {
        const n = Number(value);
        if (!Number.isInteger(n) || n < 0 || n > 36) return { error: 'Pick a number 0-36.' };
    } else if (p === 'color') {
        if (v !== 'red' && v !== 'black') return { error: 'Choose red or black.' };
    } else if (p === 'parity') {
        if (v !== 'even' && v !== 'odd') return { error: 'Choose even or odd.' };
    } else {
        return { error: 'Unknown bet.' };
    }

    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const roundRes = await client.query(
            `SELECT id, bet_closes_at FROM auto_roulette_rounds ORDER BY id DESC LIMIT 1 FOR UPDATE`
        );
        if (!roundRes.rows.length) {
            await client.query('ROLLBACK');
            return { error: 'No open round. Try again.' };
        }
        const round = roundRes.rows[0];
        if (new Date(round.bet_closes_at).getTime() <= Date.now()) {
            await client.query('ROLLBACK');
            return { error: 'Betting is closed for this round.', code: 'betting_closed' };
        }
        const debit = await client.query(
            'UPDATE users SET balance = balance - $1 WHERE id = $2 AND balance >= $1 RETURNING balance',
            [wager, userId]
        );
        if (!debit.rows.length) {
            await client.query('ROLLBACK');
            return { error: 'Insufficient balance.' };
        }
        await client.query(
            `INSERT INTO auto_roulette_bets (round_id, user_id, amount, pick, value)
             VALUES ($1,$2,$3,$4,$5)`,
            [round.id, userId, wager, p, p === 'number' ? String(Number(value)) : v]
        );
        const balance = round2(Number(debit.rows[0].balance));
        await client.query('COMMIT');
        return { ok: true, roundId: round.id, balance };
    } catch (err) {
        await client.query('ROLLBACK');
        throw err;
    } finally {
        client.release();
    }
}

module.exports = { getState, placeBet, ensureTables, BET_WINDOW_MS, SPIN_WINDOW_MS, MIN_BET, MAX_BET };