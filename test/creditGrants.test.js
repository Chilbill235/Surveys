const assert = require('node:assert/strict');
const { after, before, beforeEach, test } = require('node:test');
const jwt = require('jsonwebtoken');
const pool = require('../src/config/db');
const app = require('../src/app');

/**
 * The operator credit grant, and the filter that shows it to the reader.
 *
 * A grant is the one way money appears that came from neither a deposit nor an offer. The
 * alternative to writing one was editing `users.balance` directly, which moves the number and
 * leaves no row -- so the account's own history then disagrees with its balance and nothing can
 * say why. That is the failure this endpoint exists to make impossible, which is why the balance
 * write and the ledger row are asserted to be one unit of work rather than two calls.
 *
 * The database is stubbed rather than used, so these run with no `TEST_DATABASE_URL`. That is a
 * real limitation and worth naming: the assertions are about the shape of the work this endpoint
 * asks the database to do -- one transaction, one balance write, one ledger row, one conflict
 * path -- and not about what Postgres would actually do with them. A migration or a schema
 * change that made `source_id` an integer, or dropped the `CHECK (balance >= 0)`, would pass
 * every test here.
 */

let server;
let origin;
let priorSecret;

const queries = [];
let responses = [];

/**
 * A stub that answers the data statements from a queue and acknowledges the transaction ones.
 *
 * The distinction is not tidiness. `BEGIN`, `COMMIT` and `ROLLBACK` would each consume an entry
 * from the queue if the stub did not skip them, so a test that queued three rows for the select,
 * the update and the insert would silently feed its first row to `BEGIN` -- and then fail on the
 * account lookup with a 404 that says nothing about the code under test. The failure looks like
 * the handler and is the harness.
 */
pool.query = async (sql, params) => {
    const text = String(sql).replace(/\s+/g, ' ').trim();
    queries.push({ sql: text, params });
    if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(text)) return { rows: [] };
    const next = responses.shift();
    if (next instanceof Error) throw next;
    if (next && typeof next === 'object' && 'rows' in next) return next;
    return { rows: [] };
};
pool.connect = async () => ({
    query: pool.query,
    release() {},
});

before(async () => {
    priorSecret = process.env.JWT_SECRET;
    process.env.JWT_SECRET = 'credit-grant-test-secret';

    await new Promise((resolve) => {
        server = app.listen(0, resolve);
    });
    origin = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    process.env.JWT_SECRET = priorSecret;
});

beforeEach(() => {
    queries.length = 0;
    responses = [];
});

/** Answers the row reads in the order the handler asks for them. */
function userWithBalance(balance) {
    responses = [
        { rows: [{ id: 105, balance }] },       // SELECT ... FOR UPDATE
        { rows: [{ balance: '106.92' }] },      // UPDATE ... RETURNING balance
        { rows: [{ id: 4242 }] },               // INSERT ... RETURNING id
    ];
}

/** A caller holding the maintenance secret, which is the operator's credential. */
function operatorPost(body) {
    const token = jwt.sign({ id: 1, email: 'operator@example.com' }, process.env.JWT_SECRET);
    return fetch(`${origin}/api/maintenance/credit-grants`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(body),
    });
}

const validGrant = {
    user_id: 105,
    amount: 10,
    reference: 'SUPPORT-4471',
    reason: 'Partner paid a completed offer outside the postback.',
};

test('a grant moves the balance and records the row in one transaction', async () => {
    userWithBalance('96.92');

    const response = await operatorPost(validGrant);
    const body = await response.json();

    assert.equal(response.status, 200);
    assert.equal(body.ok, true);
    assert.equal(body.balance, '106.92');

    // One transaction. A balance that moved with no matching row is the unrecoverable version of
    // this bug -- the number is right, the history is wrong, and nothing can tell you why.
    assert.ok(queries.some((q) => q.sql === 'BEGIN'), 'the work did not open a transaction');

    // The ledger row is filed as `adjustment`, which is the type the schema already reserves for
    // an operator changing a balance on purpose. Asserted because inventing a new type would
    // need a migration and a CHECK constraint change, and would put these rows outside every
    // existing query that sums a balance.
    const insert = queries.find((q) => q.sql.startsWith('INSERT INTO balance_transactions'));
    assert.ok(insert, 'no ledger row was written');
    assert.match(insert.sql, /'adjustment'/);

    // The user id is part of the key, so two operators who pick the same ticket number do not
    // collide with each other.
    assert.equal(insert.params[2], '105:SUPPORT-4471');

    assert.ok(queries.some((q) => q.sql === 'COMMIT'), 'the transaction was never committed');
});

