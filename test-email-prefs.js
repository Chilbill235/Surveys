require('dotenv').config();
const emailPreferences = require('./src/services/emailPreferences');

async function testEmailPreferences() {
    try {
        // First, get a user ID to test with
        const pool = require('./src/config/db');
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
        
        // Test loadWithdrawalCodePreference
        const current = await emailPreferences.loadWithdrawalCodePreference(userId);
        console.log('Current preference:', current);
        
        // Test setWithdrawalCodePreference to false
        const resultFalse = await emailPreferences.setWithdrawalCodePreference(userId, false);
        console.log('Set to false:', resultFalse);
        
        // Verify
        const verifyFalse = await emailPreferences.loadWithdrawalCodePreference(userId);
        console.log('Verified false:', verifyFalse);
        
        // Set back to true
        const resultTrue = await emailPreferences.setWithdrawalCodePreference(userId, true);
        console.log('Set to true:', resultTrue);
        
        // Verify
        const verifyTrue = await emailPreferences.loadWithdrawalCodePreference(userId);
        console.log('Verified true:', verifyTrue);
        
        client.release();
        await pool.end();
    } catch (error) {
        console.error('Error:', error.message);
        console.error('Stack:', error.stack);
        await pool.end();
    }
}

testEmailPreferences();