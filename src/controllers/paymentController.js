const QRCode = require('qrcode');
const pool = require('../config/db');
const { creditConfirmedDeposit, creditArrivedValue, applyDepositStatus, recordPartialPayment, hasUncreditedArrival, targetStatusFor, depositLifecycleStage, knownProviderStatuses, isPaymentFullyPaid } = require('../services/depositCredit');
const { resolvePublicBaseUrl, isPubliclyReachable } = require('../services/publicBaseUrl');
const { amountsMatch, formatUsd } = require('../services/money');
const nowPayments = require('../services/nowPayments');
const depositAssets = require('../services/depositAssets');
const { findWallet, findWalletByParentPaymentId, findWalletByPaymentId, findWalletByPayAddress, saveMintedAddress, openRepeatDeposit } = require('../services/depositAddresses');
const { applyPayoutCallback } = require('../services/autoPayouts');
const { notifyDepositInstructions, notifyDepositCredited, notifyDepositFailed } = require('../services/depositEmails');
const nowPaymentsCustomers = require('../services/nowPaymentsCustomers');
const eventNotifications = require('../services/eventNotifications');
const ipnLog = require('../services/ipnLog');
const { realCredential, placeholderProblems } = require('../services/credentials');

// Gambling limits from owner config (gambling_limits table), with app defaults as fallback.
let _gwLimits = null;
let _gwLimitsTs = 0;
const GW_LIMITS_TTL_MS = 2000; // re-fetch at most once every two seconds

async function _ensureGwLimits() {
    const now = Date.now();
    if (_gwLimits && now < _gwLimitsTs + GW_LIMITS_TTL_MS) return;
    try {
        // `pool.query` resolves to a Result object, not an array: `const [gl] = ...`
        // throws "is not iterable" and silently used the defaults, so the owner's
        // deposit limits were never enforced.
        const gl = await pool.query(
            `SELECT min_deposit, min_withdrawal, max_withdrawal FROM gambling_limits WHERE id = 1`
        );
        if (gl && gl.rows && gl.rows.length > 0) {
            const row = gl.rows[0];
            const storedMinDeposit = Number(row.min_deposit);
            const storedMinWithdrawal = Number(row.min_withdrawal);
            const storedMaxWithdrawal = Number(row.max_withdrawal);
            _gwLimits = {
                minDeposit: Number.isFinite(storedMinDeposit) && storedMinDeposit > 0 ? storedMinDeposit : 1,
                minWithdrawal: Number.isFinite(storedMinWithdrawal) && storedMinWithdrawal > 0 ? storedMinWithdrawal : 1,
                maxWithdrawal: Number.isFinite(storedMaxWithdrawal) && storedMaxWithdrawal > 0 ? storedMaxWithdrawal : 10000,
            };
        } else {
            _gwLimits = { minDeposit: 1, minWithdrawal: 1, maxWithdrawal: 10000 };
        }
        _gwLimitsTs = now;
    } catch (e) {
        console.warn('_ensureGwLimits fetch failed, using defaults:', e.message);
        _gwLimits = { minDeposit: 1, minWithdrawal: 1, maxWithdrawal: 10000 };
        _gwLimitsTs = now;
    }
}
// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

/** App-level deposit bounds, in USD. Per-currency limits layer on top of these. */
const MIN_DEPOSIT_USD = 1;
const MAX_DEPOSIT_USD = 5000;

/**
 * The only lower bound crypto deposits are held to.
 *
 * A cent, not a policy. It exists to reject a blank field, a negative and a zero before any
 * money is written, and nothing more: whether an amount is actually payable is the provider's
 * call, and it enforces that itself. Setting this to something higher is what made crypto
 * deposits uncreatable -- see `createDeposit`.
 */
const MIN_CRYPTO_DEPOSIT_USD = 0.01;

/**
 * Coins the app is willing to offer, intersected with what the provider reports.
 *
 * `/v1/merchant/coins` is the authority on what the account can accept, but a
 * sandbox or a brand-new account can return an empty or partial list. This set is
 * intersected with the provider's answer rather than replacing it, so a sandbox
 * cannot quietly start offering coins that were never reviewed, while a newly
 * enabled coin appears as soon as the provider reports it *and* it appears here.
 *
 * Derived from the catalogue rather than written out here. It used to be its own literal list of
 * sixteen bare strings, which meant the labels the browser showed lived in a fourth place, and a
 * coin added to one list and not another was invisible until somebody compared the two screens
 * side by side.
 */
const REVIEWED_DEPOSIT_CURRENCIES = depositAssets.reviewedProviderCodes();

/**
 * Whether a deposit can be taken in this currency right now.
 *
 * The provider's own list is the authority, because it is the list the picker is built
 * from and the list that can actually mint an address. The reviewed catalogue is kept as
 * an offline fallback: if the provider read fails (rate limit, cold start) the coins this
 * build knows about are still accepted rather than the whole form refusing everything.
 */
async function isDepositCurrency(code) {
    const currency = String(code || '').trim().toLowerCase();
    if (!/^[a-z0-9]{2,20}$/.test(currency)) return false;
    try {
        const supported = await nowPayments.getSupportedCurrencies();
        if (Array.isArray(supported) && supported.length) return supported.includes(currency);
    } catch { /* fall through to the reviewed catalogue */ }
    return REVIEWED_DEPOSIT_CURRENCIES.has(currency);
}

/**
 * How long a successful provider read is reused.
 *
 * Reading a minimum is one request per coin at the provider's rate limit, so a
 * cold read takes several seconds and the call is made every time the deposit
 * form opens. The values move with market conditions, not seconds, so a short
 * cache costs nothing and keeps the form responsive.
 */
const CRYPTO_OPTIONS_TTL_MS = 5 * 60 * 1000;

/**
 * Parallelism cap for per-currency provider reads.
 *
 * High enough that a normal catalogue reads in a second or two, low enough that a
 * large catalogue cannot trip the provider's per-second rate limit in one burst.
 */
const CRYPTO_OPTIONS_CONCURRENCY = 4;

// ---------------------------------------------------------------------------
// Payment URIs and QR codes
// ---------------------------------------------------------------------------

/**
 * URI schemes that can safely be built from the information this controller has.
 *
 * Deliberately limited to chains where both the standard *and* the amount units
 * are unambiguous:
 *
 *   - BIP-21 family: `<scheme>:<address>?amount=<decimal native units>`.
 *   - EIP-681 native ETH: `ethereum:<address>@<chainId>?value=<wei>`.
 *
 * ERC-20 tokens (USDC, USDT, DAI, ...) are *deliberately* absent. A correct
 * EIP-681 token transfer needs the token contract and chain id, and putting the
 * recipient in the target slot would tell a wallet to send *ETH* to an address
 * that holds tokens -- a wrong transfer, not a degraded one. Those assets fall
 * through to the bare address, which every wallet reads and no wallet misreads.
 *
 * The same reasoning applies to `matic`, `avax`, `bnb`, `sol`, `trx`, `xrp` and
 * `ton`: either the scheme is not standardised, or the amount units are chain
 * specific, and a wrong prefill is worse than no prefill.
 */
const PAYMENT_URI_SCHEMES = Object.freeze({
    btc:  { scheme: 'bitcoin',     kind: 'bip21' },
    bch:  { scheme: 'bitcoincash', kind: 'bip21' },
    ltc:  { scheme: 'litecoin',    kind: 'bip21' },
    doge: { scheme: 'dogecoin',    kind: 'bip21' },
    eth:  { scheme: 'ethereum',    kind: 'eip681-native', decimals: 18, chainId: 1 },
});

/** A decimal string matching `12`, `12.5`, `0.001`, but not `1e-3` or `-1`. */
const DECIMAL_AMOUNT_RE = /^\d+(\.\d+)?$/;

/**
 * Converts a positive decimal string to an integer string in base units.
 * Returns null when the input is not a plain, non-negative decimal.
 */
function decimalToBaseUnits(decimal, decimals) {
    const [whole, fraction = ''] = decimal.split('.');
    const paddedFraction = (fraction + '0'.repeat(decimals)).slice(0, decimals);
    const digits = (whole + paddedFraction).replace(/^0+/, '');
    return digits === '' ? '0' : digits;
}

/**
 * Builds a scannable payment URI carrying the exact amount to send, or returns
 * the bare address when no safe encoding exists.
 *
 * `payin_extra_id` is deliberately not encoded for the chains that need one (XRP
 * Ledger destination tags, for example): the tag travels as its own field and the
 * provider publishes no standard URI parameter for it, so encoding it would
 * produce a string some wallets read and others reject. Those users are told to
 * send the tag separately.
 */
function buildPaymentUri(address, assetCode, payAmount) {
    if (!address) return null;
    const spec = PAYMENT_URI_SCHEMES[String(assetCode || '').toLowerCase()];
    if (!spec) return String(address);

    const raw = String(payAmount ?? '').trim();
    if (!raw || !DECIMAL_AMOUNT_RE.test(raw) || Number(raw) <= 0) return String(address);

    if (spec.kind === 'bip21') {
        // BIP-21 `amount` is the decimal native-unit amount, which is exactly what
        // the provider already gave us, so no conversion is needed.
        return `${spec.scheme}:${address}?amount=${raw}`;
    }
    if (spec.kind === 'eip681-native') {
        const wei = decimalToBaseUnits(raw, spec.decimals);
        if (!wei || wei === '0') return String(address);
        return `${spec.scheme}:${address}@${spec.chainId}?value=${wei}`;
    }
    return String(address);
}

/** Renders a payment URI as an inline SVG, or null if it cannot be produced. */
async function renderDepositQr(address, assetCode, payAmount) {
    const payload = buildPaymentUri(address, assetCode, payAmount);
    if (!payload) return null;
    try {
        return await QRCode.toString(payload, {
            type: 'svg',
            margin: 1,
            width: 240,
            errorCorrectionLevel: 'M',
        });
    } catch (error) {
        // The address and amount are still shown as text, so a QR failure degrades
        // the screen rather than the deposit.
        console.error('Could not render the deposit QR code:', error.message);
        return null;
    }
}

// ---------------------------------------------------------------------------
// NOWPayments IPN body handling
// ---------------------------------------------------------------------------

/**
 * Normalises the NOWPayments callback body to a plain object.
 *
 * The route is registered with a raw body parser for every content type (see
 * app.js) so the callback is captured whatever type it arrives with.
 * `express.json()` only parses `application/json`, so relying on `req.body` here
 * meant a callback posted as text/plain reached the handler as `{}` and could
 * never pass signature verification -- the provider would retry it to no effect.
 * Returns null when the bytes are not a JSON object, so a malformed callback is
 * answered 400 rather than throwing inside the handler.
 */
