const pool = require('../config/db');
const { PAYMENT_STATUSES, PAYOUT_STATUSES } = require('./nowPayments');
// One definition of the floor, shared with the code that opens a repeat deposit, so the amount
// that is refused a row and the amount that is refused a credit cannot drift apart.
const { MIN_CREDITABLE_DEPOSIT_USD } = require('./depositAddresses');
const { awardXp, XP_SOURCES, calculateDepositXp } = require('./levels');
const { formatUsd } = require('./money');

/**
 * The only provider statuses that credit a balance.
 */
const creditingProviderStatuses = new Set([
    PAYMENT_STATUSES?.FINISHED || 'finished'
]);

/** Provider statuses that mean the payment was refused and will never succeed. */
const failingProviderStatuses = new Set([
    PAYMENT_STATUSES?.FAILED || 'failed',
    PAYMENT_STATUSES?.REFUNDED || 'refunded'
]);

/**
 * Provider statuses that mean the address lapsed, rather than the payment being refused.
 *
 * Split out from `failingProviderStatuses` even though both close the deposit, because they are
 * different facts and the user is told different things about each.
 *
 * `failed` says the payment was rejected. `expired` says the address timed out before anything
 * was sent. They have been folded together since the schema gained an `expired` status, which
 * meant the column was written by nothing and `notifyDepositFailed` -- which reads the *stored*
 * status to decide -- always reported every lapse as a failure. The consequence was a user who
 * simply forgot a deposit being told their payment "could not be completed", and an expiry notice
 * that never fired for the one case it was written for.
 *
 * Ordered before the failing set in `targetStatusFor` because a status can only be in one of
 * them, and the more specific answer is the one worth keeping.
 */
const expiringProviderStatuses = new Set([
    PAYMENT_STATUSES?.EXPIRED || 'expired'
]);

/**
 * Every payment status the provider documents, in lower case.
 */
const knownProviderStatuses = new Set(
    PAYMENT_STATUSES 
        ? Object.values(PAYMENT_STATUSES).map(s => String(s).toLowerCase())
        : ['finished', 'failed', 'refunded', 'expired', 'waiting', 'confirming', 'sending', 'partially_paid']
);

/**
 * Whether the provider reports the customer as having sent the full amount.
 *
 * `payment_status: finished` is the provider's documented terminal success state, and it is
 * the only status that reaches this function. It is still not evidence on its own: the
 * provider sets it, and anything that can post a signed callback can carry it, so the credit
 * has to rest on the money having actually arrived.
 *
 * Two fields are required, and the absence of either is a refusal rather than a pass:
 *
 *  - `actually_paid`, what the provider says arrived, and
 *  - `pay_amount`, the amount the customer was quoted when the payment was created.
 *
 * The comparison is against `pay_amount` and never against `price_amount`. `price_amount`
 * is the fiat value of the deposit; `actually_paid` is a quantity of coin. Comparing a coin
 * amount to a fiat number is a units error that either always passes or always fails
 * depending on the exchange rate, and a check whose verdict depends on the price of the
 * asset is not a check.
 *
 * An earlier version of this function fell back to "if the numbers are missing or
 * unparseable, trust the status string". That made every malformed or partial callback a
 * credit: a `finished` body with no `actually_paid` at all -- exactly what a misconfigured
 * proxy, a truncated delivery, or a hand-rolled request produces -- passed the check and
 * funded a balance. A missing field is not evidence of payment, so it is refused. The cost
 * of refusing is a delay: reconciliation re-asks the provider on its next sweep, and
 * a payment that really did finish is credited then.
 *
 * The tolerance is relative, because crypto amounts span many orders of magnitude and a
 * fixed epsilon is either noise on a large amount or a real underpayment on a small one.
 */
function isPaymentFullyPaid(payload) {
    if (!payload) return false;

    const actuallyPaid = Number(payload.actually_paid);
    const payAmount = Number(payload.pay_amount);

    if (!Number.isFinite(actuallyPaid) || !Number.isFinite(payAmount) || payAmount <= 0) {
        return false;
    }

    // The slack is purely relative, with no absolute floor. Binary floating point error is
    // itself relative, so a relative tolerance is exactly as generous for a large amount as
    // for a small one; an absolute epsilon on top of it is not slack at all on a quoted amount
    // smaller than the epsilon, where it turns "nothing arrived" into a pass. The tolerance is
    // therefore the product alone, and anything beyond it is a real shortfall.
    const tolerance = payAmount * 1e-9;
    return actuallyPaid + tolerance >= payAmount;
}

