const pool = require('../config/db');
const {
    creditConfirmedDeposit,
    creditArrivedValue,
    applyDepositStatus,
    recordPartialPayment,
    hasUncreditedArrival,
    targetStatusFor,
    depositLifecycleStage,
    knownProviderStatuses,
    isPaymentFullyPaid
} = require('./depositCredit');
const {
    findWalletByParentPaymentId,
    findWalletByPayAddress,
    findWalletByPaymentId,
    openRepeatDeposit
} = require('./depositAddresses');
const { amountsMatch } = require('./money');
const nowPayments = require('./nowPayments');
const { notifyDepositCredited, notifyDepositFailed } = require('./depositEmails');
const nowPaymentsCustomers = require('./nowPaymentsCustomers');
const eventNotifications = require('./eventNotifications');

/**
 * Checks if NOWPayments credentials are set up.
 */
function nowPaymentsConfigured() {
    return nowPayments.isConfigured();
}

/**
 * Fetches current payment status directly from the NOWPayments API.
 */
async function fetchProviderPayment(paymentId) {
    return nowPayments.getPaymentStatus(paymentId);
}

/**
 * Applies a provider status outcome inside its own transaction.
 *
 * The client is acquired here rather than passed in. Every call site needs a client for
 * exactly one thing -- running this function -- so handing ownership around produced a
 * contract that was invisible from the call site: the caller connected a client and the
 * callee released it, and a future edit that added a `.release()` in the caller, or
 * reused the client after this returned, would have double-released.
 *
 * Returns `true` when the transaction committed, `false` when it was rolled back. A
 * failure is logged and counted as a skip rather than rethrown, because one unusable
 * deposit should not abort a sweep over many.
 */
