const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

/**
 * Letting a user cancel a deposit they started and never paid.
 *
 * The mirror image of `withdrawalCancel.test.js`, and the difference between the two is the whole
 * reason this feature needed its own file.
 *
 * A withdrawal is stored as a debit, so cancelling it moves money and has to be idempotent about
 * moving it. A deposit is not a debit at all -- nothing is deducted when the row is created -- so
 * cancelling one is a single status write with no balance consequence. That makes the *success*
 * path trivial and pushes all the risk into the gate: the moment a payment is genuinely in motion,
 * the row must stop being cancelable, because flipping a deposit with money on its way to
 * `cancelled` tells the user their money stopped when it did not.
 *
 * So the tests below are about the boundary, and specifically about it not being `status` alone --
 * a webhook can write `tx_hash` or `actually_paid` before it moves the status, and a `pending` row
 * that has seen a transaction is the exact case a status check would wave through.
 */

/**
 * Runs `body` against a fake database that records every statement.
 *
 * Same shape as the withdrawal harness so the two files read alike, minus the email and preference
 * stubs -- there is no email on this path, because a cancellation neither moves money nor reports
 * anything to send.
 */
async function withFakeDb(body, handlers = {}) {
    const statements = [];
    const client = {
        async query(sql, params = []) {
            statements.push({ sql, params });
            for (const [pattern, responder] of Object.entries(handlers)) {
                if (new RegExp(pattern).test(sql)) {
                    return typeof responder === 'function' ? responder(sql, params) : responder;
                }
            }
            return { rows: [], rowCount: 0 };
        },
        release() {}
    };

    // The module takes its pool at require time, so it is stubbed before the test reaches it.
    const poolPath = require.resolve('../src/config/db');
    const servicePath = require.resolve('../src/services/depositCancellation');

    const originalPool = require.cache[poolPath];
    const originalService = require.cache[servicePath];

    const connect = async () => {
        await client.query('BEGIN');
        return client;
    };
    require.cache[poolPath] = {
        id: poolPath, filename: poolPath, loaded: true, exports: { connect, query: client.query.bind(client) }
    };
    delete require.cache[servicePath];

    try {
        const service = require(servicePath);
        const result = await body(service);
        return { result, statements };
    } finally {
        if (originalPool) require.cache[poolPath] = originalPool; else delete require.cache[poolPath];
        if (originalService) require.cache[servicePath] = originalService;
        else delete require.cache[servicePath];
    }
}

/** The row a `SELECT ... FOR UPDATE` returns for a deposit nobody has paid. */
function unpaidRow(overrides = {}) {
    return {
        rows: [{
            id: 7, user_id: 3, amount: '25.00', asset_code: 'SOL', status: 'pending',
            credited_at: null, tx_hash: null, actually_paid: null, underpaid_at: null,
            provider_payment_id: null,
            ...overrides
        }],
        rowCount: 1
    };
}

/** The UPDATE that closes the row, matching one row. */
const closingStatements = {
    "SET status = 'cancelled'": { rows: [{ id: 7 }], rowCount: 1 }
};

/** Every statement the harness saw, joined, for assertions about what did *not* run. */
const sqlOf = (statements) => statements.map((s) => s.sql).join('\n');

test('an unpaid deposit can be cancelled, and it moves no money', async () => {
    const { result, statements } = await withFakeDb(
        (service) => service.cancelDepositByUser(7, 3),
        { 'FOR UPDATE': unpaidRow(), ...closingStatements }
    );

    assert.equal(result.changed, true);
    assert.equal(result.deposit.status, 'cancelled');

    // The status written, and the timestamp of when. `cancelled` rather than one of the five
    // original values: `expired` reports a cause that did not happen, and would arm the
    // "your deposit expired" notice for a row nobody needs worrying about.
    const sql = sqlOf(statements);
    assert.match(sql, /SET status = 'cancelled'/);
    assert.match(sql, /cancelled_at = NOW\(\)/);

    // Nothing here debits or credits. If a balance write ever appears on this path, it is a bug:
    // no balance was taken when the deposit was created, so there is nothing to give back.
    assert.doesNotMatch(sql, /UPDATE users/i, 'a deposit cancellation must not touch the balance');
    assert.doesNotMatch(sql, /INSERT INTO balance_transactions/i, 'a deposit cancellation must not write the ledger');

    // And the write is scoped to the owner, so one user cannot cancel another's deposit by
    // guessing an id.
    const update = statements.find((s) => /UPDATE deposits/.test(s.sql));
    assert.deepEqual(update.params, [7, 3]);
});

