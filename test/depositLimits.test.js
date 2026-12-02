const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

/**
 * The deposit form must not enforce the payment provider's minimum.
 *
 * The bug this pins shut, and it had three separate parts in the browser:
 *
 *   1. `syncDepositPresets` disabled every preset under the provider's floor. Measured on the
 *      live account, the provider quotes ~$18.74 for every coin while the presets are $5/$10/
 *      $25/$50 -- so a form where most one-tap options could not be pressed.
 *   2. `settleDepositAmountToPayable` silently rewrote the amount box to the provider's floor
 *      whenever it was not focused. The user typed $10 and the box said $18.74 with no
 *      explanation, on every currency change and every time the dialog opened.
 *   3. `updateDepositSwapOffer` put a "below the floor for this coin" banner above the button,
 *      permanently, because the floor applied to every coin on this account.
 *
 * Together those made a deposit form that either would not submit or silently charged the user
 * more than they entered. The provider is the only party that knows what it will accept, its
 * figure moves between reads, and `paymentController` already translates its refusal into a
 * sentence with a number in it -- so the form's job is to let the user press the button.
 *
 * `public/app.js` is a browser script with no module boundary, so it cannot be required. The
 * function body is lifted out of the file by brace matching and evaluated against stubs, which
 * tests the text that actually ships.
 */

const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');

/** Extracts a named function declaration from the script by matching braces from its body. */
function extractFunction(name) {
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

test('the provider minimum is not read anywhere in the deposit form', () => {
    // Structural, because the failure mode is a re-added gate rather than a wrong number. Any
    // helper named for a provider floor is the thing that comes back, so this asserts on the
    // absence of the concept rather than on one particular comparison.
    assert.doesNotMatch(
        source,
        /providerMinimumForSelectedCurrency/,
        'a per-coin provider floor helper is being read by the deposit form again'
    );
    assert.doesNotMatch(
        source,
        /settleDepositAmountToPayable/,
        'the amount box is being rewritten to the provider floor again'
    );
    assert.doesNotMatch(
        source,
        /cheapestCurrencyAccepting/,
        'the "use a cheaper coin" offer is being rebuilt'
    );
});

test('there is no amount box to rewrite, on any page', () => {
    // The bug this file was written against could only happen to a control that holds a figure:
    // a helper moved the box to the provider's quoted floor and the user typed something else. The
    // amount field is gone, so the class of defect has nowhere to occur.
    //
    // Asserted on the markup and on the script together, because either alone is half the claim:
    // an input left in the markup is dead weight, and a script still reading it would throw on a
    // missing element. Both are things a later edit could reintroduce one at a time.
    for (const file of ['index.html', 'history.html', 'account.html']) {
        const html = fs.readFileSync(path.join(__dirname, '..', 'public', file), 'utf8');
        assert.doesNotMatch(html, /id="deposit-amount"/, `#deposit-amount is still in ${file}`);
        assert.doesNotMatch(html, /id="deposit-max"/, `#deposit-max is still in ${file}`);
        assert.doesNotMatch(html, /data-deposit-amount/, `presets are still in ${file}`);
        assert.doesNotMatch(html, /amount-presets/, `the preset row is still in ${file}`);
    }

    // Nothing left behind that reads the removed controls. A `getElementById` of a deleted id
    // returns null and is harmless; a bare call to a deleted function is a ReferenceError, and it
    // would fire on the first deposit rather than on load, where it is hardest to trace back.
    assert.doesNotMatch(source, /minimumForSelectedCurrency/, 'the box floor helper is back');
    assert.doesNotMatch(source, /maximumForSelectedCurrency/, 'the box ceiling helper is back');
    assert.doesNotMatch(source, /syncDepositPresets/, 'the preset sync is back');
    assert.doesNotMatch(source, /setMaximumDepositAmount/, 'the Max handler is back');
    assert.doesNotMatch(source, /clampDepositAmountToRange/, 'the range clamp is back');
});

test('the deposit request sends no amount', () => {
    // The load-bearing assertion in this file. A number typed into a form that no longer has one
    // would be stored as the figure the deposit is credited for, and a user who sent a different
    // amount would have their deposit refused by the webhook with no way to recover it. So what
    // the form actually puts on the wire is checked, not just what the markup contains.
    const create = extractFunction('createDeposit');
    assert.match(
        create,
        /method:\s*'crypto'/,
        'the deposit is no longer sent as a crypto deposit'
    );
    assert.doesNotMatch(
        create,
        /\bamount\s*:/,
        'the deposit request still sends an amount, which would bind the credit to it'
    );
    assert.doesNotMatch(
        create,
        /deposit-amount/,
        'the deposit request still reads the removed amount input'
    );
});

test('the receipt never tells the user to send an exact amount', () => {
    // The dangerous direction: a permanent address serves every figure sent to it, so printing
    // any figure beside it tells the user to send something the deposit is not credited for.
    const instructions = extractFunction('renderDepositInstructions');
    assert.doesNotMatch(instructions, /Send exactly/, 'the receipt still instructs an exact amount');
    assert.match(
        instructions,
        /Send any amount of/,
        'the receipt does not say that any amount is accepted'
    );
});

test('the "below the floor" banner is gone from the markup and the stylesheet', () => {
    // It could only ever have appeared on this account: the provider quotes ~$18.74 for every
    // coin, so any amount under that showed a permanent warning above the submit button. The
    // element and its two rules are removed rather than left behind hidden, because a rule with
    // no element is a trap for the next person editing either file.
    for (const file of ['index.html', 'history.html']) {
        const html = fs.readFileSync(path.join(__dirname, '..', 'public', file), 'utf8');
        assert.doesNotMatch(html, /deposit-swap-hint/, `#deposit-swap-hint is still in ${file}`);
    }
    const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'style.css'), 'utf8');
    assert.doesNotMatch(css, /\.swap-hint/, 'the .swap-hint rule is still in style.css');
    assert.doesNotMatch(css, /\.swap-button/, 'the .swap-button rule is still in style.css');
    assert.doesNotMatch(source, /updateDepositSwapOffer/, 'the no-op hiding function is still called');
});

