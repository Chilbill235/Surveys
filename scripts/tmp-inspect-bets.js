require('dotenv').config();
const crypto = require('crypto');
const pool = require('../src/config/db');
(async () => {
    const r = await pool.query(`SELECT id, bet_number, game, server_seed, server_seed_hash, nonce, created_at
        FROM casino_bets WHERE bet_number BETWEEN 25 AND 40 ORDER BY bet_number`);
    console.table(r.rows.map((x) => ({
        id: x.id,
        n: x.bet_number,
        game: x.game,
        seed: String(x.server_seed).slice(0, 12),
        stored: String(x.server_seed_hash).slice(0, 12),
        real: crypto.createHash('sha256').update(String(x.server_seed)).digest('hex').slice(0, 12),
        nonce: x.nonce
    })));
    const d = await pool.query(`SELECT count(*) c, count(distinct server_seed) seeds, count(distinct nonce) nonces FROM casino_bets WHERE server_seed IS NOT NULL`);
    console.log(d.rows[0]);
    await pool.end();
})().catch((e) => { console.error(e); process.exit(1); });
