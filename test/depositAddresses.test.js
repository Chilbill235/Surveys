const test = require('node:test');
const assert = require('node:assert/strict');

/**
 * Permanent deposit addresses: one address per (user, currency), forever.
 *
 * The invariant under test is "never mint a second address for a pair", and it is tested by
 * execution rather than by reading the source, because the whole point is that it has to hold
 * when two requests arrive at once -- a case no amount of reading the code can settle. The fake
 * database below is deliberately capable of returning a stored row *and* reporting a conflicting
 * insert, because that is the race the unique index exists to resolve, and a test harness that
 * could not reproduce it would be asserting that the code is careful rather than that it is
 * correct.
 */

/**
 * Runs `body` against a fake pool that answers from `handlers` and records every statement.
 *
 * `pool` is stubbed through `require.cache` before the service is required, because
 * `depositAddresses` takes the pool at require time. Restored afterwards so a later test file
 * gets the real module back.
 */
async function withFakeDb(body, handlers = {}) {
    const statements = [];
    const query = async (sql, params = []) => {
        statements.push({ sql, params });
        for (const [pattern, responder] of Object.entries(handlers)) {
            if (new RegExp(pattern, 'i').test(sql)) {
                return typeof responder === 'function' ? responder(sql, params) : responder;
            }
        }
        return { rows: [], rowCount: 0 };
    };

    const poolPath = require.resolve('../src/config/db');
    const servicePath = require.resolve('../src/services/depositAddresses');
    const originalPool = require.cache[poolPath];
    const originalService = require.cache[servicePath];

    require.cache[poolPath] = { id: poolPath, filename: poolPath, loaded: true, exports: { query } };
    delete require.cache[servicePath];

    try {
        const service = require(servicePath);
        return { result: await body(service), statements };
    } finally {
        if (originalPool) require.cache[poolPath] = originalPool;
        else delete require.cache[poolPath];
        if (originalService) require.cache[servicePath] = originalService;
        else delete require.cache[servicePath];
    }
}

const storedRow = (overrides = {}) => ({
    id: 1,
    user_id: 7,
    currency: 'SOL',
    deposit_address: 'SoLExistingAddress',
    nowpayments_wallet_id: 'pay_existing',
    pay_amount: '0.1432',
    payin_extra_id: null,
    created_at: '2026-01-01T00:00:00.000Z',
    ...overrides
});

test('a saved address is returned without the provider being called', async () => {
    // The rule, in its ordinary case. A provider call here would mint an address per page load
    // and the user would accumulate one per reload.
    let minted = 0;
    const { result, statements } = await withFakeDb(
        (service) => service.getOrCreateDepositAddress(7, 'SOL', {
            amountUsd: 10,
            createPayment: async () => { minted += 1; return {}; }
        }),
        {
            'FROM user_wallets\\s+WHERE user_id': { rows: [storedRow()], rowCount: 1 }
        }
    );

    assert.equal(minted, 0, 'the provider was called for an address that already exists');
    assert.equal(result.deposit_address, 'SoLExistingAddress');
    assert.equal(statements.filter((s) => /INSERT INTO user_wallets/i.test(s.sql)).length, 0);
});

test('a currency is stored and looked up in this app\'s own uppercase spelling', async () => {
    // `deposits.asset_code` is uppercase and the provider's ticker is not. Keying the table on one
    // spelling while another part of the app writes the other splits a balance in half, so the
    // normalisation is asserted rather than assumed.
    const { statements } = await withFakeDb(
        (service) => service.getOrCreateDepositAddress(7, 'sol', {
            amountUsd: 10,
            createPayment: async () => ({ rows: [] })
        }),
        { 'FROM user_wallets': { rows: [storedRow()], rowCount: 1 } }
    );

    assert.deepEqual(statements[0].params, [7, 'SOL'], 'the lookup used the provider spelling');
});

test('nothing is stored and no provider call is made for an invalid user id', async () => {
    // A user id of 0 or NULL would either violate the foreign key or, worse, quietly create a
    // wallet owned by nobody that a later deposit could be credited to.
    for (const bad of [0, -1, 1.5, 'seven', null]) {
        await assert.rejects(
            () => withFakeDb(
                (service) => service.getOrCreateDepositAddress(bad, 'SOL', {
                    amountUsd: 10,
                    createPayment: async () => ({ payment_id: 'p', pay_address: 'a', pay_amount: 1 })
                }),
                {}
            ),
            /valid user id/,
            `user id ${JSON.stringify(bad)} was accepted`
        );
    }
});