async function applyProviderOutcome(deposit, targetStatus, ledgerSourceId, description, summary, logger, txHash = null, creditAmount = null, coinAmount = null, network = null) {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        let credited = false;
        let amount = null;

        let statusChanged = false;

        // A permanent-address row starts with the provider's quote as a provisional display
        // amount. The value that gets credited is the value of what actually arrived, so it is
        // written here, inside the same transaction as the credit, rather than trusted from the
        // row an operator or a detection might have created earlier.
        if (targetStatus === 'confirmed' && Number.isFinite(Number(creditAmount)) && Number(creditAmount) > 0) {
            await client.query(
                `UPDATE deposits SET amount = $1, usd_credited = $1, updated_at = NOW()
                  WHERE id = $2 AND credited_at IS NULL`,
                [creditAmount, deposit.id]
            );
        }

        // The on-chain hash, on the caller's own client and inside this transaction, before the
        // status is written. Captured whichever path confirmed the deposit, because the sweep is
        // the path that catches a callback which never arrived, and a receipt that can only link
        // to the address it was paid to is why somebody opens a receipt twice and still cannot
        // answer "did it land". COALESCE so a hash already captured by the IPN is never erased by
        // a later status read that happens to omit it.
        if (txHash) {
            await client.query(
                'UPDATE deposits SET tx_hash = COALESCE(tx_hash, $1), updated_at = NOW() WHERE id = $2',
                [txHash, deposit.id]
            );
        }

        if (targetStatus === 'confirmed') {
            const result = await creditConfirmedDeposit(client, {
                id: deposit.id,
                ledger_source_id: ledgerSourceId,
                provider_payment_id: deposit.provider_payment_id
            }, description);
            credited = result.credited;
            amount = result.amount;
        } else {
            statusChanged = await applyDepositStatus(client, deposit.id, targetStatus, deposit.provider_payment_id);
        }

        await client.query('COMMIT');

        if (credited) {
            logger.log(`Deposit ${deposit.id}: credited $${amount} to user ${deposit.user_id}.`);
            summary.credited += 1;
            // The sweep is a fallback for a callback that never arrived, which makes it the
            // least expected way for a balance to grow. A receipt here is what stops the user
            // reporting an unexplained credit. After the commit, and only for the one call that
            // performed the credit -- an already-credited row is logged as skipped and skipped
            // here too, so a repeated sweep cannot send the same receipt twice.
            notifyDepositCredited({ depositId: deposit.id }).catch((error) => {
                logger.error(`Deposit ${deposit.id}: receipt email failed (${error.message}).`);
            });
            // And the durable notification. The sweep is the path that catches a callback which
            // never arrived, so it is very often the *only* path that runs -- which makes it the
            // most important place to record the event and, before this, the place that left the
            // reader with a balance that had gone up and a bell that had not rung. The unique index
            // on (user_id, category, record_id) means a sweep that races the webhook writes one
            // notification, not two.
            eventNotifications.depositCredited({
                userId: deposit.user_id,
                depositId: deposit.id,
                amount,
                assetCode: deposit.asset_code,
                actuallyPaid: coinAmount,
                network
            });
            // The sweep is often the only path that confirms a deposit, so it is often the only
            // place a payer's customer record could be written. Fire-and-forget for the same
            // reason the receipt is: the credit is committed and this is bookkeeping.
            nowPaymentsCustomers.ensureNowPaymentsCustomer(deposit.user_id);
        } else if (targetStatus === 'confirmed') {
            logger.log(`Deposit ${deposit.id}: already credited by another process.`);
            summary.skipped += 1;
        } else {
            logger.log(`Deposit ${deposit.id}: marked ${targetStatus}.`);
            summary.failed += 1;
            // The mirror of the receipt above, and gated on the status having actually changed.
            // A sweep re-reads the same closed deposit on every pass until something clears
            // the row, so an ungated notice here would email the same failure notice over and
            // over for as long as the row survives.
            //
            // `expired` is included in the gate because it is the same event from the user's
            // point of view -- money-in-transit stopped -- with its own wording, taken from the
            // stored status by `notifyDepositFailed` and by `depositFailed`. Leaving it out would
            // mean the one case the `expired` status exists for is the one that never tells
            // anybody.
            if (statusChanged && (targetStatus === 'failed' || targetStatus === 'expired')) {
                notifyDepositFailed({ depositId: deposit.id }).catch((error) => {
                    logger.error(`Deposit ${deposit.id}: failure notice failed (${error.message}).`);
                });
                eventNotifications.depositFailed({
                    userId: deposit.user_id,
                    depositId: deposit.id,
                    amount,
                    // Told apart here rather than inferred by the notification, so the copy is
                    // decided where the transition was decided.
                    expired: targetStatus === 'expired'
                });
            }
        }
        return true;
    } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        logger.error(`Deposit ${deposit.id}: applying provider status failed (${error.message}).`);
        summary.skipped += 1;
        return false;
    } finally {
        client.release();
    }
}

/**
 * Normalizes and reconciles individual NOWPayments deposits.
 */
