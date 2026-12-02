const pool = require('../config/db');

/**
 * Permanent, per-user, per-currency deposit addresses.
 *
 * ## Why this exists
 *
 * `POST /v1/payment` mints a fresh `pay_address` every time it is called. Calling it per deposit
 * means a user who closes the deposit dialog and opens it again gets a second address, and the
 * two are distinguishable only by the order of the rows. That is what `findResumableDeposit` in
 * `paymentController.js` papers over: it reuses an address only when the asset *and the amount*
 * both match, so it covers "the same deposit, looked at again" and nothing else.
 *
 * The vendor documents the durable pattern: create one payment for a (user, currency) pair, save
 * the address it returns, and give that address back for every later request for the same pair.
 * The pair is keyed in `user_wallets`, and the address is permanent for the life of that row.
 *
 * ## Why the insert is an upsert and not a read-then-write
 *
 * `getOrCreate` reads, finds nothing, calls the provider, and inserts. Two concurrent requests for
 * a user who has never deposited that coin both read "no address", both mint a payment, and both
 * insert. Without a constraint both rows survive: the user is shown two addresses and the deposit
 * paid to whichever one was not the one the reconciliation job looks up. The money arrives at the
 * provider against an order this app can no longer resolve, and nothing errors.
 *
 * So the insert carries `ON CONFLICT (user_id, currency) DO NOTHING` and the loser re-reads and
 * returns the winner's row. Both callers end up on one address, only one payment was ever minted,
 * and the orphan payment is simply one the provider expires. The unique index is what makes that
 * true; the code alone would not be.
 *
 * ## What a repeat deposit looks like
 *
 * Sending to this address a second time does not update the original payment. The provider
 * reports it as a *new* payment id with `parent_payment_id` set to the payment that minted the
 * address. That is why `nowpayments_wallet_id` is NOT NULL and indexed: it is the only route from
 * a repeat payment back to its owner, and crediting one is `findWalletByParentPaymentId`'s job.
 *
 * Without a path that credits those repeat payments this service is actively dangerous -- every
 * repeat deposit would be acknowledged and dropped. `openRepeatDeposit` is that path, and the two
 * are meant to land together.
 */

/**
 * The saved address for a (user, currency) pair, or null.
 *
 * `forUpdate` is off by default because the read is a lookup, not a claim. The caller that
 * intends to create one does not lock here either: the race is resolved by the unique index at
 * insert time, which is cheaper and does not hold a row lock across a provider call.
 */
async function findWallet(userId, currency) {
    const result = await pool.query(
        `SELECT id, user_id, currency, deposit_address, nowpayments_wallet_id,
                pay_amount, payin_extra_id, network, created_at
           FROM user_wallets
          WHERE user_id = $1 AND currency = $2`,
        [userId, String(currency).toUpperCase()]
    );
    return result.rows[0] || null;
}

/** The wallet a repeat payment belongs to, resolved through the minting payment id. */
async function findWalletByParentPaymentId(parentPaymentId) {
    // NOWPayments offers an "All-Strings" callback format in which every field arrives as a
    // string, and that format renders a null `parent_payment_id` as the four characters "null".
    // Sent through unfiltered, that text is a real lookup key: it would match whatever row happens
    // to hold it, and a parent payment's callback would be attributed to a user's wallet. A parent
    // payment has no parent, so the honest answer is that there is nothing to look up.
    if (parentPaymentId === null || parentPaymentId === undefined) return null;
    const key = String(parentPaymentId).trim();
    if (!key || key.toLowerCase() === 'null' || key.toLowerCase() === 'undefined') return null;

    const result = await pool.query(
        `SELECT id, user_id, currency, deposit_address, nowpayments_wallet_id,
                pay_amount, payin_extra_id, network, created_at
           FROM user_wallets
          WHERE nowpayments_wallet_id = $1`,
        [key]
    );
    return result.rows[0] || null;
}

/**
 * Returns the user's permanent address for a currency, minting one only if there is none.
 *
 * `createPayment` is injected rather than required at the top of the module so that the provider
 * call can be stubbed in tests without a network, and so that this file has no import cycle with
 * `nowPayments` (which is a large module that pulls in undici and a proxy pool).
 *
 * `amountUsd` is only used if a payment has to be minted. It is quoted into the provider's
 * `price_amount`, and the provider's `pay_amount` -- the exact figure the user must send -- is
 * what gets stored, not the USD figure the user typed. Those are different numbers in different
 * units, and the deposit instructions are built from the second one.
 */
async function getOrCreateDepositAddress(userId, currency, {
    amountUsd,
    createPayment,
    logger = console,
} = {}) {
    if (typeof createPayment !== 'function') {
        throw new Error('getOrCreateDepositAddress requires a createPayment function.');
    }
    const assetCode = String(currency || '').toUpperCase();
    if (!assetCode) throw new Error('getOrCreateDepositAddress requires a currency.');
    const ownerId = Number(userId);
    if (!Number.isInteger(ownerId) || ownerId <= 0) {
        throw new Error('getOrCreateDepositAddress requires a valid user id.');
    }

    const existing = await findWallet(ownerId, assetCode);
    if (existing) return existing;

    // Nothing saved, so this may be the mint. The provider is called outside any transaction: it
    // is a network call with a twelve-second timeout, and holding a database transaction open
    // across it would keep a connection from the pool for that whole time. On Vercel that pool is
    // the scarcest resource in the process.
    const payment = await createPayment({ priceAmount: amountUsd, payCurrency: assetCode });
    return saveMintedAddress(ownerId, assetCode, payment, { logger });
}