test('an incomplete provider response is refused rather than stored', async () => {
    // A row with an address but no amount, or a payment id but no address, cannot be paid and
    // cannot later be recognised as paid. Storing it converts a provider contract violation into a
    // support ticket weeks later, and it also consumes the pair: the address is now "taken" and the
    // user's next request would be handed the broken row.
    for (const [missing, payment] of [
        ['payment_id', { pay_address: 'addr', pay_amount: 1 }],
        ['pay_address', { payment_id: 'pay_1', pay_amount: 1 }],
        ['pay_amount', { payment_id: 'pay_1', pay_address: 'addr' }]
    ]) {
        await assert.rejects(
            () => withFakeDb(
                (service) => service.getOrCreateDepositAddress(7, 'SOL', {
                    amountUsd: 10,
                    createPayment: async () => payment
                }),
                { 'FROM user_wallets': { rows: [], rowCount: 0 } }
            ),
            /incomplete instructions/,
            `a response missing ${missing} was accepted`
        );
    }
});

test('the stored amount is the provider\'s quote, not the USD figure the user typed', async () => {
    // These are different numbers in different units. `price_amount` is what the user asked for in
    // dollars; `pay_amount` is what they must actually send, in the coin. Deposit instructions,
    // the QR code and the reconciler's completion check are all built from the second one, so
    // storing the first would tell every user to send the wrong number.
    const { result, statements } = await withFakeDb(
        (service) => service.getOrCreateDepositAddress(7, 'SOL', {
            amountUsd: 10,
            createPayment: async () => ({
                payment_id: 'pay_new',
                pay_address: 'SoLNewAddress',
                pay_amount: 0.14318712,
                payin_extra_id: 'tag-123',
                network: 'solana'
            })
        }),
        {
            'FROM user_wallets\\s+WHERE user_id': { rows: [], rowCount: 0 },
            'INSERT INTO user_wallets': {
                rows: [storedRow({
                    id: 2,
                    deposit_address: 'SoLNewAddress',
                    nowpayments_wallet_id: 'pay_new',
                    pay_amount: '0.14318712',
                    payin_extra_id: 'tag-123',
                    network: 'solana'
                })],
                rowCount: 1
            }
        }
    );

    const insert = statements.find((s) => /INSERT INTO user_wallets/i.test(s.sql));
    assert.deepEqual(
        insert.params,
        [7, 'SOL', 'SoLNewAddress', 'pay_new', 0.14318712, 'tag-123', 'solana'],
        'the stored quote is not the provider\'s pay_amount'
    );
    assert.equal(result.pay_amount, '0.14318712');
    assert.equal(result.network, 'solana', 'the address carries no network to warn about');
});

test('the network the address is shown with is the provider\'s own, not the ticker', async () => {
    // The address and the network warning sit side by side in the deposit panel. Deriving the
    // network from the ticker would put "BTC" beside a Bitcoin address and, on the chains that
    // share an address format, quietly understate that sending on the wrong one loses the funds.
    const { result } = await withFakeDb(
        (service) => service.getOrCreateDepositAddress(7, 'BTC', {
            amountUsd: 10,
            createPayment: async () => ({
                payment_id: 'pay_btc',
                pay_address: 'bc1qexample',
                pay_amount: 0.00016,
                network: 'bitcoin'
            })
        }),
        {
            'FROM user_wallets\\s+WHERE user_id': { rows: [], rowCount: 0 },
            'INSERT INTO user_wallets': { rows: [{ id: 5, network: 'bitcoin' }], rowCount: 1 }
        }
    );
    assert.equal(result.network, 'bitcoin');
});

test('a provider that names no network falls back to the ticker rather than storing null', async () => {
    // Nullable, so a provider omission must not leave the panel warning about a null. The ticker
    // is what the deposit row has always used for the same field, so the two cannot disagree.
    const { statements } = await withFakeDb(
        (service) => service.getOrCreateDepositAddress(7, 'SOL', {
            amountUsd: 10,
            createPayment: async () => ({
                payment_id: 'p', pay_address: 'SoL', pay_amount: 1
            })
        }),
        {
            'FROM user_wallets\\s+WHERE user_id': { rows: [], rowCount: 0 },
            'INSERT INTO user_wallets': { rows: [{ id: 5 }], rowCount: 1 }
        }
    );
    const insert = statements.find((s) => /INSERT INTO user_wallets/i.test(s.sql));
    assert.equal(insert.params[6], 'SOL');
});

