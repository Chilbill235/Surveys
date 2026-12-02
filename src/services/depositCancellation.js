const pool = require('../config/db');
const eventNotifications = require('./eventNotifications');

/**
 * User-initiated cancellation of a deposit.
 *
 * The withdrawal side of this lives in `withdrawalResolution.js` and the two are not
 * interchangeable, so the difference is worth stating before the code rather than after it.
 *
 * A withdrawal holds money: requesting one debits the balance immediately and pays out later, so
 * cancelling it means putting that money back, which is a ledger write and a balance write that
 * have to agree with each other. That is why it lives in a transaction with a `refund` row keyed on
 * the withdrawal id, and why a second attempt collides with the first instead of paying twice.
 *
 * A deposit holds nothing. No balance is debited when a deposit row is created, so cancelling one
 * is a single status write and there is no money to move. It is still worth having, for the reason
 * the person pressing the button cares about: a deposit address they are not going to use should
 * stop being the address their history says to send to. Cancelling also ends the reused-deposit
 * behaviour in `paymentController` -- a cancelled row is no longer `pending`, so the next request
 * for that asset mints a fresh address instead of handing back one that has been abandoned.
 *
 * The status it moves to is `cancelled`, added by migration 034 rather than borrowed. `expired` was
 * the tempting reuse and it is wrong: the deposit did not lapse, the user stopped it, and the
 * difference is exactly what the "your deposit expired" notice and email are about. A cancelled
 * row must not arm either of those.
 *
 * What cancelling deliberately does *not* do is stop a payment that is already in motion. The gate
 * below refuses the moment the provider has seen anything at all. A user who sends 0.2 SOL to an
 * address and then presses Cancel has not cancelled anything -- the money is moving and will be
 * credited when it lands -- and a status flip that said `cancelled` would be a lie about money
 * that exists. So `confirming`, `confirmed`, `failed` and `expired` all refuse, each with its own
 * sentence, and only `pending` with no provider signal at all succeeds.
 */

/** Statuses a user can no longer undo, and what they mean for their balance. */
const SETTLED_STATUSES = new Set(['confirmed']);
/**
 * Terminal, and specifically "it will never change again".
 *
 * `cancelled` belongs here, not in the settled set, and that is the whole reason it needs saying:
 * a user who cancels twice should be told the deposit is already closed rather than that their
 * payment is being verified. The second press is not a payment in motion -- it is the same row,
 * already handled, and answering it with the `payment-underway` refusal would tell someone their
 * money is moving when they just stopped it themselves.
 */
const TERMINAL_STATUSES = new Set(['failed', 'expired', 'cancelled']);

/**
 * The gate, as data, so the SQL that computes `cancellable` for the list and this function that
 * enforces it cannot drift apart.
 *
 * Expressed as column predicates rather than as a status list alone, because `pending` on its own
 * is not enough: a provider webhook can write `tx_hash` or `actually_paid` before it moves the
 * status, and a row that has seen money must not be cancelable even for the moment in between.
 *
 * The list route and this function build the same expression. The list shows the button from the
 * SQL; this decides whether the request is honoured. If they ever disagree the failure is a user
 * pressing a button that refuses, not a double credit -- the row lock below is the real guarantee.
 */
const CANCELLABLE_PREDICATE = `status = 'pending'
       AND credited_at IS NULL
       AND tx_hash IS NULL
       AND actually_paid IS NULL
       AND underpaid_at IS NULL
       AND provider_payment_id IS NULL`;

/**
 * Why a deposit could not be cancelled, for the caller's message.
 *
 * Split from the SQL on purpose: the user-facing refusals need words ("your payment is being
 * verified") rather than a column value, and `already-pending` is not an answer anyone can act on.
 */