/**
 * Stores an address for a payment that has already been created.
 *
 * Split out from `getOrCreateDepositAddress` because the deposit endpoint has already made its
 * provider call by the time it knows the address -- it needs `pay_amount` for the deposit row in
 * the same breath. Having it mint a second payment here would leave two addresses for one user,
 * which is the exact failure this module exists to prevent, so the insert and its conflict
 * handling live in one place instead.
 *
 * Returns the row that is now the user's address for this currency, which is not necessarily the
 * one that was just minted: a concurrent request may have won the race.
 */
async function saveMintedAddress(userId, currency, payment, { logger = console } = {}) {
    const assetCode = String(currency || '').toUpperCase();
    const ownerId = Number(userId);
    const providerPaymentId = String(payment.payment_id || '');
    const address = String(payment.pay_address || '');
    const payAmount = Number(payment.pay_amount);
    if (!providerPaymentId || !address || !Number.isFinite(payAmount) || payAmount <= 0) {
        // Thrown rather than stored. A row with no address, or an address with no amount, cannot
        // be paid and cannot be recognised as paid; storing one would turn a provider contract
        // violation into a support ticket six weeks later.
        throw new Error(
            'NOWPayments returned incomplete instructions for a permanent deposit address ' +
            `(payment_id=${providerPaymentId || 'none'}, address=${address ? 'present' : 'missing'}, ` +
            `pay_amount=${payment.pay_amount}).`
        );
    }

    const insert = await pool.query(
        `INSERT INTO user_wallets
             (user_id, currency, deposit_address, nowpayments_wallet_id, pay_amount, payin_extra_id, network)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (user_id, currency) DO NOTHING
         RETURNING id, user_id, currency, deposit_address, nowpayments_wallet_id,
                   pay_amount, payin_extra_id, network, created_at`,
        [
            ownerId,
            assetCode,
            address,
            providerPaymentId,
            payAmount,
            payment.payin_extra_id ? String(payment.payin_extra_id) : null,
            // The provider names the network for the payment it just minted. Falling back to the
            // ticker is what the deposit row has always done, and keeping the two the same means a
            // warning shown next to a permanent address cannot disagree with the row it came from.
            payment.network ? String(payment.network) : assetCode
        ]
    );

    if (insert.rows.length > 0) return insert.rows[0];

    // Lost the race. Another request for the same pair minted and stored first, so that address
    // is the user's permanent one and the payment just made is an orphan the provider will expire.
    // Returning the stored row rather than the one we made is the entire point of the constraint.
    const winner = await findWallet(ownerId, assetCode);
    if (!winner) {
        // The conflicting row was deleted between our insert and this read. Not reachable through
        // the API (wallets are only ever deleted with their user), but if it ever happened the
        // right answer is the address we actually minted rather than nothing at all.
        logger.warn(
            `user_wallets lost its row for user ${ownerId}/${assetCode} mid-race; ` +
            'returning the freshly minted address without persisting it.'
        );
        return {
            id: null,
            user_id: ownerId,
            currency: assetCode,
            deposit_address: address,
            nowpayments_wallet_id: providerPaymentId,
            pay_amount: String(payAmount),
            payin_extra_id: payment.payin_extra_id ? String(payment.payin_extra_id) : null,
            network: payment.network ? String(payment.network) : assetCode,
            created_at: new Date().toISOString()
        };
    }
    return winner;
}

/** The wallet whose address was handed out by this specific minting payment. */
async function findWalletByPaymentId(providerPaymentId) {
    const key = String(providerPaymentId ?? '').trim();
    if (!key || key.toLowerCase() === 'null' || key.toLowerCase() === 'undefined') return null;

    const result = await pool.query(
        `SELECT id, user_id, currency, deposit_address, nowpayments_wallet_id,
                pay_amount, payin_extra_id, network, created_at
           FROM user_wallets
          WHERE nowpayments_wallet_id = $1`,
        [key]
    );
    return result.rows[0] || null;
}

/**
 * The smallest deposit this app will credit, in USD.
 *
 * A crypto deposit no longer carries a typed amount -- the address is permanent and the provider
 * reports whatever arrived -- so there is no form field to hold a floor. This is where the floor
 * applies instead: on the value the provider reported, at the moment the row is opened.
 *
 * It is far below any real deposit, because the provider's own per-coin minimum is what actually
 * gates this (~$18 for TRX on this account). A payment under a dollar is dust rather than a
 * deposit, and crediting it would mean paying out chain fees to move a balance nobody can spend.
 */
const MIN_CREDITABLE_DEPOSIT_USD = 1;

