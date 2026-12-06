require('dotenv').config();
const pool = require('../src/config/db');
const casino = require('../src/services/casino');
const blackjack = require('../src/services/blackjack');
const autoRoulette = require('../src/services/autoRoulette');
const limits = require('../src/services/casinoLimits');

let userId = null;
const failures = [];
function expect(ok, label, extra) {
    console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${extra === undefined ? '' : ' -> ' + JSON.stringify(extra)}`);
    if (!ok) failures.push(label);
}

(async () => {
    console.log('limits', limits.describeLimits());
    expect(casino.GAMES.dice.max === 5000, 'every originals game allows a $5,000 bet', casino.GAMES.dice.max);
    expect(casino.GAMES.roulette.min === 0.1, 'the minimum bet is unchanged', casino.GAMES.roulette.min);
    expect(blackjack.MAX_BET === 5000, 'blackjack allows a $5,000 bet', blackjack.MAX_BET);
    expect(autoRoulette.MAX_BET === 5000, 'auto roulette allows a $5,000 bet', autoRoulette.MAX_BET);
    expect(limits.capWin(183150) === 10000 && limits.capWin(9999.99) === 9999.99, 'the win cap is $10,000 and only bites above it');

    // A budget big enough to keep trying until the 100x limbo target lands once. It is a 1%
    // shot, so the loop is bounded rather than guaranteed -- and the assertions below only
    // run when it does win.
    const created = await pool.query(
        "INSERT INTO users (username, balance) VALUES ($1, 5000000) RETURNING id",
        ['limits_test_' + Date.now()]
    );
    userId = created.rows[0].id;

    const over = await casino.playGame(userId, { game: 'limbo', bet: 5001, params: { target: 2 } });
    expect(Boolean(over.error) && /5000/.test(over.error), 'a bet over $5,000 is refused by the server', over.error);
    expect(over.limits && over.limits.maxWin === 10000, 'the refusal carries the table limits', over.limits);

    let capped = null;
    for (let attempt = 0; attempt < 400 && !capped; attempt += 1) {
        const result = await casino.playGame(userId, { game: 'limbo', bet: 5000, params: { target: 100 } });
        if (result.win) capped = result;
    }
    if (!capped) {
        expect(false, 'the 100x limbo hit within 400 attempts (needed to check the cap)');
    } else {
        expect(capped.payout === 10000, 'a win above the cap pays exactly $10,000', capped.payout);
        expect(capped.capped === true, 'the settled round says it was capped', capped.capped);
        expect(capped.multiplier === 2, 'the recorded multiplier is what the money paid (2x)', capped.multiplier);
        expect(Number(capped.result.payout) > 2, 'the response keeps the game multiplier for the animation', capped.result.payout);
    }

    const small = await casino.playGame(userId, { game: 'dice', bet: 10, params: { target: 50 } });
    expect(small.bet === 10 && small.capped === false, 'an ordinary bet is not marked as capped', { bet: small.bet, capped: small.capped });

    const rows = await pool.query(
        'SELECT game, bet, payout, multiplier, detail FROM casino_bets WHERE user_id = $1 ORDER BY id',
        [userId]
    );
    const overCap = rows.rows.filter((row) => Number(row.payout) > 10000);
    expect(overCap.length === 0, 'no settled row paid more than $10,000', overCap.length);
    const proofRow = rows.rows.find((row) => Number(row.payout) === 10000);
    expect(Boolean(proofRow) && proofRow.detail.capped === true && Number(proofRow.detail.uncappedPayout) > 10000,
        'the stored proof keeps the cap and the uncapped payout', proofRow && proofRow.detail);

    await pool.query('DELETE FROM casino_bets WHERE user_id = $1', [userId]);
    await pool.query('DELETE FROM xp_transactions WHERE user_id = $1', [userId]);
    await pool.query('DELETE FROM users WHERE id = $1', [userId]);
    console.log('cleanup done');
    await pool.end();
    if (failures.length) process.exit(1);
})().catch(async (error) => {
    console.error('LIMITS TEST FAILED', error);
    try {
        if (userId) {
            await pool.query('DELETE FROM casino_bets WHERE user_id = $1', [userId]);
            await pool.query('DELETE FROM xp_transactions WHERE user_id = $1', [userId]);
            await pool.query('DELETE FROM users WHERE id = $1', [userId]);
        }
    } catch { /* best effort */ }
    await pool.end();
    process.exit(1);
});