const CANCEL_REFUSALS = {
    'not-found': { status: 404, error: 'That deposit does not exist.' },
    'already-confirmed': {
        status: 409,
        error: 'This deposit has already been credited, so it cannot be cancelled.'
    },
    'already-resolved': {
        status: 409,
        error: 'This deposit has already been closed.'
    },
    // The one refusal that is genuinely awkward, and the one worth writing carefully. The user
    // pressed Cancel, and the truthful answer is: it may already be too late. Saying "cancelled"
    // would suggest the money is stopped; saying nothing would leave them watching an address
    // they believe is closed. So it names the state and points at the one thing that can settle it.
    'payment-underway': {
        status: 409,
        error: 'This payment has already been sent and is being verified, so it cannot be '
            + 'cancelled. If it does not complete, your balance is unaffected and a new deposit '
            + 'can be started.'
    }
};

/** Maps a row's state onto a refusal key. Shared by the route's fallback and this module. */
function refusalFor(status, hasProviderSignal) {
    if (SETTLED_STATUSES.has(status)) return 'already-confirmed';
    if (TERMINAL_STATUSES.has(status)) return 'already-resolved';
    if (hasProviderSignal || status === 'confirming') return 'payment-underway';
    return null;
}

/**
 * Cancels one of the caller's own deposits.
 *
 * @param {number} depositId
 * @param {number} userId
 * @returns {Promise<{changed: boolean, reason?: string, deposit?: object}>}
 */
async function cancelDepositByUser(depositId, userId) {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        // Locked for the rest of the transaction, scoped to the owner. A provider webhook that
        // confirms this deposit at the same moment blocks here until this commits and then finds
        // `status = 'cancelled'`; without the lock the two interleave and a deposit can end up
        // both cancelled and credited, with the credit landing on a row the history calls dead.
        const row = await client.query(
            `SELECT id, user_id, amount, asset_code, status, credited_at, tx_hash,
                    actually_paid, underpaid_at, provider_payment_id
               FROM deposits
              WHERE id = $1 AND user_id = $2
              FOR UPDATE`,
            [depositId, userId]
        );

        if (row.rows.length === 0) {
            await client.query('COMMIT');
            return { changed: false, reason: 'not-found' };
        }

        const deposit = row.rows[0];
        const hasProviderSignal = Boolean(
            deposit.credited_at || deposit.tx_hash || deposit.actually_paid
            || deposit.underpaid_at || deposit.provider_payment_id
        );
        const refusal = refusalFor(deposit.status, hasProviderSignal);
        if (refusal) {
            await client.query('COMMIT');
            return { changed: false, reason: refusal, deposit };
        }

        // `failed` and `expired` are handled above, so the only status that reaches this line is
        // `pending` with no provider signal -- but the WHERE clause repeats the whole gate anyway.
        // That redundancy is the point: the decision above reads the row under a lock, and this
        // statement re-asserts the same conditions against the same lock. If the two ever diverge
        // the UPDATE matches nothing and the caller is told nothing changed, rather than writing a
        // status the caller did not authorise.
        const updated = await client.query(
            `UPDATE deposits
                SET status = 'cancelled',
                    cancelled_at = NOW(),
                    updated_at = NOW()
              WHERE id = $1
                AND user_id = $2
                AND (${CANCELLABLE_PREDICATE})`,
            [depositId, userId]
        );

        if (updated.rowCount === 0) {
            // Unreachable while the lock above holds, and kept anyway so a future edit to the gate
            // fails as a refusal rather than as a silent success.
            await client.query('COMMIT');
            return { changed: false, reason: 'payment-underway', deposit };
        }

        await client.query('COMMIT');

        // After the commit, and not awaited. The deposit is already closed and nothing about it
        // depends on this succeeding, so a failure to record the notice must not surface as a
        // failed cancellation -- which would tell the reader their deposit is still open when it
        // is not, the one answer worse than the missing notice.
        eventNotifications.depositCancelled({
            userId,
            depositId,
            amount: deposit.amount
        });

        return { changed: true, deposit: { ...deposit, status: 'cancelled' } };
    } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
    } finally {
        client.release();
    }
}

module.exports = {
    CANCELLABLE_PREDICATE,
    CANCEL_REFUSALS,
    cancelDepositByUser,
    refusalFor
};