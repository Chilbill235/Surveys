const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { before, after } = require('node:test');

const ROOT = path.join(__dirname, '..');
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'auth-test-secret';

const jwt = require('jsonwebtoken');
const app = require(path.join(ROOT, 'src/app'));
const { Pool } = require('pg');
const { referralCodeFor } = require(path.join(ROOT, 'src/services/identity'));
const { hashCode } = require(path.join(ROOT, 'src/services/verificationEmail'));

/**
 * Its own pool, not the shared singleton from `src/config/db`.
 *
 * `profile.test.js` replaces `pool.query` on that singleton for the duration of each of its tests.
 * Node runs test files concurrently, so a file that used the shared pool was reaching into
 * another file's stub -- and this one did: registering answered "that username is taken" against
 * a fixture that did not exist, because the row had gone into a stub rather than the database.
 *
 * A second pool pointed at the same database has its own `query`, so no other file can intercept
 * these statements. It is the one thing that makes this file safe to run beside the others.
 */
const pool = new Pool({ connectionString: process.env.DATABASE_URL });

let server;
let origin;

const ALICE_USERNAME = 'flowalice';
const BOB_USERNAME = 'flowbob';
const PASSWORD = 'a-long-enough-password';

/**
 * Ids come from a sequence and cannot be chosen, so the accounts are looked up by username
 * rather than pinned. A fixed id would have this file silently testing whichever rows a previous
 * run left behind, and asserting about them.
 */
async function userIdByUsername(username) {
    const row = await pool.query('SELECT id FROM users WHERE LOWER(username) = LOWER($1)', [username]);
    assert.equal(row.rowCount, 1, `no account named ${username}`);
    return row.rows[0].id;
}

/**
 * Removes both accounts and anything pointing at them.
 *
 * Ledger rows first: `balance_transactions` and `tips` both reference `users`, so deleting a user
 * with rows still pointing at it fails -- and the failure lands on the *next* run, which then
 * registers a duplicate username and reports that instead of the real cause.
 */
async function removeAccounts() {
    const rows = await pool.query(
        'SELECT id FROM users WHERE LOWER(username) = ANY($1)',
        [[ALICE_USERNAME, BOB_USERNAME]]
    );
    const ids = rows.rows.map((row) => row.id);
    if (!ids.length) return;
    await pool.query('DELETE FROM balance_transactions WHERE user_id = ANY($1)', [ids]);
    await pool.query('DELETE FROM tips WHERE sender_id = ANY($1) OR recipient_id = ANY($1)', [ids]);
    await pool.query('DELETE FROM users WHERE id = ANY($1)', [ids]);
}

/**
 * Registers an account and confirms it, through the real endpoints.
 *
 * The confirmation code is a random value the server chose and stored as a hash, so it cannot be
 * read back out of the table -- which is the point of storing it that way. The row is therefore
 * re-pointed at a code this test knows before calling the verify endpoint. What is under test is
 * the endpoint's half: it accepts the right code for the right account and rejects anything else.
 * The randomness of the code itself is covered where it is generated.
 */
async function registerAndVerify({ email, username, password, referralCode }) {
    await clearLimiters();
    const registered = await fetch(`${origin}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, username, password, referralCode })
    });
    // The body is read once and kept. Reading it inside the assertion *message* consumes it even
    // when the assertion passes -- the template is always evaluated -- and the next `.json()` on
    // the same response then throws "Body has already been read", which is reported as a failure
    // of something that passed.
    const registeredBody = await registered.text();
    assert.equal(registered.status, 201, `register failed: ${registeredBody}`);

    const found = await pool.query('SELECT id FROM users WHERE LOWER(email) = LOWER($1)', [email]);
    assert.equal(found.rowCount, 1, `the account was not created: ${registeredBody}`);
    const id = found.rows[0].id;

    const code = '246810';
    await pool.query(
        'UPDATE email_verification_codes SET code_hash = $2, attempts = 0 WHERE user_id = $1',
        [id, hashCode(code, id)]
    );

    const verified = await fetch(`${origin}/api/auth/verify-email`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, code })
    });
    const verifiedBody = await verified.text();
    assert.equal(verified.status, 200, `verify failed: ${verifiedBody}`);

    return { id, token: JSON.parse(verifiedBody).token };
}

function signIn(identifier, password = PASSWORD) {
    // The bucket emptied first because this file makes several sign-in attempts from one address,
    // and the limiter would start answering 429 -- which a test about *wrong passwords* would read
    // as a pass. The limiter is real protection and is not stubbed; the bucket is just cleared.
    return clearAuthLimits().then(() => fetch(`${origin}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: identifier, password })
    }));
}

