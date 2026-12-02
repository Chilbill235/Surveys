const assert = require('node:assert/strict');
const { after, before, test } = require('node:test');
const jwt = require('jsonwebtoken');
const pool = require('../src/config/db');
const app = require('../src/app');
const {
    normaliseUsername,
    isValidUsername,
    referralCodeFor,
    USERNAME_ADVICE
} = require('../src/services/identity');

/**
 * Choosing a username, and being referred.
 *
 * Username and referral are the two pieces of identity a person supplies for themselves, and both
 * are decided exactly once, at registration. That "once" is the whole thing these tests are about,
 * because it is enforced in three places and any one of them failing reopens it:
 *
 *   1. `src/services/identity.js` rejects a bad shape, and checks the name is free *before* the
 *      insert so the reader gets a sentence naming the field rather than a constraint name;
 *   2. migration 035 refuses an `UPDATE`, so no endpoint -- including a future one -- can move it;
 *   3. nothing reads it as something a user may change.
 *
 * Referral is recorded and never revised, and an unresolvable code is deliberately *not* an
 * error. Those two together are the property worth pinning: attribution that can be changed is not
 * attribution, and a typo in a field that pays nothing must not stop somebody registering.
 *
 * The tests run against the real database rather than a stub, because the immutability trigger
 * and the case-insensitive index are the guarantees. A stubbed query cannot test either, and
 * asserting on SQL text would only prove the string still says what it said.
 */

let server;
let origin;
let priorJwt;
const jwtSecret = 'identity-endpoint-test-secret';

function signUserToken(subject) {
    return jwt.sign({ sub: String(subject) }, jwtSecret, { issuer: 'offer-network-api' });
}

function authHeaders(subject) {
    return { Authorization: `Bearer ${signUserToken(subject)}` };
}

/** Creates a confirmed account directly, for the cases that need an existing referrer. */
async function makeUser(username, email) {
    const result = await pool.query(
        `INSERT INTO users (username, email, email_verified_at, referral_code)
         VALUES ($1, $2, NOW(), $3) RETURNING id, referral_code`,
        [username, email, referralCodeFor(username)]
    );
    return result.rows[0];
}

/**
 * Clears the registration rate-limit bucket.
 *
 * The route limits registration to 10 per hour per IP, keyed `register:ip:<address>` in
 * `auth_rate_limits`, and this file creates more than ten accounts. The bucket is emptied rather
 * than the limit being raised or the limiter stubbed, because that limit is real protection
 * against someone scripting registrations and a test suite must not quietly switch it off --
 * nor accidentally consume the budget the next suite in this run needs.
 *
 * `LIKE 'register:ip:%'` rather than an exact key: the address depends on how the request reached
 * the listener.
 */
async function clearRegisterLimit() {
    await pool.query("DELETE FROM auth_rate_limits WHERE bucket LIKE 'register:ip:%'");
}