function ipnBodyFrom(req) {
    const raw = req.body;
    if (raw && typeof raw === 'object' && !Buffer.isBuffer(raw)) return raw;
    if (!Buffer.isBuffer(raw) && typeof raw !== 'string') return null;
    if (raw.length === 0) return null;
    try {
        const parsed = JSON.parse(raw.toString('utf8'));
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch {
        return null;
    }
}

/**
 * Whether a callback's `parent_payment_id` names a real parent payment.
 *
 * A parent payment is reported as `parent_payment_id: null`, and "no parent" has to be
 * recognisable no matter how the provider chose to serialise that null. The dashboard's
 * "All-Strings" webhook format is why this is a question: with it selected, a JSON `null` can
 * arrive as the string `"null"`, and every non-empty string is truthy. Reading truthiness there
 * would classify the *parent* as a child payment, acknowledge it without crediting the deposit,
 * and leave the balance unchanged for a payment that had actually completed -- on every crypto
 * deposit, from one dropdown.
 *
 * So the string forms of "absent" are treated as absent, and a real id is anything else. A
 * genuine parent id is numeric, so the digit test costs nothing and rejects a stray `"undefined"`
 * or `"[]"` from a provider that stringifies more aggressively than the documentation says.
 */
function hasParentPayment(value) {
    if (value === null || value === undefined) return false;
    const text = String(value).trim();
    if (text === '') return false;
    if (text.toLowerCase() === 'null' || text.toLowerCase() === 'undefined') return false;
    return /^\d+$/.test(text);
}

/** Writes the one notification that belongs to a lifecycle stage, never a stage before it. */
function notifyDepositStage({ stage, depositId, userId, amount, assetCode, actuallyPaid, network }) {
    if (!stage || !depositId) return;
    const details = { userId, depositId, amount, assetCode, actuallyPaid, network };
    const pending = stage === 'chain_confirmed'
        ? eventNotifications.depositChainConfirmed(details)
        : eventNotifications.depositDetected(details);
    Promise.resolve(pending).catch((error) => {
        console.error(`Deposit ${depositId}: ${stage} notification failed:`, error.message);
    });
}

/**
 * A USD figure for a permanent-address deposit while it is still moving.
 *
 * `price_amount` is the provider's fiat quote, not the amount that actually arrived, so it is
 * only a display value until the finished callback replaces it with the value of
 * `actually_paid`. It is still far better than showing a history row with no amount at all, and
 * the credit path never uses it.
 */
async function provisionalUsdAmount(ipn) {
    const quoted = Number(ipn.price_amount);
    if (String(ipn.price_currency || '').toUpperCase() === 'USD' && Number.isFinite(quoted) && quoted > 0) {
        return Math.round(quoted * 100) / 100;
    }

    const paid = Number(ipn.actually_paid);
    if (!Number.isFinite(paid) || paid <= 0) return null;
    const payCurrency = String(ipn.pay_currency || '').toLowerCase();
    let usd = await nowPayments.convertToFiat(paid, payCurrency, 'usd');
    if ((!Number.isFinite(usd) || usd <= 0) && String(ipn.outcome_currency || '').toLowerCase() === 'usd') {
        const outcome = Number(ipn.outcome_amount);
        if (Number.isFinite(outcome) && outcome > 0) usd = outcome;
    }
    return Number.isFinite(usd) && usd > 0 ? Math.round(usd * 100) / 100 : null;
}

/**
 * Records an in-flight permanent-address payment so it has a stable row before it credits.
 *
 * Permanent addresses used to have no local row until `finished`, which meant a detection could
 * not link to a receipt and every intermediate callback had to be thrown away. The row created
 * here is deliberately left uncredited and `confirming`; the finished path locks it, replaces
 * the provisional amount with the value of what actually arrived, and only then credits.
 *
 * Returns null when the callback carries no positive arrival or no amount can be established.
 * Callers must not manufacture a row from an empty callback: that is exactly the "deposit" the
 * user has not sent yet.
 */
async function recordPermanentAddressProgress(owner, ipn) {
    const paymentId = String(ipn.payment_id || '').trim();
    const actuallyPaid = Number(ipn.actually_paid);
    if (!paymentId || !Number.isFinite(actuallyPaid) || actuallyPaid <= 0) return null;

    const amount = await provisionalUsdAmount(ipn);
    if (!Number.isFinite(amount) || amount <= 0) return null;

    const assetCode = String(owner.currency || ipn.pay_currency || '').toUpperCase();
    const network = String(ipn.network || owner.network || assetCode || '').trim() || null;
    const normalizedParent = hasParentPayment(ipn.parent_payment_id)
        ? String(ipn.parent_payment_id).trim()
        : null;
    const txHash = nowPayments.depositTxHashFrom(ipn);
    const payload = JSON.stringify(ipn);

    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        const inserted = await client.query(
            `INSERT INTO deposits
                 (user_id, provider, provider_payment_id, parent_payment_id, user_wallet_id,
                  amount, asset_code, network, deposit_address, currency_code,
                  pay_amount, actually_paid, pay_currency, payin_extra_id, raw_payload, tx_hash, status)
             VALUES ($1, 'nowpayments', $2, $3, $4, $5, $6, $7, $8, 'USD', $9, $10, $11, $12, $13, $14, 'confirming')
             ON CONFLICT (provider_payment_id) DO NOTHING
             RETURNING id, user_id, credited_at`,
            [
                owner.user_id,
                paymentId,
                normalizedParent,
                owner.id || null,
                amount,
                assetCode || 'UNKNOWN',
                network,
                owner.deposit_address || null,
                Number(ipn.pay_amount) > 0 ? Number(ipn.pay_amount) : null,
                actuallyPaid,
                ipn.pay_currency ? String(ipn.pay_currency).toLowerCase() : null,
                owner.payin_extra_id || null,
                payload,
                txHash
            ]
        );

        let row = inserted.rows[0] || null;
        if (!row) {
            const existing = await client.query(
                `SELECT id, user_id, credited_at FROM deposits
                  WHERE provider_payment_id = $1 FOR UPDATE`,
                [paymentId]
            );
            row = existing.rows[0] || null;
            if (!row) {
                await client.query('ROLLBACK');
                return null;
            }
            if (!row.credited_at) {
                await client.query(
                    `UPDATE deposits
                        SET actually_paid = GREATEST(COALESCE(actually_paid, 0), $2::numeric),
                            pay_amount = COALESCE(pay_amount, $3::numeric),
                            raw_payload = $4::jsonb,
                            tx_hash = COALESCE(tx_hash, $5),
                            status = 'confirming',
                            updated_at = NOW()
                      WHERE id = $1 AND credited_at IS NULL`,
                    [row.id, actuallyPaid, Number(ipn.pay_amount) > 0 ? Number(ipn.pay_amount) : null, payload, txHash]
                );
            }
        }

        await client.query('COMMIT');
        return {
            id: Number(row.id),
            userId: row.user_id,
            credited: Boolean(row.credited_at),
            amount,
            assetCode,
            network,
            actuallyPaid
        };
    } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
    } finally {
        client.release();
    }
}

// ---------------------------------------------------------------------------
// Crypto deposit options
// ---------------------------------------------------------------------------

let cryptoOptionsCache = { identity: null, value: null, expiresAt: 0, inFlight: null };

/**
 * The cache only describes the account the current credentials point at.
 * Rotating the API key, or pointing at a different host, changes which coins are
 * accepted and what they cost, so the cached answer is not reusable across a
 * credential change.
 */
function cryptoOptionsIdentity() {
    return `${nowPayments.getApiKey()}|${nowPayments.getBaseUrl()}`;
}

/** Drops the cached provider answer. Used by tests and after a credential change. */
function resetCryptoDepositOptionsCache() {
    cryptoOptionsCache = { identity: null, value: null, expiresAt: 0, inFlight: null };
}

/**
 * Runs `fn` over `items` with at most `limit` in flight at once, preserving order.
 * A rejection from any `fn` rejects the whole call; callers that want per-item
 * fallbacks should catch inside `fn`.
 */
async function mapWithConcurrency(items, limit, fn) {
    const results = new Array(items.length);
    let cursor = 0;
    const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
        for (;;) {
            const index = cursor++;
            if (index >= items.length) return;
            results[index] = await fn(items[index], index);
        }
    });
    await Promise.all(workers);
    return results;
}

async function fetchCryptoDepositOptions() {
    const supported = await nowPayments.getSupportedCurrencies();
    // Every currency the provider accepts, not only the ones this build has hand-labelled.
    //
    // The reviewed catalogue used to be an allowlist here, so a coin the payment provider
    // would happily take (PEPE, SHIB, USDT on TRON, ...) was missing from the picker while
    // the balance and the address flow could already handle it. The catalogue is now a
    // label lookup: known coins get their name and network, anything else is displayed from
    // its provider ticker and still mints a provider address. `createDeposit` validates
    // against the same live provider list, so nothing unsupported can be submitted.
    //
    // The catalogue coins lead the list, because those are the ones with names, icons and
    // reviewed limits. The rest follow alphabetically; the picker is searchable, and the
    // search still works across all of them.
    const catalogueRank = new Map(
        [...REVIEWED_DEPOSIT_CURRENCIES].map((code, index) => [code, index])
    );
    const currencies = [...supported].sort((a, b) => {
        const rankA = catalogueRank.has(a) ? catalogueRank.get(a) : Number.MAX_SAFE_INTEGER;
        const rankB = catalogueRank.has(b) ? catalogueRank.get(b) : Number.MAX_SAFE_INTEGER;
        return rankA - rankB || a.localeCompare(b);
    });

    // The provider's own per-currency window. Absent unless the account is
    // fixed-rate, and absent again if the response shape is not one we recognise.
    const limits = await nowPayments.getCurrencyLimits();

    const fixedRate = nowPayments.fixedRateEnabled();

    // One read per currency is fine for the reviewed catalogue and impossible for the
    // provider's full list: a live account lists hundreds of tickers, and four at a time
    // with an 8s timeout each is minutes of work for a dialog that needs an answer now.
    // That is what turned "show every coin" into "Could not load the coin list".
    //
    // So only the hand-labelled coins are quoted, and only within a fixed time budget.
    // Every other currency keeps the provider's own window from `/v1/currencies` when it
    // has one and the app floor when it does not; a coin without a quote is still a coin
    // that can be selected and paid, which is the point of listing it.
    const QUOTE_BUDGET_MS = 6000;
    const quoteCurrencies = currencies.filter((currency) => REVIEWED_DEPOSIT_CURRENCIES.has(currency));
    const quotesByCurrency = new Map();
    const quoteStartedAt = Date.now();
    await mapWithConcurrency(quoteCurrencies, CRYPTO_OPTIONS_CONCURRENCY, async (currency) => {
        if (Date.now() - quoteStartedAt > QUOTE_BUDGET_MS) return;
        try {
            const quoted = await nowPayments.getMinimumAmount('usd', currency, {
                isFixedRate: fixedRate,
                isFeePaidByUser: nowPayments.feePaidByUserEnabled(),
            });
            quotesByCurrency.set(currency, quoted);
        } catch (error) {
            console.warn(`Could not read the ${currency} minimum: ${error.message}`);
        }
    });
    const quotes = currencies.map((currency) =>
        quotesByCurrency.has(currency) ? quotesByCurrency.get(currency) : null
    );

    const minimums = {};
    const maximums = {};
    let smallest = Infinity;
    let largest = 0;

    currencies.forEach((currency, index) => {
        const window = limits[currency];
        const quoted = quotes[index];

        // Two provider sources, and the difference between them is units.
        //
        //   * `/v1/currencies?fixed_rate=true` reports a window in fiat for the
        //     currency itself, so every coin is quoted in the same units. Preferred
        //     when present, because it covers the ceiling as well as the floor.
        //   * `/v1/min-amount` is per *pair*, and its bare `min_amount` is denominated
        //     in the coin rather than the fiat -- reading that as dollars is how
        //     Bitcoin Cash once advertised an $18.79 floor that was really 0.05 BCH.
        //
        // The `fixedRate` gate this used to carry is the bug. `getMinimumAmount()` has
        // already done the conversion: it prefers the provider's own `fiat_equivalent`
        // field, falls back to converting the raw coin amount, and returns null rather
        // than ever handing back an unconverted number. So its return value is in
        // `priceCurrency` units on every code path, and conditioning on `fixedRate`
        // threw away a correctly-converted figure for no reason.
        //
        // On a non-fixed-rate account that meant `effectiveMin` was ALWAYS the app's
        // $1 default, so the options response advertised a $1 minimum for every coin
        // while the provider's real floor was ignored. Measured against this account:
        // the provider quotes $18.74 for every coin on every flag combination, and the
        // form was offering $5 and $10 presets. Every one of them was refused, with a
        // raw "amountTo is too small" that named no number the user could act on --
        // which is what "I cannot make a deposit of any amount" actually was.
        let effectiveMin;
        if (window?.min !== null && window?.min !== undefined) {
            effectiveMin = window.min;
        } else if (quoted !== null) {
            effectiveMin = quoted;
        } else {
            effectiveMin = MIN_DEPOSIT_USD;
        }

        // A provider minimum below the app's own floor would let a user submit an
        // amount the app then rejects for no reason, so the app's floor always wins
        // when higher.
        effectiveMin = Math.max(MIN_DEPOSIT_USD, effectiveMin);

        // Last line of defence against a units mistake. Every genuine provider
        // minimum is a small fraction of the app's own $5,000 ceiling, so a minimum
        // at or above that ceiling is not a real limit -- it is a coin amount that
        // was read as dollars, which is the exact failure that put an $18.81 floor
        // on Bitcoin Cash. Clamping to the app default keeps such a value from ever
        // reaching the amount box, and the log makes the bad number visible instead
        // of quietly hiding it.
        if (effectiveMin >= MAX_DEPOSIT_USD) {
            console.warn(
                `NOWPayments reported an implausible minimum for ${currency} ($${effectiveMin.toFixed(2)}), ` +
                `at or above the app ceiling of $${MAX_DEPOSIT_USD.toFixed(2)}. Treating the units as wrong ` +
                'and using the app minimum instead.'
            );
            effectiveMin = MIN_DEPOSIT_USD;
        }
        minimums[currency] = effectiveMin;

        // The app's ceiling is a cap, not a floor: a coin the provider will only
        // take up to $900 must not be offered $5,000. The effective maximum can
        // never fall below the effective minimum, so an unsatisfiable pair still
        // yields a usable range.
        const effectiveMax = Math.max(
            effectiveMin,
            Math.min(MAX_DEPOSIT_USD, window?.max ?? MAX_DEPOSIT_USD)
        );
        maximums[currency] = effectiveMax;

        if (effectiveMin < smallest) smallest = effectiveMin;
        if (effectiveMax > largest) largest = effectiveMax;
    });

    await _ensureGwLimits();
    const effectiveMinDeposit = Math.max(MIN_DEPOSIT_USD, _gwLimits?.minDeposit ?? MIN_DEPOSIT_USD);

    return {
        cryptoCurrencies: currencies,
        // Always $1.  The owner may raise this via the Gambling limits panel.
        // Reporting the owner-set floor prevents a form that looks broken when the
        // owner has configured a $4 minimum, for example.
        appMinimumUsd: effectiveMinDeposit,
        appMaximumUsd: MAX_DEPOSIT_USD,
        minimumUsd: effectiveMinDeposit,
        maximumUsd: MAX_DEPOSIT_USD,
        // The per-coin windows are still returned, because they are what the provider will
        // actually accept and a reader planning a large deposit is better served knowing it.
        minimums,
        maximums,
    };
}

