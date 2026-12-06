const { recordInBackground } = require('./notificationService');

/**
 * Money events, as durable notifications.
 *
 * Every one of these is a moment where the reader's balance or their money-in-transit changed for a
 * reason the product should explain. The email for each already existed; this is the in-app half,
 * and it is deliberately a separate record from the email because they answer different questions
 * and have different lifetimes -- an email is a receipt you can forward to support, a notification
 * is a live status with a read flag.
 *
 * The copy lives here rather than at the call sites for the reason the client derives notification
 * destinations instead of storing them: one place decides what a credited deposit is called, so two
 * paths that fire it cannot disagree. The deposit credit is written by the provider webhook, by
 * the reconciliation sweep and by an operator retry, and those three are exactly the kind of code
 * that drifts.
 *
 * `recordId` is what makes the notification deduplicate and what makes it navigable. It is the id
 * of the record, not of the notification, so "which deposit is this about" survives every future
 * change to how the row is stored.
 *
 * None of these throw. They are all `recordInBackground`, because the money has already moved by
 * the time any of them runs: a failed insert must not roll back a credit that is already committed.
 */

/**
 * A deposit that landed.
 *
 * `href` is left null on purpose. The client derives the destination from the category and the
 * record id, so the link is computed against today's history-row rules rather than against whatever
 * they were when the deposit credited. A stored href is a cached answer that goes stale silently.
 *
 * The coin side is optional because not every caller observes it. When it is present the message
 * names what the customer actually sent, which is the difference between "$310 was credited" and
 * "0.0042 BTC arrived and was credited as $310".
 */
function depositCredited({ userId, depositId, amount, creditedAt = null, assetCode = null, actuallyPaid = null, network = null }) {
    const coin = String(assetCode || '').trim().toUpperCase();
    const coinAmount = Number(actuallyPaid);
    const networkText = network && String(network).trim().toUpperCase() !== coin
        ? ` on ${String(network).trim()}`
        : '';
    const coinText = coin && Number.isFinite(coinAmount) && coinAmount > 0
        ? `${formatCoin(coinAmount)} ${coin}${networkText} arrived and was credited as $${format(amount)}.`
        : `Your deposit of $${format(amount)} has been added to your balance.`;
    return recordInBackground({
        userId,
        category: 'deposit',
        recordId: depositId,
        tone: 'success',
        title: 'Deposit credited',
        message: coinText,
        href: null,
        creditedAt
    });
}

/**
 * A payment has been seen at the deposit address but is not yet confirmed.
 *
 * This is deliberately not the old `deposit_processing` notice. That category was written for
 * any callback carrying an `actually_paid` field, including a zero-valued `waiting` callback and
 * the same callback again when the payment finished -- which made the bell announce a deposit
 * before it existed and then announce it twice at the moment it credited. A detection is a real
 * event only once a positive amount has arrived, and it is its own category so the later stages
 * cannot be swallowed by the notification deduplication index.
 */
function depositDetected({ userId, depositId, amount, assetCode = null, actuallyPaid = null, network = null }) {
    return recordInBackground({
        userId,
        category: 'deposit_detected',
        recordId: depositId,
        tone: 'info',
        title: 'Deposit detected',
        message: `${describeArrival({ amount, assetCode, actuallyPaid, network })} Waiting for blockchain confirmation.`
    });
}

/**
 * The provider has confirmed the payment on-chain, but has not finished settling it yet.
 *
 * `finished` is the only status that credits a balance. Between the blockchain confirmation and
 * that point the money exists and is visible, but it is not spendable, so saying "credited" here
 * would be the same class of lie as announcing a deposit before anything arrived.
 */
function depositChainConfirmed({ userId, depositId, amount, assetCode = null, actuallyPaid = null, network = null }) {
    return recordInBackground({
        userId,
        category: 'deposit_chain_confirmed',
        recordId: depositId,
        tone: 'info',
        title: 'Blockchain confirmed',
        message: `${describeArrival({ amount, assetCode, actuallyPaid, network })} Confirmed on-chain. NOWPayments is settling it before it is credited.`
    });
}

/** One sentence fragment naming what arrived, falling back to the fiat figure. */
function describeArrival({ amount, assetCode, actuallyPaid, network }) {
    const coin = String(assetCode || '').trim().toUpperCase();
    const coinAmount = Number(actuallyPaid);
    const networkText = network && String(network).trim().toUpperCase() !== coin
        ? ` on ${String(network).trim()}`
        : '';
    if (coin && Number.isFinite(coinAmount) && coinAmount > 0) {
        return `${formatCoin(coinAmount)} ${coin}${networkText} arrived.`;
    }
    return `A $${format(amount)} deposit arrived.`;
}

