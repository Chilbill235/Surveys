require('dotenv').config();
const pool = require('./src/config/db');
const emailPreferences = require('./src/services/emailPreferences');

async function testServerRoute() {
    try {
        const client = await pool.connect();
        const userResult = await client.query('SELECT id FROM users LIMIT 1');
        if (userResult.rows.length === 0) {
            console.log('No users found');
            client.release();
            await pool.end();
            return;
        }
        
        const userId = userResult.rows[0].id;
        console.log('Testing with user ID:', userId);
        
        // Simulate the server route handler
        const requested = false; // This is what the client sends
        
        if (typeof requested !== 'boolean') {
            console.log('400 error: withdrawalCodeRequired must be true or false.');
            client.release();
            await pool.end();
            return;
        }
        
        try {
            const stored = await emailPreferences.setWithdrawalCodePreference(userId, requested);
            if (stored === null) {
                console.log('404 error: User not found.');
                client.release();
                await pool.end();
                return;
            }
            console.log('Success:', { withdrawalCodeRequired: stored });
        } catch (error) {
            console.error('Server error:', error.message);
            console.error('Stack:', error.stack);
        }
        
        client.release();
        await pool.end();
    } catch (error) {
        console.error('Error:', error.message);
        console.error('Stack:', error.stack);
        await pool.end();
    }
}

testServerRoute();