test('a cancelled deposit is recorded as a notification, after the commit', async () => {
    // The gap this covers: the status changed and the account page showed it, but nothing rung.
    // A cancellation is the one money event a reader is *waiting* to be told about -- they just
    // pressed the button -- and silence there reads as a broken button rather than a closed one.
    //
    // Stubbed through `require.cache` rather than by reassigning the export, because
    // `eventNotifications` destructures `recordInBackground` at require time. Reassigning the
    // property afterwards would be a spy that never sees a call.
    const notificationsPath = require.resolve('../src/services/notificationService');
    const eventsPath = require.resolve('../src/services/eventNotifications');
    const recorded = [];
    const originalNotifications = require.cache[notificationsPath];

    require.cache[notificationsPath] = {
        id: notificationsPath,
        filename: notificationsPath,
        loaded: true,
        exports: {
            recordInBackground: (details) => {
                recorded.push(details);
                return Promise.resolve();
            }
        }
    };
    // Dropped before the run as well as after. `withFakeDb` evicts and re-requires the service,
    // but an earlier test in this file already loaded it, so `eventNotifications` is cached too --
    // and a cached copy is holding the *real* recorder, which would make this a green test that
    // never saw a call.
    delete require.cache[eventsPath];

    try {
        const { result } = await withFakeDb(
            (service) => service.cancelDepositByUser(7, 3),
            { 'FOR UPDATE': unpaidRow(), ...closingStatements }
        );
        assert.equal(result.changed, true);
    } finally {
        if (originalNotifications) require.cache[notificationsPath] = originalNotifications;
        else delete require.cache[notificationsPath];
        delete require.cache[eventsPath];
    }

    const notice = recorded.find((r) => r.category === 'deposit_cancelled');
    assert.ok(notice, 'a cancellation must ring the bell');
    assert.equal(notice.userId, 3);
    assert.equal(notice.recordId, 7);
    assert.equal(notice.tone, 'warning');
    // Its own category, not `deposit_failed`: one is something that went wrong and one is
    // something they chose, and they share only the receipt they both point at.
    assert.notEqual(notice.category, 'deposit_failed');
    assert.match(notice.href, /^\/receipt\/deposit\//);
});

test('a deposit that is not the caller’s is reported as not found', async () => {
    // The `FOR UPDATE` read is scoped by `user_id`, so someone else's deposit simply is not in
    // the result. Reported as `not-found` rather than `forbidden`, which would confirm that the
    // id belongs to somebody.
    const { result, statements } = await withFakeDb(
        (service) => service.cancelDepositByUser(7, 999),
        { 'FOR UPDATE': { rows: [], rowCount: 0 } }
    );

    assert.equal(result.changed, false);
    assert.equal(result.reason, 'not-found');
    assert.doesNotMatch(sqlOf(statements), /UPDATE deposits/);
});

test('a deposit with money already in motion cannot be cancelled', async () => {
    // The boundary the whole feature turns on. Each of these is a state the provider creates when
    // a payment is genuinely underway, and in every one the user's money is moving -- so the row
    // must not be closed behind their back.
    const underway = [
        ['the provider has a payment id', { provider_payment_id: 'pay_abc123' }],
        ['a transaction hash has landed', { tx_hash: '0xdeadbeef' }],
        ['a partial payment arrived', { actually_paid: '0.1' }],
        ['the payment was flagged underpaid', { underpaid_at: new Date() }],
        ['it has been credited', { credited_at: new Date() }]
    ];

    for (const [why, overrides] of underway) {
        const { result, statements } = await withFakeDb(
            (service) => service.cancelDepositByUser(7, 3),
            { 'FOR UPDATE': unpaidRow(overrides) }
        );

        assert.equal(result.changed, false, `cancelled a deposit where ${why}`);
        assert.equal(result.reason, 'payment-underway', `wrong refusal when ${why}`);
        assert.doesNotMatch(sqlOf(statements), /UPDATE deposits/, `wrote a status where ${why}`);
    }
});

test('the provider columns are the gate, not the status alone', async () => {
    // A `pending` row with a transaction hash is the case a status-only check waves through. The
    // webhook writes `tx_hash` on its way to moving the status, and in between the two the row
    // looks untouched. This is the row that must not be cancelable.
    //
    // Asserted as an explicit `pending` row rather than left to the loop above so the specific
    // shape -- status says pending, provider says money moved -- is pinned by name.
    const { result, statements } = await withFakeDb(
        (service) => service.cancelDepositByUser(7, 3),
        { 'FOR UPDATE': unpaidRow({ status: 'pending', tx_hash: '0xfeed' }) }
    );

    assert.equal(result.status, undefined);
    assert.equal(result.changed, false);
    assert.equal(result.deposit.status, 'pending');
    assert.doesNotMatch(sqlOf(statements), /UPDATE deposits/);
});

test('a confirmed deposit is not cancellable, and says why', async () => {
    // Different from `payment-underway`: this one succeeded, so the refusal must not imply the
    // payment is still in doubt or that a balance might change. The user is being told their
    // money arrived.
    const { result } = await withFakeDb(
        (service) => service.cancelDepositByUser(7, 3),
        { 'FOR UPDATE': unpaidRow({ status: 'confirmed', credited_at: new Date() }) }
    );

    assert.equal(result.changed, false);
    assert.equal(result.reason, 'already-confirmed');
    assert.match(
        require('../src/services/depositCancellation').CANCEL_REFUSALS['already-confirmed'].error,
        /credited/,
        'the refusal does not say the money arrived'
    );
});

test('a closed deposit cannot be cancelled again', async () => {
    for (const status of ['failed', 'expired', 'cancelled']) {
        const { result, statements } = await withFakeDb(
            (service) => service.cancelDepositByUser(7, 3),
            { 'FOR UPDATE': unpaidRow({ status }) }
        );
        assert.equal(result.changed, false, `cancelled an already-${status} deposit`);
        assert.equal(result.reason, 'already-resolved', `wrong refusal for ${status}`);
        assert.doesNotMatch(sqlOf(statements), /UPDATE deposits/);
    }
});

test('the row is locked, so a webhook cannot interleave with the cancel', async () => {
    // The lock is what makes the read-then-write a decision rather than a guess: a provider webhook
    // confirming this deposit at the same moment blocks here until the cancel commits, and then
    // finds `status = 'cancelled'` and skips it. Without it the two interleave and a deposit ends
    // up both cancelled and credited.
    const { statements } = await withFakeDb(
        (service) => service.cancelDepositByUser(7, 3),
        { 'FOR UPDATE': unpaidRow(), ...closingStatements }
    );

    const read = statements.find((s) => /FROM deposits/.test(s.sql));
    assert.match(read.sql, /FOR UPDATE/, 'the deposit is read without a lock');
});

test('the UPDATE re-asserts the whole gate, so a drift is a refusal and not a write', async () => {
    // The decision above reads the row under a lock; the UPDATE repeats the same conditions.
    // That redundancy is the point. If the two ever diverge, the UPDATE matches nothing and the
    // caller is told nothing changed -- rather than writing a status the caller did not authorise.
    const { result, statements } = await withFakeDb(
        (service) => service.cancelDepositByUser(7, 3),
        {
            'FOR UPDATE': unpaidRow(),
            "SET status = 'cancelled'": { rows: [], rowCount: 0 }
        }
    );

    assert.equal(result.changed, false, 'reported success when the UPDATE matched nothing');
    assert.equal(result.reason, 'payment-underway');

    const update = statements.find((s) => /UPDATE deposits/.test(s.sql));
    // `status` is gated by equality rather than by nullness -- it has to be `pending` specifically,
    // and `status IS NULL` would be a tautology on a NOT NULL column that admits everything.
    assert.match(update.sql, /status = 'pending'/, 'the UPDATE does not require a pending row');
    for (const column of ['credited_at', 'tx_hash', 'actually_paid', 'underpaid_at', 'provider_payment_id']) {
        assert.match(update.sql, new RegExp(`${column}\\s+IS NULL`), `${column} is not gated in the UPDATE`);
    }
});

test('cancelling releases the address for reuse', async () => {
    // A cancelled row must stop being handed back by the reused-deposit lookup in
    // `paymentController`, which matches on `status IN ('pending', 'confirming')`. That filter is
    // why `cancelled` is a new status rather than a new meaning for an existing one: the reuse
    // logic needs to exclude it, and reusing `pending` would have handed the abandoned address
    // straight back to the next request for that asset.
    const controller = fs.readFileSync(
        path.join(__dirname, '..', 'src', 'controllers', 'paymentController.js'),
        'utf8'
    );
    const reuse = /AND status IN \('pending', 'confirming'\)/.exec(controller);
    assert.ok(reuse, 'the reusable-deposit lookup no longer filters on status');

    const service = require('../src/services/depositCancellation');
    const predicate = service.CANCELLABLE_PREDICATE;
    assert.match(predicate, /status = 'pending'/);
    // A cancelled row is not `pending`, so the same expression the list route uses to decide
    // whether to draw the button has already excluded it.
    assert.doesNotMatch(predicate, /cancelled/, 'the gate admits a cancelled row');
});

test('the list route and the cancel gate share one expression', async () => {
    // `cancellable` on the deposit list is what the client renders the Cancel button from. If it
    // were computed separately from what the endpoint enforces, the user would be offered a button
    // that refuses -- or worse, hidden from one that would work.
    const routes = fs.readFileSync(
        path.join(__dirname, '..', 'src', 'routes', 'userRoutes.js'),
        'utf8'
    );
    assert.match(
        routes,
        /depositCancellation\.CANCELLABLE_PREDICATE\}\) AS cancellable/,
        'the deposits list no longer computes cancellable from the shared gate'
    );
});