async function reconcileNowPaymentsDeposit(deposit, summary, logger) {
    if (!deposit.provider_payment_id) {
        logger.error(`Deposit ${deposit.id}: missing provider_payment_id, skipping lookup.`);
        summary.skipped += 1;
        return;
    }

    let providerPayment;
    try {
        providerPayment = await fetchProviderPayment(deposit.provider_payment_id);
    } catch (error) {
        logger.error(`Deposit ${deposit.id}: provider lookup failed (${error.message}).`);
        summary.skipped += 1;
        return;
    }

    // A 200 whose body is not a JSON object reaches the caller as null, so this is a real
    // answer rather than a fault. Reading a field off it would throw out of this function and
    // out of the sweep's loop, abandoning every deposit after it -- the opposite of the
    // "one unusable deposit is a skip, not an abort" rule the rest of this file follows.
    if (!providerPayment || typeof providerPayment !== 'object' || Array.isArray(providerPayment)) {
        logger.error(`Deposit ${deposit.id}: provider returned no readable payment record - skipping.`);
        summary.skipped += 1;
        return;
    }

    const paymentStatus = String(providerPayment.payment_status || '').toLowerCase();

    // A status the app has never heard of is a real answer from the provider -- likely
    // one this build predates -- and it must not reach the database. The IPN handler
    // already refuses unknown statuses; reconciliation has to make the same check or an
    // unrecognised string falls through `targetStatusFor` and either produces `null`
    // (which violates the status check constraint) or, worse, is written verbatim.
    if (!knownProviderStatuses.has(paymentStatus)) {
        logger.error(`Deposit ${deposit.id}: provider reported an unrecognised status "${paymentStatus}" - skipping.`);
        summary.skipped += 1;
        return;
    }

    // `price_amount` and `price_currency` are the fiat-denominated fields. `pay_amount`,
    // `pay_currency`, and `outcome_amount` are the coin side, and comparing one of those
    // to a USD figure is how a deposit ends up either credited for the wrong amount or
    // skipped as a mismatch when it was fine. There is no safe fallback across that
    // boundary: if the fiat fields are absent, the response cannot be used to match a
    // USD-priced deposit, and the correct action is to say so.
    const providerAmount = Number(providerPayment.price_amount);
    const providerCurrency = String(providerPayment.price_currency || '').trim().toUpperCase();
    const dbCurrency = String(deposit.currency_code || deposit.asset_code || 'USD').trim().toUpperCase();

    // A permanent-address payment has no fixed amount: the provider's `price_amount` is only the
    // quote used when the address was minted, and the customer may send any amount. All of its
    // validation comes from `actually_paid` at credit time, so a status response that omits the
    // fiat quote must still be usable rather than silently freezing the row.
    const permanent = Boolean(deposit.user_wallet_id);

    if (!permanent && !Number.isFinite(providerAmount)) {
        logger.error(
            `Deposit ${deposit.id}: provider response has no usable price_amount ` +
            `(got ${JSON.stringify(providerPayment.price_amount)}) - skipping.`
        );
        summary.skipped += 1;
        return;
    }

    // Compared directly, not against a USD fallback. A deposit row is always priced in
    // USD, so a provider response that says anything else is a mismatch, not a licence
    // to proceed.
    if (!permanent && providerCurrency !== dbCurrency) {
        logger.error(
            `Deposit ${deposit.id}: provider currency ${providerCurrency} does not match stored ${dbCurrency} - skipping.`
        );
        summary.skipped += 1;
        return;
    }

    if (!permanent && !amountsMatch(providerAmount, deposit.amount)) {
        logger.error(
            `Deposit ${deposit.id}: provider amount ${providerAmount} does not match stored ${deposit.amount} - skipping.`
        );
        summary.skipped += 1;
        return;
    }

    // What the provider says has arrived is recorded before anything is decided from the
    // status, and for every status rather than only the short ones. Recording it first means the
    // final total is on the row even on the pass that credits the deposit -- after the credit
    // the row is closed and the write is correctly refused -- so "what did they actually send"
    // survives on a settled deposit instead of only on the ones still short.
    await recordProgress(deposit, providerPayment, summary, logger, { compareToQuote: !permanent });

    const stage = depositLifecycleStage(paymentStatus, providerPayment);
    if (stage) {
        const details = {
            userId: deposit.user_id,
            depositId: deposit.id,
            amount: deposit.amount,
            assetCode: deposit.asset_code,
            actuallyPaid: providerPayment.actually_paid,
            network: deposit.network
        };
        if (stage === 'chain_confirmed') {
            eventNotifications.depositChainConfirmed(details);
        } else {
            eventNotifications.depositDetected(details);
        }
    }

    const targetStatus = targetStatusFor(paymentStatus);
    if (targetStatus === 'confirming') {
        // Nothing else changes here. The deposit stays `confirming` and is re-read on the next
        // sweep, which is the whole of the "keep tracking a short payment" behaviour: the
        // customer can send the remainder to the same address and the payment then finishes.
        logger.log(`Deposit ${deposit.id}: provider status is "${paymentStatus}" - leaving pending.`);
        summary.unchanged += 1;
        return;
    }

    if (!permanent && targetStatus === 'confirmed' && !isPaymentFullyPaid(providerPayment)) {
        logger.error(
            `Deposit ${deposit.id}: provider reports "${paymentStatus}" but payment verification failed ` +
            `(${providerPayment.actually_paid} paid of ${providerPayment.pay_amount} required) - skipping.`
        );
        summary.skipped += 1;
        return;
    }

    // Permanent addresses are credited for the fiat value of what actually arrived, at the rate
    // observed when the credit is applied. A failed conversion is a skip, never a credit for the
    // provisional quote that happened to be on the row.
    let creditAmount = null;
    if (permanent && targetStatus === 'confirmed') {
        const actuallyPaid = Number(providerPayment.actually_paid);
        if (!Number.isFinite(actuallyPaid) || actuallyPaid <= 0) {
            logger.error(`Deposit ${deposit.id}: permanent payment has no positive actually_paid - skipping.`);
            summary.skipped += 1;
            return;
        }
        const payCurrency = String(providerPayment.pay_currency || deposit.asset_code || '').toLowerCase();
        creditAmount = await nowPayments.convertToFiat(actuallyPaid, payCurrency, 'usd');
        if ((!Number.isFinite(creditAmount) || creditAmount <= 0) &&
            String(providerPayment.outcome_currency || '').toLowerCase() === 'usd') {
            const outcome = Number(providerPayment.outcome_amount);
            if (Number.isFinite(outcome) && outcome > 0) creditAmount = outcome;
        }
        if (!Number.isFinite(creditAmount) || creditAmount <= 0) {
            logger.error(`Deposit ${deposit.id}: could not determine USD credit for ${actuallyPaid} ${payCurrency} - skipping.`);
            summary.skipped += 1;
            return;
        }
        creditAmount = Math.round(creditAmount * 100) / 100;
        if (creditAmount < 1) {
            logger.error(`Deposit ${deposit.id}: permanent payment is worth $${creditAmount}, below the $1 minimum - skipping.`);
            summary.skipped += 1;
            return;
        }
    }

    // The provider has given up on a payment that nonetheless has money in it. The amount is
    // recorded and the row is left alone: closing it here would mark the deposit closed, email
    // the customer that it did not go through, and leave real crypto sitting on an address this
    // app gave them with no row pointing at it. That is the one outcome here that destroys
    // money, and it is recoverable by a person in seconds from the row this leaves behind.
    //
    // `expired` is guarded exactly like `failed`, and it needs to be named rather than folded
    // in: an address that timed out is the *most* likely state for a partial payment to be in,
    // since the customer sent some and never finished, and closing those unattended is precisely
    // the case above.
    if ((targetStatus === 'failed' || targetStatus === 'expired') && hasUncreditedArrival(providerPayment)) {
        logger.error(
            `Deposit ${deposit.id}: provider reports "${paymentStatus}" but ` +
            `${providerPayment.actually_paid} ${providerPayment.pay_currency || 'units'} already arrived. ` +
            'Leaving it open for an operator rather than closing a deposit that was partly paid.'
        );
        summary.skipped += 1;
        return;
    }

    await applyProviderOutcome(
        deposit,
        targetStatus,
        `nowpayments:${deposit.provider_payment_id}`,
        'Confirmed NOWPayments deposit (reconciled)',
        summary,
        logger,
        // The sweep is frequently the *only* path that confirms a deposit -- it exists for the
        // callback that never arrived -- so a hash captured only in the IPN handler would be
        // missing on exactly the deposits nobody was watching, and those receipts would fall back
        // to an address link. Read from the status response here for the same reason the credit is
        // taken from it.
        nowPayments.depositTxHashFrom(providerPayment),
        creditAmount,
        providerPayment.actually_paid,
        deposit.network
    );
}

