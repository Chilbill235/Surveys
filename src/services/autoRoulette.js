const crypto = require('crypto');
const pool = require('../config/db');
const levels = require('./levels');
const limits = require('./casinoLimits');
const casinoWallet = require('./casinoWallet');
const { createServerSeed } = require('./serverSeed');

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
const MIN_BET = limits.MIN_BET;
const MAX_BET = limits.MAX_BET;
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
    // The shared table predates the per-currency wallet and is created lazily, so these cannot
    // live only in a migration that runs before the table exists.
    await pool.query(`ALTER TABLE auto_roulette_bets ADD COLUMN IF NOT EXISTS currency TEXT NOT NULL DEFAULT 'USD'`);
    await pool.query(`ALTER TABLE auto_roulette_bets ADD COLUMN IF NOT EXISTS coin_rate NUMERIC(24, 12) NOT NULL DEFAULT 1`);
    await pool.query(`ALTER TABLE auto_roulette_bets ADD COLUMN IF NOT EXISTS coin_payout NUMERIC(24, 8) NOT NULL DEFAULT 0`);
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
        const win = value === 'green'
            ? spin === 0
            : spin !== 0 && ((value === 'red') === RED.has(spin));
        const multiplier = value === 'green' ? 0.99 * 37 : (0.99 * 37) / 18;
        return { win, multiplier: win ? round2(multiplier) : 0 };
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
        return (Number(info?.rewardsShare) || 10) / 100;
    } catch {
        return 1;
    }
}

/** Creates a fresh round using the database clock and preserves round history. */
async function createRound(client) {
    const serverSeed = createServerSeed('auto_roulette');
    const hash = seedHash(serverSeed);
    const q = client
        ? (text, params) => client.query(text, params)
        : (text, params) => pool.query(text, params);
    const res = await q(
        `WITH round_clock AS (SELECT clock_timestamp() AS started_at)
         INSERT INTO auto_roulette_rounds (server_seed, server_seed_hash, bet_closes_at, round_ends_at, created_at)
         SELECT $1, $2, started_at + ($3 || ' milliseconds')::interval,
                        started_at + ($4 || ' milliseconds')::interval, started_at
           FROM round_clock
         RETURNING id, server_seed, server_seed_hash, bet_closes_at, round_ends_at, created_at, settled,
                   (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::BIGINT AS db_now_ms`,
        [serverSeed, hash, String(BET_WINDOW_MS), String(ROUND_MS)]
    );
    return res.rows[0];
}

/** Force create a fresh round with correct 15s window (call on startup or manually). */
async function resetRound() {
    await ensureTables();
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        await client.query('SELECT pg_advisory_xact_lock($1)', [617204031]);
        await client.query(
            `UPDATE auto_roulette_rounds
                SET bet_closes_at = clock_timestamp()
              WHERE id = (
                  SELECT id FROM auto_roulette_rounds
                   WHERE settled = FALSE ORDER BY id DESC LIMIT 1
              )`
        );
        await settleDueWithClient(client);
        const newRound = await createRound(client);
        await client.query('COMMIT');
        return newRound;
    } catch (err) {
        await client.query('ROLLBACK');
        throw err;
    } finally {
        client.release();
    }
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
    return settleDueWithClient(null);
}