/**
 * Maps a provider status onto the stored `deposits.status`.
 *
 * Returns one of `confirmed`, `failed`, `expired` or `confirming`. The first three are terminal;
 * `confirming` is the "keep watching this one" answer for a payment that is moving but not done.
 *
 * `expired` is checked before `failed` because it is the more specific of the two, and the stored
 * status is what every downstream reader -- the notification copy, the failure email, the history
 * badge -- uses to decide what to tell the user.
 */
function targetStatusFor(providerStatus) {
    const status = String(providerStatus || '').toLowerCase();
    if (creditingProviderStatuses.has(status)) return 'confirmed';
    if (expiringProviderStatuses.has(status)) return 'expired';
    if (failingProviderStatuses.has(status)) return 'failed';
    return 'confirming';
}

/**
 * The point a provider status has reached in the deposit lifecycle, or null.
 *
 * A callback carrying `actually_paid: 0` is the provider saying the address exists, not that a
 * payment exists. Treating it as a detection was what announced deposits the moment the cashier
 * opened. A positive amount is the minimum evidence of a payment, and it is required here as
 * well as in the credit path.
 *
 * `confirmed` and `sending` are on-chain success states; `finished` is deliberately absent
 * because it is the credit event, and announcing it as a stage as well is the duplicate the
 * stage categories exist to prevent.
 */
function depositLifecycleStage(providerStatus, payload) {
    const status = String(providerStatus || '').toLowerCase();
    const paid = Number(payload?.actually_paid);
    if (!Number.isFinite(paid) || paid <= 0) return null;
    if (status === 'confirming' || status === 'partially_paid' || status === 'waiting') return 'detected';
    // `spending` is the provider's own stage between a confirmed payment and one it has finished
    // settling, so it belongs with `sending` rather than falling through to no stage at all.
    if (status === 'confirmed' || status === 'sending' || status === 'spending') return 'chain_confirmed';
    return null;
}

/**
 * Marks a deposit confirmed and credits the user balance exactly once.
 * Also backfills `provider_payment_id` if it was previously NULL on the deposit row.
 *
 * Must be called with a client that already has an open transaction.
 */