/**
 * Empties every limiter bucket this file can trip.
 *
 * Both registration and sign-in are rate limited per address, and this file makes several
 * attempts at each from one address -- so without this it spends most of its time being answered
 * 429, and a test asserting "a wrong password is refused" would pass on the limiter rather than on
 * the password check. That is the failure mode that makes a limiter test look green while testing
 * nothing.
 *
 * The buckets are emptied rather than the limits raised or the limiter stubbed: the limiter is
 * real protection, and a suite must not quietly switch it off.
 */
async function clearLimiters() {
    await pool.query('DELETE FROM auth_rate_limits');
}

/** Empties the sign-in limiter's bucket for this address. */
async function clearAuthLimits() {
    await clearLimiters();
}

before(async () => {
    server = app.listen(0);
    await new Promise((resolve) => server.once('listening', resolve));
    origin = `http://127.0.0.1:${server.address().port}`;
    await removeAccounts();
});

after(async () => {
    await removeAccounts();
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await pool.end();
});

test('an account can be signed into with its username rather than its email', async () => {
    await registerAndVerify({ email: 'flowalice@example.test', username: ALICE_USERNAME, password: PASSWORD });

    const response = await signIn(ALICE_USERNAME);
    // Read once. A body consumed inside the assertion message is consumed whether or not the
    // assertion holds, and the `.json()` after it then throws rather than reporting the real
    // answer.
    const text = await response.text();
    assert.equal(response.status, 200, `username sign-in failed: ${text}`);
    const body = JSON.parse(text);
    assert.ok(body.token, 'no session token was issued');
    assert.equal(body.user.email, 'flowalice@example.test');
});

test('a username is matched regardless of case', async () => {
    const response = await signIn(ALICE_USERNAME.toUpperCase());
    const text = await response.text();
    assert.equal(response.status, 200, `an upper-case username did not sign in: ${text}`);
    assert.ok(JSON.parse(text).token);
});

test('the email still signs in, so nothing that worked before stopped working', async () => {
    const response = await signIn('flowalice@example.test');
    const text = await response.text();
    assert.equal(response.status, 200, `email sign-in regressed: ${text}`);
    assert.ok(JSON.parse(text).token);
});

test('the right username with the wrong password is refused, not accepted', async () => {
    // The reason a username lookup cannot be a shortcut: a correct identifier must still not be
    // enough. Without the password check an attacker would only need to guess a name.
    const response = await signIn(ALICE_USERNAME, 'not-the-password');
    assert.equal(response.status, 401);
});

test('a wrong password is refused for the email too', async () => {
    const response = await signIn('flowalice@example.test', 'not-the-password');
    assert.equal(response.status, 401);
});

test('a registration carrying a referral code pays the referrer when the account is confirmed', async () => {
    // The whole point of the referral link, end to end: one account signs up with the code, and
    // the person who shared it is credited once the address behind it is proven.
    const aliceId = await userIdByUsername(ALICE_USERNAME);
    const before = await pool.query('SELECT referral_earnings FROM users WHERE id = $1', [aliceId]);

    await registerAndVerify({
        email: 'flowbob@example.test',
        username: BOB_USERNAME,
        password: 'another-long-password',
        referralCode: referralCodeFor(ALICE_USERNAME)
    });

    const after = await pool.query('SELECT referral_earnings FROM users WHERE id = $1', [aliceId]);
    assert.equal(
        Number(after.rows[0].referral_earnings),
        Number(before.rows[0].referral_earnings) + 1,
        'confirming the referred account did not credit the referrer'
    );
});

test('the referred account records who referred it', async () => {
    const aliceId = await userIdByUsername(ALICE_USERNAME);
    const row = await pool.query('SELECT referred_by FROM users WHERE LOWER(username) = LOWER($1)', [BOB_USERNAME]);
    assert.equal(Number(row.rows[0].referred_by), aliceId);
});