const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

/**
 * Telling someone when a deposit stopped being payable.
 *
 * Three states end a deposit without money in it, and all three used to be reported as one:
 *
 *   failed   the provider refused the payment
 *   expired  the address timed out before anything was sent
 *   unpaid   a deposit was created and never attached to a provider at all
 *
 * The `expired` status existed in the schema the whole time and was written by nothing. The
 * provider's `expired` response was folded into `failed` at the mapping layer, so the stored status
 * -- which is what `notifyDepositFailed` and `depositFailed` both *read* to decide their wording --
 * never said "expired" for anything. The expiry copy was written, and unreachable.
 *
 * Worse, the unpaid case was silent rather than wrong. `failOrphanedDeposits` closed those rows in
 * a single `UPDATE`, logged a count, and told nobody: no email, no bell entry. A user who lost
 * their connection mid-deposit came back to a row that had changed underneath them, with nothing
 * saying whether their money -- never sent -- was safe.
 *
 * The tests are about the mapping and about who gets told, because both halves have to hold. A
 * correct status that nothing announces is as useless as an announcement of the wrong status, and
 * the unpaid sweep was the first of the two.
 */

const ROOT = path.join(__dirname, '..');
const read = (...parts) => fs.readFileSync(path.join(ROOT, ...parts), 'utf8');

const depositCredit = require(path.join(ROOT, 'src', 'services', 'depositCredit'));
const reconciliationSource = read('src', 'services', 'depositReconciliation.js');
const depositEmailsSource = read('src', 'services', 'depositEmails.js');

test('a provider expiry is stored as expired, not as failed', () => {
    // The single line this file exists for. `expired` and `failed` are different facts with
    // different wording, and the stored status is the only thing that selects between them.
    assert.equal(depositCredit.targetStatusFor('expired'), 'expired');

    // And the two are genuinely distinct sets, so the answer cannot collapse back into one.
    assert.equal(depositCredit.targetStatusFor('failed'), 'failed');
    assert.equal(depositCredit.targetStatusFor('refunded'), 'failed');
    assert.ok(
        depositCredit.expiringProviderStatuses,
        'expiry has no set of its own and will be folded back into failure'
    );
    assert.ok(
        !depositCredit.expiringProviderStatuses.has('failed'),
        'a refused payment is being reported as an expiry'
    );
    assert.ok(
        !depositCredit.failingProviderStatuses.has('expired'),
        'an expiry is still in the failing set, so the more specific answer never wins'
    );
});

test('the other terminal provider statuses still map the way they always did', () => {
    // Guards the split above against over-reaching. Only expiry moved: a credit is still a credit
    // and an in-flight payment is still in flight.
    assert.equal(depositCredit.targetStatusFor('finished'), 'confirmed');
    assert.equal(depositCredit.targetStatusFor('partially_paid'), 'confirming');
    assert.equal(depositCredit.targetStatusFor('waiting'), 'confirming');
    assert.equal(depositCredit.targetStatusFor(''), 'confirming');
    assert.equal(depositCredit.targetStatusFor(null), 'confirming');
});