test('the insert carries the conflict clause that makes one-address-per-pair true', async () => {
    // Structural, because the alternative is invisible at runtime: a plain INSERT works perfectly
    // in every single-requested case and only fails under concurrency. The constraint is the only
    // thing standing between two simultaneous requests and two permanent addresses, so its
    // absence has to be a test failure rather than a code review observation.
    const { statements } = await withFakeDb(
        (service) => service.getOrCreateDepositAddress(7, 'SOL', {
            amountUsd: 10,
            createPayment: async () => ({ payment_id: 'p', pay_address: 'a', pay_amount: 1 })
        }),
        {
            'FROM user_wallets\\s+WHERE user_id': { rows: [], rowCount: 0 },
            'INSERT INTO user_wallets': { rows: [storedRow({ id: 2 })], rowCount: 1 }
        }
    );

    const insert = statements.find((s) => /INSERT INTO user_wallets/i.test(s.sql)).sql;
    assert.match(insert, /ON CONFLICT\s*\(user_id,\s*currency\)\s*DO NOTHING/i,
        'the insert no longer resolves a concurrent mint');
});

test('a lost race returns the winner\'s address, not the one this call minted', async () => {
    // The failure this prevents is the expensive one. Two requests mint two addresses; if the
    // loser returned its own, the user is shown an address that is not in the database. A deposit
    // paid to it arrives at the provider against an order this app cannot resolve, and nothing
    // anywhere errors -- the money is simply never credited.
    let minted = 0;
    let reads = 0;
    const { result } = await withFakeDb(
        (service) => service.getOrCreateDepositAddress(7, 'SOL', {
            amountUsd: 10,
            createPayment: async () => {
                minted += 1;
                return { payment_id: 'pay_loser', pay_address: 'SoLMineAddress', pay_amount: 0.14 };
            }
        }),
        {
            'INSERT INTO user_wallets': { rows: [], rowCount: 0 },
            // The two lookups are the same query, so they are told apart by call order: the first
            // finds nothing, the second finds what the winner inserted.
            'FROM user_wallets': () => {
                reads += 1;
                return { rows: reads === 1 ? [] : [storedRow()], rowCount: reads === 1 ? 0 : 1 };
            }
        }
    );

    assert.equal(reads, 2, 'the losing call did not re-read after losing the insert');

    assert.equal(minted, 1, 'the provider was not called at all');
    assert.equal(result.deposit_address, 'SoLExistingAddress',
        'the losing call returned the address it minted rather than the stored one');
    assert.equal(result.nowpayments_wallet_id, 'pay_existing');
});

test('a repeat payment is attributed through the payment that minted the address', async () => {
    // `parent_payment_id` is the only link from a second send to its owner. Without this lookup a
    // repeat deposit arrives with an order id this app does not recognise, and the webhook has
    // nothing to credit.
    const { result } = await withFakeDb(
        (service) => service.findWalletByParentPaymentId('pay_existing'),
        { 'nowpayments_wallet_id = \\$1': { rows: [storedRow()], rowCount: 1 } }
    );

    assert.equal(result.user_id, 7);
    assert.equal(result.deposit_address, 'SoLExistingAddress');
});

test('no parent payment id means no wallet, and no query is sent', async () => {
    // A parent payment has `parent_payment_id: null`, and the dashboard's "All-Strings" webhook
    // format can deliver that as the string "null". Either way it must not be used to look up a
    // wallet, or a parent callback would be attributed to whichever row happened to be stored
    // under the literal text "null".
    for (const absent of [null, undefined, '', 'null']) {
        const { result, statements } = await withFakeDb(
            (service) => service.findWalletByParentPaymentId(absent),
            { 'FROM user_wallets': { rows: [storedRow()], rowCount: 1 } }
        );
        assert.equal(result, null, `parent_payment_id ${JSON.stringify(absent)} resolved to a wallet`);
        assert.equal(statements.length, 0, 'a lookup was sent for an absent parent payment id');
    }
});

/**
 * A repeat send is its own deposit. The failures worth testing are the ones that either lose a
 * deposit or create one twice, because both leave a real balance that no query in this app can
 * explain.
 */

const wallet = storedRow();

test('a repeat payment opens its own deposit row under the wallet\'s owner', async () => {
    const { result, statements } = await withFakeDb(
        (service) => service.openRepeatDeposit(wallet, {
            providerPaymentId: 'pay_repeat_2',
            usdAmount: 25,
            coinAmount: 0.1432
        }),
        { 'INSERT INTO deposits': { rows: [{ id: 91 }], rowCount: 1 } }
    );

    assert.deepEqual(result, { ok: true, depositId: 91, created: true });
    const insert = statements[0];
    assert.deepEqual(
        insert.params,
        [7, 'pay_repeat_2', 25, 'SOL', 'SoLExistingAddress', 0.1432, null],
        'the row is not attributed to the wallet owner under the repeat payment id'
    );
});