/**
 * Stores what the provider reported as received, without letting a storage failure stop the
 * sweep. Recording progress is bookkeeping; the credit decision that follows is not, and a
 * failed bookkeeping write must not turn a finished payment into an unreconciled one.
 */
async function recordProgress(deposit, providerPayment, summary, logger, { compareToQuote = true } = {}) {
    try {
        const result = await recordPartialPayment(deposit.id, {
            actuallyPaid: providerPayment.actually_paid,
            payCurrency: providerPayment.pay_currency,
            // A permanent address was never paid against a fixed quote. Comparing what arrived
            // with the figure used to mint the address would label a perfectly ordinary deposit
            // as short and leave a permanent `underpaid_at` on a payment that was then credited.
            payAmount: compareToQuote ? providerPayment.pay_amount : null
        });
        if (result.short) {
            logger.log(
                `Deposit ${deposit.id}: short by ` +
                `${formatShortfall(providerPayment)} - still tracking it.`
            );
        }
        return result;
    } catch (error) {
        logger.error(`Deposit ${deposit.id}: could not record payment progress (${error.message}).`);
        summary.skipped += 1;
        return { recorded: false, short: false };
    }
}

/** The coin still owed, for an operator reading a log line. */
function formatShortfall(providerPayment) {
    const paid = Number(providerPayment.actually_paid);
    const required = Number(providerPayment.pay_amount);
    if (!Number.isFinite(paid) || !Number.isFinite(required)) return 'an unknown amount';
    const unit = String(providerPayment.pay_currency || '').trim();
    const owed = required - paid;
    return `${unit ? `${unit} ` : ''}${owed > 0 ? owed : 0} (${paid} of ${required} received)`;
}