/**
 * A deposit that will never land.
 *
 * A distinct category from `deposit`, and the difference is load-bearing. A credited deposit writes
 * a ledger row and has a history row to scroll to; a failed one writes nothing, so the same link
 * would land on a page with no row on it. The client maps this category to the receipt, which is the
 * one page that can show what went wrong and when.
 */
function depositFailed({ userId, depositId, amount, reason = null, expired = false }) {
    return recordInBackground({
        userId,
        category: 'deposit_failed',
        recordId: depositId,
        tone: expired ? 'warning' : 'error',
        title: expired ? 'Deposit expired' : 'Deposit failed',
        message: expired
            ? `Your deposit of $${format(amount)} expired before it was paid.`
            : `Your deposit of $${format(amount)} could not be completed.`,
        href: `/receipt/deposit/${encodeURIComponent(depositId)}`,
        reason
    });
}

/**
 * The three withdrawal stages are three categories, not one with a decorated id.
 *
 * The unique index is on (user_id, category, record_id), so a single `withdrawal` category for all
 * three would mean the second event about a withdrawal is silently discarded: the "requested"
 * notification is written first, and when the payout lands and writes `withdrawal` + the same
 * record id, the conflict clause does nothing and the reader is never told their money was sent.
 * That is the worst possible bug here -- a notification that fails to appear is invisible, and the
 * balance is the only thing left to check.
 *
 * Distinct categories also make the destination derivable from the category alone, which is what
 * the client relies on rather than a stored href.
 */
function withdrawalSubmitted({ userId, withdrawalId, amount }) {
    return recordInBackground({
        userId,
        category: 'withdrawal_requested',
        recordId: withdrawalId,
        tone: 'info',
        title: 'Withdrawal requested',
        message: `Your withdrawal of $${format(amount)} is being processed.`
    });
}

function withdrawalPaid({ userId, withdrawalId, amount, paidAt = null }) {
    return recordInBackground({
        userId,
        category: 'withdrawal_paid',
        recordId: withdrawalId,
        tone: 'success',
        title: 'Withdrawal sent',
        message: `Your withdrawal of $${format(amount)} has been sent.`,
        paidAt
    });
}

/**
 * A withdrawal that failed and was returned.
 *
 * Its own category rather than the withdrawal id decorated with a suffix. The index already
 * separates the stages by category, so decorating the id would be a second, invisible mechanism
 * doing the same job -- and one that would silently stop working the moment a category were ever
 * reused.
 */
function withdrawalFailed({ userId, withdrawalId, amount, refunded = true }) {
    return recordInBackground({
        userId,
        category: 'withdrawal_failed',
        recordId: withdrawalId,
        tone: refunded ? 'warning' : 'error',
        title: refunded ? 'Withdrawal returned' : 'Withdrawal failed',
        message: refunded
            ? `Your withdrawal of $${format(amount)} could not be sent and has been returned to your balance.`
            : `Your withdrawal of $${format(amount)} could not be sent.`
    });
}

/**
 * Withdrawal is being prepared for payout (claimed, pricing, building batch).
 */
function withdrawalProcessing({ userId, withdrawalId, amount }) {
    return recordInBackground({
        userId,
        category: 'withdrawal_processing',
        recordId: withdrawalId,
        tone: 'info',
        title: 'Withdrawal processing',
        message: `Your withdrawal of $${format(amount)} is being prepared for payout.`
    });
}

/**
 * Withdrawal has been submitted to the payment provider and is on its way.
 */
function withdrawalSending({ userId, withdrawalId, amount }) {
    return recordInBackground({
        userId,
        category: 'withdrawal_sending',
        recordId: withdrawalId,
        tone: 'info',
        title: 'Withdrawal sending',
        message: `Your withdrawal of $${format(amount)} has been sent to the payment provider.`
    });
}

/**
 * Withdrawal is awaiting on-chain confirmation from the provider.
 */
function withdrawalConfirming({ userId, withdrawalId, amount }) {
    return recordInBackground({
        userId,
        category: 'withdrawal_confirming',
        recordId: withdrawalId,
        tone: 'info',
        title: 'Withdrawal confirming',
        message: `Your withdrawal of $${format(amount)} is awaiting blockchain confirmation.`
    });
}