async function creditConfirmedDeposit(client, deposit, description) {
    const claimed = await client.query(
        `UPDATE deposits
         SET status = 'confirmed', 
             credited_at = NOW(), 
             updated_at = NOW(),
             provider_payment_id = COALESCE(provider_payment_id, $2)
         WHERE id = $1 AND credited_at IS NULL
         RETURNING user_id, amount, asset_code, pay_currency,
                   COALESCE(actually_paid, pay_amount, 0) AS coin_amount,
                   COALESCE(coin_credited, 0) AS coin_credited, credited_at`,
        [deposit.id, deposit.provider_payment_id || null]
    );

    if (claimed.rows.length === 0) {
        return { credited: false, amount: null };
    }

    const {
        user_id: userId, amount, asset_code: assetCode, pay_currency: payCurrency,
        coin_amount: coinAmount, coin_credited: alreadyCoinCredited, credited_at: creditedAt
    } = claimed.rows[0];

    // A crypto deposit belongs in the wallet for the coin that arrived. Crediting cash as
    // well made one deposit spendable twice -- once from USD and once from the selected
    // coin -- and it is the reason a SOL deposit could show in USD and nowhere else.
    const coinAsset = String(payCurrency || assetCode || '').trim().toUpperCase();
    const numericCoin = Number(coinAmount);
    const numericFiat = Number(amount);
    // The asset decides the wallet; the amount only decides whether there is anything to add.
    // Using `numericCoin > 0` as part of the asset test meant a crypto deposit whose coin
    // amount was zero or missing fell through to the USD cash branch -- the exact wrong-wallet
    // bug this path is meant to prevent.
    const isCryptoAsset = Boolean(coinAsset) && coinAsset !== 'USD';
    const coinDelta = isCryptoAsset && Number.isFinite(numericCoin)
        ? Math.max(0, numericCoin - (Number(alreadyCoinCredited) || 0))
        : 0;

    if (!isCryptoAsset) {
        const balanceUpdate = await client.query(
            'UPDATE users SET balance = balance + $1 WHERE id = $2',
            [amount, userId]
        );
        if (balanceUpdate.rowCount !== 1) {
            throw new Error(`Deposit ${deposit.id} was claimed but user ${userId} could not be credited.`);
        }
    }

    // Award XP for deposit
    try {
        const xpAmount = await calculateDepositXp(amount);
        if (xpAmount > 0) {
            await awardXp(userId, XP_SOURCES.DEPOSIT, xpAmount, deposit.id, `Deposit of ${formatUsd(amount)}`, client);
        }
    } catch (xpError) {
        // Log but don't fail the deposit
        console.error('Failed to award XP for deposit:', xpError.message);
    }

    const ledgerInsert = await client.query(
        `INSERT INTO balance_transactions (user_id, amount, transaction_type, source_id, description, deposit_id)
         VALUES ($1, $2, 'deposit', $3, $4, $5)
         ON CONFLICT (transaction_type, source_id) DO NOTHING
         RETURNING id`,
        // `source_id` is the provider's identifier and cannot say which of our deposits it was,
        // so the link to the deposit is carried separately. Without it a ledger row could only
        // ever say "a deposit was credited", never which one, and the history list could not
        // offer a receipt for the row it is showing. See migration 027.
        [userId, amount, deposit.ledger_source_id, description, deposit.id]
    );

    if (ledgerInsert.rowCount !== 1) {
        throw new Error(`Deposit ${deposit.id} conflicts with an existing ledger entry for ${deposit.ledger_source_id}.`);
    }

    // Keep the coin holding in step with what actually arrived. `coin_credited` is the
    // running total, not `actually_paid`: the permanent-address path writes the arrival to
    // `actually_paid` before this runs, so using that column here produced a zero delta and
    // silently skipped the wallet credit.
    if (isCryptoAsset && coinDelta > 0) {
        await client.query(
            `INSERT INTO user_coin_balances (user_id, asset_code, amount, fiat_amount, updated_at)
             VALUES ($1, $2, $3, $4, NOW())
             ON CONFLICT (user_id, asset_code) DO UPDATE
             SET amount = user_coin_balances.amount + EXCLUDED.amount,
                 fiat_amount = COALESCE(user_coin_balances.fiat_amount, 0) + EXCLUDED.fiat_amount,
                 updated_at = NOW()`,
            [userId, coinAsset, coinDelta, Number.isFinite(numericFiat) ? numericFiat : null]
        );
        await client.query(
            'UPDATE deposits SET coin_credited = COALESCE(coin_credited, 0) + $1, updated_at = NOW() WHERE id = $2',
            [coinDelta, deposit.id]
        );
    }

    return { credited: true, amount, credited_at: creditedAt, coinAsset: isCryptoAsset ? coinAsset : null, coinCredited: coinDelta };
}

/**
 * Applies a non-crediting provider status to a deposit without touching balances.
 * Optionally backfills `provider_payment_id` if provided.
 *
 * Returns whether the status actually *changed*, not merely whether a row was written. The
 * provider repeats notifications, and the reconciliation sweep re-reads the same deposit on
 * every pass, so a row that already reads `failed` gets this call again and again. Reporting
 * that as a change would send the user a fresh "your deposit did not go through" every time,
 * which trains people to ignore the one email that matters here. Idempotence is what makes
 * the notification safe to fire off the back of this return value.
 *
 * The backfill is a separate statement for the same reason: it is not a status change and
 * must still happen on a repeat, while the status update must not.
 *
 * Must be called with a client that already has an open transaction.
 */
async function applyDepositStatus(client, depositId, status, providerPaymentId = null) {
    const result = await client.query(
        `UPDATE deposits
         SET status = $1,
             updated_at = NOW()
         WHERE id = $2
           AND credited_at IS NULL
           AND status IS DISTINCT FROM $1
         RETURNING id`,
        [status, depositId]
    );

    if (providerPaymentId) {
        await client.query(
            `UPDATE deposits
             SET provider_payment_id = $1, updated_at = NOW()
             WHERE id = $2 AND provider_payment_id IS NULL`,
            [providerPaymentId, depositId]
        );
    }

    return result.rowCount > 0;
}