/**
 * Closes deposits that were created but never attached to a provider payment, and tells the owner.
 *
 * Bounded by `limit` so a first run against a large backlog cannot hold the connection
 * for minutes. The orphan sweep runs on every general reconciliation; without a limit
 * the query would scan every orphan every time, which is the kind of thing that is fine
 * in development and a problem the first time it runs in production.
 *
 * These are the unpaid case, and they used to be closed in complete silence: the `UPDATE` moved
 * them to `failed`, logged a count, and notified nobody. A user who started a deposit, lost their
 * connection before the provider answered, and came back the next day found a row that had quietly
 * changed underneath them with no email, no bell entry, and nothing saying whether their money --
 * which was never sent -- was safe. It was safe, but silence about a deposit that closed itself is
 * indistinguishable from a deposit that closed itself wrongly, which is a support ticket about
 * money on an account that has none.
 *
 * Every row is announced, after the update committed. `RETURNING` is what makes that safe to do
 * without re-querying, and it returns the owning `user_id` and the amount because both are needed
 * to write the notice and neither is on the caller's side of this function.
 *
 * `expired` rather than `failed`, and for the same reason the Stripe path says so: a payment that
 * was never attached is a payment that was never attempted, so calling it a failure describes a
 * rejection that did not happen. `notifyDepositFailed` reads the stored status and picks the
 * wording to match.
 */
async function failOrphanedDeposits({ logger = console, limit = 200 } = {}) {
    const result = await pool.query(
        `UPDATE deposits
         SET status = 'expired', updated_at = NOW()
         WHERE id IN (
             SELECT id FROM deposits
             WHERE provider_payment_id IS NULL
               AND credited_at IS NULL
               AND status IN ('pending', 'confirming')
               AND created_at < NOW() - INTERVAL '1 hour'
             ORDER BY created_at ASC
             LIMIT $1
         )
         RETURNING id, user_id, amount`,
        [limit]
    );

    for (const row of result.rows) {
        // Not awaited. This runs inside the sweep, and an email provider that is slow or down
        // must not hold the sweep open for every row it just closed -- the same reason the rest
        // of this file fires notices without awaiting them. The rows are already committed, so a
        // rejection here loses a notice and nothing else.
        notifyDepositFailed({ depositId: row.id }).catch((error) => {
            logger.error(`Deposit ${row.id}: expiry notice failed (${error.message}).`);
        });
        eventNotifications.depositFailed({
            userId: row.user_id,
            depositId: row.id,
            amount: row.amount,
            expired: true
        });
    }

    if (result.rows.length > 0) {
        logger.log(`Closed ${result.rows.length} deposit(s) that were never attached to a provider payment.`);
    }
    return result.rows.length;
}

