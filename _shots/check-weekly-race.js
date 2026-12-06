require('dotenv').config();
const pool = require('../src/config/db');
const race = require('../src/services/weeklyRace');

const stamp = Date.now();
const users = [];

async function main() {
    await race.ensureTables();

    // A synthetic week far enough ahead that no real wager can be inside it, so the payout
    // test credits the fixtures and nobody else.
    const current = race.periodFor();
    const key = race.periodFor(new Date(current.start.getTime() + 8 * 7 * 86400000)).key;
    const period = race.periodByKey(key);
    console.log('test period', key, period.start.toISOString(), '->', period.end.toISOString());

    for (const [name, balance] of [['race_alice_' + stamp, 0], ['race_bob_' + stamp, 5]]) {
        const row = await pool.query(
            'INSERT INTO users (username, balance) VALUES ($1, $2) RETURNING id, username, balance',
            [name, balance]
        );
        users.push(row.rows[0]);
    }
    const [alice, bob] = users;

    const betAt = new Date(period.start.getTime() + 3600000);
    await pool.query(
        `INSERT INTO casino_bets (user_id, game, bet, payout, multiplier, win, detail, created_at)
         VALUES ($1, 'dice', 120.50, 0, 0, FALSE, '{}'::jsonb, $2),
                ($1, 'dice', 9.50, 0, 0, FALSE, '{}'::jsonb, $2),
                ($3, 'dice', 60, 0, 0, FALSE, '{}'::jsonb, $2)`,
        [alice.id, betAt, bob.id]
    );

    const board = await race.getLeaderboard({ userId: bob.id });
    console.log('now-week entries', board.entries.length, 'me', board.me && board.me.rank);
    console.log('prize table', board.period.prizes.map((p) => `${p.rank}:${p.amount}`).join(' '));

    const settlement = await race.settlePeriod(key);
    console.log('settlement', settlement);

    const again = await race.settlePeriod(key);
    console.log('second settle (must be null)', again);

    const balances = await pool.query(
        'SELECT id, username, balance FROM users WHERE id = ANY($1::bigint[]) ORDER BY id',
        [users.map((u) => u.id)]
    );
    console.log('balances after', balances.rows);

    const payouts = await pool.query(
        'SELECT period_key, user_id, rank, points, amount FROM weekly_race_payouts WHERE period_key = $1 ORDER BY rank',
        [key]
    );
    console.log('payouts', payouts.rows);

    const ledger = await pool.query(
        "SELECT user_id, amount, transaction_type, source_id FROM balance_transactions WHERE source_id LIKE $1 ORDER BY user_id",
        [`weekly_race:${key}%`]
    );
    console.log('ledger', ledger.rows);

    const notes = await pool.query(
        `SELECT user_id, category, tone, title, message, href, record_id
           FROM notifications WHERE user_id = ANY($1::bigint[]) ORDER BY user_id`,
        [users.map((u) => u.id)]
    );
    console.log('notifications', notes.rows);

    const lastBefore = await race.getLastSettled();
    console.log('lastSettled', lastBefore && { key: lastBefore.periodKey, winners: lastBefore.winners, pool: lastBefore.prizePool });

    const dupe = await pool.query(
        "SELECT COUNT(*)::int AS n FROM weekly_race_payouts WHERE period_key = $1 AND user_id = $2",
        [key, alice.id]
    );
    console.log('alice payout rows', dupe.rows[0].n);

    // Cleanup, scoped to the fixtures.
    await pool.query('DELETE FROM weekly_race_payouts WHERE period_key = $1', [key]);
    await pool.query('DELETE FROM weekly_race_settlements WHERE period_key = $1', [key]);
    await pool.query('DELETE FROM balance_transactions WHERE source_id LIKE $1', [`weekly_race:${key}%`]);
    await pool.query('DELETE FROM notifications WHERE user_id = ANY($1::bigint[])', [users.map((u) => u.id)]);
    await pool.query('DELETE FROM casino_bets WHERE user_id = ANY($1::bigint[])', [users.map((u) => u.id)]);
    await pool.query('DELETE FROM users WHERE id = ANY($1::bigint[])', [users.map((u) => u.id)]);
    const leftovers = await pool.query(
        'SELECT COUNT(*)::int AS users FROM users WHERE id = ANY($1::bigint[])',
        [users.map((u) => u.id)]
    );
    console.log('cleanup users left', leftovers.rows[0].users);
}

main()
    .then(() => pool.end())
    .catch(async (error) => {
        console.error('TEST FAILED', error);
        try {
            if (users.length) {
                await pool.query('DELETE FROM casino_bets WHERE user_id = ANY($1::bigint[])', [users.map((u) => u.id)]);
                await pool.query('DELETE FROM users WHERE id = ANY($1::bigint[])', [users.map((u) => u.id)]);
            }
        } catch { /* best effort */ }
        await pool.end();
        process.exit(1);
    });