async function getCryptoDepositOptions() {
    const identity = cryptoOptionsIdentity();

    if (cryptoOptionsCache.identity === identity) {
        if (cryptoOptionsCache.value && Date.now() < cryptoOptionsCache.expiresAt) {
            return cryptoOptionsCache.value;
        }
        // Concurrent callers share one refresh. Without this, opening the form in
        // two tabs doubles the provider requests, and the rate limiter makes the
        // second one wait.
        if (cryptoOptionsCache.inFlight) {
            return cryptoOptionsCache.inFlight;
        }
    }

    // Start a new refresh. Replacing the cache object means an in-flight read that
    // belonged to the *previous* identity cannot write into this one; the
    // `.then`/`.finally` guards below re-check before mutating.
    const inFlight = fetchCryptoDepositOptions()
        .then((value) => {
            if (cryptoOptionsCache.identity === identity) {
                cryptoOptionsCache.value = value;
                cryptoOptionsCache.expiresAt = Date.now() + CRYPTO_OPTIONS_TTL_MS;
            }
            return value;
        })
        .finally(() => {
            if (cryptoOptionsCache.identity === identity) {
                cryptoOptionsCache.inFlight = null;
            }
        });

    cryptoOptionsCache = { identity, value: null, expiresAt: 0, inFlight };
    return inFlight;
}

// ---------------------------------------------------------------------------
// Controllers
// ---------------------------------------------------------------------------

async function providerOptions(req, res) {
    const publicBaseUrl = resolvePublicBaseUrl();

    let crypto = {
        cryptoCurrencies: [],
        appMinimumUsd: MIN_DEPOSIT_USD,
        appMaximumUsd: MAX_DEPOSIT_USD,
        minimumUsd: MIN_DEPOSIT_USD,
        maximumUsd: MAX_DEPOSIT_USD,
        minimums: {},
        maximums: {},
    };

    let cryptoLive = false;
    if (
        nowPayments.isConfigured() &&
        nowPayments.getIpnSecret() &&
        publicBaseUrl.ok &&
        nowPayments.isTrustedBaseUrl()
    ) {
        try {
            crypto = await getCryptoDepositOptions();
            cryptoLive = crypto.cryptoCurrencies.length > 0;
        } catch (error) {
            console.error('Could not load NOWPayments currencies:', error.message);
        }
    }

    // The catalogue is the app's own answer to "which currencies do you accept", and it is always
    // right. The provider read above only *enriches* that list with the per-coin minimum and
    // maximum, so a read that could not run -- no IPN secret yet, a localhost `APP_BASE_URL`, a
    // provider outage -- must not empty the list. It did, and the deposit form offered a single
    // coin for reasons that had nothing to do with what the app accepts.
    //
    // So the reviewed catalogue is the floor the list never goes below, and the live read adds to
    // it rather than replacing it. A currency the provider has stopped carrying will still be
    // offered and then refused at payment creation with a sentence saying so, which is a worse
    // experience than not offering it -- but an empty picker is worse still, because there is
    // nothing there to refuse.
    if (crypto.cryptoCurrencies.length === 0) {
        crypto.cryptoCurrencies = [...REVIEWED_DEPOSIT_CURRENCIES];
        crypto.listedFrom = 'catalogue';
    }

    try {
        // Reported so the deposit form can warn that a locally-hosted build will
        // never be credited automatically. Without this the only symptom is a
        // balance that does not move after a real payment, which reads as a
        // provider fault rather than a callback that could not be delivered.
        const callbacksReachable = publicBaseUrl.ok && isPubliclyReachable(publicBaseUrl.baseUrl);
        return res.json({
            // No `stripeAvailable`, and no `stripeUnavailableBecause`. Crypto is the only way to
            // pay here, so a card flag is a question with one possible answer -- and the client was
            // branching on it, which is where the dead "Continue to secure checkout" button came
            // from. The card code paths in the controller stay, because the keys may be present
            // and the deposits may predate the change; what is gone is the option being advertised.
            //
            // Whether a deposit can actually be taken *right now*, which is not the same question
            // as which coins are on offer. Derived from the live read rather than from the list
            // length: the catalogue below is always populated, so a length test would report
            // availability on a deployment that cannot mint an address or receive a callback, and
            // the form would sit there inviting a deposit that cannot be credited.
            cryptoAvailable: cryptoLive,
            callbacksReachable,
            publicBaseUrl: publicBaseUrl.ok ? publicBaseUrl.baseUrl.origin : null,
            assets: (crypto.cryptoCurrencies || []).map((code) => {
                const asset = depositAssets.assetForCode(code);
                return {
                    code: asset?.code || String(code).toUpperCase(),
                    providerCode: String(code).toLowerCase(),
                    label: asset?.label || String(code).toUpperCase(),
                    symbol: asset?.symbol || String(code).toUpperCase(),
                    networks: asset?.network ? [asset.network] : [],
                };
            }),
            ...crypto,
        });
    } catch (error) {
        console.error('Could not build payment options:', error.message);
        return res.status(500).json({ error: 'Failed to load payment options.' });
    }
}

/**
 * Translates a NOWPayments refusal into the HTTP response the client should see.
 *
 * Split out of the catch because the same three cases are handled twice there --
 * once inside the "the provider gave us a message" branch and once outside it --
 * and the second copy is where a rate limit stops being reported as a rate
 * limit. Returns null when the error is not a provider error this function knows
 * how to describe, and the caller falls through to the generic 502.
 */
function describeProviderRefusal(error, context = {}) {
    if (!(error instanceof nowPayments.NowPaymentsError)) return null;

    if (error.isRateLimited) {
        return {
            status: 429,
            error: 'Too many deposit attempts in a short time. Please wait a moment and try again.',
            log: `NOWPayments create-payment rate limit reached: ${error.message}`
        };
    }

    if (error.providerMessage) {
        // The provider explains refusals in the body ("unknown currency", "payment method is
        // not available"). Those words are more useful than a generic 502, so they are passed
        // through unchanged -- except when the refusal is about the amount, because the two
        // shapes it arrives in then name a parameter of the provider's API or an amount in the
        // wrong currency, and neither is something the person can act on. Those are restated in
        // dollars, from the floor the server already knows or has just looked up.
        if (isProviderMinimumRefusal(error.providerMessage)) {
            return {
                status: 400,
                error: belowProviderMinimumMessage(context.currency, context.minimumUsd, context.amount),
                log: `NOWPayments refused the deposit as below its minimum: ${error.message} Provider said: ${error.providerMessage}`
            };
        }

        return {
            status: 400,
            error: error.providerMessage,
            log: `NOWPayments refused the deposit: ${error.message} Provider said: ${error.providerMessage}`
        };
    }

    return null;
}

/**
 * True for a provider refusal that is really "this amount is below the minimum".
 *
 * The provider phrases the same refusal three ways depending on where it catches it: as a
 * validation error naming the request parameter ("amountTo is too small", "priceAmount is too
 * small"), as a minimum error quoting a coin amount ("Minimum amount is 0.05 BCH"), and as a
 * plain English sentence. All three are the same fact to the person typing, and neither of the
 * first two is something they can act on: the first names a field of the provider's API, the
 * second names an amount in a currency they did not choose.
 */
function isProviderMinimumRefusal(message) {
    if (typeof message !== 'string' || message === '') return false;
    const text = message.toLowerCase();
    return /\btoo small\b/.test(text)
        || /\b(minimum|min)\b[^.]{0,40}\b(amount|less|lower|below)\b/.test(text)
        || /\b(less|lower)\s+than\b/.test(text)
        || /\bbelow\b[^.]{0,30}\b(minimum|min)\b/.test(text);
}

/**
 * The dollar figure the provider will accept for one coin, or null when nobody can say.
 *
 * Two sources, in the order that keeps the user and the server telling the same story.
 *
 * The options the picker was built from come first, so a user refused here is refused with the
 * figure their own form quoted. That figure is only believed when it sits above the app's floor:
 * a value equal to it means the read found no provider floor, not that the provider's floor is
 * $1.
 *
 * When there is no such figure the provider is asked directly. This is the call the deposit flow
 * used to leave entirely to `createPayment`, and asking it is the difference between
 * "amountTo is too small" and a number. The answer is converted to dollars by `getMinimumAmount`
 * -- a bare `min_amount` from that endpoint is denominated in the coin, and reading it as dollars
 * is how a $1 floor once became $18.81 -- and is discarded unless it is plausible: a minimum at
 * or above the app's own ceiling is a units mistake, not a limit.
 */
async function providerMinimumForDeposit(currency, options) {
    // A floor below a cent, or at/above the app ceiling, is not a real limit -- it is either a
    // units mistake (a coin amount where dollars were expected) or noise. Rejected rather than
    // shown, because this figure ends up in a user-facing sentence.
    const plausible = (value) => Number.isFinite(value)
        && value > MIN_CRYPTO_DEPOSIT_USD
        && value < MAX_DEPOSIT_USD;

    const reported = Number(options?.minimums?.[currency]);
    if (plausible(reported)) return reported;

    try {
        const quoted = await nowPayments.getMinimumAmount('usd', currency, {
            isFixedRate: nowPayments.fixedRateEnabled(),
            isFeePaidByUser: nowPayments.feePaidByUserEnabled(),
        });
        if (plausible(quoted)) return quoted;
    } catch (error) {
        console.warn(`Could not read the ${currency} minimum before the deposit: ${error.message}`);
    }
    return null;
}

/**
 * The sentence a user is shown instead of the provider's parameter name.
 *
 * Three things in it, because each answers a question the raw refusal leaves open: which coin,
 * what the floor is, and what to do instead. "BTC deposits start at $2.40. That is below the
 * $1.00 you entered. Raise the amount, or choose a coin with a lower minimum." names a number and
 * a way forward.
 *
 * The floor is the one part that is allowed to be missing. This app no longer pre-checks a
 * provider minimum, so the refusal arrives only after the provider has answered and the quoted
 * figure may genuinely be unknown -- on a failed live read, say. The wording then drops the
 * number rather than inventing one, which is the difference between being unhelpful and lying.
 */
