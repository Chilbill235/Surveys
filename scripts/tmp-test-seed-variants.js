require('dotenv').config();
const crypto = require('crypto');
const pool = require('../src/config/db');

const SUITS = ['\u2660', '\u2665', '\u2666', '\u2663'];
const RANKS = ['2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K', 'A'];
function fairFloat(seed, nonce) {
    const h = crypto.createHmac('sha256', String(seed)).update(String(nonce)).digest('hex');
    return parseInt(h.slice(0, 8), 16) / 0x100000000;
}
function stream(seed, nonce, n) { return Array.from({ length: n }, (_, i) => fairFloat(seed, `${nonce}:${i}`)); }
function draw(streamVals, count) {
    const cards = [];
    for (let s = 0; s < 4; s++) for (let r = 0; r < 13; r++) cards.push(RANKS[r] + SUITS[s]);
    let idx = 0; const out = [];
    for (let k = 0; k < count; k++) { const f = streamVals[idx % streamVals.length]; idx++; const j = Math.floor(f * cards.length); out.push(cards.splice(j, 1)[0]); }
    return out;
}
(async () => {
    const r = await pool.query(`SELECT * FROM casino_bets WHERE bet_number = 50`);
    const b = r.rows[0];
    console.log({ seed: b.server_seed, nonce: b.nonce, client: b.client_seed, detail: b.detail });
    console.log('normal', draw(stream(b.server_seed, b.nonce, 8), 2));
    console.log('swapped', draw(stream(b.nonce, b.server_seed, 8), 2));
    console.log('client as nonce', draw(stream(b.server_seed, b.client_seed, 8), 2));
    console.log('seed as nonce/client', draw(stream(b.client_seed, b.nonce, 8), 2));
    // numeric nonce guesses
    for (const n of [31, '31', '30', '1']) console.log('nonce', n, draw(stream(b.server_seed, n, 8), 2));
    await pool.end();
})().catch((e) => { console.error(e); process.exit(1); });