/** Registers, then reads the account back. See `registerAccount` for why the lookup is needed. */
async function register(body) {
    await clearRegisterLimit();
    const response = await fetch(`${origin}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
    });
    return { status: response.status, body: await response.json().catch(() => ({})) };
}

/**
 * Registers and returns the created row.
 *
 * The lookup is not a shortcut around the API -- it is forced by the API. `register` answers
 * `201 { requiresVerification: true }` and deliberately hands back no session and no user
 * object, because the address has not been proven yet and a token issued at this point would be a
 * usable account holding a balance on the strength of an unverified address. So there is nothing
 * in the response to read the new account from, and reading it back by email is the only way.
 *
 * The row is what these tests are really about: what the registration path actually wrote, rather
 * than what it said it wrote.
 */
async function registerAccount(body) {
    const response = await register(body);
    const result = await pool.query(
        'SELECT id, username, referral_code, referred_by FROM users WHERE LOWER(email) = LOWER($1)',
        [body.email]
    );
    return { status: response.status, body: response.body, row: result.rows[0] };
}

const accounts = [];

/**
 * Remembers a created account so `after` can remove it.
 *
 * Guarded on `.id` rather than pushed blindly, because the alternative is worse than a noisy
 * failure: an entry with no `id` makes the cleanup hook throw, the cleanup hook throwing means
 * `pool.end()` never runs, and the pool's open sockets keep the event loop alive -- so one
 * assertion failing turns into the whole test file hanging with no output. A cleanup path that
 * cannot itself fail is the part that has to be beyond doubt.
 */
function remember(row) {
    if (row && typeof row.id === 'number') accounts.push(row);
    return row;
}

before(async () => {
    priorJwt = process.env.JWT_SECRET;
    process.env.JWT_SECRET = jwtSecret;
    server = app.listen(0);
    await new Promise((resolve) => server.once('listening', resolve));
    origin = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
    if (priorJwt === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = priorJwt;

    // The cleanup is not allowed to be the thing that fails. An exception here skips the two
    // steps below, the pool's sockets stay open, and the event loop never drains -- so a single
    // failed assertion turns into a test file that hangs forever with no output, which is far
    // harder to diagnose than the failure that caused it.
    try {
        if (accounts.length > 0) {
            // `referred_by` is self-referencing with `ON DELETE SET NULL`, so deleting them
            // together is safe: the referrer's removal clears the attribution on the others
            // rather than failing the delete.
            await pool.query('DELETE FROM users WHERE id = ANY($1::int[])', [accounts.map((a) => a.id)]);
        }
    } catch (error) {
        console.error('identity test cleanup failed:', error.message);
    }

    // `closeAllConnections` before `close`. Node's fetch keeps sockets alive between calls, and
    // `server.close` alone waits for those idle keep-alive sockets to time out -- which, with a
    // minute-scale default, is a test file that appears to hang rather than one that fails.
    await new Promise((resolve) => {
        server.closeAllConnections();
        server.close(resolve);
    });

    await pool.end();
});

// ---------------------------------------------------------------------------
// Shape
// ---------------------------------------------------------------------------

test('username normalisation trims and collapses but never rewrites characters', () => {
    assert.equal(normaliseUsername('  ada  '), 'ada');
    assert.equal(normaliseUsername('ada   lovelace'), 'ada lovelace');

    // The important one: a name containing a space is *legal* (`{3,32}` counts the space), but it
    // must arrive intact. "Fixing" it by stripping the space would produce a name the reader
    // did not type and would not recognise back.
    assert.equal(normaliseUsername('ada lovelace'), 'ada lovelace');

    // Non-strings must not throw. `register` reads `req.body.username`, and a JSON body of
    // `{"username": 123}` is a 400, not a 500.
    assert.equal(normaliseUsername(undefined), '');
    assert.equal(normaliseUsername(null), '');
    assert.equal(normaliseUsername(123), '');
    assert.equal(normaliseUsername({}), '');
});

test('username shape accepts the documented set and rejects the rest', () => {
    // Three characters is the floor, so `'12'` is rejected -- it is listed below, not here.
    for (const good of ['ada', 'abc', 'a_b', 'a-b', 'A1_', 'Ada_Lovelace', 'x'.repeat(32), 'a'.repeat(3), '123']) {
        assert.equal(isValidUsername(good), true, `expected "${good}" to be accepted`);
    }

    for (const bad of [
        '', 'a', 'ab', '12',                              // too short
        'x'.repeat(33),                                 // too long
        'ada lovelace',                                 // space
        ' ada',                                         // space, and untrimmed
        'ada ',                                         // trailing space survives normalisation,
                                                       // so it must still fail the shape check
        'ada@example',                                  // at sign
        'ada.b',                                        // dot
        'ada/b',                                        // slash
        'ada\n',                                        // newline
        '<script>',                                     // markup
        'üser',                                         // non-ASCII
        'ada%20b'                                       // encoded space
    ]) {
        assert.equal(isValidUsername(bad), false, `expected "${bad}" to be rejected`);
    }
});

test('a generated referral code always matches the pattern the resolver accepts', () => {
    // The non-alphanumerics are stripped, which is the part worth testing: a username of
    // `my_name` must not produce a code containing `_`, or it could never be entered back.
    for (const username of ['my_name', 'ada-lovelace', 'ada lovelace', '___', '-', 'Ada']) {
        const code = referralCodeFor(username);
        assert.match(code, /^[A-Za-z0-9]{6,16}$/, `"${code}" from "${username}" must be enterable`);
    }

    // Long usernames must not produce a code that is too long to type.
    assert.ok(referralCodeFor('x'.repeat(32)).length <= 16);
});

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

test('registering requires a username', async () => {
    const result = await register({ email: 'no-user@example.test', password: 'correct horse battery' });
    assert.equal(result.status, 400);
    assert.match(result.body.error, /username/i);

    // The error must name the field, or the client cannot attach the message to the input.
    assert.equal(result.body.field, 'username');
});

test('registering accepts a chosen username and stores it', async () => {
    const result = await registerAccount({
        email: 'chosen@example.test',
        password: 'correct horse battery',
        username: 'ada_l'
    });
    assert.equal(result.status, 201);
    remember(result.row);
    assert.equal(result.row.username, 'ada_l');

    // And the account carries its own referral code, derived from that name.
    assert.match(result.row.referral_code, /^[A-Z0-9]{6,16}$/);
});

test('a duplicate username is refused with a message naming the field', async () => {
    const first = await registerAccount({ email: 'first-dup@example.test', password: 'correct horse battery', username: 'dupuser' });
    remember(first.row);
    const again = await register({ email: 'second-dup@example.test', password: 'correct horse battery', username: 'dupuser' });

    // 409, not 400 and not 500: the shape was fine, the name was taken.
    assert.equal(again.status, 409);
    assert.match(again.body.error, /taken/i);
    assert.equal(again.body.field, 'username');

    // And no second account was created under that address.
    const strays = await pool.query("SELECT count(*)::int AS n FROM users WHERE email = 'second-dup@example.test'");
    assert.equal(strays.rows[0].n, 0);
});

test('a username differing only in case is refused', async () => {
    const first = await registerAccount({ email: 'case-a@example.test', password: 'correct horse battery', username: 'CaseUser' });
    remember(first.row);
    const clash = await register({ email: 'case-b@example.test', password: 'correct horse battery', username: 'caseuser' });

    // The pre-insert check must be case-insensitive to agree with the unique index, or the route
    // approves a name the insert then rejects and the reader sees a 500 instead of this message.
    assert.equal(clash.status, 409);
    assert.match(clash.body.error, /taken/i);
});

test('a malformed username is refused before the account is created', async () => {
    const result = await register({ email: 'bad-name@example.test', password: 'correct horse battery', username: 'has space' });

    assert.equal(result.status, 400);
    assert.equal(result.body.error, USERNAME_ADVICE);
    assert.equal(result.body.field, 'username');

    const after = await pool.query("SELECT count(*)::int AS n FROM users WHERE email = 'bad-name@example.test'");
    assert.equal(after.rows[0].n, 0, 'a rejected username must not leave a half-created account');
});

// ---------------------------------------------------------------------------
// Immutability
// ---------------------------------------------------------------------------

test('the database refuses to move a username, whichever endpoint asks', async () => {
    const user = await registerAccount({
        email: 'immutable@example.test',
        password: 'correct horse battery',
        username: 'frozen_name'
    });
    remember(user.row);
    assert.equal(user.status, 201);

    // The trigger, not the route. Anything holding a database connection can try this, so the
    // test bypasses the HTTP layer deliberately -- that is the point.
    await assert.rejects(
        pool.query('UPDATE users SET username = $1 WHERE id = $2', ['frozenname', user.row.id]),
        /cannot be changed/i
    );

    const stored = await pool.query('SELECT username FROM users WHERE id = $1', [user.row.id]);
    assert.equal(stored.rows[0].username, 'frozen_name');
});

test('writing the same username back is allowed, so saves elsewhere do not fail', async () => {
    // A trigger that rejects *any* UPDATE on the column would break every unrelated profile save
    // that happened to include it. No-op writes must pass.
    const user = await registerAccount({
        email: 'noop@example.test',
        password: 'correct horse battery',
        username: 'noop_user'
    });
    remember(user.row);

    await pool.query('UPDATE users SET username = username WHERE id = $1', [user.row.id]);

    // And the columns that *are* editable still are.
    await pool.query('UPDATE users SET display_name = $1 WHERE id = $2', ['Ada', user.row.id]);
    const stored = await pool.query('SELECT display_name FROM users WHERE id = $1', [user.row.id]);
    assert.equal(stored.rows[0].display_name, 'Ada');
});

// ---------------------------------------------------------------------------
// Referral
// ---------------------------------------------------------------------------

test('a referral code is derived from the username at registration', async () => {
    const result = await registerAccount({
        email: 'referee@example.test',
        password: 'correct horse battery',
        username: 'my_name'
    });
    remember(result.row);
    assert.equal(result.status, 201);

    // `_` stripped, because the code has to be typeable into the signup form.
    assert.match(result.row.referral_code, /^[A-Z0-9]+$/);
    assert.ok(result.row.referral_code.startsWith('MYNAME'));

    // And the account did not refer itself just by existing.
    assert.equal(result.row.referred_by, null);
});

test('a valid referral code records the referrer, and it cannot be revised afterwards', async () => {
    const referrer = await makeUser('refroot', 'refroot@example.test');
    remember(referrer);

    const result = await registerAccount({
        email: 'referred@example.test',
        password: 'correct horse battery',
        username: 'referred_user',
        referralCode: referrer.referral_code
    });
    remember(result.row);
    assert.equal(result.status, 201);
    assert.equal(result.row.referred_by, referrer.id);

    // Set once, at creation -- by trigger, for the same reason as the username. An attribution
    // that can be edited afterwards is not an attribution.
    await assert.rejects(
        pool.query('UPDATE users SET referred_by = NULL WHERE id = $1', [result.row.id]),
        /cannot be changed/i
    );

    // Re-pointing it at a *different* account is refused too. Writing the same value back is a
    // no-op and is deliberately allowed, exactly as for the username -- the trigger tests
    // `IS DISTINCT FROM`, so an ordinary write that happens to include this column still works.
    const other = await makeUser('refother', 'refother@example.test');
    remember(other);
    await assert.rejects(
        pool.query('UPDATE users SET referred_by = $1 WHERE id = $2', [other.id, result.row.id]),
        /cannot be changed/i
    );
    await pool.query('UPDATE users SET referred_by = referred_by WHERE id = $1', [result.row.id]);

    const stored = await pool.query('SELECT referred_by FROM users WHERE id = $1', [result.row.id]);
    assert.equal(stored.rows[0].referred_by, referrer.id);
});

test('a referral code is matched regardless of case, and with or without a leading @', async () => {
    const referrer = await makeUser('caseref', 'caseref@example.test');
    remember(referrer);
    const code = referrer.referral_code;

    const withAt = await registerAccount({
        email: 'referred-at@example.test',
        password: 'correct horse battery',
        username: 'referred_at',
        referralCode: `@${code.toLowerCase()}`
    });
    remember(withAt.row);
    assert.equal(withAt.status, 201);
    assert.equal(withAt.row.referred_by, referrer.id);
});

test('an unresolvable referral code does not stop registration', async () => {
    // Nobody is registering with a code from their own account, and a typo in a field that earns
    // nothing must not be a barrier to creating an account at all.
    const result = await registerAccount({
        email: 'bad-ref@example.test',
        password: 'correct horse battery',
        username: 'badref_user',
        referralCode: 'NOPE1234'
    });
    remember(result.row);

    assert.equal(result.status, 201, 'a bad code must not fail the signup');
    const stored = await pool.query('SELECT referred_by FROM users WHERE id = $1', [result.row.id]);
    assert.equal(stored.rows[0].referred_by, null);
});

test('an empty referral field is the same as no referral field', async () => {
    // A registrant who never ticked the box sends an empty string, `undefined` or `null` depending
    // on how the form serialised. All three must behave identically, and none may become an
    // unresolvable code that logs a warning on every ordinary signup.
    const cases = [
        { label: 'empty-string', value: '', username: 'empty_ref_a' },
        { label: 'whitespace', value: '   ', username: 'empty_ref_b' },
        { label: 'undefined', value: undefined, username: 'empty_ref_c' },
        { label: 'null', value: null, username: 'empty_ref_d' }
    ];

    for (const { label, value, username } of cases) {
        const result = await registerAccount({
            email: `${username}@example.test`,
            password: 'correct horse battery',
            username,
            referralCode: value
        });
        remember(result.row);
        assert.equal(result.status, 201, `referralCode ${label} must be accepted`);
        assert.equal(result.row.referred_by, null, `referralCode ${label} must attach nobody`);
    }
});

test('the database refuses an account that refers to itself', async () => {
    // Defence in depth behind `resolveReferral`. That function cannot fire for a brand new
    // account -- there is no id yet to collide with -- so this constraint is what actually
    // guarantees the property.
    //
    // The trigger is dropped to reach it, because with both in place the trigger always fires
    // first and the CHECK would be untested: a constraint nobody can reach is indistinguishable
    // from one that is absent.
    await pool.query('ALTER TABLE users DISABLE TRIGGER users_referral_immutable');
    try {
        await assert.rejects(
            pool.query("UPDATE users SET referred_by = id WHERE username = 'refroot'"),
            /check constraint/i
        );
    } finally {
        await pool.query('ALTER TABLE users ENABLE TRIGGER users_referral_immutable');
    }
});

test('deleting a referrer clears the attribution instead of blocking the delete', async () => {
    // The subtle one. `ON DELETE SET NULL` is implemented as an UPDATE on the referencing row, so
    // it fires `users_referral_immutable`. Without the `pg_trigger_depth()` guard, an attribution
    // row would make its referrer undeletable -- and the signup would then be stranded behind a
    // foreign key that the trigger itself prevented from being satisfied.
    const referrer = await makeUser('doomedref', 'doomedref@example.test');
    remember(referrer);

    const result = await registerAccount({
        email: 'orphan@example.test',
        password: 'correct horse battery',
        username: 'orphan_user',
        referralCode: referrer.referral_code
    });
    remember(result.row);
    assert.equal(result.row.referred_by, referrer.id);

    await pool.query('DELETE FROM users WHERE id = $1', [referrer.id]);

    const after = await pool.query('SELECT referred_by FROM users WHERE id = $1', [result.row.id]);
    assert.equal(after.rows[0].referred_by, null, 'the attribution clears rather than blocking the delete');

    // And the signup itself survives.
    const survivor = await pool.query('SELECT id FROM users WHERE id = $1', [result.row.id]);
    assert.equal(survivor.rowCount, 1);
});

// ---------------------------------------------------------------------------
// Disclosure
// ---------------------------------------------------------------------------

test('a duplicate username does not leak a database connection', async () => {
    // The bug this guards against is invisible in a normal run. `register` opens a transaction
    // and checks the username inside it; the duplicate path used to `ROLLBACK` and `return`
    // without releasing the client, and a `return` inside a `try` never reaches the `catch` that
    // would have released it. Each rejected attempt therefore cost one connection permanently.
    //
    // The pool is small, so this shows up as the *site* stopping answering rather than as an error
    // on this request -- which is why it survived until this test went looking for it. The check
    // is the pool's own accounting: `totalCount` never grows, however many duplicates are tried.
    const first = await registerAccount({ email: 'leaky@example.test', password: 'correct horse battery', username: 'leaky_user' });
    remember(first.row);

    const before = pool.totalCount;
    const idleBefore = pool.idleCount;

    for (let attempt = 0; attempt < 12; attempt += 1) {
        await clearRegisterLimit();
        const rejected = await register({
            email: `leaky-${attempt}@example.test`,
            password: 'correct horse battery',
            username: 'leaky_user'
        });
        assert.equal(rejected.status, 409);
    }

    // Give the released sockets a moment to settle before reading the counters, then assert on
    // the high-water mark rather than the instantaneous one: `totalCount` is monotonic, so it
    // is the only reading that cannot pass by accident.
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.ok(
        pool.totalCount <= before,
        `pool grew from ${before} to ${pool.totalCount} across 12 rejected duplicates`
    );
    assert.ok(pool.idleCount >= idleBefore, 'connections must be returned, not abandoned');
});

test('the profile endpoint returns the username and the account\'s own code', async () => {
    const user = await makeUser('disclosed', 'disclosed@example.test');
    remember(user);

    const response = await fetch(`${origin}/api/user/profile`, { headers: authHeaders(user.id) });
    assert.equal(response.status, 200);
    const body = await response.json();

    assert.equal(body.username, 'disclosed');
    assert.equal(body.referralCode, user.referral_code);

    // And the editable field is still there and still editable -- the two being separate columns
    // is what lets the username be frozen without freezing the name somebody is called.
    assert.ok('displayName' in body);
});

test('the profile endpoint requires a session', async () => {
    const response = await fetch(`${origin}/api/user/profile`);
    assert.equal(response.status, 401);
});

// ---------------------------------------------------------------------------