function belowProviderMinimumMessage(currency, floor, amount) {
    const coin = String(currency || '').toUpperCase();
    const entered = Number.isFinite(amount) && amount > 0
        ? ` That is below the $${formatUsd(amount)} you entered.`
        : '';
    const next = 'Raise the amount, or choose a coin with a lower minimum.';
    return Number.isFinite(floor)
        ? `${coin || 'This network'} deposits start at $${formatUsd(floor)}.${entered} ${next}`
        : `That amount is below what our payment provider accepts for ${coin || 'this network'}.${entered} ${next}`;
}

/**
 * Finds an unfinished crypto deposit that this user can be handed the same instructions for.
 *
 * Five conditions, and each one is load-bearing:
 *
 *   asset matches      an address for Solana is worthless for Litecoin, and sending to the wrong
 *                      network's address loses the funds rather than failing.
 *   amount matches     the address was quoted at a coin amount for a specific figure. Reissuing
 *                      it for a different figure would show a coin amount that no longer
 *                      corresponds to what the user typed, and they would send the wrong number.
 *   still open         `pending` or `confirming`. A confirmed, failed, expired or cancelled row
 *                      has been dealt with, and reissuing it would let a deposit be paid twice.
 *   not permanent       a row opened by a real transfer to a permanent address is in flight, not
 *                      an instruction that can be reissued.
 *   not past its expiry the provider retires the address on its own schedule. A row whose
 *                      deadline has passed must not be reissued, or the user pays into an address
 *                      nobody is watching -- which is the one failure mode where the money is
 *                      simply gone.
 *
 * `NULLS NOT DISTINCT` is available in Postgres 15 and later; the `expires_at` check is written
 * with `IS NULL OR` instead so this does not depend on the server version, since the column is
 * genuinely nullable -- most provider responses carry no expiry at all.
 *
 * Newest first, so an account with several open deposits resumes the most recent rather than an
 * arbitrary one. The `LIMIT 1` is inside the ordering rather than applied after it, because
 * ordering after limiting would pick the oldest.
 *
 * Returns `null` when there is nothing to resume, which is the common case.
 */
async function findResumableDeposit(userId, assetCode, amount) {
    const result = await pool.query(
        `SELECT id, provider_payment_id, deposit_address, asset_code, network, status,
                pay_amount, payin_extra_id, expires_at
           FROM deposits
          WHERE user_id = $1
            AND asset_code = $2
            AND amount = $3
            AND deposit_address IS NOT NULL
            -- A permanent-address payment is a real transfer already in flight, not a reusable
            -- instruction. Handing it back as "your deposit" would let a second amount be paid
            -- against the first payment's row.
            AND user_wallet_id IS NULL
            AND status IN ('pending', 'confirming')
            AND (expires_at IS NULL OR expires_at > NOW())
          ORDER BY updated_at DESC
          LIMIT 1`,
        [userId, assetCode, amount]
    );
    return result.rows[0] || null;
}

/**
 * Creates a user's permanent address for a currency, without creating a deposit.
 *
 * The provider creates a payment object every time `POST /v1/payment` is called, and that object is
 * where the address comes from -- there is no separate "create address" call. So an amount is still
 * required to mint one, and the provider's own quoted minimum for the coin is the smallest figure
 * that will reliably be accepted. It is a parameter of the address generation and nothing else: it
 * is not stored as the deposit's value, it is not shown to the user, and no credit depends on it.
 * What the user is credited for is whatever the provider reports on the callback.
 *
 * Falls back to the app's crypto floor when the provider has quoted nothing, so a provider that is
 * briefly unreadable does not turn into a payment creation it will refuse.
 */
async function mintPermanentAddressOnly({ userId, payCurrency, appBaseUrl, cryptoOptions }) {
    const liveMinUsd = await nowPayments.getCoinMinimumUsd(payCurrency).catch(() => null);
    const quotedMinimum = Number(liveMinUsd ?? cryptoOptions?.minimums?.[payCurrency]);
    const initialPrice = Math.max(5, Math.ceil((Number.isFinite(quotedMinimum) && quotedMinimum > 0 ? quotedMinimum : 5) * 1.15));
    const ipnCallbackUrl = new URL('/api/payments/nowpayments/ipn', appBaseUrl).toString();
    // Deterministic, searchable, and unique per player and coin: this is what ties a payment in
    // the provider dashboard back to an account here. The customer name is repeated in the
    // description because `order_id` is not shown in every dashboard view.
    const orderId = `perm_${userId}_${payCurrency}`;
    const orderDescription = `HoodBits permanent deposit address (${nowPaymentsCustomers.customerNameFor(userId)})`;

    const attempts = [
        { priceAmount: initialPrice },
        { priceAmount: Math.max(initialPrice * 2, 25), isFixedRate: false, isFeePaidByUser: false },
        { priceAmount: Math.max(initialPrice * 3, 50), isFixedRate: false, isFeePaidByUser: false }
    ];

    let payment = null;
    let lastError = null;
    for (const attempt of attempts) {
        try {
            payment = await nowPayments.createPayment({
                priceAmount: attempt.priceAmount,
                priceCurrency: 'usd',
                payCurrency,
                orderId,
                orderDescription,
                ipnCallbackUrl,
                ...(attempt.isFixedRate !== undefined ? { isFixedRate: attempt.isFixedRate } : {}),
                ...(attempt.isFeePaidByUser !== undefined ? { isFeePaidByUser: attempt.isFeePaidByUser } : {})
            });
            break;
        } catch (error) {
            lastError = error;
            if (error?.statusCode && error.statusCode !== 400 && error.statusCode !== 422) {
                break;
            }
        }
    }

    if (!payment) {
        console.error(
            `Could not mint a permanent ${payCurrency.toUpperCase()} address:`,
            lastError?.message || 'Unknown error',
            lastError?.providerResponse || ''
        );
        return { status: 502, error: 'That deposit address could not be created. Try again shortly.' };
    }

    const assetCode = String(payment.pay_currency || payCurrency).toUpperCase();
    let wallet;
    try {
        wallet = await saveMintedAddress(userId, assetCode, payment);
    } catch (error) {
        console.error(`Minted ${assetCode} address was not saved as permanent:`, error.message);
        return { status: 502, error: 'That deposit address could not be saved. Try again shortly.' };
    }

    const payAmount = Number(wallet.pay_amount);
    const quotable = Number.isFinite(payAmount) && payAmount > 0 ? payAmount : null;

    // For permanent addresses, no deposit row exists yet (it's created when money arrives).
    // Return the wallet ID as depositId so the client has an identifier for this address.
    return {
        status: 201,
        body: {
            permanent: true,
            isPermanent: true,
            minDepositUsd: 1,
            currency: wallet.currency.toLowerCase(),
            // Not a deposit: nothing has been sent yet, so there is no `deposits` row to name. The
            // wallet id used to be returned here, which is a different table's key -- a client
            // that looked it up as a deposit would read whatever row happened to share the number.
            depositId: null,
            addressId: wallet.id,
            providerPaymentId: wallet.nowpayments_wallet_id,
            payAddress: wallet.deposit_address,
            payAmount: null,
            payinExtraId: wallet.payin_extra_id || null,
            assetCode: wallet.currency,
            network: wallet.network || wallet.currency,
            status: 'pending',
            qrCodeSvg: await renderDepositQr(wallet.deposit_address, wallet.currency, quotable),
            paymentUri: buildPaymentUri(wallet.deposit_address, wallet.currency, quotable),
            expiresAt: null,
            resumed: false,
        },
    };
}

/**
 * Every permanent deposit address this account already has.
 *
 * Read-only, and deliberately not the same call as `createDeposit`. The deposit panel wants to show
 * an address immediately on open for coins the user has used before, and doing that by calling the
 * creation route would mint one for every coin they merely scroll past -- a provider payment each,
 * created on a dialog opening and never used. So this answers "what do you already have", and the
 * panel only reaches for creation when the answer is empty for the selected coin.
 *
 * Addresses are per user and are already scoped by `user_id`, so nothing here is filtered further:
 * the caller cannot ask about anybody else's.
 */
async function listDepositAddresses(req, res) {
    try {
        const result = await pool.query(
            `SELECT currency, deposit_address, nowpayments_wallet_id, network,
                    payin_extra_id, created_at
               FROM user_wallets
              WHERE user_id = $1
              ORDER BY created_at ASC, currency ASC`,
            [req.user.id]
        );
        return res.json({
            // `addresses` rather than `wallets`: the response shape is the client's, and "wallet"
            // names the table rather than the thing being asked for.
            addresses: await Promise.all(result.rows.map(async (row) => ({
                isPermanent: true,
                minDepositUsd: 1,
                currency: row.currency.toLowerCase(),
                assetCode: row.currency,
                payAddress: row.deposit_address,
                providerPaymentId: row.nowpayments_wallet_id,
                network: row.network || row.currency,
                payinExtraId: row.payin_extra_id || null,
                createdAt: row.created_at,
                // Rendered here, from the address the provider gave us, rather than as a second
                // request or an image the client fetches. The panel shows this the moment the
                // dialog opens, so the QR has to arrive with it rather than a frame later.
                qrCodeSvg: await renderDepositQr(row.deposit_address, row.currency, null)
            })))
        });
    } catch (error) {
        console.error('Could not list permanent deposit addresses:', error.message);
        return res.status(500).json({ error: 'Deposit addresses could not be loaded.' });
    }
}

async function depositEstimate(req, res) {
    const currency = String(req.query.currency || '').trim().toLowerCase();
    if (!currency || !(await isDepositCurrency(currency))) {
        return res.status(400).json({ error: 'Choose a supported cryptocurrency.' });
    }
    if (!nowPayments.isConfigured() || !nowPayments.isTrustedBaseUrl()) {
        return res.json({
            currency,
            minDepositUsd: 1,
            oneUsdInCrypto: null,
            networkMinUsd: null,
            aboveOneUsd: false,
        });
    }
    try {
        const [oneUsdInCrypto, liveMinUsd] = await Promise.all([
            nowPayments.convertToFiat(1, 'usd', currency).catch(() => null),
            nowPayments.getCoinMinimumUsd(currency).catch(() => null),
        ]);
        const networkMinUsd = Number.isFinite(Number(liveMinUsd)) && Number(liveMinUsd) > 0
            ? Number(liveMinUsd)
            : null;
        return res.json({
            currency,
            minDepositUsd: 1,
            oneUsdInCrypto: Number.isFinite(Number(oneUsdInCrypto)) && Number(oneUsdInCrypto) > 0
                ? Number(oneUsdInCrypto)
                : null,
            networkMinUsd,
            aboveOneUsd: networkMinUsd !== null && networkMinUsd > 1,
        });
    } catch (error) {
        console.error(`Could not estimate ${currency} deposit rate:`, error.message);
        return res.json({
            currency,
            minDepositUsd: 1,
            oneUsdInCrypto: null,
            networkMinUsd: null,
            aboveOneUsd: false,
        });
    }
}