/**
 * Expires crypto deposits whose address timed out with nothing sent.
 *
 * The counterweight to the reused-deposit lookup in `paymentController`, which treats a deposit as
 * reusable while it is `pending` *or `confirming`* and unexpired. Nothing wrote `expires_at` past,
 * so a deposit that was simply forgotten stayed open forever: it kept a live address and a live
 * countdown in the history row, it kept being offered back to the next request for that asset, and
 * it never told its owner it had lapsed. Every one of those is the same deposit, and this is the
 * one function that closes them.
 *
 * The gate is deliberately narrow, and each condition is load-bearing:
 *
 *   `expires_at < NOW()`   the address is genuinely past its own deadline. The provider's clock
 *                          is not consulted, because a deposit row with no deadline at all must
 *                          never be closed on a guess -- card and manual rows carry none.
 *   nothing arrived        `actually_paid IS NULL` and `tx_hash IS NULL`. A deposit with a hash
 *                          or a partial payment is somebody's money on an address this app gave
 *                          them, and closing it would leave that money with no row pointing at
 *                          it. Those are for a person, which is the rule `hasUncreditedArrival`
 *                          already exists to enforce on the provider path.
 *   not yet credited       `credited_at IS NULL`, so a sweep that races a webhook cannot close a
 *                          deposit that has just been paid.
 *
 * Written as a single `UPDATE ... FROM` over a bounded candidate list rather than a read loop, so
 * the check and the write cannot be interleaved by a concurrent sweep -- the same reason the
 * orphan sweep above is one statement.
 *
 * Returns the rows it closed so the caller can log the count; each is announced here, after the
 * statement has returned, so no notice can be written for a row this did not close.
 */
async function expireUnpaidDeposits({ logger = console, limit = 200 } = {}) {
    const result = await pool.query(
        `UPDATE deposits d
            SET status = 'expired', updated_at = NOW()
           FROM (
               SELECT id, user_id, amount
                 FROM deposits
                WHERE expires_at IS NOT NULL
                  AND expires_at < NOW()
                  AND credited_at IS NULL
                  AND actually_paid IS NULL
                  AND tx_hash IS NULL
                  AND status IN ('pending', 'confirming')
                  -- A permanent address does not expire, so a row that belongs to one must never
                  -- be closed by a deadline. The address is the user's for life; the provider
                  -- payment that minted it is what carries a seven-day expiry, and the callback
                  -- or the arrival sweep is what settles a late send. Nothing writes
                  -- expires_at onto these rows today, which is exactly why the guard belongs
                  -- here rather than in the writer: this is the one statement that can close a
                  -- deposit the customer can still pay.
                  AND user_wallet_id IS NULL
                ORDER BY expires_at ASC
                LIMIT $1
           ) due
          WHERE d.id = due.id
         RETURNING d.id, d.user_id, d.amount`,
        [limit]
    );

    for (const row of result.rows) {
        notifyDepositFailed({ depositId: row.id }).catch((error) => {
            logger.error(`Deposit ${row.id}: expiry notice failed (${error.message}).`);
        });
        eventNotifications.depositFailed({
            userId: row.user_id,
            depositId: row.id,
            amount: row.amount,
            expired: true
        });
    }

    if (result.rows.length > 0) {
        logger.log(`Expired ${result.rows.length} unpaid deposit(s) past their address deadline.`);
    }
    return result.rows.length;
}

/**
 * Main reconciliation query execution engine.
 */
