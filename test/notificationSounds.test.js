const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

/**
 * The tone that plays when money moves, and the two things that must not happen when it does.
 *
 * `soundShapeFor` is pulled out of the real file and run, rather than checked with a regex. The
 * property worth protecting is that a credit and a debit sound different, and that an event with
 * no shape is silent -- and only running it says that. A regex can match the words "credit" and
 * "debit" appearing anywhere in the file, including in a comment explaining why they differ.
 */

const publicDirectory = path.join(__dirname, '..', 'public');
const soundsJs = fs.readFileSync(path.join(publicDirectory, 'sounds.js'), 'utf8');
const appJs = fs.readFileSync(path.join(publicDirectory, 'app.js'), 'utf8');

/** Evaluates the file's pure helpers with a stub browser around them. */
function loadSounds() {
    const context = {
        window: { AudioContext: function AudioContext() { return {}; } },
        localStorage: { getItem: () => null, setItem: () => {} },
        console,
    };
    context.globalThis = context;
    vm.createContext(context);
    // Only the pure table and its mapping. `AudioContext` is not implemented, so any code path
    // that actually tried to make a sound would throw -- which is the correct behaviour for a
    // test that is about which shape is chosen, not about making one.
    vm.runInContext(
        `${soundsJs}`,
        context,
        { timeout: 1000 }
    );
    return context;
}

test('a credit and a debit are different sounds', () => {
    const { soundShapeFor } = loadSounds();

    const credit = soundShapeFor('deposit', 'success');
    const debit = soundShapeFor('withdrawal', 'success');

    assert.ok(credit && debit, 'one of the two directions produced no sound');
    assert.notDeepEqual(credit, debit, 'money arriving and money leaving sound the same');

    // Direction, not just difference. The credit rises and the debit falls, because a reader
    // with their eyes on another window has to be able to tell the two apart without a label --
    // an ascending interval reads as arrival and a descending one as departure, and that is the
    // whole reason the table is two numbers rather than one.
    assert.ok(credit[1] > credit[0], 'a credit does not rise');
    assert.ok(debit[1] < debit[0], 'a debit does not fall');

    // Both are the same rhythm, so the reader learns one gesture rather than four.
    assert.equal(credit.length, debit.length);
});

test('a reward and a deposit sound alike, because both are money arriving', () => {
    const { soundShapeFor } = loadSounds();
    assert.deepEqual(soundShapeFor('reward', 'success'), soundShapeFor('deposit', 'success'));
});

test('a refund sounds like a debit, not like a credit', () => {
    // A refund is money going back to the balance. It is the opposite direction, and if it were
    // given the arrival sound then the one event a reader most wants to hear -- their money came
    // back -- would be indistinguishable from the one they least want to hear, a new deposit.
    const { soundShapeFor } = loadSounds();
    assert.deepEqual(soundShapeFor('refund', 'success'), soundShapeFor('withdrawal', 'success'));
    assert.notDeepEqual(soundShapeFor('refund', 'success'), soundShapeFor('deposit', 'success'));
});

test('a failure is its own shape, in both directions', () => {
    // "It did not happen" is not a direction. It gets one flat falling pair rather than reusing
    // the debit, so a failed withdrawal is not mistaken for one that worked.
    const { soundShapeFor } = loadSounds();
    const failed = soundShapeFor('withdrawal', 'error');
    assert.ok(failed, 'a failure produced no sound');
    assert.notDeepEqual(failed, soundShapeFor('withdrawal', 'success'));
    assert.notDeepEqual(failed, soundShapeFor('deposit', 'success'));
});

test('an event with no shape is silent', () => {
    // Silence is better than a tone that means something else. A reader who has learned "two
    // rising notes" means a credit would be actively misled by an event this table has never
    // heard of, and every new category someone adds would start making that noise.
    const { soundShapeFor } = loadSounds();
    assert.equal(soundShapeFor(null, 'info'), null);
    assert.equal(soundShapeFor('something-new', 'info'), null);
    assert.equal(soundShapeFor('', ''), null);
});

test('sound is off until the reader asks for it', () => {
    // A sound nobody turned on gets muted the first time it fires and never heard again, so the
    // default is silence and the toggle is the thing that starts it.
    const source = soundsJs;
    assert.match(source, /const SOUND_DEFAULT_ON = false;/,
        'sound is on by default, which is not a default anyone chose');
    assert.match(source, /if \(!soundEnabled\) return;/,
        'the preference is not consulted before playing');
});

test('the sound is wired to the one place a notification is recorded', () => {
    // Not at the four callers. A sound added per caller is a sound that has to be remembered in
    // four places, and the one that gets forgotten is the one nobody notices until a reader says
    // deposits stopped making a noise.
    const push = /function pushNotification\([\s\S]*?\n\}/.exec(appJs);
    assert.ok(push, 'pushNotification is gone');
    assert.match(push[0], /playNotificationSound\(/,
        'a recorded notification does not sound');
});

test('every page that carries the settings dialog carries the toggle and the script', () => {
    // The checkbox without the script is a control that saves nothing, and the script without
    // the checkbox is code no page can reach. Asserted per page rather than for one of them,
    // because the dialog is duplicated four times and the last time a setting was added it went
    // on some of them.
    for (const page of ['index', 'home', 'account', 'history']) {
        const html = fs.readFileSync(path.join(publicDirectory, `${page}.html`), 'utf8');
        if (!html.includes('id="wallet-settings"')) {
            // A page without the dialog does not need the toggle. It still needs the script if
            // `pushNotification` can run there, which it can on every page that loads `app.js`.
            continue;
        }
        assert.match(html, /id="wallet-sounds"/, `${page}.html has no sounds toggle`);
        assert.match(html, /<script src="\/sounds\.js" defer><\/script>/,
            `${page}.html does not load sounds.js`);
    }
});

test('a demo reward is recorded but not announced with a toast', () => {
    // Completing a survey is one click, so a reader working through a catalogue can earn four in
    // a minute and get four full-width toasts stacked over the page they are trying to read --
    // each one styled as a balance change. The bell keeps the record; the toast interrupts.
    const push = /function pushNotification\([\s\S]*?\n\}/.exec(appJs);
    const ledger = /transaction_type !== 'conversion'[\s\S]*?\n    \}/.exec(appJs);
    assert.ok(ledger, 'the ledger announcement loop is gone');
    assert.match(ledger[0], /if \(!isDemo\) \{\s*showToast\(/,
        'a demo reward still raises a toast');
    assert.match(ledger[0], /pushNotification\(/,
        'a demo reward is no longer recorded in the bell');
    assert.ok(push);
});