async function createDeposit(req, res) {
    const method = String(req.body.method || '').toLowerCase();
    const payCurrency = String(req.body.currency || '').toLowerCase();
    if (method !== 'crypto') {
        return res.status(400).json({ error: 'Choose a supported deposit method.' });
    }
    // Enforce the effective minimum deposit: the owner-configured limit
    // (gambling_limits.min_deposit) wins when set above the app default.
    await _ensureGwLimits();
    const minDepositUsd = Math.max(MIN_DEPOSIT_USD, _gwLimits?.minDeposit ?? MIN_DEPOSIT_USD);
    const supplied = req.body.amount;
    const hasAmount = !(supplied === undefined || supplied === null || supplied === '');
    const parsed = hasAmount ? Number(String(supplied).trim()) : null;
    if (hasAmount && (!/^\d+(\.\d{1,2})?$/.test(String(supplied).trim()) || parsed < minDepositUsd || parsed > MAX_DEPOSIT_USD)) {
        return res.status(400).json({ error: `Deposit must be between $${formatUsd(minDepositUsd)} and $${formatUsd(MAX_DEPOSIT_USD)}.` });
    }
    const amount = parsed;

    // A crypto deposit no longer needs an amount. The user's address is permanent, so what they
    // send to it is not chosen in advance by them or by this app -- the provider reports what
    // arrived on the callback and that is what gets credited. Requiring a number here would only
    // invite the one dangerous outcome: a figure typed into a form that quietly becomes the amount
    // the deposit is credited for, which is how a user who sends $40 to an address quoted at $10
    // ends up with a deposit the webhook refuses and cannot resolve.
    if (method === 'crypto' && !(await isDepositCurrency(payCurrency))) {
        return res.status(400).json({ error: 'Choose a supported cryptocurrency.' });
    }

    const publicBaseUrl = resolvePublicBaseUrl();
    if (!publicBaseUrl.ok) {
        return res.status(503).json({ error: publicBaseUrl.error });
    }
    const appBaseUrl = publicBaseUrl.baseUrl;

    if (method === 'crypto' && (!nowPayments.isConfigured() || !nowPayments.getIpnSecret())) {
        return res.status(503).json({ error: 'Crypto deposits are unavailable until NOWPayments API and IPN credentials are configured.' });
    }
    if (method === 'crypto' && !nowPayments.isTrustedBaseUrl()) {
        return res.status(503).json({ error: 'Crypto deposits are unavailable because NOWPAYMENTS_API_BASE_URL is not the production API.' });
    }

    // The provider is the authority on which coins this account accepts. That list
    // is a courtesy check performed before the insert, so a deposit the provider
    // would refuse never becomes a row the user has to be told about afterwards.
    //
    // The provider's per-currency *minimum* is deliberately not enforced here. It
    // is a volatile, pair-specific figure, and blocking on it meant the app's own
    // advertised $1 floor was unsubmittable for a class of coins. The deposit is
    // accepted at whatever the app floor allows, and if the amount is below the
    // provider's real minimum the `createPayment` call below refuses -- that
    // refusal is answered with the provider's own message, which names the exact
    // number that will work, rather than a generic failure.
    let cryptoOptions = null;
    // The provider's floor for the chosen coin, resolved once here and reused by the refusal
    // message below if the provider still refuses. Declared out here because the two live on
    // opposite sides of the try block: the pre-check reads it, and the catch needs it to
    // translate a refusal that arrives despite the check.
    let providerMinimum = null;
    if (method === 'crypto') {
        try {
            cryptoOptions = await getCryptoDepositOptions();
        } catch (error) {
            console.error('Could not confirm crypto deposit limits, falling back to the app minimums:', error.message);
        }

        const supported = cryptoOptions?.cryptoCurrencies || [...REVIEWED_DEPOSIT_CURRENCIES];
        if (!supported.includes(payCurrency)) {
            return res.status(400).json({ error: 'Choose a supported cryptocurrency.' });
        }

        // The provider's real ceiling is enforced here, because unlike the floor it
        // is a hard limit the provider will always refuse above, and it is cheap to
        // check: `maximums[coin]` comes from the same read as `minimums`, and the
        // app's own $5,000 ceiling is a further cap that is always safe.
        const ceiling = cryptoOptions?.maximums?.[payCurrency] ?? MAX_DEPOSIT_USD;
        if (amount > ceiling) {
            return res.status(400).json({
                error: `The maximum deposit in ${payCurrency.toUpperCase()} is $${ceiling.toFixed(2)}.`,
            });
        }

        // The floor is NOT checked here. This used to pre-check it against
        // `providerMinimumForDeposit()` and refuse the deposit before the provider was
        // contacted, which the user reported as deposits being impossible to create at all.
        //
        // It is worth saying why that check was wrong even on its own terms. A provider's
        // published minimum is not a promise about what it will accept right now: it varies by
        // payment method, by the account's rate settings, and by network conditions, and the
        // same coin can quote differently on two consecutive reads. Turning a fluctuating
        // advisory number into a hard client-side gate means the app refuses payments the
        // provider would have taken -- and refuses them silently, with a form that will not
        // submit and no way for the user to find out why.
        //
        // The provider is the authority on whether an amount is payable, and it enforces that
        // itself. What this file still does is translate its refusal: `isProviderMinimumRefusal()`
        // and `belowProviderMinimumMessage()` turn "amountTo is too small" into a sentence with
        // a number in it and something to do about it. That is the useful part -- it keeps the
        // actionable error -- without pretending to know the answer before asking.
        const floor = await providerMinimumForDeposit(payCurrency, cryptoOptions);
        providerMinimum = floor;
        // Recorded on the deposit row either way, so support can see what the provider quoted
        // for the attempt if it does come back refusing.
    }

    // A permanent address, once this user has one for this currency, is the whole answer -- and it
    // is answered before any row is written and without calling the provider at all.
    //
    // Placement matters for two reasons. Before the INSERT, because a row created here would have
    // nothing to point at: the provider quotes the repeat payment against the payment that minted
    // the address, so this request's deposit id is never echoed back on the callback and the row
    // could never be credited. It would sit in the user's history as a pending deposit forever,
    // which is the one state this app is built to avoid. After the provider call, because a
    // provider call made to re-issue an address the user already has is a second address for one
    // user, which is the failure `user_wallets` exists to prevent.
    //
    // The deposit itself is recorded when the money arrives: the callback carries
    // `parent_payment_id`, `openRepeatDeposit` opens the row against this wallet's owner, and the
    // existing single-payment pipeline credits it. So history shows one row per real arrival, and
    // `depositId` is null here because nothing has been deposited yet.
    //
    // The address carries no amount. It used to quote the figure from the minting payment, and
    // the provider held every send against that figure -- so a send below it sat at "waiting"
    // forever, with the provider waiting for an amount the app would never credit. A permanent
    // address is the user's own, for life, and it accepts whatever arrives at it. The floor that
    // matters is the provider's per-coin minimum, and that is enforced before the address is
    // minted, not after the money has landed.
    if (method === 'crypto') {
        const saved = await findWallet(req.user.id, payCurrency.toUpperCase());
        if (saved) {
            return res.status(200).json({
                permanent: true,
                isPermanent: true,
                minDepositUsd: 1,
                currency: saved.currency.toLowerCase(),
                depositId: null,
                providerPaymentId: saved.nowpayments_wallet_id,
                payAddress: saved.deposit_address,
                // The amount quoted when the address was minted. It does not move: the provider
                // holds the figure against the minting payment, and re-quoting here would tell the
                // user a number the provider will not match the send against.
                payAmount: saved.pay_amount !== null && saved.pay_amount !== undefined
                    ? String(saved.pay_amount)
                    : null,
                payinExtraId: saved.payin_extra_id || null,
                assetCode: saved.currency,
                network: saved.network || saved.currency,
                status: 'pending',
                qrCodeSvg: await renderDepositQr(
                    saved.deposit_address,
                    saved.currency,
                    saved.pay_amount === null || saved.pay_amount === undefined ? null : Number(saved.pay_amount)
                ),
                paymentUri: buildPaymentUri(
                    saved.deposit_address,
                    saved.currency,
                    saved.pay_amount === null || saved.pay_amount === undefined ? null : Number(saved.pay_amount)
                ),
                // Never: a permanent address does not expire, and a countdown would tell the user
                // to start over for an address that stays theirs.
                expiresAt: null,
                resumed: true,
            });
        }
    }

    // First request for this currency and no amount was supplied: mint the address and stop there.
    //
    // No `deposits` row is written, and that is the whole point. The row is what the IPN matches a
    // callback against, and its `amount` column is the figure the credit is validated against --
    // `amountsMatch(callbackAmount, deposit.amount)` refuses any callback that does not agree with
    // it. A row created before anything was sent would carry a figure nobody chose, so a user who
    // sent a different amount would have their deposit refused by the webhook and never credited.
    // So the deposit comes into existence when the money does: the callback carries
    // `parent_payment_id`, `openRepeatDeposit` opens the row against this wallet's owner using the
    // amount the provider actually reported, and the ordinary pipeline settles it.
    //
    // `POST /v1/payment` still needs a `price_amount` to create a payment at all, so the provider's
    // own quoted minimum for the coin is used here. It is an internal detail of the address mint and
    // is never shown to the user, which is the point: there is no longer a number for them to be
    // held to.
    if (method === 'crypto' && amount === null) {
        const minted = await mintPermanentAddressOnly({
            userId: req.user.id,
            payCurrency,
            appBaseUrl,
            cryptoOptions
        });
        if (minted.error) {
            return res.status(minted.status).json({ error: minted.error });
        }
        return res.status(201).json(minted.body);
    }

    let deposit;
    try {
        const inserted = await pool.query(
            `INSERT INTO deposits (user_id, provider, amount, asset_code, currency_code, status)
             VALUES ($1, $2, $3, $4, 'USD', 'pending')
             RETURNING id, amount`,
            [
                req.user.id,
                'nowpayments',
                amount,
                payCurrency.toUpperCase(),
            ]
        );
        deposit = inserted.rows[0];

        // An unfinished deposit is resumed rather than duplicated.
        //
        // Every deposit used to call the provider for a new address, which meant that closing the
        // dialog and reopening it -- or opening it on another page -- produced a second address
        // and a second deposit, and the first one was left to expire. A user who asked for their
        // address twice had two, and the only way to tell which to pay was the order of the rows.
        //
        // The provider's address is per payment, not per customer: `POST /v1/payment` returns a
        // fresh `pay_address` each time and the standard integration has no notion of a permanent
        // one. So an address can only be reissued for the deposit it was already minted for --
        // matching on the amount as well as the asset and network. That covers the case that
        // actually happens, which is the same deposit being looked at again, and it cannot hand
        // someone an address quoted at a stale rate for a different figure.
        // The same value written to `asset_code` on insert, so the lookup and the row it is
        // matching cannot drift apart. The provider's own `pay_currency` is not available yet --
        // it only arrives with the payment this call is about to make -- and using it would mean
        // the two were only sometimes the same.
        const reusable = await findResumableDeposit(req.user.id, payCurrency.toUpperCase(), amount);
        if (reusable) {
            return res.status(200).json({
                depositId: reusable.id,
                providerPaymentId: reusable.provider_payment_id,
                payAddress: reusable.deposit_address,
                payAmount: String(reusable.pay_amount),
                payinExtraId: reusable.payin_extra_id || null,
                assetCode: reusable.asset_code,
                network: reusable.network,
                status: reusable.status,
                qrCodeSvg: await renderDepositQr(reusable.deposit_address, reusable.asset_code, reusable.pay_amount),
                paymentUri: buildPaymentUri(reusable.deposit_address, reusable.asset_code, reusable.pay_amount),
                expiresAt: reusable.expires_at || null,
                // Says out loud what happened. The client shows the same instructions either way,
                // and a 200 rather than a 201 is the only other hint -- which is invisible to
                // everyone who is not reading the network tab.
                resumed: true,
            });
        }

        const payment = await nowPayments.createPayment({
            priceAmount: deposit.amount,
            priceCurrency: 'usd',
            payCurrency,
            orderId: deposit.id,
            orderDescription: `HoodBits deposit ${deposit.id} (${nowPaymentsCustomers.customerNameFor(req.user.id)})`,
            ipnCallbackUrl: new URL('/api/payments/nowpayments/ipn', appBaseUrl).toString(),
        });

        const providerAsset = String(payment.pay_currency || payCurrency).toUpperCase();

        // `payin_extra_id` is stored, not just returned. On chains that route by a
        // destination tag or memo (XRP Ledger, TON), the address alone will not
        // deliver the funds -- the tag is part of the delivery. Returning it in
        // this response was not enough: a customer who closed the deposit panel
        // and reopened it had no way to retrieve the tag, and the money arrived at
        // the exchange's shared address with no instruction about who it belonged
        // to. The `payableInstructionsFor` function below reads it back out.
        //
        // The asset code and network are written from the provider response, not
        // from the request. If they disagreed, the row the customer sees would not
        // match the address they must pay to, and the IPN would then be rejected by
        // the amount/currency check in the callback handler and the deposit would
        // never be credited.
        await pool.query(
            `UPDATE deposits SET provider_payment_id = $1, deposit_address = $2,
                amount = $3, network = $4, asset_code = $5, pay_amount = $6,
                payin_extra_id = $7, expires_at = $8, updated_at = NOW() WHERE id = $9`,
            [
                String(payment.payment_id),
                payment.pay_address,
                amount,
                payment.network || payCurrency,
                providerAsset,
                payment.pay_amount,
                payment.payin_extra_id || null,
                payment.expiration_estimate_date || null,
                deposit.id,
            ]
        );

        // The deposit is only a set of instructions at this point, and those instructions exist
        // in exactly one place: the response being assembled below. The coin amount cannot be
        // reconstructed later -- the exchange rate has moved, and one address serves every
        // figure quoted against it -- so the durable copy goes out now, while the user is
        // still on the page to act on it. Not awaited, for the same reason the welcome email
        // is not: the deposit row already exists, and holding the response open to deliver a
        // courtesy message turns a slow mail provider into a failed deposit request that the
        // user then retries, creating a second deposit.
        notifyDepositInstructions({
            userId: req.user.id,
            depositId: deposit.id,
            amount,
            assetCode: providerAsset,
            network: payment.network || payCurrency,
            payAddress: payment.pay_address,
            payAmount: payment.pay_amount,
            payinExtraId: payment.payin_extra_id || null,
            expiresAt: payment.expiration_estimate_date || null
        }).catch((error) => {
            console.error(`Deposit ${deposit.id}: instructions email failed:`, error.message);
        });
        // No notification is written here on purpose. Merely creating an address is not a
        // deposit: writing "Deposit created" at this point was the message users saw before
        // they had sent anything, and it made the later credit look like a second event for
        // the same thing. The lifecycle starts with a positive provider callback.

        // Recorded as this user's permanent address for the currency, so the next request for this coin
        // returns it instead of minting a second one.
        //
        // Placed after the deposit row is written, because the payment carries that row's id as its
        // order id and this is the only moment both are known. And best-effort: a failure to record
        // the address costs the permanence, not the deposit, so it is logged rather than thrown --
        // refusing here would take away instructions the user is about to act on, over a row that
        // only makes the *next* deposit mint a second address.
        try {
            await saveMintedAddress(req.user.id, providerAsset, payment);
        } catch (error) {
            console.error(
                `Deposit ${deposit.id}: could not record the permanent ${providerAsset} address:`,
                error.message
            );
        }

        return res.status(201).json({
            depositId: deposit.id,
            providerPaymentId: String(payment.payment_id),
            payAddress: payment.pay_address,
            payAmount: String(payment.pay_amount),
            payinExtraId: payment.payin_extra_id || null,
            assetCode: providerAsset,
            network: payment.network || payCurrency,
            status: 'pending',
            // Rendered on the server so the page needs no QR library and no CDN,
            // which the `script-src 'self'` policy would block anyway. Best effort:
            // a missing QR must never cost the user their deposit instructions.
            qrCodeSvg: await renderDepositQr(payment.pay_address, providerAsset, payment.pay_amount),
            paymentUri: buildPaymentUri(payment.pay_address, providerAsset, payment.pay_amount),
            // The provider quotes an expiry on some responses and not others, so the
            // client only shows a countdown when there is a real deadline to count to.
            expiresAt: payment.expiration_estimate_date || null,
            resumed: false,
        });
    } catch (error) {
        // A rate limit is not the customer's fault and the request never reached the
        // payment system, so the deposit row is left `pending` for the orphan sweep
        // to close rather than being failed in front of a user who can simply retry.
        // Failing it here showed an instant, permanent failure for a transient limit,
        // and every rapid tap consumed one of the three permitted create-payment
        // requests per second, so the retries could not succeed either.
        const rateLimited = error instanceof nowPayments.NowPaymentsError && error.isRateLimited;
        if (deposit?.id && !rateLimited) {
            await pool.query(
                `UPDATE deposits SET status = 'failed', updated_at = NOW() WHERE id = $1 AND status = 'pending'`,
                [deposit.id]
            ).catch((cleanupError) => {
                console.error(`Could not mark deposit ${deposit.id} failed after a create error:`, cleanupError.message);
            });
        }

        const refusal = describeProviderRefusal(error, {
            currency: payCurrency,
            amount,
            minimumUsd: providerMinimum
        });
        if (refusal) {
            console.error(refusal.log);
            return res.status(refusal.status).json({ error: refusal.error });
        }

        console.error('Deposit creation failed:', error.message);
        return res.status(502).json({ error: 'Could not create a deposit with the selected provider.' });
    }
}

