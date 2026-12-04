const pool = require('../src/config/db');
(async () => {
    try {
        const res = await pool.query(
            `SELECT id, user_id, amount, transaction_type, source_id, description, is_demo, created_at
             FROM balance_transactions
             WHERE transaction_type = 'adjustment'
             ORDER BY id DESC
             LIMIT 20`
        );
        console.log(JSON.stringify(res.rows, null, 2));
        await pool.end();
        process.exit(0);
    } catch (err) {
        console.error('DB query failed:', err.message);
        process.exit(1);
    }
})();
