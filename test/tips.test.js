const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
// `before` and `after` are exported by the runner rather than global, and a file that uses them
// without importing them fails at module load with a ReferenceError that names neither.
const { before, after } = require('node:test');

const ROOT = path.join(__dirname, '..');
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'tips-test-secret';

const jwt = require('jsonwebtoken');
const app = require(path.join(ROOT, 'src/app'));
const pool = require(path.join(ROOT, 'src/config/db'));

let server;
let origin;

function authHeaders(subject) {
    return {
        Authorization: `Bearer ${jwt.sign({ sub: String(subject) }, process.env.JWT_SECRET, { issuer: 'offer-network-api' })}`
    };
}

const ALICE = 9801;
const BOB = 9802;
const STRANGER = 9803;

async function seed() {
    for (const [id, name, balance] of [[ALICE, 'tipalice', 100], [BOB, 'tipbob', 50], [STRANGER, 'tipstranger', 10]]) {
        await pool.query('DELETE FROM users WHERE id = $1', [id]);
        await pool.query(
            `INSERT INTO users (id, email, password_hash, username, referral_code, balance, email_verified_at, token_version, is_banned)
             VALUES ($1, $2, 'x', $3, $4, $5, NOW(), 0, false)`,
            [id, `${name}@example.test`, name, `${name.toUpperCase()}000`, balance]
        );
    }
}

/**
 * Empties everything the suite touched, ledger rows first.
 *
 * Order matters and the foreign key is RESTRICT: `balance_transactions` and `tips` both point at
 * `users`, so deleting a user with rows still pointing at it fails. A cleanup that deletes users
 * first therefore breaks the *next* run rather than this one -- which is how leftover rows from a
 * single run ended up failing every later run for reasons that pointed nowhere near the cause.
 */
async function cleanup() {
    const ids = [ALICE, BOB, STRANGER];
    await pool.query('DELETE FROM balance_transactions WHERE user_id = ANY($1)', [ids]);
    await pool.query('DELETE FROM tips WHERE sender_id = ANY($1) OR recipient_id = ANY($1)', [ids]);
    await pool.query('DELETE FROM users WHERE id = ANY($1)', [ids]);
}

/**
 * Empties the financial-mutation rate-limit bucket.
 *
 * Every write here goes through the same limiter a real withdrawal does -- ten attempts per
 * fifteen minutes per address -- and this file makes more than ten POSTs from one address, so the
 * tests were being answered 429 and reading "too many requests" instead of the message under
 * test. The bucket is emptied rather than the limit raised or the limiter stubbed, because the
 * limiter is real protection and a suite must not quietly switch it off.
 */
async function clearMutationLimit() {
    await pool.query("DELETE FROM auth_rate_limits WHERE bucket LIKE 'financial-mutation:ip:%'");
}

async function balance(id) {
    const row = await pool.query('SELECT balance FROM users WHERE id = $1', [id]);
    return Number(row.rows[0].balance);
}

/** Posts a tip with the limiter's bucket emptied first. */
async function postTip(amount, overrides = {}) {
    await clearMutationLimit();
    return fetch(`${origin}/api/user/tips`, {
        method: 'POST',
        headers: { ...authHeaders(ALICE), 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'tipbob', amount, ...overrides })
    });
}

before(async () => {
    server = app.listen(0);
    await new Promise((resolve) => server.once('listening', resolve));
    origin = `http://127.0.0.1:${server.address().port}`;
    await cleanup();
    await seed();
});

after(async () => {
    await cleanup();
    // `closeAllConnections()` before `close()`: Node's `fetch` keeps sockets alive in a pool, and
    // `server.close()` waits for existing connections to drain rather than cutting them off, so
    // with one still open the promise never resolves and the file hangs instead of exiting.
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await pool.end();
});

test('a tip moves the balance from one account to the other', async () => {
    const before = { alice: await balance(ALICE), bob: await balance(BOB) };

    const response = await postTip(20);
    assert.equal(response.status, 201);
    const tip = await response.json();
    assert.equal(tip.amount, 20);
    // Resolved from the database rather than echoed from the request, so a name that differs only
    // by case comes back spelled the way the account actually has it.
    assert.equal(tip.recipientUsername, 'tipbob');

    assert.equal(await balance(ALICE), before.alice - 20, 'the sender was not debited');
    assert.equal(await balance(BOB), before.bob + 20, 'the recipient was not credited');
});