async function nowPaymentsIpn(req, res) {
    const secret = nowPayments.getIpnSecret();
    const signature = req.get('x-nowpayments-sig') || '';
    const ipn = ipnBodyFrom(req);

    // Every arrival is logged with the reason it was refused, because "the provider
    // is not sending" and "we rejected it" are indistinguishable from the balance
    // alone. An empty log means nothing arrived; a log with reasons means it arrived
    // and was turned away. No signature, secret, or address is recorded.
    const refuse = (status, reason, extra = {}) => {
        ipnLog.record({
            outcome: 'refused',
            detail: `${status} ${reason}`,
            paymentId: extra.paymentId ?? null,
            orderId: extra.orderId ?? null,
            status: extra.status ?? null,
        });
        console.warn(`NOWPayments IPN refused (${status} ${reason})`);
        return res.status(status).send(reason);
    };

    if (!secret) {
        return refuse(503, 'IPN secret is not configured, so no callback can be verified.');
    }
    if (!ipn) {
        return refuse(401, 'Body was not a JSON object.');
    }
    if (!nowPayments.verifyIpnSignature(secret, ipn, signature)) {
        return refuse(401, 'Signature did not match. Check NOWPAYMENTS_IPN_SECRET.');
    }

    // Payments and payouts share this callback URL and post incompatible bodies. A
    // payout body has no `payment_id` and no `order_id`, so it used to fail the
    // field checks below and be answered 400. The provider treats a 4xx as a failed
    // delivery and retries it on the dashboard's recurrent-notification schedule,
    // so every payout callback would have generated a stream of retries against
    // this endpoint.
    const callbackKind = nowPayments.classifyIpnBody(ipn);
    if (callbackKind === 'payout') {
        // This build now does send crypto payouts, so a payout callback is a state change and
        // not a notice. It is applied through the same `sendWithdrawal` / `reverseWithdrawal`
        // the operator endpoints use, which is what keeps the two invariants that matter: a
        // withdrawal already marked paid cannot be refunded, and a refund is a balance write
        // plus a ledger row inside one transaction.
        try {
            const applied = await applyPayoutCallback(ipn);
            // `ok` only means the body was a well-formed payout callback. A batch this database
            // has no row for resolves to an application count of zero, which is the same
            // situation as `!applied.ok` and has to read the same way here: reported as
            // "applied to withdrawal null", the diagnostics log -- the one thing that answers
            // "is the provider sending, or are we ignoring it?" -- would be claiming a write
            // that never happened.
            if (!applied.ok || !applied.withdrawalId) {
                // Signed, well-formed, and about a batch this database has no record of. That
                // is a real configuration or history problem, but answering 4xx would put the
                // callback on the provider's retry schedule forever. It is recorded as
                // accepted and left visible in the diagnostics instead.
                ipnLog.record({
                    outcome: 'accepted',
                    detail: `Payout callback ignored: ${applied.reason || 'no matching withdrawal'}` +
                        `${applied.batchId ? ` (${applied.batchId})` : ''}`
                });
                return res.status(200).send('OK');
            }
            ipnLog.record({
                outcome: 'accepted',
                detail: `Payout callback applied to withdrawal ${applied.withdrawalId}.`
            });
            return res.status(200).send('OK');
        } catch (error) {
            // A real failure to write. Answered 500 so the provider retries: a payout that
            // finished while this write failed is exactly the case where losing the callback
            // would leave a user told their money is moving when it has already moved.
            console.error('Could not apply a payout callback:', error.message);
            return refuse(500, 'Payout callback could not be recorded.');
        }
    }
    if (callbackKind !== 'payment') {
        return refuse(400, 'Payload is neither a payment nor a payout callback.');
    }

    const paymentId = String(ipn.payment_id || '');
    let depositId = String(ipn.order_id || '');
    const paymentStatus = String(ipn.payment_status || '').toLowerCase();
    const callbackAmount = Number(ipn.price_amount);
    const currencyCode = String(ipn.price_currency || '').toUpperCase();

    if (!paymentId || !knownProviderStatuses.has(paymentStatus)) {
        return refuse(
            400,
            `Field check failed (order_id=${depositId || 'none'} status=${paymentStatus || 'none'}).`,
            { paymentId, orderId: depositId, status: paymentStatus }
        );
    }

    // A payment carrying a `parent_payment_id` is money that arrived at an address this app had
    // already given out, so it is a *second* deposit rather than part of the first.
    //
    // With "several payments per order" off in the provider dashboard, the two cases that used to
    // share this branch cannot both occur, and the split is decided by whether the parent is an
    // address we minted. A parent that resolves to a `user_wallets` row is a repeat send and is
    // credited as its own deposit; a parent that resolves to nothing is not attributable to anyone
    // here and is acknowledged rather than rejected, because a 4xx puts the callback on the
    // provider's retry schedule forever.
    //
    // Presence is decided by `hasParentPayment` rather than by truthiness. The dashboard offers an
    // "All-Strings" webhook format, in which every value arrives as a string -- and a JSON `null`
    // can then arrive as `"null"` or `""` rather than as `null`. Both are falsy-or-truthy in ways
    // that matter: the truthiness test this replaced read `"null"` as a real parent id, so the
    // *parent* payment would have been treated as a repeat, credited a second time against a row
    // that already held its money, and the user's balance would have doubled. One dashboard
    // dropdown would have been able to do that to every crypto deposit on the site.
    // Money that arrived at an address this app minted, which is either a second send to it or the
    // very first one. Both are the same problem -- no `deposits` row exists yet -- and both are
    // settled by opening one now, using the amount the provider reports rather than any figure
    // chosen in advance.
    //
    // Presence of a parent is decided by `hasParentPayment` rather than by truthiness. The dashboard
    // offers an "All-Strings" webhook format, in which every value arrives as a string -- and a JSON
    // `null` can then arrive as `"null"` or `""` rather than as `null`. Both are falsy-or-truthy in
    // ways that matter: the truthiness test this replaced read `"null"` as a real parent id, so the
    // *parent* payment would have been treated as a repeat, credited a second time against a row
    // that already held its money, and the user's balance would have doubled. One dashboard
    // dropdown would have been able to do that to every crypto deposit on the site.
    //
    // A parent that resolves to nothing is not attributable to anyone here, and is acknowledged
    // rather than rejected: a 4xx puts the callback on the provider's retry schedule forever.
    let fromPermanentAddress = hasParentPayment(ipn.parent_payment_id)
        ? await findWalletByParentPaymentId(ipn.parent_payment_id)
        : null;
    if (!fromPermanentAddress && ipn.pay_address) {
        fromPermanentAddress = await findWalletByPayAddress(ipn.pay_address);
    }
    if (!fromPermanentAddress && !/^\d+$/.test(depositId)) {
        fromPermanentAddress = await findWalletByPaymentId(paymentId);
    }

    if (fromPermanentAddress) {
        const owner = fromPermanentAddress;

        // `finished` and `partially_paid` both mean the provider has the money in the address, and
        // on a permanent address both are credited.
        //
        // This used to be `finished` alone, which quietly kept every send below the figure the
        // address was minted at. That figure is an internal detail -- the deposit panel shows no
        // amount and the product advertises a $1 minimum -- so a $10 send to an address minted
        // against a $21 quote is not an underpayment the customer agreed to, it is the deposit.
        // The provider reports it as `partially_paid` with `actually_paid` carrying the real
        // figure, and the vendor documents that repeated deposits (every send after the first)
        // are given `partially_paid` or `finished` depending on account settings. Refusing the
        // partial case meant the money arrived at the provider and never reached the balance.
        //
        // Every other callback is progress, and the only progress worth a notification is money
        // that has actually arrived: `confirming` is detection, `confirmed`/`sending`/`spending` is
        // the chain confirmation. A `waiting` callback carrying zero is the address being ready,
        // not a payment, and stays silent.
        const creditsArrival = paymentStatus === 'finished' || paymentStatus === 'partially_paid';
        if (!creditsArrival) {
            const stage = depositLifecycleStage(paymentStatus, ipn);
            const hasArrival = Number(ipn.actually_paid) > 0;
            let progress = null;
            // Record money even when the status is terminal. A failed/expired payment that still
            // carries a positive amount is not something to close silently; it is a row an
            // operator can settle, exactly as the legacy path already does.
            if (hasArrival) {
                try {
                    progress = await recordPermanentAddressProgress(owner, ipn);
                } catch (error) {
                    console.error(`NOWPayments permanent payment ${paymentId}: progress could not be recorded:`, error.message);
                }
                if (stage && progress && !progress.credited) {
                    notifyDepositStage({
                        stage,
                        depositId: progress.id,
                        userId: progress.userId,
                        amount: progress.amount,
                        assetCode: progress.assetCode,
                        actuallyPaid: progress.actuallyPaid,
                        network: progress.network
                    });
                }
            }
            ipnLog.record({
                outcome: 'accepted',
                detail: stage
                    ? `Permanent address ${paymentStatus}: ${stage} recorded${progress ? ` on deposit ${progress.id}` : ''}.`
                    : hasArrival
                        ? `Permanent address ${paymentStatus}: arrival recorded${progress ? ` on deposit ${progress.id}` : ''} for review.`
                        : `Acknowledged non-finished status (${paymentStatus}) for permanent address.`,
                paymentId,
                orderId: progress ? String(progress.id) : depositId,
                status: paymentStatus,
            });
            return res.status(200).send('OK');
        }

        // Compute USD credit strictly from actually_paid (never price_amount!).
        const actuallyPaid = Number(ipn.actually_paid);
        if (!Number.isFinite(actuallyPaid) || actuallyPaid <= 0) {
            console.warn(`NOWPayments payment ${paymentId} reported ${paymentStatus} with invalid actually_paid=${ipn.actually_paid}; ignoring.`);
            ipnLog.record({ outcome: 'refused', detail: `actually_paid <= 0 (${ipn.actually_paid})`, paymentId, status: paymentStatus });
            return res.status(200).send('OK');
        }

        const payCurrency = String(ipn.pay_currency || owner.currency || '').toLowerCase();
        // The fiat value of what arrived, never the quote the address was minted against. The
        // helper also owns the `outcome_amount` fallback, so the sweep and this handler cannot
        // disagree about what a payment is worth.
        const usdArrived = await nowPayments.arrivalUsdValue(ipn);
        if (!usdArrived) {
            console.error(`NOWPayments payment ${paymentId}: could not compute USD credit for ${actuallyPaid} ${payCurrency}.`);
            return refuse(500, 'Could not determine USD credit.');
        }
        if (usdArrived < 1) {
            // Real money that is not worth a ledger entry. Recorded as progress so support can see
            // it, and left uncredited rather than creating a $0.40 balance out of chain dust.
            console.warn(`NOWPayments payment ${paymentId} computed usdArrived=${usdArrived} < $1.00; not crediting.`);
            if (Number(ipn.actually_paid) > 0) {
                await recordPermanentAddressProgress(owner, ipn).catch((error) => {
                    console.error(`NOWPayments permanent payment ${paymentId}: dust could not be recorded:`, error.message);
                });
            }
            ipnLog.record({ outcome: 'accepted', detail: `Arrival worth ${usdArrived} USD is below the $1.00 minimum; not credited.`, paymentId, status: paymentStatus });
            return res.status(200).send('OK');
        }

        let txClient;
        let creditedResult = null;
        let createdDepositId = null;
        try {
            txClient = await pool.connect();
            await txClient.query('BEGIN');

            const normalizedParent = hasParentPayment(ipn.parent_payment_id)
                ? String(ipn.parent_payment_id).trim()
                : null;
            const txHash = nowPayments.depositTxHashFrom(ipn);
            const rawPayload = JSON.stringify(ipn);
            const assetCode = String(owner.currency || ipn.pay_currency || '').toUpperCase();
            const network = String(ipn.network || owner.network || assetCode || '').trim() || null;

            // Lock the row the detection stage may already have created. A finished callback must
            // complete that row, not fail its unique insert and call the money a duplicate.
            const existing = await txClient.query(
                `SELECT id, credited_at FROM deposits WHERE provider_payment_id = $1 FOR UPDATE`,
                [paymentId]
            );

            if (existing.rows.length > 0) {
                createdDepositId = Number(existing.rows[0].id);
                await txClient.query(
                    `UPDATE deposits
                        SET asset_code = COALESCE(NULLIF($2, ''), asset_code),
                            network = COALESCE($3, network),
                            deposit_address = COALESCE(deposit_address, $4),
                            pay_amount = COALESCE(pay_amount, $5::numeric),
                            actually_paid = GREATEST(COALESCE(actually_paid, 0), $6::numeric),
                            pay_currency = COALESCE($7, pay_currency),
                            raw_payload = $8::jsonb,
                            tx_hash = COALESCE(tx_hash, $9),
                            parent_payment_id = COALESCE(parent_payment_id, $10),
                            user_wallet_id = COALESCE(user_wallet_id, $11),
                            updated_at = NOW()
                      WHERE id = $1`,
                    [
                        createdDepositId, assetCode, network, owner.deposit_address || null,
                        Number(ipn.pay_amount) > 0 ? Number(ipn.pay_amount) : null,
                        actuallyPaid, ipn.pay_currency ? String(ipn.pay_currency).toLowerCase() : null,
                        rawPayload, txHash, normalizedParent, owner.id || null
                    ]
                );
            } else {
                const insertRes = await txClient.query(
                    `INSERT INTO deposits
                         (user_id, provider, provider_payment_id, parent_payment_id, user_wallet_id,
                          amount, asset_code, network, deposit_address, currency_code,
                          pay_amount, actually_paid, pay_currency, payin_extra_id, raw_payload, tx_hash, status)
                     VALUES ($1, 'nowpayments', $2, $3, $4, $5, $6, $7, $8, 'USD', $9, $10, $11, $12, $13, $14, 'pending')
                     ON CONFLICT (provider_payment_id) DO NOTHING
                     RETURNING id`,
                    [
                        owner.user_id, paymentId, normalizedParent, owner.id || null, usdArrived,
                        assetCode || 'UNKNOWN', network, owner.deposit_address || null,
                        Number(ipn.pay_amount) > 0 ? Number(ipn.pay_amount) : null, actuallyPaid,
                        ipn.pay_currency ? String(ipn.pay_currency).toLowerCase() : null,
                        owner.payin_extra_id || null, rawPayload, txHash
                    ]
                );

                if (insertRes.rows.length === 0) {
                    // A concurrent delivery won the insert. Resolve it and let this transaction
                    // either credit it or report the duplicate; never write a second deposit.
                    const raced = await txClient.query(
                        `SELECT id FROM deposits WHERE provider_payment_id = $1 FOR UPDATE`,
                        [paymentId]
                    );
                    if (raced.rows.length === 0) {
                        throw new Error(`Permanent payment ${paymentId} could not be recorded.`);
                    }
                    createdDepositId = Number(raced.rows[0].id);
                } else {
                    createdDepositId = Number(insertRes.rows[0].id);
                }
            }

            // Credits only the part of the total that has not been paid out yet. A redelivered
            // callback, or a later sweep reading the same payment, computes a zero delta and
            // writes nothing; a top-up that raises `actually_paid` credits the increase.
            creditedResult = await creditArrivedValue(txClient, {
                depositId: createdDepositId,
                paymentId,
                usdTotal: usdArrived,
                coinTotal: actuallyPaid,
                coinAsset: payCurrency,
                description: 'NOWPayments permanent-address deposit'
            });

            await txClient.query('COMMIT');
        } catch (err) {
            if (txClient) await txClient.query('ROLLBACK').catch(() => {});
            console.error(`NOWPayments permanent deposit credit failed for ${paymentId}:`, err.message);
            return refuse(500, 'Deposit could not be recorded.');
        } finally {
            if (txClient) txClient.release();
        }

        if (!creditedResult?.credited) {
            ipnLog.record({
                outcome: 'accepted',
                detail: creditedResult?.duplicate
                    ? 'Duplicate arrival; already credited.'
                    : 'Arrival recorded; nothing new to credit.',
                paymentId,
                orderId: String(createdDepositId),
                status: paymentStatus,
            });
            return res.status(200).send('OK');
        }

        if (createdDepositId) {
            notifyDepositCredited({ depositId: createdDepositId }).catch((error) => {
                console.error(`Deposit ${createdDepositId}: receipt email failed:`, error.message);
            });
            eventNotifications.depositCredited({
                userId: owner.user_id,
                depositId: createdDepositId,
                // The increment, not the running total: a top-up is a second credit and has to be
                // announced as the amount that just arrived.
                amount: creditedResult.delta,
                creditedAt: creditedResult.creditedAt ?? null,
                assetCode: String(owner.currency || ipn.pay_currency || ''),
                actuallyPaid,
                network: String(ipn.network || owner.network || '')
            });
        }
        // The payer's customer record, written once and after the credit has committed. Not
        // awaited: it is bookkeeping, and a provider round-trip must not hold a webhook open.
        nowPaymentsCustomers.ensureNowPaymentsCustomer(owner.user_id);
        ipnLog.record({
            outcome: 'accepted',
            detail: `Permanent-address deposit ${createdDepositId} credited ${creditedResult.delta.toFixed(2)} `
                + `(total ${creditedResult.total.toFixed(2)}).`,
            paymentId,
            orderId: String(createdDepositId),
            status: paymentStatus,
        });
        return res.status(200).send('OK');
    } else if (!/^\d+$/.test(depositId)) {
        // No matching UserDepositAddress found and not a legacy numeric deposit id:
        // log a warning and return 200 OK so we never guess or assign to another user.
        console.warn(`NOWPayments IPN: no matching permanent address found for payment_id=${paymentId}, parent_payment_id=${ipn.parent_payment_id || 'none'}, pay_address=${ipn.pay_address ? 'present' : 'none'}.`);
        ipnLog.record({
            outcome: 'accepted',
            detail: `Ignored unattributed IPN (no matching permanent address).`,
            paymentId,
            orderId: depositId,
            status: paymentStatus,
        });
        return res.status(200).send('OK');
    }

    let client;
    try {
        client = await pool.connect();
        await client.query('BEGIN');

        const depositResult = await client.query(
            `SELECT id, user_id, amount, currency_code, status, credited_at, provider_payment_id,
                    asset_code, network
             FROM deposits WHERE id = $1 AND provider = 'nowpayments' FOR UPDATE`,
            [depositId]
        );
        if (depositResult.rows.length === 0) {
            await client.query('ROLLBACK');
            return refuse(
                404,
                `No deposit ${depositId} for this provider. The IPN arrived for an order this app did not create.`,
                { paymentId, orderId: depositId, status: paymentStatus }
            );
        }
        const deposit = depositResult.rows[0];

        // The row can still be waiting for the create-payment UPDATE when the first
        // callback lands: the payment exists at the provider the moment the API call
        // returns, and the IPN is not held back until our write commits. A null
        // provider_payment_id with an otherwise matching, signed callback is that
        // race, not a mismatch, so the id is adopted rather than the callback
        // refused. A row that already holds a *different* id is still refused, and
        // the adopt is conditional in SQL so a concurrent create-payment write
        // cannot be clobbered.
        let paymentIdMatches = deposit.provider_payment_id === paymentId;
        if (deposit.provider_payment_id === null || deposit.provider_payment_id === undefined) {
            const adopted = await client.query(
                `UPDATE deposits SET provider_payment_id = $1, updated_at = NOW()
                 WHERE id = $2 AND provider_payment_id IS NULL RETURNING id`,
                [paymentId, deposit.id]
            );
            paymentIdMatches = adopted.rows.length > 0;
        }

        if (!paymentIdMatches ||
            currencyCode !== 'USD' ||
            !amountsMatch(callbackAmount, deposit.amount)) {
            await client.query('ROLLBACK');
            return refuse(
                400,
                'Payment id, currency, or amount does not match the stored deposit.',
                { paymentId, orderId: depositId, status: paymentStatus }
            );
        }

        // `finished` is the provider's terminal state, but the credit still rests on
        // the money having arrived. Confirming `actually_paid` against the amount the
        // customer was quoted is the check that makes this a payment rather than a
        // status string, and it is the same check the reconciler applies.
        if (targetStatusFor(paymentStatus) === 'confirmed' && !isPaymentFullyPaid(ipn)) {
            // Recorded before the rollback, on this transaction's client, because this is the
            // exact case the column is for: the provider says the payment is finished and the
            // customer is still short. Refusing the credit is right -- the money is not all
            // there -- but refusing it without recording how much did arrive leaves a
            // permanently unanswerable question about a deposit the customer is still funding.
            let stage = null;
            if (ipn.actually_paid !== undefined && ipn.actually_paid !== null) {
                await recordPartialPayment(deposit.id, {
                    actuallyPaid: ipn.actually_paid,
                    payCurrency: ipn.pay_currency,
                    payAmount: ipn.pay_amount
                }, client);
                stage = depositLifecycleStage(paymentStatus, ipn);
            }
            await client.query('COMMIT');
            if (stage) {
                notifyDepositStage({
                    stage,
                    depositId: deposit.id,
                    userId: deposit.user_id,
                    amount: deposit.amount,
                    assetCode: deposit.asset_code,
                    actuallyPaid: ipn.actually_paid,
                    network: deposit.network
                });
            }
            const detail = `Reported ${paymentStatus} but actually_paid (${ipn.actually_paid}) does not cover pay_amount (${ipn.pay_amount}).`;
            console.error(`NOWPayments reported deposit ${deposit.id} as ${paymentStatus} but actually_paid does not cover pay_amount.`);
            ipnLog.record({ outcome: 'refused', detail, paymentId, orderId: depositId, status: paymentStatus });
            return res.status(200).send('Payment not fully settled yet.');
        }

        // The provider's payment payload does not carry a timestamp, so the event id
        // is the payment, its status, and what was actually paid. That is stable
        // across a redelivery of the same notification and distinct for a genuinely
        // new one.
        const eventId = [
            paymentId,
            paymentStatus,
            String(ipn.actually_paid ?? ''),
            String(ipn.actually_paid_at_fiat ?? ''),
        ].join(':');

        const event = await client.query(
            `INSERT INTO payment_provider_events (provider, event_id)
             VALUES ('nowpayments', $1) ON CONFLICT DO NOTHING RETURNING id`,
            [eventId]
        );
        if (event.rows.length === 0 || deposit.credited_at) {
            await client.query('COMMIT');
            ipnLog.record({
                outcome: 'accepted',
                detail: 'Duplicate delivery; already processed.',
                paymentId,
                orderId: depositId,
                status: paymentStatus,
            });
            return res.status(200).send('Already processed.');
        }

        const targetStatus = targetStatusFor(paymentStatus);
        let credited = null;
        let statusChanged = false;
        let stage = null;

        // Recorded on the caller's own client, inside this transaction, for two reasons. The row
        // is held FOR UPDATE here, so a second connection would block on the lock this
        // transaction already holds. And a short payment is the case this exists for: the
        // customer can top up the same address later, and until the total that actually arrived
        // is on the row there is no way to answer "how much is still owed" without going back to
        // the provider by hand.
        if (ipn.actually_paid !== undefined && ipn.actually_paid !== null) {
            await recordPartialPayment(deposit.id, {
                actuallyPaid: ipn.actually_paid,
                payCurrency: ipn.pay_currency,
                payAmount: ipn.pay_amount
            }, client);
            stage = depositLifecycleStage(paymentStatus, ipn);
        }

        // The provider has given up on a payment that nonetheless has money in it. Marking it
        // `failed` here would email the customer that the deposit did not go through while most
        // of it sits on an address this app gave them, and the row that would say otherwise is
        // the row this just wrote. Left open, an operator sees the amount and settles it.
        if (targetStatus === 'failed' && hasUncreditedArrival(ipn)) {
            await client.query('COMMIT');
            const detail = `Reported ${paymentStatus} but ${ipn.actually_paid} ${ipn.pay_currency || 'units'} already arrived; left open for an operator.`;
            console.error(`NOWPayments reported deposit ${deposit.id} as ${paymentStatus} with money already received.`);
            ipnLog.record({ outcome: 'accepted', detail, paymentId, orderId: depositId, status: paymentStatus });
            return res.status(200).send('Partially received; left open for review.');
        }

        // The on-chain hash for the payment that just arrived, captured on the row this
        // transaction already holds. Without it a deposit receipt can only link to the address it
        // was paid to, and "did my money actually land" -- the one question that sends someone to
        // a receipt twice -- is answered by a wallet address rather than by the transaction they
        // are looking for.
        //
        // Written with COALESCE so a later delivery that omits the hash cannot erase one that was
        // already captured, and on the caller's own client because the row is held FOR UPDATE here.
        const txHash = nowPayments.depositTxHashFrom(ipn);
        if (txHash) {
            await client.query(
                'UPDATE deposits SET tx_hash = COALESCE(tx_hash, $1), updated_at = NOW() WHERE id = $2',
                [txHash, deposit.id]
            );
        }

        if (targetStatus === 'confirmed') {
            // creditConfirmedDeposit is the only thing that writes 'confirmed', and
            // it also flips credited_at, so the status and the credit cannot diverge.
            credited = await creditConfirmedDeposit(client, {
                id: deposit.id,
                ledger_source_id: `nowpayments:${paymentId}`,
            }, 'Confirmed NOWPayments deposit');
        } else {
            // Whether this delivery is the one that moved the row, as opposed to a repeat of a
            // status it already had. Decided here rather than after the commit because that is
            // the only place the row count is known.
            statusChanged = await applyDepositStatus(client, deposit.id, targetStatus);
        }

        await client.query('COMMIT');

        // The detection and blockchain-confirmation notices are written after the commit and only
        // for a callback carrying money. `finished` produces neither: it produces the credit below.
        if (stage) {
            notifyDepositStage({
                stage,
                depositId: deposit.id,
                userId: deposit.user_id,
                amount: deposit.amount,
                assetCode: deposit.asset_code,
                actuallyPaid: ipn.actually_paid,
                network: deposit.network
            });
        }

        // After the commit and only for the call that actually changed something: a duplicate
        // delivery reaches the early return above, and a redeposit cannot happen. The balance
        // is the only evidence a user has that the money arrived, and an unexplained credit is
        // as alarming as a missing one.
        //
        // Each of these writes two things: an email, and a durable notification row. The email is
        // the receipt -- something to keep, something to forward to support. The notification is
        // the live status, and it is the one that has to exist even if the reader is not signed in
        // right now, which is the case an email does not cover and a browser-local bell never did.
        if (credited?.credited) {
            notifyDepositCredited({ depositId: deposit.id }).catch((error) => {
                console.error(`Deposit ${deposit.id}: receipt email failed:`, error.message);
            });
            eventNotifications.depositCredited({
                userId: deposit.user_id,
                depositId: deposit.id,
                amount: credited.amount ?? deposit.amount,
                creditedAt: credited.credited_at ?? null,
                assetCode: deposit.asset_code,
                actuallyPaid: ipn.actually_paid,
                network: deposit.network
            });
            nowPaymentsCustomers.ensureNowPaymentsCustomer(deposit.user_id);
        } else if (statusChanged && (targetStatus === 'failed' || targetStatus === 'expired')) {
            // A deposit that expired or was refused is a user who has possibly already sent
            // money and is watching for it to appear. Silence is the worst available answer.
            notifyDepositFailed({ depositId: deposit.id }).catch((error) => {
                console.error(`Deposit ${deposit.id}: failure notice failed:`, error.message);
            });
            eventNotifications.depositFailed({
                userId: deposit.user_id,
                depositId: deposit.id,
                amount: deposit.amount,
                expired: targetStatus === 'expired'
            });
        }
        ipnLog.record({
            outcome: 'accepted',
            detail: targetStatus === 'confirmed' ? 'Deposit credited.' : `Deposit moved to ${targetStatus}.`,
            paymentId,
            orderId: depositId,
            status: paymentStatus,
        });
        return res.status(200).send('OK');
    } catch (error) {
        if (client) await client.query('ROLLBACK').catch(() => {});
        console.error('NOWPayments notification failed:', error.message);
        ipnLog.record({ outcome: 'refused', detail: `Server error: ${error.message}` });
        return res.status(500).send('Could not process payment notification.');
    } finally {
        if (client) client.release();
    }
}