async function settleDueWithClient(existingClient) {
    await ensureTables();
    const ownsClient = !existingClient;
    const client = existingClient || await pool.connect();
    try {
        if (ownsClient) await client.query('BEGIN');
        const due = await client.query(
            `SELECT id, server_seed, server_seed_hash, settled FROM auto_roulette_rounds
              WHERE settled = FALSE AND bet_closes_at <= clock_timestamp()
              ORDER BY id ASC
              FOR UPDATE`
        );
        for (const row of due.rows) {
            const spin = numberFor(row.server_seed, row.id);
            const bets = await client.query(
                `SELECT id, user_id, amount, pick, value, currency, coin_rate FROM auto_roulette_bets
                  WHERE round_id = $1 AND settled = FALSE FOR UPDATE`,
                [row.id]
            );
            // Cache each player's tier multiplier so a round with many players does not
            // re-read the level table once per bet.
            const tierCache = new Map();
            for (const bet of bets.rows) {
                const outcome = settlePick(bet.pick, bet.value, spin);
                // A 36x pocket on the maximum bet would credit far past the table's max win;
                // the cap is applied to the money and recorded on the row either way.
                const uncappedPayout = outcome.win ? round2(Number(bet.amount) * outcome.multiplier) : 0;
                const payout = limits.capWin(uncappedPayout);
                const capped = payout < uncappedPayout;
                if (!tierCache.has(bet.user_id)) tierCache.set(bet.user_id, await tierMultiplier(bet.user_id));
                const rakeback = round2(Number(bet.amount) * INSTANT_RAKEBACK_RATE * tierCache.get(bet.user_id));
                // Only the game payout is credited here. Rakeback is recorded on the bet and
                // paid once through the Instant Rakeback claim, which now reads wager volume
                // from casino_bets. Crediting it inline *and* reporting the same bet as
                // claimable volume paid the same rake twice.
                const betCurrency = casinoWallet.normalizeCurrency(bet.currency || 'USD') || 'USD';
                const coinRate = Number(bet.coin_rate) || 1;
                const coinPayout = casinoWallet.roundCoin(payout * coinRate);
                if (payout > 0) {
                    await casinoWallet.credit(client, bet.user_id, betCurrency, payout, coinRate);
                }
                await client.query(
                    `UPDATE auto_roulette_bets
                        SET payout = $1, multiplier = $2, win = $3, rakeback = $4, settled = TRUE, coin_payout = $5
                      WHERE id = $6`,
                    [payout, outcome.multiplier, outcome.win, rakeback, coinPayout, bet.id]
                );

                // Auto-roulette used to live only in its own table, so these bets were
                // missing from history, live bets, wagered totals, rakeback and XP. Write
                // the same settled row every other game writes.
                const detail = {
                    pick: bet.pick,
                    value: bet.value,
                    number: spin,
                    roundId: row.id,
                    rakeback,
                    ...(capped ? { capped: true, maxWin: limits.MAX_WIN, uncappedPayout } : {})
                };
                const inserted = await client.query(
                    `INSERT INTO casino_bets
                        (user_id, game, bet, payout, multiplier, win, detail, server_seed, server_seed_hash, client_seed, nonce, currency, coin_bet, coin_payout)
                     VALUES ($1,'auto_roulette',$2,$3,$4,$5,$6,$7,$8,'',$9,$10,$11,$12)
                     RETURNING bet_number`,
                    [bet.user_id, Number(bet.amount), payout, outcome.win ? outcome.multiplier : 0,
                        outcome.win, JSON.stringify(detail), row.server_seed, row.server_seed_hash || null,
                        `roulette:${row.id}:${bet.id}`, betCurrency,
                        casinoWallet.roundCoin(Number(bet.amount) * coinRate), coinPayout]
                );
                const betNumber = inserted.rows[0].bet_number;
                const wagerXp = Math.floor(Number(bet.amount));
                await levels.awardXp(
                    bet.user_id,
                    levels.XP_SOURCES.WAGER,
                    wagerXp,
                    `bet:${betNumber}`,
                    `Wagered $${Number(bet.amount).toFixed(2)} on Auto Roulette`,
                    client,
                    Number(bet.amount)
                );
            }
            await client.query(
                'UPDATE auto_roulette_rounds SET result_number = $1, settled = TRUE WHERE id = $2',
                [spin, row.id]
            );
        }
        if (ownsClient) await client.query('COMMIT');
    } catch (err) {
        if (ownsClient) await client.query('ROLLBACK');
        throw err;
    } finally {
        if (ownsClient) client.release();
    }
}

function phaseOf(row, now) {
    const closes = new Date(row.bet_closes_at).getTime();
    const ends = new Date(row.round_ends_at).getTime();
    if (row.settled) return now < ends ? 'spinning' : 'ended';
    if (now < closes) return 'betting';
    if (now < ends) return 'spinning';
    return 'ended';
}

/** Time until betting closes (0 if already closed). */
function closesInMs(row, now) {
    if (!row.bet_closes_at) return 0;
    const closes = new Date(row.bet_closes_at).getTime();
    if (isNaN(closes)) return 0;
    return Math.max(0, closes - now);
}