async function reconcilePendingDeposits({
    limit = 25,
    depositId = null,
    logger = console
} = {}) {
    const providers = [];
    if (nowPaymentsConfigured()) providers.push('nowpayments');

    const summary = {
        checked: 0, credited: 0, failed: 0, unchanged: 0, skipped: 0,
        permanentAddresses: null,
        providers,
        note: null
    };

    if (providers.length === 0) {
        summary.note = 'No payment provider credentials are configured, so there is nothing to reconcile.';
        logger.warn(summary.note);
        return summary;
    }

    const params = [providers];

    // Reconcile deposits matching the active providers and status, or targeted by depositId.
    // The generic sweep requires a provider_payment_id because a row without one cannot be
    // looked up; a targeted lookup does not, because the caller already knows which row
    // they mean and the reconciler's message about a missing id is more useful than a
    // silent skip.
    let filter = `provider = ANY($1) AND credited_at IS NULL AND status IN ('pending', 'confirming')`;

    if (depositId !== null) {
        params.push(depositId);
        filter += ` AND id = $${params.length}`;
    } else {
        filter += ` AND provider_payment_id IS NOT NULL`;
    }

    params.push(limit);

    const pending = await pool.query(
        `SELECT id, user_id, amount, provider, provider_payment_id, status, asset_code, currency_code,
                network, user_wallet_id
         FROM deposits
         WHERE ${filter}
         ORDER BY created_at ASC
         LIMIT $${params.length}`,
        params
    );

    summary.checked = pending.rows.length;

    // Sequential, not parallel. The NOWPayments client already serialises its own calls
    // per endpoint at the documented 3 RPS, so fanning out would just queue them inside
    // the client while making the logs harder to follow.
    for (const deposit of pending.rows) {
        if (deposit.provider === 'stripe') {
            logger.error(`Deposit ${deposit.id}: provider is stripe but Stripe support was removed; skipping.`);
            summary.skipped += 1;
            continue;
        }
        await reconcileNowPaymentsDeposit(deposit, summary, logger);
    }

    // Run the closing sweeps only on general background sweeps, not single-deposit lookups. A
    // targeted lookup answers "what happened to this one deposit"; sweeping for unrelated lapses
    // during it would mean a webhook on one deposit could close and email a hundred others.
    if (depositId === null) {
        try {
            await failOrphanedDeposits({ logger });
        } catch (error) {
            logger.error(`Orphaned deposit cleanup failed (${error.message}).`);
            summary.skipped += 1;
        }
        try {
            await expireUnpaidDeposits({ logger });
        } catch (error) {
            logger.error(`Unpaid deposit expiry sweep failed (${error.message}).`);
            summary.skipped += 1;
        }
        // Runs last: it is the only sweep that can create a row, and it is the only path that can
        // see money at all when the callback never arrived. Best-effort like the others, because a
        // provider listing that is briefly unavailable must not turn a reconciled batch of pending
        // deposits into a failed sweep.
        try {
            summary.permanentAddresses = await reconcilePermanentAddressPayments({ logger });
        } catch (error) {
            logger.error(`Permanent-address sweep failed (${error.message}).`);
            summary.skipped += 1;
        }
    }

    return summary;
}

/**
 * Credits money that arrived at a permanent address without a callback.
 *
 * ## Why this exists
 *
 * Every other path in this file starts from a `deposits` row. A permanent address does not have
 * one until the provider calls back, so a payment whose callback never arrived is not pending
 * anywhere -- it simply does not exist as far as this app is concerned. The vendor documents two
 * ways that happens, and neither is an error on their side:
 *
 *  - "no callbacks are sent after a payment expires. Deposits can still be received, but they
 *    will not trigger any further IPN callbacks." A permanent address outlives the payment that
 *    minted it, so a send months later can land on an address whose payment has long expired.
 *  - The dashboard's recurrent-notification setting stops retrying after its configured attempts,
 *    and a callback can be refused by a firewall in front of this app (the vendor tells you to
 *    whitelist their IPs).
 *
 * `GET /v1/payment/` is the only source that knows about those arrivals, and this function is the
 * bridge: it lists recent payments, keeps the ones with money in them, resolves each to a
 * `user_wallets` row, and runs them through the same incremental credit the callback path uses.
 *
 * ## Why it cannot double-credit
 *
 * The deposit row is keyed by `provider_payment_id` (UNIQUE), and `creditArrivedValue` credits the
 * difference between the provider's cumulative `actually_paid` and what has already been paid out.
 * A payment the callback already settled therefore resolves to a zero delta, whether or not its
 * row exists, so a sweep overlapping a live callback writes nothing.
 *
 * Bounded by `days` and `limit` so a first run cannot page through the account's whole history.
 */