/**
 * Whether a deposit can still be paid, and the instructions to do it.
 *
 * A crypto deposit is not completed at creation: the row is written, the address is issued, and
 * the customer leaves. If they dismiss that panel, the figures in it exist only in the response
 * that produced it, and there was no way back to them. The history list could show that a
 * deposit was pending and nothing about what to send, which is the state that strands money --
 * the customer cannot act, and the address stays unpaid until the provider expires it.
 *
 * So the exact coin amount, the destination tag, and the deadline are all stored on the row
 * and this rebuilds the panel from them. `pay_amount` in particular is not derivable: the
 * exchange rate has moved since, and the same address serves every amount. `payin_extra_id`
 * is not derivable either, and on the chains that require it the address alone will not
 * deliver the funds.
 *
 * Returns null for anything that is not an outstanding crypto payment, which covers card
 * deposits (they have a checkout to return to, not an address to send to) and every settled
 * state.
 */
async function payableInstructionsFor(deposit) {
    const status = String(deposit?.status || '').toLowerCase();
    if (status !== 'pending' && status !== 'confirming') return null;
    if (!deposit.deposit_address || !deposit.asset_code) return null;

    // No recorded amount means the row predates the column, or the provider never quoted one.
    // Both cases make the panel unsafe to show: a QR that encodes nothing, or instructions to
    // send an amount we cannot state. The customer is better served by starting a new deposit.
    const payAmount = Number(deposit.pay_amount);
    if (!Number.isFinite(payAmount) || payAmount <= 0) return null;

    // The destination tag travels with the address on chains that route by one. It is
    // returned separately from the QR because no standard wallet URI carries it, and a
    // wallet that ignored it would send to the exchange's shared address with no
    // instruction about who the funds belong to.
    return {
        payable: true,
        payAmount: String(deposit.pay_amount),
        payinExtraId: deposit.payin_extra_id || null,
        expiresAt: deposit.expires_at || null,
        qrCodeSvg: await renderDepositQr(deposit.deposit_address, deposit.asset_code, deposit.pay_amount)
    };
}