/**
 * Records what the provider says has arrived, without deciding anything about the deposit.
 *
 * A short payment is not a failure the provider reports as one. The payment sits at
 * `partially_paid`, the customer can send the remainder to the same address, and the payment
 * then finishes and is credited in full. So this function deliberately changes no status and
 * touches no balance: it exists so the shortfall is *recorded* while it is happening, which is
 * the difference between a deposit an operator can see and one they can only reconstruct by
 * asking the provider.
 *
 * The comparison against `pay_amount` is the same relative one `isPaymentFullyPaid` uses, for
 * the same reason, and it is reused rather than reimplemented so the two cannot disagree about
 * what counts as short. A provider that reports a total below the quote is short by definition;
 * one that reports it at or above is not, whatever the status string says.
 *
 * `underpaid_at` is set once and never moved, so it answers "how long has this been short"
 * rather than "when was it last looked at". It is not cleared when the shortfall closes: the
 * record that a deposit was once underpaid is worth keeping, and the column is only read for
 * deposits that are still short.
 *
 * Safe to call on a credited deposit, and on one whose row has already been closed: the guard
 * is `credited_at IS NULL`, so a late callback about money that has been credited cannot
 * rewrite history, and a repeat callback writes the same value again.
 *
 * `client` is injectable because the callback path holds the row `FOR UPDATE` inside an open
 * transaction. Taking a second connection for this write would block on the lock the calling
 * transaction already holds -- the process waiting on itself -- so the caller must pass its own
 * client when it has one. The default is for the read-only callers that have no transaction.
 */
async function recordPartialPayment(depositId, { actuallyPaid, payCurrency, payAmount } = {}, client = pool) {
    const id = Number(depositId);
    if (!Number.isInteger(id) || id <= 0) return { recorded: false, short: false };

    // A missing or unparseable figure is not a shortfall and not a payment; recording either
    // would put a number on the row that the provider never asserted. A callback stripped of
    // its fields is exactly what a misconfigured proxy produces, and it must leave no trace
    // beyond the refusal that already happened upstream.
    //
    // The absence check is explicit rather than left to `Number()`, because `Number(null)` and
    // `Number('')` are both exactly 0: a body with `"actually_paid": null` would otherwise store
    // a hard zero on the deposit and read as "the customer sent nothing", which is a claim about
    // the payment rather than an absence of one.
    if (actuallyPaid === null || actuallyPaid === undefined || actuallyPaid === '' ||
        typeof actuallyPaid === 'boolean') {
        return { recorded: false, short: false };
    }
    const paid = Number(actuallyPaid);
    if (!Number.isFinite(paid) || paid < 0) return { recorded: false, short: false };

    const currency = String(payCurrency || '').trim().toLowerCase().slice(0, 24) || null;
    const required = Number(payAmount);
    // Only a shortfall can be measured against a quote. With no quote to compare, the amount is
    // still worth recording, but whether it is short is unknown and must not be guessed.
    const short = Number.isFinite(required) && required > 0
        ? !isPaymentFullyPaid({ actually_paid: paid, pay_amount: required })
        : false;

    const result = await client.query(
        `UPDATE deposits
         SET actually_paid = $1,
             pay_currency = COALESCE($2, pay_currency),
             underpaid_at = CASE WHEN $3 AND underpaid_at IS NULL THEN NOW() ELSE underpaid_at END,
             updated_at = NOW()
         WHERE id = $4
           AND credited_at IS NULL
         RETURNING id`,
        [paid, currency, short, id]
    );

    return { recorded: result.rowCount > 0, short };
}

/**
 * The part of a total that has not been credited yet, in USD.
 *
 * A permanent address has no agreed amount: the customer may send any figure, and the provider
 * may report it in stages -- a first `partially_paid` callback, then `finished` once a second
 * send brings the payment up. Each callback carries the *cumulative* `actually_paid`, so the
 * amount still owed to the customer is the difference between that value and what this app has
 * already paid out, never the value itself.
 *
 * Rounded to cents before the comparison so a conversion that lands one floating-point ulp above
 * a previous total does not produce a one-cent credit, and floored at zero so a provider that
 * reports less than before cannot claw a balance back. Deliberately pure and exported: an
 * off-by-one here is a wrong balance, so it is tested without a database.
 */
function incrementalCreditAmount(usdTotal, previouslyCredited) {
    const total = Number(usdTotal);
    if (!Number.isFinite(total) || total <= 0) return 0;
    const previously = Number(previouslyCredited);
    const base = Number.isFinite(previously) && previously > 0 ? previously : 0;
    return Math.max(0, Math.round((total - base) * 100) / 100);
}

