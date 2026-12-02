require('dotenv').config();
const pool = require('./src/config/db');

async function testUpdate() {
    try {
        const client = await pool.connect();
        
        // First, get a user ID to test with
        const userResult = await client.query('SELECT id FROM users LIMIT 1');
        if (userResult.rows.length === 0) {
            console.log('No users found');
            client.release();
            await pool.end();
            return;
        }
        
        const userId = userResult.rows[0].id;
        console.log('Testing with user ID:', userId);
        
        // Test the update query
        const result = await client.query(
            'UPDATE users SET withdrawal_code_required = $1 WHERE id = $2 RETURNING withdrawal_code_required',
            [false, userId]
        );
        console.log('Update result:', result.rows);
        
        // Reset to true
        const result2 = await client.query(
            'UPDATE users SET withdrawal_code_required = $1 WHERE id = $2 RETURNING withdrawal_code_required',
            [true, userId]
        );
        console.log('Reset result:', result2.rows);
        
        client.release();
        await pool.end();
    } catch (error) {
        console.error('Error:', error.message);
        console.error('Stack:', error.stack);
        await pool.end();
    }
}

testUpdate();