/**
 * A deposit the user closed before paying.
 *
 * Its own category rather than a reuse of `deposit_failed`, because the two mean opposite things
 * to the person who caused them: a failure is something that went wrong, this is something they
 * chose. They share the receipt as a destination -- that page can show both -- and share nothing
 * else.
 *
 * This one was missing entirely, which is the shape of bug a notification system fails in: the
 * status changed, the row is visible on the account page, the email never went out either, and
 * the only trace was a status the reader has to already know to look for.
 */
function depositCancelled({ userId, depositId, amount }) {
    return recordInBackground({
        userId,
        category: 'deposit_cancelled',
        recordId: depositId,
        tone: 'warning',
        title: 'Deposit cancelled',
        message: `Your deposit of $${format(amount)} was cancelled and is no longer waiting for payment.`,
        href: `/receipt/deposit/${encodeURIComponent(depositId)}`
    });
}

/**
 * A withdrawal the user closed before it was paid.
 *
 * The balance was never debited, so there is no refund to report -- the notice is here so that a
 * reader who pressed Cancel and then looked at the bell has not been left wondering whether it
 * worked. Silence on a cancellation reads as a failure of the button.
 */
function withdrawalCancelled({ userId, withdrawalId, amount }) {
    return recordInBackground({
        userId,
        category: 'withdrawal_cancelled',
        recordId: withdrawalId,
        tone: 'warning',
        title: 'Withdrawal cancelled',
        message: `Your withdrawal of $${format(amount)} was cancelled. Nothing was sent and nothing left your balance.`
    });
}

/**
 * A `format` that cannot throw.
 *
 * The amount is already stored as a numeric string, and a notification is the last thing that
 * should be what turns a balance into a failed insert. Two decimals, no currency symbol beyond the
 * `$` the rest of the product uses.
 */
function format(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return '0.00';
    return n.toFixed(2);
}

/** Crypto amounts need more than two decimals and must never use exponent notation. */
function formatCoin(value) {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return '0';
    return n.toFixed(12).replace(/\.?0+$/, '') || '0';
}

module.exports = {
    depositCredited,
    depositFailed,
    depositDetected,
    depositChainConfirmed,
    withdrawalSubmitted,
    withdrawalProcessing,
    withdrawalSending,
    withdrawalConfirming,
    withdrawalPaid,
    withdrawalFailed,
    depositCancelled,
    withdrawalCancelled,
    referralEarned,
    tipReceived
};

/**
 * Somebody tipped this account.
 *
 * Written after the transfer commits, never inside it. The money has already moved between two
 * internal balances, so a failure here is a missing notice rather than a failed tip, and it must
 * not be able to roll the transfer back.
 *
 * The record id is the tip's, not the recipient's: this is one event about one transfer, and the
 * unique index is on (user_id, category, record_id), so two tips in a session are two rows rather
 * than the second colliding with the first.
 *
 * `senderUsername` is omitted from the sentence rather than guessed. The send is what the reader
 * wants to know about, and the name is in the panel's tip history where they can look it up --
 * a notice that named the wrong account would be worse than one that named none.
 */
function tipReceived({ recipientId, amount, senderUsername }) {
    const who = senderUsername ? ` from ${senderUsername}` : '';
    return recordInBackground({
        userId: recipientId,
        category: 'tip_received',
        recordId: `${Date.now()}`,
        tone: 'success',
        title: 'Tip received',
        message: `You were tipped $${format(amount)}${who}.`,
        href: null
    });
}

/**
 * Someone signed up with this account's code and confirmed their email.
 *
 * The notification is written from the same transaction that credits the referrer, so the two
 * cannot disagree: if the earnings figure moved, the reader has a notice about it. The record id
 * is the *referrer's* id rather than the referral's, because the unique index is on
 * (user_id, category, record_id) and the notice belongs to the person being credited -- two
 * referrals in one session are two events, and they need two rows.
 *
 * `href` is left null like the deposit credit. The Affiliates panel is the destination, and it
 * derives its own data from the profile, so a stored link would go stale the moment the panel's
 * rendering changed.
 */
function referralEarned({ referrerId, amount, total }) {
    return recordInBackground({
        userId: referrerId,
        category: 'referral',
        recordId: referrerId,
        tone: 'success',
        title: 'Referral earned',
        message: `Someone signed up with your code and you've earned $${format(amount)}. Total: $${format(total)}.`,
        href: null
    });
}