/** Time until round ends (0 if already ended). */
function endsInMs(row, now) {
    if (!row.round_ends_at) return 0;
    const ends = new Date(row.round_ends_at).getTime();
    if (isNaN(ends)) return 0;
    return Math.max(0, ends - now);
}

/** Rolls the table forward if the last round has fully ended. */
async function rollForward(client) {
    const q = client
        ? (text, params) => client.query(text, params)
        : (text, params) => pool.query(text, params);
    const selectLatest = () => q(
        `SELECT id, server_seed, server_seed_hash, bet_closes_at, round_ends_at, result_number, settled, created_at,
                (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::BIGINT AS db_now_ms
           FROM auto_roulette_rounds ORDER BY id DESC LIMIT 1 FOR UPDATE`
    );
    let res = await selectLatest();
    if (!res.rows.length) return createRound(client);
    let row = res.rows[0];
    let now = Number(row.db_now_ms);
    const betClosesAt = new Date(row.bet_closes_at).getTime();
    const roundEndsAt = new Date(row.round_ends_at).getTime();
    const createdAt = new Date(row.created_at).getTime();

    if (betClosesAt - createdAt > BET_WINDOW_MS + 1000 || roundEndsAt - createdAt > ROUND_MS + 1000) {
        console.warn(`[AutoRoulette] Repairing invalid timing on round ${row.id}`);
        await q(
            `UPDATE auto_roulette_rounds
                SET bet_closes_at = created_at + ($2 || ' milliseconds')::interval,
                    round_ends_at = created_at + ($3 || ' milliseconds')::interval
              WHERE id = $1`,
            [row.id, String(BET_WINDOW_MS), String(ROUND_MS)]
        );
        await settleDueWithClient(client);
        res = await selectLatest();
        row = res.rows[0];
        now = Number(row.db_now_ms);
    }

    if (new Date(row.round_ends_at).getTime() <= now) {
        await settleDueWithClient(client);
        return createRound(client);
    }

    return row;
}

async function recentResults(limit = 14) {
    // Only rounds whose spin window has ended. A round settles when its betting
    // window closes -- eight seconds before the wheel stops -- so listing every
    // settled round put the winning number on screen while the wheel was still
    // spinning. The number belongs to the history once the wheel has stopped.
    const res = await pool.query(
        `SELECT id, result_number, server_seed_hash, server_seed
           FROM auto_roulette_rounds
          WHERE settled = TRUE AND result_number IS NOT NULL
            AND round_ends_at <= clock_timestamp()
          ORDER BY id DESC LIMIT $1`,
        [limit]
    );
    // The hash and the revealed seed travel with each finished round so the
    // client's history sheet can mark it verified and let the player replay it.
    return res.rows.map((r) => ({
        id: r.id,
        number: r.result_number,
        hash: r.server_seed_hash || null,
        seed: r.server_seed || null
    }));
}

/**
 * The table state the client renders. Settles due rounds and rolls the table forward
 * so the number a player sees is always current.
 */