async function reconcilePermanentAddressPayments({ days = 3, limit = 100, logger = console } = {}) {
    const summary = { checked: 0, credited: 0, skipped: 0, unattributed: 0 };
    if (!nowPaymentsConfigured()) return summary;

    const dateFrom = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    let payments;
    try {
        payments = await nowPayments.listPayments({ limit, dateFrom });
    } catch (error) {
        // A listing failure is not a reason to fail the sweep this was called from: the pending
        // rows above were already reconciled, and the next pass will list again.
        logger.error(`Permanent-address sweep could not list payments: ${error.message}`);
        return summary;
    }

    for (const payment of payments) {
        const status = String(payment?.payment_status || '').toLowerCase();
        // The same two states the callback path credits. Anything else is either in flight or
        // closed without money, and neither is this function's business.
        if (status !== 'finished' && status !== 'partially_paid') continue;

        const actuallyPaid = Number(payment.actually_paid);
        if (!Number.isFinite(actuallyPaid) || actuallyPaid <= 0) continue;

        const paymentId = String(payment.payment_id || '').trim();
        if (!paymentId) continue;
        summary.checked += 1;

        const parent = payment.parent_payment_id ?? null;
        const wallet = (await findWalletByParentPaymentId(parent))
            || (payment.pay_address ? await findWalletByPayAddress(payment.pay_address) : null)
            || (await findWalletByPaymentId(paymentId));
        if (!wallet) {
            // A payment on this account that this app never issued an address for. Counted rather
            // than credited: guessing an owner is the one mistake here that cannot be undone.
            summary.unattributed += 1;
            continue;
        }

        const usd = await nowPayments.arrivalUsdValue(payment);
        if (!usd || usd < 1) {
            summary.skipped += 1;
            continue;
        }

        const client = await pool.connect();
        try {
            await client.query('BEGIN');

            // Opens the row the callback would have opened. `ON CONFLICT (provider_payment_id)`
            // makes this resolve to the existing row when the callback did arrive, which is what
            // keeps the two paths from creating two deposits for one payment.
            const opened = await openRepeatDeposit(wallet, {
                providerPaymentId: paymentId,
                parentPaymentId: parent,
                usdAmount: usd,
                coinAmount: actuallyPaid,
                actuallyPaid,
                rawPayload: payment,
                logger,
            });
            if (!opened.ok) {
                await client.query('ROLLBACK');
                summary.skipped += 1;
                logger.log(`Permanent payment ${paymentId}: not recordable (${opened.reason}).`);
                continue;
            }

            const result = await creditArrivedValue(client, {
                depositId: opened.depositId,
                paymentId,
                usdTotal: usd,
                coinTotal: actuallyPaid,
                coinAsset: String(payment.pay_currency || wallet.currency || '').toLowerCase(),
                description: 'NOWPayments permanent-address deposit (reconciled)',
            });
            await client.query('COMMIT');

            if (!result.credited) {
                summary.skipped += 1;
                continue;
            }

            summary.credited += 1;
            logger.log(
                `Permanent payment ${paymentId}: credited $${result.delta.toFixed(2)} `
                + `to user ${result.userId} on deposit ${opened.depositId}.`
            );
            notifyDepositCredited({ depositId: opened.depositId }).catch((error) => {
                logger.error(`Deposit ${opened.depositId}: receipt email failed (${error.message}).`);
            });
            eventNotifications.depositCredited({
                userId: result.userId,
                depositId: opened.depositId,
                amount: result.delta,
                creditedAt: result.creditedAt,
                assetCode: wallet.currency,
                actuallyPaid,
                network: wallet.network || null
            });
            nowPaymentsCustomers.ensureNowPaymentsCustomer(result.userId);
        } catch (error) {
            await client.query('ROLLBACK').catch(() => {});
            summary.skipped += 1;
            logger.error(`Permanent payment ${paymentId}: could not be credited (${error.message}).`);
        } finally {
            client.release();
        }
    }

    if (summary.credited > 0) {
        logger.log(`Recovered ${summary.credited} permanent-address payment(s) that had no callback.`);
    }
    return summary;
}

module.exports = {
    reconcilePendingDeposits,
    reconcilePermanentAddressPayments,
    fetchProviderPayment,
    failOrphanedDeposits,
    expireUnpaidDeposits
};