test('every refusal has a message the reader can act on', async () => {
    const { CANCEL_REFUSALS } = require('../src/services/depositCancellation');
    for (const reason of ['not-found', 'already-confirmed', 'already-resolved', 'payment-underway']) {
        const refusal = CANCEL_REFUSALS[reason];
        assert.ok(refusal, `no refusal for ${reason}`);
        // `not-found` is 404 and the rest are 409. The distinction matters: 409 says "this exists
        // and the state forbids it", which is what tells a client to refresh, while 404 says the
        // id is not there -- and must not confirm that someone else's id exists.
        const expectedStatus = reason === 'not-found' ? 404 : 409;
        assert.equal(refusal.status, expectedStatus, `${reason} has the wrong status`);
        assert.ok(refusal.error && refusal.error.length > 10, `${reason} has nothing to read`);
        // A raw column value leaking into the message is the failure mode worth preventing: these
        // strings go straight into a toast.
        assert.doesNotMatch(refusal.error, /undefined|null|NaN/, `${reason} leaks a value`);
    }

    // The awkward one gets the most care. The user pressed Cancel and the truthful answer is that
    // it may already be too late, so the sentence must not imply the payment was stopped -- and it
    // must say the balance is safe, because that is the question underneath the button.
    const underway = CANCEL_REFUSALS['payment-underway'].error;
    assert.match(underway, /being verified/, 'the refusal does not say what state it is in');
    assert.match(underway, /balance is unaffected/, 'the refusal does not reassure about the balance');
});

test('the cancel button is rendered from the server’s answer, for every deposit type', async () => {
    const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');

    // The gate is the server's. The client derives nothing from `status`, for the same reason the
    // withdrawal button does not: a `pending` row with a `tx_hash` is not abandoned, it is one
    // whose webhook has not landed.
    assert.match(
        app,
        /kind === 'deposit' && item\.cancellable === true/,
        'the deposit cancel button is not rendered from the server gate'
    );
    assert.match(
        app,
        /\/api\/user\/deposits\/\$\{encodeURIComponent\(item\.id\)\}\/cancel/,
        'the deposit cancel button does not post to the cancel endpoint'
    );

    // And no balance is applied from the response, because the response carries none -- nothing
    // was debited when the deposit was created. Applying it would invite the client to treat a
    // cancellation as a balance update and paint a number nothing here touched.
    const cancelDeposit = /async function cancelDeposit\([\s\S]*?\n\}/.exec(app);
    assert.ok(cancelDeposit, 'cancelDeposit is missing');
    assert.doesNotMatch(
        cancelDeposit[0],
        /applyBalance/,
        'a deposit cancellation applies a balance the server never sent'
    );
});