/**
 * Opens the `deposits` row for a payment that arrived at an address that already had one.
 *
 * ## Why a repeat is its own deposit row
 *
 * With "several payments per order" off, a second send to a permanent address is not part of the
 * original order. The provider opens a fresh payment with its own `payment_id`, its own amount and
 * its own lifecycle, reporting `parent_payment_id` only so the address can be traced back to its
 * owner. So the second send is a second deposit, and crediting it as one would have to mean either
 * overwriting the first (losing it) or folding it into the first (double-crediting it, because the
 * parent's own `finished` callback has already credited its own arrival). Each payment therefore
 * gets its own row and the existing single-payment pipeline settles each one on its own terms.
 *
 * The pipeline this feeds looks the row up by `deposits.id`, which arrives as `order_id` on every
 * callback. A repeat's `order_id` names the *minting* payment instead, so the caller needs a real
 * row id to hand back -- that is what this returns.
 *
 * ## Idempotency
 *
 * `provider_payment_id` is UNIQUE, so the insert is an upsert and redelivery of the same callback
 * resolves to the same row rather than opening a second one. Without that, a webhook retry -- and
 * the provider does retry -- would credit the same arrival twice, because `creditConfirmedDeposit`
 * deduplicates on `source_id` per payment id and each new row would carry a fresh one.
 */
async function openRepeatDeposit(wallet, {
    providerPaymentId,
    usdAmount,
    coinAmount,
    logger = console,
} = {}) {
    const paymentId = String(providerPaymentId || '').trim();
    if (!paymentId || paymentId.toLowerCase() === 'null') {
        return { ok: false, reason: 'the callback carries no payment id to key the row on' };
    }

    // `deposits.amount` carries `CHECK (amount > 0)`, so a zero-valued callback cannot be stored
    // and would otherwise abort the surrounding transaction with a constraint violation rather than
    // a decision. A repeat payment with no USD value has nothing to credit.
    const amount = Number(usdAmount);
    if (!Number.isFinite(amount) || amount <= 0) {
        return {
            ok: false,
            reason: `the callback reports no positive USD amount (price_amount=${usdAmount})`
        };
    }

    // No floor here. A permanent address is the user's own, for life, and it accepts whatever
    // arrives at it -- which is the whole point of giving one out. A minimum applied here gates
    // money that has already landed, and the only effect is to leave a real deposit sitting in
    // "waiting" forever while the provider waits for an amount the app will never credit. The
    // provider's own per-coin minimum is what stops a payment being created at all, and that is
    // enforced before the address is minted, not after the money has arrived.
    //
    // Dust is still refused, but "dust" is under a cent: below that there is no deposit, only
    // noise, and crediting it would mean paying chain fees to move a balance nobody can spend.
    if (amount < MIN_CREDITABLE_DEPOSIT_USD) {
        return {
            ok: false,
            uncreditable: true,
            reason: `the payment of ${usdAmount} USD is below the ${MIN_CREDITABLE_DEPOSIT_USD} USD minimum `
                + 'this app credits.'
        };
    }

    const coin = Number(coinAmount);
    const insert = await pool.query(
        // No `expires_at`. This row is money that arrived at an address this app gave out permanently,
        // and the address does not expire -- so the row has no deadline to meet and must not be
        // given one. A provider `expiration_estimate_date` belongs to a *freshly minted* address,
        // which is valid for a few minutes while the visitor sends to it; a repeat send to a
        // permanent address has no such window, and writing a deadline here would mark a row that
        // is genuinely settled as about to lapse, which is how permanent addresses started showing
        // as expired in the history list.
        `INSERT INTO deposits
             (user_id, provider, provider_payment_id, amount, asset_code, deposit_address,
              currency_code, pay_amount, payin_extra_id, status)
         VALUES ($1, 'nowpayments', $2, $3, $4, $5, 'USD', $6, $7, 'pending')
         ON CONFLICT (provider_payment_id) DO NOTHING
         RETURNING id`,
        [
            wallet.user_id,
            paymentId,
            amount,
            wallet.currency,
            wallet.deposit_address,
            Number.isFinite(coin) && coin > 0 ? coin : null,
            wallet.payin_extra_id || null
        ]
    );
    if (insert.rows.length > 0) {
        return { ok: true, depositId: insert.rows[0].id, created: true };
    }

    const existing = await pool.query(
        `SELECT id FROM deposits WHERE provider_payment_id = $1`,
        [paymentId]
    );
    if (existing.rows.length > 0) {
        return { ok: true, depositId: existing.rows[0].id, created: false };
    }

    // The conflict fired on a different constraint than the one we expected, so the re-read found
    // nothing. Surfaced rather than invented: returning an id we do not have would credit the wrong
    // row, and returning nothing would silently drop the payment.
    logger.error(
        `deposits conflicted on provider_payment_id=${paymentId} but no row reads back for it.`
    );
    return { ok: false, reason: 'the stored row for this payment could not be read back' };
}

module.exports = {
    MIN_CREDITABLE_DEPOSIT_USD,
    findWallet,
    findWalletByParentPaymentId,
    findWalletByPaymentId,
    getOrCreateDepositAddress,
    saveMintedAddress,
    openRepeatDeposit
};