/**
 * Credits the part of an arrival at a permanent address that has not been paid out yet.
 *
 * ## Why this is not `creditConfirmedDeposit`
 *
 * That function credits a quoted deposit exactly once and closes it. That is right for a payment
 * the customer was told to fund to a specific figure: a shortfall is a shortfall, and the row
 * stays open for a top-up. A permanent address is the opposite situation. There is no figure the
 * customer agreed to -- the amount used to mint the address is an internal provider detail -- so
 * a send that comes in under it is not an underpayment to refuse, it is simply the deposit. And
 * because the provider reports the running total on every callback, "credit once" would silently
 * keep a later top-up. This function credits the delta and moves the row's recorded total to the
 * provider's latest figure, so a payment that arrives in two parts is paid out in two parts.
 *
 * ## Idempotency
 *
 * The ledger insert comes before the balance write and is the claim. Its `source_id` is the
 * provider payment id for the first credit and the payment id plus the already-credited total for
 * later ones, so a redelivered callback computes a zero delta and writes nothing, while a genuine
 * top-up gets a source id that has not been used. If the insert conflicts, this returns without
 * touching the balance -- which is what makes a duplicate delivery harmless rather than a reason
 * to hope it does not happen.
 *
 * Must be called with a client that already has an open transaction. Returns:
 * `{ credited, duplicate, delta, total, userId, creditedAt }`.
 */