async function getState(userId, currency = 'USD') {
    await ensureTables();
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        await client.query('SELECT pg_advisory_xact_lock($1)', [617204031]);
        await settleDueWithClient(client);
        const row = await rollForward(client);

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

        // Aggregate bet stats per pick for the bet cards
        const betStatsRes = await client.query(
            `SELECT pick, value, COUNT(*)::INT AS players, SUM(amount)::NUMERIC(14,2) AS wagered
               FROM auto_roulette_bets WHERE round_id = $1 GROUP BY pick, value`,
            [row.id]
        );
        const betStats = {};
        betStatsRes.rows.forEach(r => {
            if (r.pick === 'color') {
                betStats[r.value] = { players: r.players, wagered: round2(Number(r.wagered)) };
            }
        });

        const walletCurrency = casinoWallet.normalizeCurrency(currency) || 'USD';
        const wallet = userId ? await casinoWallet.readState(client, userId, walletCurrency) : null;
        const balance = wallet ? round2(wallet.cashBalance) : null;

        const clockRes = await client.query(
            'SELECT (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::BIGINT AS db_now_ms'
        );
        const now = Number(clockRes.rows[0].db_now_ms);
        const phase = phaseOf(row, now);

        await client.query('COMMIT');

        // The wheel is animated on the client and needs its destination during the
        // spin, so the number is sent once betting has closed. It cannot change a
        // wager then, and the seed below lets the number be recomputed rather than
        // taken on trust.
        let resultNumber = row.result_number;
        if (phase === 'spinning' && !resultNumber && row.server_seed) {
            resultNumber = numberFor(row.server_seed, row.id);
        }
        // The seed is published only after the betting window has closed. Every bet
        // on the round is settled by then, so no one can bet knowing it; before
        // that only the hash (the commitment) is sent.
        const serverSeed = phase === 'betting' ? null : row.server_seed;

        return {
            roundId: row.id,
            phase,
            closesInMs: closesInMs(row, now),
            endsInMs: endsInMs(row, now),
            serverSeedHash: row.server_seed_hash,
            serverSeed,
            resultNumber,
            yourBets,
            players,
            totalBets: count.rows[0]?.n || 0,
            balance,
            playBalance: wallet ? round2(wallet.fiatBalance) : null,
            currency: wallet ? wallet.currency : walletCurrency,
            currencyBalance: wallet ? wallet.coinBalance : null,
            betStats,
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
async function placeBet(userId, { amount, pick, value, currency = 'USD' } = {}) {
    await ensureTables();
    await settleDue();
    const wager = round2(Number(amount));
    const walletCurrency = casinoWallet.normalizeCurrency(currency);
    if (!walletCurrency) return { error: 'That currency is not available for play.' };
    if (!Number.isFinite(wager) || wager < MIN_BET || wager > MAX_BET) {
        return { error: `Bet must be between $${MIN_BET} and $${MAX_BET}.` };
    }
    const p = String(pick || '').toLowerCase();
    const v = String(value ?? '').toLowerCase();
    if (p === 'number') {
        const n = Number(value);
        if (!Number.isInteger(n) || n < 0 || n > 36) return { error: 'Pick a number 0-36.' };
    } else if (p === 'color') {
        if (v !== 'red' && v !== 'black' && v !== 'green') {
            return { error: 'Choose red, black, or green.' };
        }
    } else if (p === 'parity') {
        if (v !== 'even' && v !== 'odd') return { error: 'Choose even or odd.' };
    } else {
        return { error: 'Unknown bet.' };
    }

    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const roundRes = await client.query(
            `SELECT id, bet_closes_at,
                    settled = FALSE AND bet_closes_at > clock_timestamp() AS betting_open
               FROM auto_roulette_rounds ORDER BY id DESC LIMIT 1 FOR UPDATE`
        );
        if (!roundRes.rows.length) {
            await client.query('ROLLBACK');
            return { error: 'No open round. Try again.' };
        }
        const round = roundRes.rows[0];
        if (!round.betting_open) {
            await client.query('ROLLBACK');
            return { error: 'Betting is closed for this round.', code: 'betting_closed' };
        }
        const debit = await casinoWallet.debit(client, userId, walletCurrency, wager);
        if (!debit.ok) {
            await client.query('ROLLBACK');
            return { error: debit.error };
        }
        await client.query(
            `INSERT INTO auto_roulette_bets (round_id, user_id, amount, pick, value, currency, coin_rate)
             VALUES ($1,$2,$3,$4,$5,$6,$7)`,
            [round.id, userId, wager, p, p === 'number' ? String(Number(value)) : v,
                walletCurrency, debit.rate]
        );
        await client.query('COMMIT');
        return {
            ok: true,
            roundId: round.id,
            balance: round2(debit.state.cashBalance),
            playBalance: round2(debit.state.fiatBalance),
            currency: debit.state.currency,
            currencyBalance: debit.state.coinBalance
        };
    } catch (err) {
        await client.query('ROLLBACK');
        throw err;
    } finally {
        client.release();
    }
}

module.exports = {
    getState, placeBet, ensureTables, settleDue, BET_WINDOW_MS, SPIN_WINDOW_MS, MIN_BET, MAX_BET, resetRound, settlePick, phaseOf
};