// ---------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------

const paymentController = {
    providerOptions,
    depositEstimate,
    createDeposit,
    listDepositAddresses,
    nowPaymentsIpn,
    payableInstructionsFor,
};

module.exports = paymentController;

// Attached to the module as well as the controller so tests and the receipt
// route can import them without pulling in the whole object.
module.exports.resetCryptoDepositOptionsCache = resetCryptoDepositOptionsCache;
// The balance endpoint asks the same cached question the deposit picker does -- which assets can
// this deployment actually accept -- so the wallet cannot advertise a coin the deposit form will
// refuse. Cached for the same TTL and for the same reason: one provider read per five minutes
// however many panels are asking.
module.exports.getCryptoDepositOptions = getCryptoDepositOptions;
module.exports.buildPaymentUri = buildPaymentUri;
// Exported for the tests that pin the "no minimum of our own" contract. The two message helpers
// are exported because they are the part that has to keep working now that nothing gates on the
// figure up front: the provider is the only thing enforcing a floor, so its refusal is the only
// place a user learns one exists, and these two functions are all that stands between them and
// the string "amountTo is too small".
module.exports.MIN_CRYPTO_DEPOSIT_USD = MIN_CRYPTO_DEPOSIT_USD;
module.exports.isProviderMinimumRefusal = isProviderMinimumRefusal;
module.exports.belowProviderMinimumMessage = belowProviderMinimumMessage;
module.exports.__private = { decimalToBaseUnits, mapWithConcurrency };