test('no minimum or maximum is displayed anywhere on the deposit form', () => {
    // The form used to carry three separate statements about the provider's range: "No minimum
    // set by us. Maximum $5,000.00." under the amount box, "(from $18.58, up to $5,000.00)"
    // against every coin in the picker, and "Our minimum is any amount for BCH." below it.
    //
    // All three are gone, and this asserts their absence from the shipped script and markup
    // rather than rewording them. The figure behind them is the provider's quoted floor, which
    // moves between reads, is not the number that decides acceptance, and is not the number the
    // amount box enforces -- so stating it was never true. The provider is asked at payment
    // creation and its refusal comes back as a sentence with the figure in it.
    for (const file of ['index.html', 'history.html', 'account.html']) {
        const html = fs.readFileSync(path.join(__dirname, '..', 'public', file), 'utf8');
        assert.doesNotMatch(html, /deposit-amount-hint/, `#deposit-amount-hint is still in ${file}`);
        assert.doesNotMatch(html, /deposit-coin-summary/, `#deposit-coin-summary is still in ${file}`);
        assert.doesNotMatch(html, /callback-warning/, `#callback-warning is still in ${file}`);
        assert.doesNotMatch(html, /data-deposit-method/, `a card/method picker is still in ${file}`);
    }

    assert.doesNotMatch(source, /No minimum set by us/, 'the amount hint copy is still in app.js');
    assert.doesNotMatch(source, /Our minimum is/, 'the coin summary copy is still in app.js');
    assert.doesNotMatch(source, /updateDepositAmountHint/, 'the amount hint is still populated');
    assert.doesNotMatch(source, /updateCoinSummary/, 'the coin summary is still populated');
    assert.doesNotMatch(source, /callback-warning/, 'the unreachable-callback warning is still shown');
    assert.doesNotMatch(source, /stripeAvailable/, 'the form still reads card availability');
});

test('the coin picker lists the coin and nothing else', () => {
    // "Bitcoin Cash (BCH) (from $18.58, up to $5,000.00)" put a figure in front of the customer
    // that read as a hard limit, was not the one the amount box enforced, and -- at ~$18.58 for
    // every coin on this account -- sat above the $5/$10/$25/$50 presets. Asserted as the absence
    // of the range builder so it cannot come back as a differently-worded one.
    const loadOptions = extractFunction('loadDepositOptions');
    assert.doesNotMatch(loadOptions, /`from /, 'the picker prefixes a "from $X" minimum again');
    assert.doesNotMatch(loadOptions, /up to /, 'the picker suffixes a "up to $X" maximum again');
    assert.match(
        loadOptions,
        /option\.textContent = cryptoCurrencyNames\[currency\]/,
        'the picker no longer shows the coin name'
    );
});

test('the submit button asks for an address, not a checkout', () => {
    // The label is the only statement of what pressing it does, and the card path it used to
    // branch to sent the customer to a hosted checkout page that no longer exists in this app.
    for (const file of ['index.html', 'history.html', 'account.html']) {
        const html = fs.readFileSync(path.join(__dirname, '..', 'public', file), 'utf8');
        assert.doesNotMatch(html, /Continue to secure checkout/, `${file} still offers a card checkout`);
        assert.match(html, /Generate crypto payment address/, `${file} is missing the address button label`);
    }
});

test('the default coin selection opens on the cheapest one', () => {
    // Not enforcement: the sort only chooses which coin is pre-selected, and a cheap coin is
    // simply the friendlier default. Kept because it was a real improvement and there is no
    // reason to lose it while removing the gates.
    const loadOptions = extractFunction('loadDepositOptions');
    assert.match(loadOptions, /sort\(/, 'the coin list is no longer sorted by floor');
    assert.match(loadOptions, /options\.minimums/, 'the sort no longer reads the provider floors');
});