async function creditArrivedValue(client, {
    depositId,
    paymentId,
    usdTotal,
    coinTotal = null,
    coinAsset = null,
    description = 'Crypto deposit'
} = {}) {
    const id = Number(depositId);
    if (!Number.isInteger(id) || id <= 0) throw new Error('creditArrivedValue needs a deposit id.');

    const locked = await client.query(
        `SELECT id, user_id, amount, usd_credited, credited_at, actually_paid, asset_code,
                pay_currency, COALESCE(coin_credited, 0) AS coin_credited
           FROM deposits WHERE id = $1 FOR UPDATE`,
        [id]
    );
    if (locked.rows.length === 0) throw new Error(`Deposit ${id} does not exist.`);
    const row = locked.rows[0];

    // A row that was never credited has nothing paid out against it, whatever provisional figure
    // a detection stage stored in `usd_credited` for display.
    const previouslyCredited = row.credited_at
        ? Number(row.usd_credited ?? row.amount) || 0
        : 0;
    const total = Math.round(Number(usdTotal) * 100) / 100;
    const delta = incrementalCreditAmount(total, previouslyCredited);

    const coin = Number(coinTotal);
    // `actually_paid` records the arrival, not what has been added to the wallet. Using it
    // as the running total made every permanent-address credit look like a duplicate coin
    // amount, so the wallet stayed empty while the USD side was credited.
    const previousCoin = Number(row.coin_credited) || 0;
    const coinDelta = Number.isFinite(coin) && coin > previousCoin ? coin - previousCoin : 0;

    const recordArrival = async () => {
        if (!Number.isFinite(coin) || coin <= previousCoin) return;
        await client.query(
            `UPDATE deposits SET actually_paid = $2, updated_at = NOW()
              WHERE id = $1`,
            [id, coin]
        );
    };

    // The asset decides the wallet; the amount does not. A crypto arrival whose coin delta is
    // zero must not fall through to the USD branch and make the same money spendable as cash.
    const normalizedAsset = String(coinAsset || row.pay_currency || row.asset_code || '')
        .trim().toUpperCase();
    const isCryptoAsset = Boolean(normalizedAsset) && normalizedAsset !== 'USD';

    if (delta < MIN_CREDITABLE_DEPOSIT_USD || (isCryptoAsset && coinDelta <= 0)) {
        await recordArrival();
        return {
            credited: false,
            duplicate: delta === 0 || (isCryptoAsset && coinDelta <= 0),
            delta: 0,
            total: previouslyCredited,
            userId: row.user_id,
            creditedAt: row.credited_at || null,
        };
    }

    const ledgerSourceId = previouslyCredited > 0
        ? `nowpayments:${paymentId}:${previouslyCredited.toFixed(2)}`
        : `nowpayments:${paymentId}`;

    const ledger = await client.query(
        `INSERT INTO balance_transactions (user_id, amount, transaction_type, source_id, description, deposit_id)
         VALUES ($1, $2, 'deposit', $3, $4, $5)
         ON CONFLICT (transaction_type, source_id) DO NOTHING
         RETURNING id`,
        [row.user_id, delta, ledgerSourceId, description, id]
    );
    if (ledger.rowCount !== 1) {
        await recordArrival();
        return {
            credited: false,
            duplicate: true,
            delta: 0,
            total: previouslyCredited,
            userId: row.user_id,
            creditedAt: row.credited_at || null,
        };
    }

    // Crypto deposits fund the coin wallet only. Cash is a separate ledger, and adding the
    // same arrival to both lets a player stake it twice -- once by selecting USD and again
    // by selecting the coin. A wrong-asset send is credited to the coin that actually
    // arrived (`pay_currency`), not to the address's coin, because that is what the provider
    // received.
    if (!isCryptoAsset) {
        const balanceUpdate = await client.query(
            'UPDATE users SET balance = balance + $1 WHERE id = $2',
            [delta, row.user_id]
        );
        if (balanceUpdate.rowCount !== 1) {
            throw new Error(`Deposit ${id} was claimed but user ${row.user_id} could not be credited.`);
        }
    } else {
        await client.query(
            `INSERT INTO user_coin_balances (user_id, asset_code, amount, fiat_amount, updated_at)
             VALUES ($1, $2, $3, $4, NOW())
             ON CONFLICT (user_id, asset_code) DO UPDATE
             SET amount = user_coin_balances.amount + EXCLUDED.amount,
                 fiat_amount = COALESCE(user_coin_balances.fiat_amount, 0) + EXCLUDED.fiat_amount,
                 updated_at = NOW()`,
            [row.user_id, normalizedAsset, coinDelta, delta]
        );
    }

    try {
        const xpAmount = await calculateDepositXp(delta);
        if (xpAmount > 0) {
            await awardXp(row.user_id, XP_SOURCES.DEPOSIT, xpAmount, id, `Deposit of ${formatUsd(delta)}`, client);
        }
    } catch (xpError) {
        console.error('Failed to award XP for deposit:', xpError.message);
    }

    const updated = await client.query(
        `UPDATE deposits
            SET amount = $2,
                usd_credited = $2,
                actually_paid = GREATEST(COALESCE(actually_paid, 0), $3),
                coin_credited = COALESCE(coin_credited, 0) + $4,
                status = 'confirmed',
                credited_at = COALESCE(credited_at, NOW()),
                updated_at = NOW()
          WHERE id = $1
          RETURNING credited_at`,
        [id, total, Number.isFinite(coin) ? coin : null, coinDelta > 0 ? coinDelta : 0]
    );

    return {
        credited: true,
        duplicate: false,
        delta,
        total,
        userId: row.user_id,
        creditedAt: updated.rows[0]?.credited_at || null,
        coinAsset: isCryptoAsset ? normalizedAsset : null,
        coinCredited: isCryptoAsset ? coinDelta : 0
    };
}

/**
 * Whether a provider answer means money arrived that this app has not credited.
 *
 * The provider reports `failed` or `expired` for a payment that was abandoned part-way, and the
 * honest reading of that is not "nothing happened". When `actually_paid` is positive the
 * customer has already sent real crypto to an address this app gave them, and the correct
 * response is to keep the row and its amount on file for a person rather than to close it as a
 * clean failure -- which is what would otherwise produce a "your deposit did not go through"
 * email about a deposit that is mostly in the address.
 *
 * Deliberately conservative: it needs a positive amount, so the ordinary abandoned deposit
 * that received nothing still fails normally and unattended.
 */
function hasUncreditedArrival(payload) {
    const paid = Number(payload?.actually_paid);
    return Number.isFinite(paid) && paid > 0;
}

module.exports = {
    creditConfirmedDeposit,
    creditArrivedValue,
    incrementalCreditAmount,
    applyDepositStatus,
    recordPartialPayment,
    hasUncreditedArrival,
    targetStatusFor,
    depositLifecycleStage,
    creditingProviderStatuses,
    failingProviderStatuses,
    expiringProviderStatuses,
    knownProviderStatuses,
    isPaymentFullyPaid,
    PAYOUT_STATUSES,
    MIN_CREDITABLE_DEPOSIT_USD,
    pool
};