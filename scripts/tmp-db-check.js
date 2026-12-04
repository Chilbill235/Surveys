require('dotenv').config();
const p = require('../src/config/db');
(async () => {
    const a = await p.query('select count(*) c, min(bet_number) mn, max(bet_number) mx, count(distinct bet_number) d, count(server_seed_hash) h from casino_bets');
    console.log(a.rows[0]);
    const b = await p.query('select last_value,is_called from casino_bets_bet_number_seq');
    console.log(b.rows[0]);
    const c = await p.query("select to_regclass('casino_seed_commits') t");
    console.log(c.rows[0]);
    const d = await p.query('select count(*) c from casino_seed_commits');
    console.log(d.rows[0]);
    await p.end();
})().catch((e) => { console.error(e); process.exit(1); });
