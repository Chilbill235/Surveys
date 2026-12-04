require('dotenv').config();
const fs = require('fs');
const { webcrypto } = require('crypto');
const pool = require('../src/config/db');

global.window = { crypto: webcrypto };
// The verifier only touches the DOM inside its UI builders, never while computing.
global.document = { createElement: () => ({ style: {}, classList: { add() {}, remove() {}, toggle() {} }, append() {}, addEventListener() {} }) };

const source = fs.readFileSync('public/fairness-core.js', 'utf8');
eval(source);
const F = global.window.HoodbitsFairness;

(async () => {
    const rows = (await pool.query(
        `SELECT bet_number, game, detail, server_seed, server_seed_hash, nonce
           FROM casino_bets
          WHERE server_seed IS NOT NULL
          ORDER BY bet_number ASC`
    )).rows;
    const byGame = {};
    let ok = 0;
    const failures = [];
    for (const row of rows) {
        const detail = typeof row.detail === 'string' ? JSON.parse(row.detail) : row.detail;
        const params = F.paramsFromDetail(row.game, detail);
        try {
            const result = await F.verify({
                game: row.game,
                serverSeed: row.server_seed,
                nonce: row.nonce,
                params,
                expected: detail,
                serverSeedHash: row.server_seed_hash
            });
            byGame[row.game] = (byGame[row.game] || 0) + 1;
            const hashOk = result.hashMatches !== false;
            if (result.comparison && result.comparison.ok && hashOk) ok += 1;
            else failures.push({
                bet: row.bet_number,
                game: row.game,
                hashOk,
                mismatches: result.comparison && result.comparison.mismatches,
                detail,
                computed: result.computed
            });
        } catch (error) {
            failures.push({ bet: row.bet_number, game: row.game, error: error.message, detail });
        }
    }
    console.log('checked', rows.length, 'bets; ok', ok, 'failures', failures.length);
    console.log('by game', byGame);
    if (failures.length) console.log(JSON.stringify(failures.slice(0, 8), null, 2));
    await pool.end();
    process.exit(failures.length ? 1 : 0);
})().catch((error) => { console.error(error); process.exit(1); });