test('a retry of the same reference pays nothing and says why', async () => {
    // The second run of one curl after a timeout. Without `ON CONFLICT DO NOTHING` returning no
    // row, this pays twice from one command -- and the ledger row that would show it is the same
    // row the conflict is keyed on.
    responses = [
        { rows: [{ id: 105, balance: '106.92' }] },
        { rows: [{ balance: '116.92' }] },
        { rows: [] },   // the conflict: nothing inserted
    ];

    const response = await operatorPost(validGrant);
    const body = await response.json();

    assert.equal(response.status, 409);
    assert.equal(body.ok, false);
    assert.match(body.error, /already been granted/);

    // Rolled back, so the balance update the handler had already run is undone. Answering 409
    // without rolling back would leave the balance moved and the ledger row missing -- which is
    // exactly the state the endpoint exists to prevent, reached through it.
    assert.ok(queries.some((q) => q.sql === 'ROLLBACK'), 'the conflicting run was not rolled back');
    assert.equal(queries.some((q) => q.sql === 'COMMIT'), false, 'a conflicting run committed');
});

test('a grant is refused without a reason, because the reader is the one who sees it', async () => {
    const response = await operatorPost({ ...validGrant, reason: '   ' });
    const body = await response.json();

    assert.equal(response.status, 400);
    assert.match(body.error, /reason is required/);
    // Refused before any write, so a validation failure cannot half-apply.
    assert.equal(queries.length, 0, 'an invalid grant still reached the database');
});

test('a grant is refused without a reference, because that is what makes it reconcilable', async () => {
    const response = await operatorPost({ ...validGrant, reference: '' });
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /reference is required/);
});

test('a grant for an unknown account is a 404, not a created balance', async () => {
    responses = [{ rows: [] }];

    const response = await operatorPost(validGrant);
    const body = await response.json();

    assert.equal(response.status, 404);
    assert.equal(body.ok, false);
    assert.ok(queries.some((q) => q.sql === 'ROLLBACK'), 'the miss was not rolled back');
});

test('taking back more than the account holds is refused before the column refuses it', async () => {
    // `users.balance` carries `CHECK (balance >= 0)`. Left alone the database would answer 500
    // naming a constraint, which tells an operator nothing about what to change -- and it would
    // do so after the statement failed, leaving them unsure whether the grant had landed.
    responses = [{ rows: [{ id: 105, balance: '4.00' }] }];

    const response = await operatorPost({ ...validGrant, amount: -10 });
    const body = await response.json();

    assert.equal(response.status, 400);
    assert.match(body.error, /below zero/);
    assert.equal(queries.some((q) => q.sql.startsWith('UPDATE users')), false,
        'the balance was written despite the refusal');
});

test('an amount too small for the currency is refused rather than rounded away', async () => {
    // `balance` is NUMERIC(12,2). A grant of 0.004 rounds to zero, and the ledger has
    // `CHECK (amount <> 0)` -- so this would become a 500 about a constraint rather than an
    // answer about the amount.
    const response = await operatorPost({ ...validGrant, amount: 0.004 });
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /too small/);
});

test('the grant endpoint is POST only', async () => {
    // A GET would let a link preview, a crawler, or a browser prefetch move money. The registry
    // is what answers 405 here, and it is asked after the routers decline to match -- so a GET
    // reaches the maintenance handler, is refused by `enforceAccess`, and falls through to the
    // registry's 405 rather than being executed.
    const token = jwt.sign({ id: 1, email: 'operator@example.com' }, process.env.JWT_SECRET);
    const response = await fetch(`${origin}/api/maintenance/credit-grants`, {
        headers: { Authorization: `Bearer ${token}` },
    });

    assert.equal(response.status, 405);
    assert.equal(queries.length, 0, 'a GET performed work');
});

test('the history filter for credit grants asks for the ledger type they are filed under', async () => {
    // The reader sees "Credit Grants"; the ledger says `adjustment`. Two vocabularies is what let
    // a filter and its rows drift, so the mapping is declared once on the server and the client
    // sends the slug rather than the column value.
    const routes = require('node:fs').readFileSync(
        require('node:path').join(__dirname, '..', 'src', 'routes', 'userRoutes.js'),
        'utf8'
    );
    assert.match(routes, /credit_grants: \['adjustment'\]/,
        'credit grants do not resolve to the adjustment ledger type');
});

test('the Offers filter covers both directions an offer moves the balance', async () => {
    // A reader who earned five rewards and had one reversed should see one list. Splitting them
    // made a reversal look like an unrelated event rather than the undoing of something on the
    // list beside it.
    const routes = require('node:fs').readFileSync(
        require('node:path').join(__dirname, '..', 'src', 'routes', 'userRoutes.js'),
        'utf8'
    );
    assert.match(routes, /offers: \['conversion', 'chargeback'\]/,
        'the Offers filter does not hold both an earning and its reversal');
});
