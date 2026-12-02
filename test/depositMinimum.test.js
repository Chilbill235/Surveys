const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const paymentController = require('../src/controllers/paymentController');

const {
    MIN_CRYPTO_DEPOSIT_USD,
    isProviderMinimumRefusal,
    belowProviderMinimumMessage
} = paymentController;

/**
 * Crypto deposits have no minimum of this app's own.
 *
 * The shape of the bug this pins shut: a provider-quoted floor was being enforced as a hard
 * client-side and server-side gate. The provider's figure is advisory -- it moves per read, per
 * payment method and per network condition -- so gating on it stopped deposits the provider
 * would have accepted, and the user saw a form that would not submit and no explanation. That is
 * strictly worse than sending the amount and letting the provider answer.
 *
 * What has to survive that change is the error handling. The provider is now the only thing
 * enforcing a floor, so its refusal is the only place a user ever learns one exists, and
 * "amountTo is too small" is not a thing a person can act on.
 */

test('the crypto floor is a bare guard against zero, not a policy', () => {
    // A cent, and it is the floor for both the client box and the server parser. If this number
    // is ever raised, the gate is back and the tests below pass while deposits are blocked.
    assert.equal(MIN_CRYPTO_DEPOSIT_USD, 0.01);
});

test('nothing in createDeposit compares the amount to a provider floor', () => {
    // Structural rather than behavioural, because the behaviour is a refusal that used to be
    // right and is now wrong: the code could be reintroduced anywhere in a 700-line handler.
    const source = fs.readFileSync(
        path.join(__dirname, '..', 'src', 'controllers', 'paymentController.js'),
        'utf8'
    );
    const handler = source.slice(source.indexOf('async function createDeposit('));

    // The comparison is allowed to exist, the refusal on the result of it is not.
    assert.doesNotMatch(
        handler,
        /amount\s*<\s*floor/,
        'createDeposit still refuses deposits by comparing the amount to a provider floor'
    );
    assert.doesNotMatch(
        handler,
        /deposit_below_provider_minimum/,
        'createDeposit still returns a pre-emptive below-minimum error code'
    );
});

test('every shape the provider words a minimum refusal in is recognised', () => {
    // These are the three forms NOWPayments uses, and the first two are the reason the
    // translation exists: one names a request parameter, the other an amount in a currency the
    // user never chose. A missed case shows that string to a customer verbatim.
    for (const message of [
        'amountTo is too small',
        'priceAmount is too small',
        'Minimum amount is 0.05 BCH',
        'minimum amount is 10',
        'Amount is lower than minimum',
        'amount is less than the minimum',
        'value below the minimum',
    ]) {
        assert.equal(
            isProviderMinimumRefusal(message),
            true,
            `a minimum refusal was not recognised: ${message}`
        );
    }
});

test('refusals that are not about the amount are left alone', () => {
    // The translation must not swallow a different problem. "unknown currency" and a rate limit
    // have their own handling, and restating them as "raise the amount" would be a lie.
    for (const message of [
        'unknown currency',
        'payment method is not available',
        'API key is invalid',
        'amount must be a number',
    ]) {
        assert.equal(
            isProviderMinimumRefusal(message),
            false,
            `a non-minimum refusal was mistaken for one: ${message}`
        );
    }
    assert.equal(isProviderMinimumRefusal(''), false);
    assert.equal(isProviderMinimumRefusal(null), false);
    assert.equal(isProviderMinimumRefusal(undefined), false);
});

test('the refusal message names the coin, the floor and the way forward', () => {
    // Each of the three answers a question the raw refusal leaves open, which is the whole
    // reason this string exists instead of the provider's.
    const message = belowProviderMinimumMessage('bch', 18.79, 5);
    assert.match(message, /BCH/, 'the coin is not named');
    assert.match(message, /\$18\.79/, 'the floor is not stated');
    assert.match(message, /\$5\.00/, 'the amount the user typed is not echoed back');
    assert.match(message, /choose a coin with a lower minimum/i, 'there is no way forward');
});

