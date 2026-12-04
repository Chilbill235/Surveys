require('dotenv').config();
const crypto = require('crypto');
const pool = require('../src/config/db');
function f(seed, msg) {
    const h = crypto.createHmac('sha256', String(seed)).update(String(msg)).digest('hex');
    return parseInt(h.slice(0, 8), 16) / 0x100000000;
}
(async () => {
    const b = (await pool.query(`SELECT * FROM casino_bets WHERE bet_number = 50`)).rows[0];
    const target = 0.6984;
    const parts = [b.nonce, b.client_seed, '0', '1', '50', String(b.id), b.game];
    const seps = ['', ':', '-', '_', '|', ' '];
    const candidates = new Set();
    for (const a of parts) for (const s of seps) for (const c of parts) {
        if (a === c) continue;
        candidates.add(a + s + c);
        candidates.add(a + s + c + s + '0');
        candidates.add(a + s + '0' + s + c);
    }
    for (const p of parts) { candidates.add(p); candidates.add(p + ':0'); candidates.add(p + ':1'); }
    let found = 0;
    for (const msg of candidates) {
        const v = f(b.server_seed, msg);
        if (Math.abs(v - target) < 0.00006) { console.log('MATCH', JSON.stringify(msg), v); found++; }
    }
    console.log('found', found, 'of', candidates.size);
    console.log('normal', f(b.server_seed, b.nonce));
    console.log('nonce:0', f(b.server_seed, b.nonce + ':0'));
    console.log('client:nonce', f(b.server_seed, b.client_seed + ':' + b.nonce));
    await pool.end();
})().catch((e) => { console.error(e); process.exit(1); });