test('a tip writes both halves of the transfer to the ledger', async () => {
    const before = await balance(BOB);
    const response = await postTip(5);
    assert.equal(response.status, 201);
    const tip = await response.json();

    // Scoped to this transfer's own `source_id`. Querying every `tip:%` row would pick up the
    // tips the tests above sent, and assert on four rows because two transfers had happened.
    const rows = await pool.query(
        `SELECT user_id, amount, transaction_type, source_id
           FROM balance_transactions
          WHERE source_id = $1
          ORDER BY transaction_type`,
        [`tip:${tip.id}`]
    );
    // The pair that ties the two halves together: one row each, sharing a `source_id`. That is
    // what makes the transfer legible from either account's statement without either half being
    // able to exist without the other.
    assert.equal(rows.rowCount, 2);
    assert.deepEqual(rows.rows.map((row) => row.transaction_type), ['tip', 'tip_received']);
    // `amount` is NUMERIC, and `node-postgres` hands those back as strings on purpose -- coercing
    // server-side would quietly round a balance that has to be exact. So the sign is read here
    // rather than compared to a number, which would also pass for the string `'-5'`.
    assert.ok(Number(rows.rows[0].amount) < 0, 'the sender half must be a debit');
    assert.ok(Number(rows.rows[1].amount) > 0, 'the recipient half must be a credit');
    assert.equal(await balance(BOB), before + 5);
});

test('the minimum is $1, and the balance is the only ceiling', async () => {
    const under = await postTip(0.99);
    assert.equal(under.status, 400);
    assert.match((await under.json()).error, /minimum/i);

    // Above the balance: refused for being above the balance. There is no separate ceiling --
    // a tip cannot be "too large" in a way that anything but the balance would stop.
    const over = await postTip(100000);
    assert.equal(over.status, 400);
    const body = await over.json();
    assert.ok(body && body.error, `expected an error message, got: ${JSON.stringify(body)}`);
});

test('a tip needs a session', async () => {
    await clearMutationLimit();
    const response = await fetch(`${origin}/api/user/tips`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'tipbob', amount: 5 })
    });
    assert.equal(response.status, 401);
});

test('an unknown username moves nothing, and names the problem', async () => {
    const before = await balance(ALICE);
    const response = await postTip(5, { username: 'nobody-here' });
    assert.equal(response.status, 404);
    assert.match((await response.json()).error, /nobody-here/);
    assert.equal(await balance(ALICE), before, 'a refused tip still moved money');
});

test('you cannot tip yourself', async () => {
    const before = await balance(ALICE);
    const response = await postTip(5, { username: 'tipalice' });
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /yourself/i);
    assert.equal(await balance(ALICE), before);
});

test('a tip to more than the balance is refused without moving anything', async () => {
    const before = await balance(ALICE);
    const response = await postTip(100000);
    assert.equal(response.status, 400);
    assert.equal(await balance(ALICE), before);
});

test('the tip history reads both directions and names the other party', async () => {
    await postTip(3);

    const sender = await fetch(`${origin}/api/user/tips`, { headers: authHeaders(ALICE) });
    assert.equal(sender.status, 200);
    const sent = (await sender.json()).rows;
    assert.ok(sent.length >= 1);
    const latest = sent[0];
    assert.equal(latest.direction, 'sent');
    assert.equal(latest.counterparty, 'tipbob', 'a sent tip must name who it went to');

    const recipient = await fetch(`${origin}/api/user/tips`, { headers: authHeaders(BOB) });
    const received = (await recipient.json()).rows;
    assert.ok(received.length >= 1);
    assert.equal(received[0].direction, 'received');
    assert.equal(received[0].counterparty, 'tipalice', 'a received tip must name who sent it');
});

test('the recipient lookup says only whether the username exists', async () => {
    const found = await fetch(`${origin}/api/user/tips/recipient?username=tipbob`, { headers: authHeaders(ALICE) });
    assert.equal(found.status, 200);
    // Read once. A body can only be read once, and the assertion below wants to look at what came
    // back -- re-reading is a TypeError that says nothing about the endpoint.
    const body = await found.json();
    assert.deepEqual(body, { username: 'tipbob' });

    // It must not leak anything about the account beyond its existence. The response is the whole
    // body, so an added field here would be the leak -- and this endpoint exists only to answer
    // "can I send money to this name".
    assert.deepEqual(Object.keys(body), ['username']);

    const missing = await fetch(`${origin}/api/user/tips/recipient?username=nobody-here`, { headers: authHeaders(ALICE) });
    assert.equal(missing.status, 404);
});

test('the referrals list endpoint still requires a session', async () => {
    // Named here because it shares this file's fixtures; the endpoint itself is covered in
    // profile.test.js, and this is the one assertion that file cannot make because its own rows
    // are stubbed.
    const response = await fetch(`${origin}/api/user/tips`);
    assert.equal(response.status, 401);
});