test('an expiry is announced, not only stored', () => {
    // `applyProviderOutcome` gates its notice on the target status. When expiry was stored as
    // `failed` that gate was correct by accident; now that expiry is its own status, a gate
    // mentioning only `failed` would store the row correctly and tell nobody -- the exact silent
    // case that made the unpaid sweep a bug in the first place.
    const outcome = /async function applyProviderOutcome\([\s\S]*?\n\}/.exec(reconciliationSource);
    assert.ok(outcome, 'applyProviderOutcome is gone');

    const notify = /if \(statusChanged[\s\S]*?\n {12}\}/.exec(outcome[0]);
    assert.ok(notify, 'the notice branch is gone');
    assert.match(
        notify[0],
        /targetStatus === 'failed' \|\| targetStatus === 'expired'/,
        'an expiry is stored but never announced'
    );

    // The flag is passed rather than left to be inferred, so the notification picks its own wording
    // from a value the caller already has instead of re-reading a column.
    assert.match(notify[0], /expired: targetStatus === 'expired'/);

    // Both halves: the email and the durable bell entry.
    assert.match(notify[0], /notifyDepositFailed\(/);
    assert.match(notify[0], /eventNotifications\.depositFailed\(/);
});

test('a partly-paid deposit is not closed by expiry either', () => {
    // The one outcome that destroys money. A partial payment left in an address that has timed out
    // is the *most* likely combination -- the customer sent some and never finished -- and it has
    // to reach a person rather than be closed unattended.
    assert.match(
        reconciliationSource,
        /if \(\(targetStatus === 'failed' \|\| targetStatus === 'expired'\) && hasUncreditedArrival/,
        'expiry closes deposits that already have money in them'
    );
});

test('a deposit never attached to a provider is announced rather than closed in silence', () => {
    // The unpaid case. `RETURNING` must carry the owner and the amount, because the notice is
    // written from what this statement returns rather than from a second query, and the caller has
    // neither value on its side.
    const sweep = /async function failOrphanedDeposits\([\s\S]*?\n\}/.exec(reconciliationSource);
    assert.ok(sweep, 'failOrphanedDeposits is gone');

    assert.match(sweep[0], /RETURNING id, user_id, amount/, 'the sweep does not return what a notice needs');
    assert.match(sweep[0], /notifyDepositFailed\(/, 'the orphan sweep tells nobody by email');
    assert.match(sweep[0], /eventNotifications\.depositFailed\(/, 'the orphan sweep writes no notification');

    // And the wording is expiry, not failure: a payment that was never attempted has not been
    // refused, and telling its owner it was is the same class of mistake as the Stripe one.
    assert.match(sweep[0], /expired: true/);

    // Stored as `expired` for the same reason.
    assert.match(sweep[0], /SET status = 'expired'/);
    assert.doesNotMatch(sweep[0], /SET status = 'failed'/);
});

test('an address that timed out with nothing sent is expired', () => {
    // The counterweight to the reused-deposit lookup in `paymentController`, which treats a
    // deposit as reusable while it is unexpired. Nothing wrote `expires_at` past, so a forgotten
    // deposit stayed open forever: live address, live countdown, never announced, and handed back
    // to the next request for that asset.
    const sweep = /async function expireUnpaidDeposits\([\s\S]*?\n\}/.exec(reconciliationSource);
    assert.ok(sweep, 'expireUnpaidDeposits is gone');
    assert.match(sweep[0], /notifyDepositFailed\(/);
    assert.match(sweep[0], /eventNotifications\.depositFailed\(/);
    assert.match(sweep[0], /expired: true/);

    // Every gate is load-bearing, and each is asserted by name because dropping one is the
    // difference between closing a forgotten deposit and closing somebody's money.
    for (const [gate, why] of [
        ['expires_at IS NOT NULL', 'a deposit with no deadline would be closed on a guess'],
        ['expires_at < NOW\\(\\)', 'the address is not actually past its deadline'],
        ['credited_at IS NULL', 'a sweep racing a webhook could close a deposit that just paid'],
        ['actually_paid IS NULL', 'a partial payment would be closed with nobody told'],
        ['tx_hash IS NULL', 'money on chain would be left with no row pointing at it'],
        ["status IN \\('pending', 'confirming'\\)", 'a settled deposit would be reopened as expired']
    ]) {
        assert.match(sweep[0], new RegExp(gate), `the expiry sweep lost a gate: ${why}`);
    }

    // One statement rather than a read loop, so the check and the write cannot be interleaved by
    // a second sweep running at the same moment.
    assert.match(sweep[0], /UPDATE deposits d/, 'the expiry sweep is not a single statement');
});

test('both closing sweeps run on a background sweep and not on a targeted lookup', () => {
    // A webhook asking about one deposit must not close and email a hundred unrelated ones. The
    // guard is `depositId === null`, and both sweeps have to sit inside it.
    // Sliced by index rather than by a lazy brace match. The engine has a `for` loop and two `try`
    // blocks, so "up to the first line that is just a brace" stops three quarters of the way in
    // -- and the guard being asserted is the last thing in the function. Going to the export block
    // is unambiguous, and `require`d paths are not involved so there is no resolve question.
    const engineStart = reconciliationSource.indexOf('async function reconcilePendingDeposits');
    const engineEnd = reconciliationSource.indexOf('module.exports');
    assert.ok(engineStart > 0 && engineEnd > engineStart, 'reconcilePendingDeposits is gone');
    const engine = reconciliationSource.slice(engineStart, engineEnd);

    // The guard closes at four spaces, same depth as the `if`.
    const guard = /if \(depositId === null\)\s*\{[\s\S]*?\n {4}\}/.exec(engine);
    assert.ok(guard, 'the targeted-lookup guard is gone');
    assert.match(guard[0], /failOrphanedDeposits\(/, 'the orphan sweep escaped the guard');
    assert.match(guard[0], /expireUnpaidDeposits\(/, 'the expiry sweep escaped the guard');

    // And a failure in one does not stop the other, nor abort the sweep.
    assert.match(
        guard[0],
        /Orphaned deposit cleanup failed/,
        'an orphan-sweep failure is not contained'
    );
    assert.match(guard[0], /Unpaid deposit expiry sweep failed/);
});

test('a notice failure never rolls back the close', () => {
    // The deposits are already committed by the time either notice is written. An email provider
    // that is slow or down must not hold the sweep open, and a rejection may cost a notice and
    // nothing else -- the row is closed either way, which is the correct outcome: the address is
    // dead whether or not we managed to say so.
    for (const name of ['failOrphanedDeposits', 'expireUnpaidDeposits']) {
        const sweep = new RegExp(`async function ${name}\\([\\s\\S]*?\\n\\}`).exec(reconciliationSource);
        assert.ok(sweep, `${name} is gone`);

        const notices = [...sweep[0].matchAll(/notifyDepositFailed\(\{ depositId: row\.id \}\)\.catch\(/g)];
        assert.ok(notices.length > 0, `${name} awaits or omits the notice's failure handler`);
        // The `.catch` is the whole assertion: an unhandled rejection here would be an unhandled
        // rejection in the cron, which is how a sweep stops running entirely.
        assert.doesNotMatch(sweep[0], /await notifyDepositFailed\(/, `${name} awaits a mail send`);
    }
});

test('the expiry wording is selected from the stored status, not passed by the caller', () => {
    // `notifyDepositFailed` reads the row itself so that a sweep and a callback produce the same
    // message. That only works if the status is stored -- and it is the reason the mapping fix
    // above was necessary rather than cosmetic.
    const notify = /async function notifyDepositFailed\([\s\S]*?\n\}/.exec(depositEmailsSource);
    assert.ok(notify, 'notifyDepositFailed is gone');
    assert.match(notify[0], /SELECT d\.id, d\.provider[\s\S]*d\.status/, 'the notice does not read the status');
    assert.match(
        notify[0],
        /expired: String\(deposit\.status \|\| ''\)\.toLowerCase\(\) === 'expired'/,
        'the expiry wording is not driven by the stored status'
    );
});

test('the email for an expiry says what actually happened', () => {
    // The copy is the deliverable here. An expiry that reads "could not be completed" describes a
    // rejection that never happened, and it is the sentence a user forwards to support.
    const email = /async function sendDepositFailedEmail\([\s\S]*?\n\}/.exec(depositEmailsSource);
    assert.ok(email, 'sendDepositFailedEmail is gone');

    assert.match(
        email[0],
        /expired\s*\?\s*\n?\s*'The payment address expired before the full amount was received\.'/,
        'the expiry has no sentence of its own'
    );

    // The reassurance is the part that stops a routine lapse becoming a chargeback, so it must be
    // unconditional rather than living inside the failure branch.
    assert.match(
        email[0],
        /they were not credited to your account/,
        'the notice does not say the money was never taken'
    );
});