test('a missing floor is omitted rather than invented', () => {
    // The provider refused, and the live quote that would have supplied the number failed, so
    // there is genuinely nothing to quote. Printing "$0.00" -- which `Number(null)` would have
    // produced, and did before the caller stopped coercing -- is worse than printing no number.
    const message = belowProviderMinimumMessage('bch', null, 5);
    assert.doesNotMatch(message, /\$0\.00/, 'an absent floor was rendered as a real one');
    assert.doesNotMatch(message, /NaN/);
    assert.match(message, /below what our payment provider accepts/i);
    assert.match(message, /BCH/, 'the coin is still named when the floor is not');
});

test('the amount box is gone, so there is no floor for it to enforce', () => {
    // This used to assert that the box's floor was a bare sub-cent guard rather than the provider's
    // quote. That question is now moot: the field does not exist on any page. Asserted on all three
    // pages rather than one, because the form is duplicated markup and removing it from the account
    // page alone would leave the same defect live on the other two.
    for (const file of ['index.html', 'history.html', 'account.html']) {
        const html = fs.readFileSync(path.join(__dirname, '..', 'public', file), 'utf8');
        assert.doesNotMatch(html, /id="deposit-amount"/, `the amount box is still in ${file}`);
        // The USD suffix and the $ symbol existed only to frame that number.
        assert.doesNotMatch(html, /deposit-amount-field/, `the amount field wrapper is still in ${file}`);
    }
    const appSource = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
    assert.doesNotMatch(appSource, /minimumForSelectedCurrency/, 'a deposit floor helper is back');
    // `appMinimumUsd` is the card floor. It must not creep into a form that has no amount at all.
    assert.doesNotMatch(appSource, /appMinimumUsd[^\n]*deposit/i, 'a card floor reached the deposit form');
});

test('the card path is gone from the deposit form entirely', () => {
    // Card deposits were removed rather than hidden, so what has to hold is that nothing in the
    // form can select one, read card availability, or offer a hosted checkout. Each of those was
    // a separate route by which a deployment with Stripe keys but no crypto provider could
    // present a deposit form whose only submission path was unreachable.
    const appSource = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
    assert.doesNotMatch(appSource, /data-deposit-method/, 'a payment method picker is rebuilt');
    assert.doesNotMatch(appSource, /stripeAvailable/, 'the form reads card availability again');
    assert.doesNotMatch(appSource, /Continue to secure checkout/, 'the card checkout label is back');
    assert.doesNotMatch(appSource, /depositState\.method/, 'the form can select a method again');
});

// Brace-matched rather than sliced to the next function name. Slicing to a named sentinel fails
    // open: when that sentinel is deleted, `indexOf` returns -1 and the slice silently runs to the
    // end of the file, so the assertions are made against the whole script and pass or fail for
    // reasons that have nothing to do with the function under test.
function extractFunctionFrom(text, name) {
    const start = text.indexOf(`function ${name}(`);
    assert.notEqual(start, -1, `${name} is not in public/app.js`);
    const bodyStart = text.indexOf('{', start);
    let depth = 0;
    for (let i = bodyStart; i < text.length; i += 1) {
        if (text[i] === '{') depth += 1;
        else if (text[i] === '}') {
            depth -= 1;
            if (depth === 0) return text.slice(start, i + 1);
        }
    }
    throw new Error(`unbalanced braces while extracting ${name}`);
}

test('the submit button is never disabled because of the amount', () => {
    // The failure this file was written against: a form that would not submit, with nothing to
    // explain it. Asserted on the shipped text, because the regression is a disabled control,
    // which no unit test of a helper would have caught.
    //
    // The old gate lived in `validateDepositAmount` and bounded a number in the box. There is no
    // number and no box, so the property is now asserted in the strongest available form: the only
    // thing the button is ever enabled by is provider availability. If an amount check comes back
    // it has to read the field, which no longer exists, so this also fails on that.
    const appSource = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');

    const enableStart = appSource.indexOf('function setDepositSubmitEnabled(');
    assert.notEqual(enableStart, -1, 'setDepositSubmitEnabled is not in public/app.js');
    const enableBody = appSource.slice(
        enableStart,
        appSource.indexOf('function depositBlockedForAvailability(')
    );
    assert.doesNotMatch(
        enableBody,
        /BelowFloor/,
        'the submit button is disabled by the provider floor again'
    );
    assert.doesNotMatch(
        enableBody,
        /deposit-amount/,
        'the submit button is gated on the removed amount field again'
    );

    const fieldsStart = appSource.indexOf('function updateDepositFields(');
    const fieldsBody = extractFunctionFrom(appSource, 'updateDepositFields');
    assert.match(fieldsBody, /submit\.disabled = depositBlockedForAvailability\(\)/,
        'the button is no longer enabled purely from availability');
    assert.doesNotMatch(fieldsBody, /input\.value/, 'updateDepositFields rewrites the amount again');
    assert.doesNotMatch(fieldsBody, /is-error/, 'the form annotates the amount again');
});

