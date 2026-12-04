require('dotenv').config();
const crypto = require('crypto');
const pool = require('../src/config/db');

/**
 * Backfills `casino_bets.server_seed_hash` for rounds recorded before migration 053.
 *
 * The hash is computed from the already-revealed server seed. It cannot prove a
 * pre-commitment for those old rounds (there was none), but it does let the verifier show
 * that the displayed hash and the revealed seed agree. New rounds store the hash at bet
 * time, before the seed is revealed.
 */
async function main() {
    const result = await pool.query(
        `SELECT id, server_seed FROM casino_bets
          WHERE server_seed_hash IS NULL AND server_seed IS NOT NULL`
    );
    let updated = 0;
    for (const row of result.rows) {
        const hash = crypto.createHash('sha256').update(String(row.server_seed)).digest('hex');
        await pool.query('UPDATE casino_bets SET server_seed_hash = $1 WHERE id = $2', [hash, row.id]);
        updated += 1;
    }
    console.log(`Backfilled ${updated} casino seed hash(es).`);
}

main()
    .then(() => pool.end())
    .catch((error) => {
        console.error(error);
        pool.end();
        process.exit(1);
    });