test('a redelivered callback resolves to the row it opened first, not a second one', async () => {
    // The provider retries, and a retry arrives with the same payment id. If this opened a fresh
    // row the credit would go through twice: `creditConfirmedDeposit` deduplicates on
    // `source_id` per payment id, and a new row gets a new source id. That is a silent
    // double-credit, which is the failure this table's UNIQUE constraint exists to make impossible.
    const { result } = await withFakeDb(
        (service) => service.openRepeatDeposit(wallet, {
            providerPaymentId: 'pay_repeat_2',
            usdAmount: 25,
            coinAmount: 0.1432
        }),
        {
            'INSERT INTO deposits': { rows: [], rowCount: 0 },
            'SELECT id FROM deposits': { rows: [{ id: 91 }], rowCount: 1 }
        }
    );

    assert.deepEqual(result, { ok: true, depositId: 91, created: false });
});

test('a repeat row is opened under the child payment id, never the parent\'s', async () => {
    // Substituting the parent's id would collide with the original deposit's own row and resolve
    // the redelivery above to the *first* deposit, re-crediting money that was already settled.
    const { statements } = await withFakeDb(
        (service) => service.openRepeatDeposit(wallet, {
            providerPaymentId: 'pay_repeat_2',
            usdAmount: 25,
            coinAmount: 0.1432
        }),
        { 'INSERT INTO deposits': { rows: [{ id: 91 }], rowCount: 1 } }
    );

    assert.match(statements[0].sql, /ON CONFLICT\s*\(provider_payment_id\)\s*DO NOTHING/i,
        'the insert does not resolve a redelivered callback');
    assert.equal(statements[0].params[1], 'pay_repeat_2');
    assert.notEqual(statements[0].params[1], wallet.nowpayments_wallet_id);
});

test('a repeat with no money is refused rather than stored as a zero deposit', async () => {
    // `deposits.amount` carries CHECK (amount > 0), so storing this would abort the surrounding
    // transaction with a constraint violation instead of a decision. A callback with no value has
    // nothing to credit, and saying so is what lets the caller answer the provider honestly.
    for (const [label, usdAmount] of [
        ['absent', undefined],
        ['zero', 0],
        ['negative', -5],
        ['not a number', 'abc']
    ]) {
        const { result, statements } = await withFakeDb(
            (service) => service.openRepeatDeposit(wallet, {
                providerPaymentId: 'pay_repeat_2',
                usdAmount,
                coinAmount: 0.1432
            }),
            { 'INSERT INTO deposits': { rows: [{ id: 91 }], rowCount: 1 } }
        );

        assert.equal(result.ok, false, `a ${label} USD amount was accepted`);
        assert.match(result.reason, /no positive USD amount/);
        assert.equal(statements.length, 0, `a ${label} USD amount reached the database`);
    }
});

test('a conflict that reads back nothing is surfaced, never papered over with a guess', async () => {
    // Returning an id we do not have would credit the wrong deposit. Inventing one is worse than
    // reporting the problem, because the caller has to be able to tell "credited" from "unknown".
    const { result } = await withFakeDb(
        (service) => service.openRepeatDeposit(wallet, {
            providerPaymentId: 'pay_repeat_2',
            usdAmount: 25,
            coinAmount: 0.1432
        }),
        {
            'INSERT INTO deposits': { rows: [], rowCount: 0 },
            'SELECT id FROM deposits': { rows: [], rowCount: 0 }
        }
    );

    assert.equal(result.ok, false);
    assert.match(result.reason, /could not be read back/);
});

test('a repeat payment with no usable id is refused before any query', async () => {
    // Without a key there is nothing to deduplicate on, so the row could not be recognised on
    // redelivery and the second callback would credit again.
    for (const absent of [undefined, null, '', '  ', 'null']) {
        const { result, statements } = await withFakeDb(
            (service) => service.openRepeatDeposit(wallet, { providerPaymentId: absent, usdAmount: 25 }),
            { 'INSERT INTO deposits': { rows: [{ id: 91 }], rowCount: 1 } }
        );
        assert.equal(result.ok, false, `payment id ${JSON.stringify(absent)} was accepted`);
        assert.equal(statements.length, 0);
    }
});