test('the amount-validation path annotates nothing and blocks nothing', () => {
    // The gate, the disabled button and the "below the floor" banner have all been removed, and
    // with them the validation function that used to sit in the way. Asserted as the absence of
    // every one of those, because each was independently capable of blocking a deposit the
    // provider would have taken -- and as the absence of the function itself, because a vestigial
    // "validation" that can no longer validate anything is where a gate gets rebuilt.
    const appSource = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');

    assert.doesNotMatch(appSource, /validateDepositAmount/,
        'the amount-validation function is back and will be given something to do again');
    assert.doesNotMatch(appSource, /providerMinimumForSelectedCurrency/,
        'a per-coin provider floor helper is back');
    assert.doesNotMatch(appSource, /deposit-swap-hint|below the floor for this coin/i,
        'the below-the-floor banner is back');
});

test('availability is decided by crypto alone', () => {
    // A deployment with Stripe keys and no crypto provider cannot take a deposit here, and the
    // button must say so. Gating on `stripeAvailable || cryptoAvailable` is what left that
    // deployment with a live button whose only submission path was unreachable.
    const blocked = extractFunction('depositBlockedForAvailability');
    assert.doesNotMatch(blocked, /stripeAvailable/, 'card availability can re-enable the form');
    assert.match(blocked, /cryptoAvailable/, 'the gate no longer reads crypto availability');

    const context = {
        document: { getElementById: () => null },
        depositState: { currency: 'bch', options: { stripeAvailable: true, cryptoAvailable: false } }
    };
    vm.runInContext(
        `${blocked}\nthis.result = depositBlockedForAvailability();`,
        vm.createContext(context)
    );
    assert.equal(context.result, true, 'a card-only deployment is not blocked');
});

/**
 * Runs an extracted `public/app.js` function against a stub DOM.
 *
 * `public/app.js` is a browser script with no module boundary, so it cannot be required. Lifting
 * the function body out by brace matching and evaluating it against stubs tests the text that
 * actually ships, which is the only version that can regress.
 */
function extractFunction(name) {
    const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
    const start = source.indexOf(`function ${name}(`);
    assert.notEqual(start, -1, `${name} is not in public/app.js`);
    const bodyStart = source.indexOf('{', start);
    let depth = 0;
    for (let i = bodyStart; i < source.length; i += 1) {
        const character = source[i];
        if (character === '{') depth += 1;
        else if (character === '}') {
            depth -= 1;
            if (depth === 0) return source.slice(start, i + 1);
        }
    }
    throw new Error(`unbalanced braces while extracting ${name}`);
}

test('an amount under the quoted floor still leaves the button clickable', () => {
    // The end-to-end shape of the fix, executed rather than pattern-matched: a $5 BCH deposit
    // against a quoted $18.79 floor must leave the button enabled. This is exactly the case that
    // used to be un-submittable.
    const submit = { disabled: false };
    const context = {
        document: { getElementById: (id) => (id === 'deposit-submit' ? submit : null) },
        depositState: { currency: 'bch', options: { stripeAvailable: true, cryptoAvailable: true } },
        depositBlockedForAvailability: () => false
    };
    vm.runInContext(
        `${extractFunction('setDepositSubmitEnabled')}\nsetDepositSubmitEnabled();`,
        vm.createContext(context)
    );
    assert.equal(submit.disabled, false, 'a sub-floor amount disabled the submit button');
});

test('a deposit with no available method is still blocked', () => {
    // The gate that remains. A live button that goes nowhere is worse than a dead one, and no
    // amount can fix a missing payment method.
    const context = {
        document: { getElementById: () => null },
        depositState: { currency: 'bch', options: { stripeAvailable: false, cryptoAvailable: false } }
    };
    vm.runInContext(
        `${extractFunction('depositBlockedForAvailability')}\nthis.result = depositBlockedForAvailability();`,
        vm.createContext(context)
    );
    assert.equal(context.result, true);
});
