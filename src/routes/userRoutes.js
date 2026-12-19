const express = require('express');
const router = express.Router();
const payoutController = require('../controllers/payoutController');
const requireAuth = require('../middlewares/requireAuth');
const pool = require('../config/db');
const paymentController = require('../controllers/paymentController');
const { rateLimitByIp } = require('../services/security');
const { register: registerMethod } = require('./methodRegistry');
const emailPreferences = require('../services/emailPreferences');
const notificationService = require('../services/notificationService');
const profile = require('../services/profile');
const accountSettings = require('../services/accountSettings');
const oauthLinking = require('../services/oauthLinking');
const tips = require('../services/tips');
const promoCodes = require('../services/promoCodes');
const ownerService = require('../services/owner');
const roles = require('../services/roles');
const nowPaymentsCustomers = require('../services/nowPaymentsCustomers');
const rewardsService = require('../services/rewards');
const depositCancellation = require('../services/depositCancellation');
const withdrawalResolution = require('../services/withdrawalResolution');
const { explorerLinks } = require('../services/explorerLinks');
const { checkAccountStatus } = require('../services/accountStatus');
const casinoService = require('../services/casino');
const blackjackService = require('../services/blackjack');
const autoRouletteService = require('../services/autoRoulette');
const accountStatusService = require('../services/accountStatus');
const { requireVerified } = require('../middlewares/requireVerified');
const kycService = require('../services/kyc');
const didit = require('../services/didit');
const responsibleGaming = require('../services/responsibleGaming');

/**
 * Middleware factory to enforce site feature flags.
 * Returns a middleware that checks if the named feature is enabled.
 * If disabled, responds with 403 and a friendly message.
 */
function checkSiteFeature(featureName) {
    return async (req, res, next) => {
        try {
            const result = await pool.query(
                `SELECT enabled FROM site_features WHERE name = $1`,
                [featureName]
            );
            if (result.rows.length === 0 || result.rows[0].enabled !== true) {
                return res.status(403).json({
                    error: 'Feature disabled',
                    message: `This feature (${featureName}) is currently disabled by the site operator.`
                });
            }
            next();
        } catch (err) {
            console.error(`checkSiteFeature(${featureName}) error:`, err);
            return res.status(500).json({ error: 'Could not verify feature status.' });
        }
    };
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/**
 * Page size for the two history endpoints. Extracted because the receipt page
 * and the history page must agree on it: a user who sees "20 most recent" in
 * the UI and then cannot find an older row in the receipt lookup is reporting
 * the same bug from two directions.
 */
const HISTORY_PAGE_SIZE = 20;

/**
 * The most rows `/history` will return, whatever the caller asks for.
 *
 * The endpoint takes a `limit` so the transactions page can paginate and the CSV export can
 * cover more than one screen, and an unbounded value would let a caller pull an entire lifetime
 * of ledger rows in a single request. This is a ceiling on the response, not a policy about how
 * much history exists.
 */
const HISTORY_MAX_LIMIT = 500;

/**
 * The `transaction_type` values `/history` will filter on.
 *
 * A closed list, so `?type=` is matched against a known vocabulary rather than passed through
 * to decide what comes back. The client renders exactly these five tabs, and the endpoint
 * answering "no rows" for anything else is what lets the page count stay truthful: a filter the
 * server does not recognise cannot contribute a `X-Total-Count` that disagrees with the rows.
 *
 * Kept next to the pagination constants because both exist for the same reason -- the endpoint
 * is asked questions about a list rather than only being asked for the list.
 */
/**
 * The reader's history filters, and the ledger types each one stands for.
 *
 * The reader sees "Deposits" and "Rewards"; the ledger says `deposit` and `conversion`.
 * Two vocabularies, and that is what let a filter and its rows drift apart -- the client
 * sending a ledger column value in one place and a display slug in another, so a filter
 * renamed on screen silently matched nothing.
 *
 * Declared once, here, and the client sends the slug. The map is the whole contract: a slug with
 * no entry is a filter nobody can select, and a ledger type missing from every slug is a
 * transaction type no reader can ever find.
 *
 * `rewards` holds both directions on purpose. A reader who earned five rewards and had one
 * reversed should see one list -- split, the reversal read as an unrelated event rather than as
 * the undoing of something on the list beside it.
 */
const HISTORY_FILTERS = {
    all: null,
    deposits: ['deposit'],
    withdrawals: ['withdrawal'],
    rewards: ['conversion', 'chargeback', 'tip', 'tip_received']
};

/** Slugs that select nothing, so an empty list is a filter rather than a mistake. */
const HISTORY_FILTER_TYPES = new Set(Object.keys(HISTORY_FILTERS));

/**
 * Reads a positive integer from a query parameter, ignoring anything else.
 *
 * Both parameters are attacker-controlled, so neither is interpolated into the SQL as text: they
 * are returned as numbers and still bound as `$2`/`$3`, and the range check is what stops a
 * negative or absurd value reaching the database at all. `Number.parseInt('10abc')` is 10, which
 * is lenient in a way that is fine for a display size and wrong for anything that mattered --
 * so the whole string is required to be digits instead.
 */
function positiveIntFromQuery(value, fallback, max) {
    if (typeof value !== 'string' || !/^\d{1,9}$/.test(value.trim())) return fallback;
    const parsed = Number(value.trim());
    if (!Number.isSafeInteger(parsed) || parsed < 1) return fallback;
    return Math.min(parsed, max);
}

/**
 * A Postgres BIGINT holds up to 19 digits. A longer numeric string is not a
 * valid id, so it does not need to reach the database at all.
 */
const RECORD_ID_PATTERN = /^\d{1,19}$/;

/**
 * The `source_id` prefix used when a withdrawal refund is written to the
 * ledger. It must match the value the withdrawal service writes, because the
 * history query joins on it: if the two drift, a refunded withdrawal silently
 * shows no `refunded_at`, which is the exact "the money came back and I cannot
 * see it" question this join was added to answer.
 */
const WITHDRAWAL_REFUND_SOURCE_PREFIX = 'withdrawal:';

/**
 * Postgres / network error codes that mean "the database is not reachable", as
 * opposed to "the query was wrong". Classified in one place so every handler
 * on this router returns the same status for the same underlying problem, and
 * so it matches the classification the auth router already makes.
 */
const DB_UNREACHABLE_CODES = new Set([
    'ECONNREFUSED', 'ENOTFOUND', 'ETIMEDOUT', 'EHOSTUNREACH', 'EAI_AGAIN',
]);

/**
 * The rate limit applied to the two routes that spend money: a deposit
 * creation and a withdrawal request.
 *
 * The name reflects that both routes are financial mutations, not just
 * deposits: the previous `depositLimit` name was applied to `/withdraw` as
 * well, which is the kind of mismatch that leads to one of the two being
 * dropped in a refactor because it "looks like the wrong limiter."
 *
 * The limiter keys on IP because that is what the shared service does. The
 * trade-off is that a shared NAT shares the budget; the alternative (keying on
 * `req.user.id`, which IS available here because `requireAuth` runs first) is
 * more precise and worth switching to if the service gains a user-keyed form.
 * That is a change to `services/security`, so it is left as a note rather than
 * done silently here.
 */
const financialMutationLimit = rateLimitByIp({
    name: 'financial-mutation',
    maxAttempts: 10,
    windowSeconds: 15 * 60,
});

// ---------------------------------------------------------------------------
// Middleware
// ---------------------------------------------------------------------------

// Every route on this router requires a valid JWT. Registered before any
// handler so a future route added below is authenticated by default rather
// than by remembering to add the middleware.


/**
 * Marks a response as per-user and uncacheable.
 *
 * Every route on this router returns account-specific data: balances,
 * withdrawal history, deposit history, one user's deposit by id. A shared
 * cache or a browser's back/forward cache serving one user another's history
 * is the kind of incident that turns a support ticket into a security report.
 */
router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
});

// Every route on this router requires a valid JWT. Registered before any
// handler so `req.user` is always populated when handlers read `req.user.id`.
router.use(requireAuth);

// Enforce per-user account status restrictions (frozen/banned / with drawals allowed when balance > 0).
router.use(checkAccountStatus);

// ---------------------------------------------------------------------------
// Response helpers
// ---------------------------------------------------------------------------

/**
 * Adds the link a confirmed deposit can be viewed at.
 *
 * Built from the request's own origin rather than a configured base URL,
 * because the receipt is a link the current user follows right now, in this
 * browser. A stored APP_BASE_URL is what provider callbacks are built from,
 * which is a different question and can legitimately be a tunnel while the
 * user is on localhost.
 */
function withDepositDetails(deposit) {
    return {
        ...deposit,
        receipt_url: `/receipt/deposit/${deposit.id}`,
        // The transaction link comes first in the sense that matters: it is the link a reader
        // wants, and it is built whenever the provider published a hash. `tx_hash` is null for a
        // provider that does not surface one, and then the only link is the address -- which is a
        // true statement about what is known, rather than a substitute for the transaction.
        //
        // Both are returned, in one object, so a client cannot show the address while claiming to
        // show the payment. Which one is *primary* is a client decision, and both clients here make
        // the same one: the transaction when there is one.
        // What actually reached the wallet, in the coin that arrived. The receipt used to be
        // able to say only the USD value, which made a SOL deposit look like a cash credit.
        creditedCoinAmount: deposit.coin_credited ?? deposit.actually_paid ?? null,
        explorer: explorerLinks({
            assetCode: deposit.asset_code,
            network: deposit.network,
            transactionReference: deposit.tx_hash,
            address: deposit.deposit_address
        })
    };
}

/**
 * The same for a withdrawal, plus the block-explorer links.
 *
 * A withdrawal had no receipt at all, which is why every withdrawal notification pointed at the
 * account page: a user told their money had been sent, who then had to find the one row it was
 * in among a list of a dozen. The explorer links are the other half -- `provider_reference` is
 * the only place the on-chain transaction is recorded, and it was in a JSON field nobody
 * outside the operator tools could read, so the one fact a user wants when a payout lands (did
 * it actually go, and can I check) was not available to them.
 *
 * A `pending` withdrawal is not a payment, so it gets no receipt link here either. Sending
 * someone a receipt for a request that has not been attempted says the transaction exists when
 * there is nothing yet to look up.
 */
function withWithdrawalDetails(withdrawal) {
    const settled = ['paid', 'failed', 'cancelled'].includes(String(withdrawal.status || '').toLowerCase());
    const explorer = explorerLinks({
        assetCode: withdrawal.asset_code,
        network: withdrawal.network,
        transactionReference: withdrawal.provider_reference,
        address: withdrawal.payout_address || withdrawal.payment_address
    });
    return {
        ...withdrawal,
        ...(settled ? { receipt_url: `/receipt/withdrawal/${withdrawal.id}` } : {}),
        explorer
    };
}

/**
 * The deposit or withdrawal a ledger row is about, or null.
 *
 * A ledger row is one row in a table shared by deposits, withdrawals, rewards, refunds and manual
 * adjustments, and the only thing on it that points at a record is `source_id` -- which has
 * three different shapes depending on which kind of row this is:
 *
 *   - a deposit credit carries `deposit_id` directly (migration 027), because `source_id` holds
 *     the *provider's* payment id and so could never say which of our deposits it was;
 *   - a withdrawal debit carries the bare withdrawal id, `87`;
 *   - a refund carries `withdrawal:87`, prefixed.
 *
 * A client told to figure that out would be re-deriving it from three spellings, and would get
 * it subtly wrong the day a fourth row type is added. It is resolved once, here, into a single
 * typed reference, and the client only ever sees `{ kind, id }` or nothing.
 *
 * Null is a real and common answer: a reward, a demo reward, and a manual adjustment all have no
 * record behind them, and a client that treated an unresolvable row as an error would be wrong
 * about most of the rows it renders.
 */
function historyRecordFrom(row) {
    if (row.deposit_id !== null && row.deposit_id !== undefined) {
        return { kind: 'deposit', id: String(row.deposit_id) };
    }
    const source = String(row.source_id ?? '').trim();
    if (source === '') return null;

    if (row.transaction_type === 'withdrawal' || row.transaction_type === 'refund') {
        const id = source.startsWith('withdrawal:') ? source.slice('withdrawal:'.length) : source;
        // Only digits. `source` came from a column this app writes, but it is not a number and a
        // non-numeric value would be interpolated into a client-built url; refusing it here keeps
        // that from being the client's problem to discover.
        return /^\d{1,19}$/.test(id) ? { kind: 'withdrawal', id } : null;
    }
    return null;
}

/** Classifies a database error so the same cause always produces the same status. */
function sendDatabaseFailure(res, logPrefix, error) {
    console.error(`${logPrefix}:`, pool.describeError ? pool.describeError(error) : error.message);
    if (DB_UNREACHABLE_CODES.has(error?.code)) {
        return res.status(503).json({ error: 'This service is temporarily unavailable.' });
    }
    return res.status(500).json({ error: 'Internal server error.' });
}

// ---------------------------------------------------------------------------
// Account state
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Email preferences
// ---------------------------------------------------------------------------

/**
 * Reads the one switchable email setting.
 *
 * The response carries the policy as well as the value, so the page can name what stays
 * switched on instead of asserting it. "Some email always arrives" is not something a user
 * can act on; "your password reset always arrives" is.
 */
router.get('/email-preferences', async (req, res) => {
    try {
        const result = await pool.query(
            `SELECT money_emails_enabled FROM users WHERE id = $1`,
            [req.user.id]
        );
        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'User not found.' });
        }
        return res.json({
            moneyEmailsEnabled: emailPreferences.isMoneyEmailEnabled(result.rows[0].money_emails_enabled),
            ...emailPreferences.describePolicy()
        });
    } catch (error) {
        return sendDatabaseFailure(res, 'Email Preferences Error', error);
    }
});

/**
 * Turns money email on or off.
 *
 * Strict about the body: only a real boolean is accepted. A `PATCH` that treated any
 * non-`false` value as truthy would mean a client sending `{ moneyEmailsEnabled: "false" }`,
 * or `{}`, or `0`, silently switched the user's receipts off. A preference the user did not
 * clearly express is not a preference, and the failure is invisible because the response
 * reports the stored value as if the request had been understood.
 */
router.patch('/email-preferences', async (req, res) => {
    const requested = req.body ? req.body.moneyEmailsEnabled : undefined;
    if (typeof requested !== 'boolean') {
        return res.status(400).json({ error: 'moneyEmailsEnabled must be true or false.' });
    }
    try {
        const stored = await emailPreferences.setMoneyEmailPreference(req.user.id, requested);
        if (stored === null) {
            return res.status(404).json({ error: 'User not found.' });
        }
        return res.json({
            moneyEmailsEnabled: stored,
            ...emailPreferences.describePolicy()
        });
    } catch (error) {
        return sendDatabaseFailure(res, 'Email Preferences Error', error);
    }
});

/**
 * Gets the withdrawal code requirement preference.
 */
router.get('/withdrawal-code-preference', async (req, res) => {
    try {
        const stored = await emailPreferences.loadWithdrawalCodePreference(req.user.id);
        return res.json({ withdrawalCodeRequired: stored });
    } catch (error) {
        return sendDatabaseFailure(res, 'Withdrawal Code Preference Error', error);
    }
});

/**
 * Sets the withdrawal code requirement preference.
 *
 * To disable the code (set to false), the user must have recently verified their email
 * (or we send a code to their email). For simplicity, we just accept the boolean here
 * and the frontend will handle the email verification flow before sending false.
 */
router.patch('/withdrawal-code-preference', async (req, res) => {
    console.log('PATCH /withdrawal-code-preference - req.body:', req.body);
    console.log('PATCH /withdrawal-code-preference - req.user:', req.user);
    const requested = req.body ? req.body.withdrawalCodeRequired : undefined;
    if (typeof requested !== 'boolean') {
        return res.status(400).json({ error: 'withdrawalCodeRequired must be true or false.' });
    }
    try {
        const stored = await emailPreferences.setWithdrawalCodePreference(req.user.id, requested);
        if (stored === null) {
            return res.status(404).json({ error: 'User not found.' });
        }
        return res.json({ withdrawalCodeRequired: stored });
    } catch (error) {
        console.error('Withdrawal Code Preference Error:', error);
        return sendDatabaseFailure(res, 'Withdrawal Code Preference Error', error);
    }
});

/**
 * Normalises a wallet default coin.
 *
 * Only a ticker this deployment actually offers is stored. A default that names a coin the
 * cashier cannot list would open the cashier on a blank picker, which is worse than having no
 * default at all -- so an unknown code is rejected rather than saved.
 */
function normalizeWalletCoin(value) {
    const code = String(value ?? '').trim().toUpperCase();
    if (!code) return null;
    const { DEPOSIT_ASSETS } = require('../services/depositAssets');
    return DEPOSIT_ASSETS.some((asset) => String(asset.code).toUpperCase() === code) ? code : null;
}

/** A network slug, lower-case, as the provider spells it (`bitcoin`, `ethereum`). */
function normalizeWalletNetwork(value) {
    const slug = String(value ?? '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 48);
    return slug || null;
}

/** The one shape both wallet-settings handlers answer with. */
function walletSettingsResponse(row) {
    return {
        showFiatValues: row.show_fiat_values !== false,
        hideEmptyBalances: row.hide_empty_balances === true,
        sounds: row.sounds_enabled === true,
        requireWithdrawalCode: row.withdrawal_code_required !== false,
        defaultDepositCoin: row.default_deposit_coin || null,
        defaultWithdrawCoin: row.default_withdraw_coin || null,
        defaultNetwork: row.default_network || null,
        autoCopyAddress: row.auto_copy_address === true
    };
}

const WALLET_SETTINGS_COLUMNS = `show_fiat_values, hide_empty_balances, sounds_enabled,
    withdrawal_code_required, default_deposit_coin, default_withdraw_coin, default_network,
    auto_copy_address`;

/**
 * Gets all wallet settings for the current user.
 *
 * Returns the four preference switches and the four wallet defaults as one object so the
 * frontend can paint every control from one request. The defaults were added after the
 * dialog already showed the controls: they are stored here so a coin chosen on a laptop is
 * the coin the cashier opens on a phone.
 */
router.get('/wallet-settings', async (req, res) => {
    try {
        const result = await pool.query(
            `SELECT ${WALLET_SETTINGS_COLUMNS} FROM users WHERE id = $1`,
            [req.user.id]
        );
        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'User not found.' });
        }
        return res.json(walletSettingsResponse(result.rows[0]));
    } catch (error) {
        console.error('Wallet Settings Error:', error);
        return sendDatabaseFailure(res, 'Wallet Settings Error', error);
    }
});

/**
 * Sets one or more wallet settings for the current user.
 *
 * Accepts any subset of showFiatValues, hideEmptyBalances, sounds, requireWithdrawalCode.
 * Returns the full updated settings object so the client can paint from the response.
 */
router.patch('/wallet-settings', async (req, res) => {
    try {
        const updates = [];
        const values = [];
        let param = 1;

        const body = req.body || {};
        if (typeof body.showFiatValues === 'boolean') {
            updates.push(`show_fiat_values = $${param++}`);
            values.push(body.showFiatValues);
        }
        if (typeof body.hideEmptyBalances === 'boolean') {
            updates.push(`hide_empty_balances = $${param++}`);
            values.push(body.hideEmptyBalances);
        }
        if (typeof body.sounds === 'boolean') {
            updates.push(`sounds_enabled = $${param++}`);
            values.push(body.sounds);
        }
        if (typeof body.requireWithdrawalCode === 'boolean') {
            updates.push(`withdrawal_code_required = $${param++}`);
            values.push(body.requireWithdrawalCode);
        }
        if (typeof body.autoCopyAddress === 'boolean') {
            updates.push(`auto_copy_address = $${param++}`);
            values.push(body.autoCopyAddress);
        }

        // The defaults accept `null` to clear them, so "no default" is expressible rather than
        // only being the state a new account happens to start in.
        for (const [key, column] of [
            ['defaultDepositCoin', 'default_deposit_coin'],
            ['defaultWithdrawCoin', 'default_withdraw_coin']
        ]) {
            if (!Object.prototype.hasOwnProperty.call(body, key)) continue;
            const coin = normalizeWalletCoin(body[key]);
            if (!coin && body[key]) {
                return res.status(400).json({ error: `That ${key === 'defaultDepositCoin' ? 'deposit' : 'withdrawal'} coin is not supported.` });
            }
            updates.push(`${column} = $${param++}`);
            values.push(coin);
        }
        if (Object.prototype.hasOwnProperty.call(body, 'defaultNetwork')) {
            updates.push(`default_network = $${param++}`);
            values.push(normalizeWalletNetwork(body.defaultNetwork));
        }

        if (updates.length === 0) {
            return res.status(400).json({ error: 'No valid settings to update.' });
        }

        values.push(req.user.id);
        const result = await pool.query(
            `UPDATE users SET ${updates.join(', ')} WHERE id = $${param}
             RETURNING ${WALLET_SETTINGS_COLUMNS}`,
            values
        );

        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'User not found.' });
        }

        return res.json(walletSettingsResponse(result.rows[0]));
    } catch (error) {
        console.error('Wallet Settings Save Error:', error);
        return sendDatabaseFailure(res, 'Wallet Settings Save Error', error);
    }
});

router.get('/baccarat/settings', async (req, res) => {
    try {
        const result = await pool.query(
            `SELECT show_fiat_values, hide_empty_balances, sounds_enabled, withdrawal_code_required
           FROM users WHERE id = $1`,
            [req.user.id]
        );
        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'User not found.' });
        }
        const row = result.rows[0];
        return res.json({
            showFiatValues: row.show_fiat_values !== false,
            hideEmptyBalances: row.hide_empty_balances === true,
            sounds: row.sounds_enabled === true,
            requireWithdrawalCode: row.withdrawal_code_required !== false
        });
    } catch (error) {
        console.error('Baccarat Settings Error:', error);
        return sendDatabaseFailure(res, 'Baccarat Settings Error', error);
    }
});

router.patch('/baccarat/settings', async (req, res) => {
    try {
        // Mirrors wallet-settings: accept a partial object, ignore unknown keys, and reject
        // a body that changes nothing. The previous version ignored the body entirely and
        // answered with the old values, so a successful-looking save persisted nothing.
        const body = req.body && typeof req.body === 'object' ? req.body : {};
        const columns = {
            showFiatValues: 'show_fiat_values',
            hideEmptyBalances: 'hide_empty_balances',
            sounds: 'sounds_enabled',
            requireWithdrawalCode: 'withdrawal_code_required'
        };
        const updates = [];
        const values = [];
        for (const [key, column] of Object.entries(columns)) {
            if (!Object.prototype.hasOwnProperty.call(body, key)) continue;
            if (typeof body[key] !== 'boolean') {
                return res.status(400).json({ error: `${key} must be true or false.` });
            }
            values.push(body[key]);
            updates.push(`${column} = $${values.length}`);
        }
        if (updates.length === 0) {
            return res.status(400).json({ error: 'No valid settings to update.' });
        }
        values.push(req.user.id);
        const stored = await pool.query(
            `UPDATE users SET ${updates.join(', ')} WHERE id = $${values.length}
             RETURNING show_fiat_values, hide_empty_balances, sounds_enabled, withdrawal_code_required`,
            values
        );
        if (stored.rows.length === 0) {
            return res.status(404).json({ error: 'User not found.' });
        }
        const row = stored.rows[0];
        return res.json({
            showFiatValues: row.show_fiat_values !== false,
            hideEmptyBalances: row.hide_empty_balances === true,
            sounds: row.sounds_enabled === true,
            requireWithdrawalCode: row.withdrawal_code_required !== false
        });
    } catch (error) {
        console.error('Baccarat Settings Save Error:', error);
        return sendDatabaseFailure(res, 'Baccarat Settings Save Error', error);
    }
});


// ---------------------------------------------------------------------------
// Profile
// ---------------------------------------------------------------------------

/**
 * Reads the signed-in user's display name and profile picture.
 *
 * Scoped to `req.user.id`, so there is no id in the path to tamper with and no way to ask
 * this endpoint about anybody else. A user who has set neither field gets `null` for both
 * rather than a 404, because "you have not chosen a name" is a normal state and the
 * interface has a fallback for it.
 */
router.get('/profile', async (req, res) => {
    try {
        const stored = await profile.loadProfile(req.user.id);
        if (!stored) {
            return res.status(404).json({ error: 'User not found.' });
        }
        return res.json(stored);
    } catch (error) {
        return sendDatabaseFailure(res, 'Profile Error', error);
    }
});

// A player's public card, used by the weekly race. Only fields that already appear on the
// public board (plus avatar, join date and privacy-gated stats) are returned; the signed-in
// profile endpoint above is still the only place that reveals email or referral data.
router.get('/players/:id', async (req, res) => {
    try {
        const result = await require('../services/playerCards').getPlayerCard(req.user.id, req.params.id);
        if (!result.ok) return res.status(result.status).json({ error: result.error });
        res.set('Cache-Control', 'no-store');
        return res.json(result.player);
    } catch (error) {
        return sendDatabaseFailure(res, 'Player Card Error', error);
    }
});

/**
 * Updates the display name and/or the profile picture.
 *
 * Partial by design: a body carrying only `displayName` changes only the name, so changing
 * a name does not require the client to also resend a picture it would then have to read
 * back first. A field that is absent is left exactly as it is. A field that is present and
 * `null` -- or an empty string -- clears it, which is how the "remove" affordance works.
 *
 * Validation runs here and not in the browser. The client checks the same rules to give
 * immediate feedback, but the browser is the untrusted side of this connection: a request
 * that arrived from anywhere else carries no such check, and the stored value is what ends
 * up rendered next to a balance. Every rejection is a 400 with a message written for the
 * person who typed it, rather than a silent no-op that leaves the interface showing a name
 * the server never accepted.
 */
router.patch('/profile', async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};

    // An unknown key is a client bug worth surfacing rather than ignoring. A `PATCH` that
    // silently dropped a misspelled field would report success while changing nothing, and
    // the user would be told their picture was saved.
    const allowedKeys = new Set(['displayName', 'avatarData']);
    const unexpected = Object.keys(body).filter((key) => !allowedKeys.has(key));
    if (unexpected.length > 0) {
        return res.status(400).json({ error: `Unexpected field: ${unexpected[0]}.` });
    }
    if (unexpected.length === Object.keys(body).length && Object.keys(body).length > 0) {
        return res.status(400).json({ error: 'Nothing to update.' });
    }

    const patch = {};

    if (Object.prototype.hasOwnProperty.call(body, 'displayName')) {
        const name = profile.normaliseDisplayName(body.displayName);
        if (!name.ok) return res.status(400).json({ error: name.error });
        patch.displayName = name.value;
    }

    if (Object.prototype.hasOwnProperty.call(body, 'avatarData')) {
        const picture = profile.normaliseAvatar(body.avatarData);
        if (!picture.ok) return res.status(400).json({ error: picture.error });
        patch.avatarData = picture.value;
    }

    try {
        const saved = await profile.saveProfile(req.user.id, patch);
        if (!saved.updated) {
            // Either the account vanished between the session check and this write, or the
            // body named no updatable field. Both are answered 400/404 rather than 200,
            // because a 200 here would claim a change that did not happen.
            if (Object.keys(patch).length === 0) {
                return res.status(400).json({ error: 'Nothing to update.' });
            }
            return res.status(404).json({ error: 'User not found.' });
        }
        return res.json(saved.profile);
    } catch (error) {
        return sendDatabaseFailure(res, 'Profile Update Error', error);
    }
});

// ---------------------------------------------------------------------------
// Account settings: privacy, notifications, TOTP, linked accounts, block list
// ---------------------------------------------------------------------------

router.get('/moderation/access', async (req, res) => {
    try {
        const access = await roles.getRole(req.user.id);
        return res.json(access);
    } catch (error) {
        return sendDatabaseFailure(res, 'Moderation access error', error);
    }
});

/* ------------------------------------------------------------------
   Responsible gambling: the player's own limits
   ------------------------------------------------------------------ */

router.get('/limits', async (req, res) => {
    try {
        res.set('Cache-Control', 'no-store');
        return res.json(await responsibleGaming.getSnapshot(req.user.id));
    } catch (error) {
        return sendDatabaseFailure(res, 'Limits Read Error', error);
    }
});

router.put('/limits', async (req, res) => {
    try {
        const result = await responsibleGaming.saveLimits(req.user.id, req.body || {});
        return res.json(result);
    } catch (error) {
        return sendDatabaseFailure(res, 'Limits Save Error', error);
    }
});

/** Refuses a deposit the player's own limit would not allow. */
async function enforceDepositLimit(req, res, next) {
    try {
        const gate = await responsibleGaming.assertDepositAllowed(req.user.id, req.body?.amount);
        if (!gate.ok) return res.status(gate.status).json({ error: gate.error, code: gate.code });
        return next();
    } catch (error) {
        return sendDatabaseFailure(res, 'Deposit Limit Check Error', error);
    }
}

router.get('/account-settings', async (req, res) => {
    try {
        const settings = await accountSettings.getAccountSettings(req.user.id);
        if (!settings) return res.status(404).json({ error: 'Account not found.' });
        // Whether the server has OAuth client credentials is server state, not a client
        // guess. The connect buttons switch from the manual fallback to a real redirect only
        // when the matching provider is actually configured here.
        return res.json({ ...settings, oauthProviders: oauthLinking.availability() });
    } catch (error) {
        return sendDatabaseFailure(res, 'Account settings error', error);
    }
});

router.patch('/account-settings/preferences', async (req, res) => {
    try {
        const result = await accountSettings.updatePreferences(req.user.id, req.body);
        return res.status(result.ok ? 200 : result.status).json(
            result.ok ? result.settings : { error: result.error }
        );
    } catch (error) {
        return sendDatabaseFailure(res, 'Account preferences error', error);
    }
});

router.post('/account-settings/2fa/setup', async (req, res) => {
    try {
        const result = await accountSettings.setupTwoFactor(req.user.id);
        return res.status(result.ok ? 200 : result.status).json(
            result.ok
                ? { secret: result.secret, otpauthUrl: result.otpauthUrl, qrCodeDataUrl: result.qrCodeDataUrl }
                : { error: result.error }
        );
    } catch (error) {
        return sendDatabaseFailure(res, 'Two-factor setup error', error);
    }
});

router.post('/account-settings/2fa/enable', async (req, res) => {
    try {
        const result = await accountSettings.enableTwoFactor(req.user.id, req.body?.code);
        return res.status(result.ok ? 200 : result.status).json(
            result.ok ? result.settings : { error: result.error }
        );
    } catch (error) {
        return sendDatabaseFailure(res, 'Two-factor enable error', error);
    }
});

router.post('/account-settings/2fa/disable', async (req, res) => {
    try {
        const result = await accountSettings.disableTwoFactor(req.user.id, req.body?.code);
        return res.status(result.ok ? 200 : result.status).json(
            result.ok ? result.settings : { error: result.error }
        );
    } catch (error) {
        return sendDatabaseFailure(res, 'Two-factor disable error', error);
    }
});

router.post('/account-settings/oauth/:provider/start', async (req, res) => {
    try {
        const result = await oauthLinking.createAuthorizationUrl(req.user.id, req.params.provider, req);
        if (!result.ok) return res.status(result.status || 400).json({ error: result.error });
        return res.json({ url: result.url });
    } catch (error) {
        return sendDatabaseFailure(res, 'OAuth link start error', error);
    }
});

router.post('/account-settings/linked-accounts', async (req, res) => {
    try {
        const result = await accountSettings.linkAccount(req.user.id, req.body?.provider, req.body?.accountLabel);
        return res.status(result.ok ? 200 : result.status).json(
            result.ok ? result.settings : { error: result.error }
        );
    } catch (error) {
        return sendDatabaseFailure(res, 'Link account error', error);
    }
});

router.delete('/account-settings/linked-accounts/:provider', async (req, res) => {
    try {
        const address = String(req.query?.address || req.body?.address || '').trim();
        const result = await accountSettings.unlinkAccount(req.user.id, req.params.provider, address);
        return res.status(result.ok ? 200 : result.status).json(
            result.ok ? result.settings : { error: result.error }
        );
    } catch (error) {
        return sendDatabaseFailure(res, 'Unlink account error', error);
    }
});

router.post('/account-settings/blocked', async (req, res) => {
    try {
        const result = await accountSettings.blockUser(req.user.id, req.body?.username);
        return res.status(result.ok ? 200 : result.status).json(
            result.ok ? result.settings : { error: result.error }
        );
    } catch (error) {
        return sendDatabaseFailure(res, 'Block player error', error);
    }
});

router.delete('/account-settings/blocked/:id', async (req, res) => {
    try {
        const result = await accountSettings.unblockUser(req.user.id, req.params.id);
        return res.status(result.ok ? 200 : result.status).json(
            result.ok ? result.settings : { error: result.error }
        );
    } catch (error) {
        return sendDatabaseFailure(res, 'Unblock player error', error);
    }
});

/**
 * Ends every session on this account, including this one.
 *
 * The mechanism already exists: `users.token_version` is compared against the `ver` claim on
 * every request by `requireAuth`, and bumping it invalidates every token ever signed. The
 * password reset already relies on it -- which is why a reset signs you out everywhere -- so
 * this is the same control, exposed deliberately rather than as a side effect of changing a
 * password.
 *
 * It is worth having on its own. A token in `sessionStorage` is per-tab, so "sign out" on a
 * shared or borrowed device only closes that tab, and the person who used it before can
 * reopen the page and still be signed in. That is the gap this closes.
 *
 * The response is 200 and the caller's own token is now worthless, which is the intended
 * outcome: the client is expected to clear its local copy and leave. It is told to do that
 * explicitly in the response body rather than having to work out that a `200` means "you are
 * now signed out, oddly".
 */
router.post('/sessions/revoke', async (req, res) => {
    try {
        const result = await pool.query(
            'UPDATE users SET token_version = token_version + 1 WHERE id = $1 RETURNING id',
            [req.user.id]
        );
        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'User not found.' });
        }
        return res.json({
            signedOutEverywhere: true,
            // Stated rather than implied, because the alternative reading of a successful
            // response is "you are still signed in".
            message: 'Every session on this account has been ended, including this one. Sign in again to continue.'
        });
    } catch (error) {
        return sendDatabaseFailure(res, 'Session Revoke Error', error);
    }
});

// ---------------------------------------------------------------------------
// Balance
// ---------------------------------------------------------------------------

router.get('/balance', async (req, res) => {
    try {
        const result = await pool.query(
            'SELECT balance, demo_balance FROM users WHERE id = $1',
            [req.user.id]
        );
        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'User not found.' });
        }
        // Returned as-is: the columns are NUMERIC and `node-postgres` hands them
        // back as strings precisely to avoid float precision loss. Coercing to
        // Number here would quietly round a balance that a wallet expects to be
        // exact, so the string form is preserved. A client that needs a number
        // should parse at the edge of its own arithmetic, not here.
        //
        // The per-coin holdings ride along on this read rather than on a second one. The header
        // cluster needs both figures together, and two requests would let them disagree -- a
        // balance from before a deposit and a coin list from after it.
        const holdings = await pool.query(
            'SELECT asset_code, amount, fiat_amount FROM user_coin_balances WHERE user_id = $1',
            [req.user.id]
        );
        const held = new Map();
        for (const row of holdings.rows) {
            const code = String(row.asset_code || '').toUpperCase();
            if (code) held.set(code, row);
        }

        const { DEPOSIT_ASSETS } = require('../services/depositAssets');
        return res.json({
            balance: result.rows[0].balance,
            demoBalance: result.rows[0].demo_balance,
            // Every coin the deployment offers, not only the ones held. A list built from holdings
            // alone cannot tell "no position" from "this failed to load" -- both render as an
            // absent row -- and the cluster is most useful exactly when it is empty.
            coins: DEPOSIT_ASSETS.map((asset) => {
                const row = held.get(String(asset.code).toUpperCase());
                return {
                    code: asset.code,
                    label: asset.label,
                    symbol: asset.symbol,
                    // `0.00000000` and not a dash. A dash is what a failed request looks like, and
                    // a list of thirteen of them is a list that cannot be ruled out as broken --
                    // which is the whole problem the dash created on the account page. It is still
                    // distinguishable from a real holding, because it is not the same string.
                    amount: row ? String(row.amount) : '0.00000000',
                    // The only null left, and null is right for exactly one reason: there is no
                    // rate to price this coin at, because it has never moved for this account.
                    fiatAmount: row ? Number(row.fiat_amount) : null
                };
            })
        });
    } catch (error) {
        return sendDatabaseFailure(res, 'Balance Error', error);
    }
});

router.get('/account-status', async (req, res) => {
    try {
        const result = await pool.query(
            `SELECT account_status, balance FROM users WHERE id = $1`,
            [req.user.id]
        );
        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'User not found.' });
        }
        return res.json({
            accountStatus: result.rows[0].account_status || 'active',
            balance: result.rows[0].balance
        });
    } catch (error) {
        return sendDatabaseFailure(res, 'Account Status Error', error);
    }
});

// ---------------------------------------------------------------------------
// Notifications
// ---------------------------------------------------------------------------

/**
 * The reader's notifications, and the mutations the bell performs on them.
 *
 * These exist because the bell used to be built in the browser out of `sessionStorage`, which made
 * every notification a property of one tab. A deposit that credited while the tab was closed was
 * never announced, the same account on a phone showed an empty bell next to a balance that said
 * otherwise, and marking something read on one device left it unread on the next.
 *
 * The routes are thin on purpose. Every query in them is scoped to `req.user.id`, and the
 * authorisation argument lives in one place -- the service -- rather than being restated per route
 * where one of them can be forgotten.
 *
 * Read state is a `PUT` rather than a `POST` to a verb like `/read`: marking a notification read is
 * idempotent, it has no side effect beyond the row it names, and it should be safe for a client
 * that retries it. `COALESCE(read_at, NOW())` in the service is what actually makes it idempotent.
 */
/**
 * Record a notification the client announced in the browser.
 *
 * The server writes the events it observes itself -- a deposit credit, a payout sent, a refund.
 * This route covers the ones only the client can see: a session expiring, a balance the live poll
 * cannot attribute to a deposit or a withdrawal. Without it the server's list and the reader's
 * bell would be two different lists, and the bell would be the shorter one after a reload.
 *
 * The service deduplicates on (user_id, category, record_id), so a client that announces the same
 * event twice -- the webhook writes it, the client sees it in the next poll and writes it again --
 * produces one notification. That is why this is a `POST` and not a `PUT`: there is no
 * client-chosen id, and the identity of the event is derived, so there is nothing to be idempotent
 * against.
 */
router.post('/notifications', async (req, res) => {
    const { category, tone, title, message, href, recordId } = req.body || {};
    if (!category || typeof category !== 'string') {
        return res.status(400).json({ error: 'A notification needs a category.' });
    }
    if (!title || typeof title !== 'string' || title.length > 200) {
        return res.status(400).json({ error: 'A notification needs a title.' });
    }

    try {
        const result = await notificationService.record({
            userId: req.user.id,
            category: category.slice(0, 40),
            // Constrained to the tones the renderer knows. An unknown tone would render as an
            // unstyled row, and this is a client-supplied value.
            tone: ['info', 'success', 'warning', 'error'].includes(tone) ? tone : 'info',
            title: title.slice(0, 200),
            message: typeof message === 'string' ? message.slice(0, 500) : null,
            href: typeof href === 'string' && href.startsWith('/') ? href.slice(0, 300) : null,
            // Only same-site paths are stored. A notification is rendered as a link, and this is
            // the one place a stored value can be a URL the reader did not intend to follow.
            recordId: recordId === null || recordId === undefined ? null : String(recordId).slice(0, 120)
        });
        return res.status(result.created ? 201 : 200).json(result.notification);
    } catch (error) {
        console.error('[POST /api/user/notifications]', error);
        return res.status(500).json({ error: 'Could not save the notification.' });
    }
});

router.get('/notifications', async (req, res) => {
    try {
        const result = await notificationService.list(req.user.id, {
            limit: req.query.limit,
            offset: req.query.offset,
            unreadOnly: String(req.query.unread || '') === 'true'
        });
        // The same convention as the history lists: a bare array in the body, the total in a
        // header. The client pages with limit/offset and needs the unread count for the badge, and
        // a wrapped object would be a second shape for the same idea.
        res.set('X-Total-Count', String(result.total));
        res.set('X-Unread-Count', String(result.unread));
        res.set('Cache-Control', 'no-store');
        return res.json(result.notifications);
    } catch (error) {
        console.error('[GET /api/user/notifications]', error);
        return res.status(500).json({ error: 'Could not load notifications.' });
    }
});

router.put('/notifications/:id/read', async (req, res) => {
    try {
        const notification = await notificationService.markRead(req.user.id, req.params.id);
        // 404 rather than 403 for somebody else's notification: the caller cannot tell the
        // difference, and telling them would confirm that the id exists.
        if (!notification) return res.status(404).json({ error: 'Notification not found.' });
        return res.json(notification);
    } catch (error) {
        console.error('[PUT /api/user/notifications/:id/read]', error);
        return res.status(500).json({ error: 'Could not update the notification.' });
    }
});

router.put('/notifications/read-all', async (req, res) => {
    try {
        const updated = await notificationService.markAllRead(req.user.id);
        return res.json({ updated });
    } catch (error) {
        console.error('[PUT /api/user/notifications/read-all]', error);
        return res.status(500).json({ error: 'Could not update notifications.' });
    }
});

router.delete('/notifications/:id', async (req, res) => {
    try {
        const removed = await notificationService.remove(req.user.id, req.params.id);
        if (!removed) return res.status(404).json({ error: 'Notification not found.' });
        return res.status(204).end();
    } catch (error) {
        console.error('[DELETE /api/user/notifications/:id]', error);
        return res.status(500).json({ error: 'Could not dismiss the notification.' });
    }
});

router.delete('/notifications', async (req, res) => {
    try {
        const removed = await notificationService.clearAll(req.user.id);
        return res.json({ removed });
    } catch (error) {
        console.error('[DELETE /api/user/notifications]', error);
        return res.status(500).json({ error: 'Could not clear notifications.' });
    }
});

// ---------------------------------------------------------------------------
// Live updates
// ---------------------------------------------------------------------------

/**
 * Whether anything the page shows has moved since the version the client last saw.
 *
 * The client polls this instead of re-reading the balance and both history lists, and the
 * answer is normally "nothing changed" in about sixty bytes. That matters because the
 * alternative is a poll that re-downloads every row the user can see several times a
 * minute forever, which on a serverless function is a request count problem before it is
 * a bandwidth one.
 *
 * The version is a string rather than a sequence number because it is derived from data
 * this database already maintains. A monotonic counter would need a column, a write on
 * every path that changes the balance, and a migration on any deployment that has not run
 * it -- and a counter that misses a write is worse than no counter, because it reports
 * "unchanged" when something moved. Timestamps cannot miss a write, and `updated_at` is
 * already bumped by every write that can change what the page shows: a deposit being
 * credited, a withdrawal being paid or refunded by an operator.
 *
 * Balance and `demo_balance` are part of the version rather than of the comparison,
 * because a demo conversion credits `demo_balance` without touching a deposit or a
 * withdrawal, and a header that said "unchanged" there would be lying.
 *
 * When something has changed the full histories come back, so the client does not need a
 * second request to catch up.
 */
router.get('/updates', async (req, res) => {
    const knownVersion = String(req.query.version || '').slice(0, 120);
    try {
        const result = await pool.query(
            `SELECT u.balance, u.demo_balance, u.token_version, u.referral_earnings, u.account_status, u.account_status_reason,
                    (SELECT COALESCE(MAX(updated_at)::TEXT, '') FROM deposits WHERE user_id = u.id) AS deposits_at,
                    (SELECT COALESCE(MAX(updated_at)::TEXT, '') FROM withdrawals WHERE user_id = u.id) AS withdrawals_at,
                    (SELECT COALESCE(MAX(created_at)::TEXT, '') FROM balance_transactions WHERE user_id = u.id) AS ledger_at,
                    (SELECT COALESCE(MAX(id)::TEXT, '0') FROM balance_transactions WHERE user_id = u.id) AS ledger_id,
                    -- What makes a server-written notification real time. Most notifications
                    -- accompany a change the version already moves -- a deposit credited by the
                    -- webhook also moves the balance -- but some do not. A payout settled by the
                    -- reconciliation cron, or a notification raised for a withdrawal on a device
                    -- that is not this one, touches nothing the rest of the version is built from.
                    -- Without this the poll answers 304 and the bell stays empty until a reload,
                    -- which is exactly the case the durable table exists to fix.
                    (SELECT COALESCE(MAX(id)::TEXT, '0') FROM notifications WHERE user_id = u.id) AS notifications_id,
                    -- The Affiliates panel is a live view of who signed up with this account's
                    -- code, and it moves whenever that set does. A referral credit changes the
                    -- earnings figure and a new signup changes the list; neither is the balance,
                    -- so without these the panel would show yesterday's count until a reload.
                    (SELECT COALESCE(MAX(id)::TEXT, '0') FROM users WHERE referred_by = u.id) AS referrals_id,
                    (SELECT COALESCE(MAX(email_verified_at)::TEXT, '') FROM users WHERE referred_by = u.id) AS referrals_at,
                    -- Owner-controlled settings that change what an open wallet shows without
                    -- touching the balance: the withdrawal minimum/maximum, the site feature
                    -- flags, and promo code status. Each carries its own updated_at so a
                    -- change moves the version and the open page repaints instead of waiting
                    -- for a reload.
                    (SELECT COALESCE(updated_at::TEXT, '') FROM gambling_limits WHERE id = 1) AS limits_at,
                    (SELECT COALESCE(MAX(updated_at)::TEXT, '') FROM site_features) AS features_at,
                    (SELECT COALESCE(MAX(updated_at)::TEXT, '') FROM promo_codes) AS promos_at
             FROM users u
             WHERE u.id = $1`,
            [req.user.id]
        );
        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'User not found.' });
        }

        const row = result.rows[0];
        // The ledger is part of the version for the same reason `balance` is: a reward credits
        // the balance, but so does an operator correction, a bonus, or a migration, and the
        // client cannot tell those apart from the balance alone. Including the ledger's latest
        // row means a balance change that has no ledger row behind it still produces a new
        // version, so the client sees it and can report it as unexplained rather than staying
        // silent. `id` is included as well as `created_at` because two rows can share a
        // timestamp and a manual correction is exactly the kind of write that does.
        const version = [
            row.deposits_at,
            row.withdrawals_at,
            row.balance,
            row.demo_balance,
            row.token_version,
            row.ledger_at,
            row.ledger_id,
            row.notifications_id,
            // The referral panel is a live view of a set that moves without touching the balance:
            // a referral credited, or a new signup confirmed.
            row.referral_earnings,
            row.referrals_id,
            row.referrals_at,
            // Owner settings that repaint an open wallet live. See the version query above.
            row.limits_at,
            row.features_at,
            row.promos_at,
            // Account status (active/frozen/under_investigation/banned) so an open
            // cashier re-gates the moment an owner freezes or bans the account.
            row.account_status,
            row.account_status_reason
        ].join('|');

        // `no-store` is not optional here. A cached poll result would report "unchanged"
        // after the deposit that just credited, which is the exact failure this endpoint
        // exists to prevent.
        res.set('Cache-Control', 'no-store');

        if (knownVersion && knownVersion === version) {
            // 304 is the honest status: the client's copy is current. It is smaller than
            // an empty 200 body and intermediaries treat it as "revalidate", which is what
            // it is.
            return res.status(304).end();
        }

        const [deposits, withdrawals, ledger] = await Promise.all([
            pool.query(
                // `pay_amount` and `actually_paid` are the two sides of a short payment, and the
                // client needs both to be able to say "0.0076 of 0.0083 SOL received" instead of
                // only "waiting". A deposit the user is still funding is the one where silence
                // is most expensive, because they are looking at the address to see whether the
                // money arrived.
                `SELECT id, amount, asset_code, currency_code, network, deposit_address,
                        checkout_url, status, credited_at, created_at, updated_at,
                        pay_amount, actually_paid, pay_currency, underpaid_at, tx_hash
                 FROM deposits
                 WHERE user_id = $1
                 ORDER BY created_at DESC, id DESC
                 LIMIT $2`,
                [req.user.id, HISTORY_PAGE_SIZE]
            ),
            pool.query(
                // The payout columns are here, not only on `GET /api/user/withdrawals`, and that
                // asymmetry is the bug this fixes. The live poll is what repaints the withdrawal
                // list while a payout is moving, and it was returning a row with no
                // `payout_status` -- so every withdrawal the user watched after the initial page
                // load lost its progress line and fell back to reading "Processing" with nothing
                // under it. The initial load looked right and the live updates did not, which is
                // the worst shape a bug can take: it disappears on refresh.
                `SELECT w.id, w.amount, w.payment_method, w.payment_address, w.asset_code, w.network,
                        w.status, w.failure_reason, w.created_at, w.paid_at, w.updated_at,
                        w.payout_status, w.payout_submitted_at, w.payout_coin_amount, w.payout_fee_coin,
                        w.payout_currency, w.payout_address, w.payout_error, w.provider_reference,
                        r.created_at AS refunded_at
                 FROM withdrawals w
                 LEFT JOIN balance_transactions r
                        ON r.transaction_type = 'refund'
                        AND r.source_id = 'withdrawal:' || w.id::TEXT
                        AND r.user_id = w.user_id
                 WHERE w.user_id = $1
                 ORDER BY w.created_at DESC, w.id DESC
                 LIMIT $2`,
                [req.user.id, HISTORY_PAGE_SIZE]
            ),
            // The reason a balance moved, which `balance` alone cannot express. Without it the
            // client has to infer a cause from the size of a change, and the only cause it can
            // name is "a completed offer" -- which is what a $10 row inserted by hand in the
            // database was reported as. `is_demo` is included so a test reward is not announced
            // as a real one.
            pool.query(
                `SELECT id, amount, transaction_type, source_id, description, is_demo, created_at
                 FROM balance_transactions
                 WHERE user_id = $1
                 ORDER BY created_at DESC, id DESC
                 LIMIT $2`,
                [req.user.id, HISTORY_PAGE_SIZE]
            )
        ]);

        // Carried on the same poll that brings the histories, because a notification written while
        // the page is open has to arrive the same way. Sent whole rather than as a delta: the
        // bell is capped at fifty entries, so a delta would have to be reconciled against a list
        // the client may have trimmed, and the only thing that has to be right is that the
        // server's list and the client's list agree.
        const notifications = await notificationService.list(req.user.id, { limit: 50 });

        return res.json({
            version,
            balance: row.balance,
            demoBalance: row.demo_balance,
            deposits: deposits.rows.map(withDepositDetails),
            withdrawals: withdrawals.rows.map(withWithdrawalDetails),
            notifications: notifications.notifications,
            // `balance_transactions` is also the name of the table, but the client already reads
            // `deposits` and `withdrawals` as the two lists, so `transactions` is the consistent
            // third member of that set rather than a table name leaking into an API shape.
            transactions: ledger.rows,
            // The referral panel's own two figures, on the same poll that moves them. Kept up to
            // date whether or not the panel is on screen, so switching to it after a referral
            // lands shows the current count rather than the one from when the page loaded.
            referralEarnings: Number(row.referral_earnings ?? 0),
            referrals: await pool.query(
                `SELECT id, username, display_name, created_at
                   FROM users
                  WHERE referred_by = $1
                  ORDER BY created_at DESC, id DESC
                  LIMIT $2`,
                [req.user.id, HISTORY_PAGE_SIZE]
            ).then((r) => r.rows.map((r) => ({
                id: r.id,
                username: r.username,
                displayName: r.display_name || null,
                joinedAt: r.created_at instanceof Date ? r.created_at.toISOString() : r.created_at
            }))),
            // The effective withdrawal limits, so an open cashier repaints its
            // minimum/maximum the moment an owner changes them. Read through the
            // same cache the withdrawal form uses, so the two cannot disagree.
            gamblingLimits: await payoutController.getWithdrawalLimitsSnapshot(),
            // The site feature flags, so a toggle an owner flips hides or reveals
            // the matching cashier tab without a reload.
            siteFeatures: await ownerService.getSiteFeatures(),
            // The timestamp of the most recent promo code change, so an open owner
            // console repaints the promo list when a code is created, toggled, or
            // deleted on another device. The list itself is refetched by the client.
            promosAt: row.promos_at || '',
            // The account status, so the open cashier hides the deposit/tip/redeem
            // tabs (or closes entirely when banned) in real time.
            accountStatus: row.account_status || 'active',
            accountStatusReason: row.account_status_reason || ''
        });
    } catch (error) {
        return sendDatabaseFailure(res, 'Updates Error', error);
    }
});

// ---------------------------------------------------------------------------
// Withdrawal history
// ---------------------------------------------------------------------------

/**
 * Why a cancel was refused, in the words the person who pressed the button should read.
 *
 * The refusals are separated because they are not the same problem. `already-sent` is the only
 * one the app cannot resolve by itself: a payout was started, it may already be on-chain, and
 * the balance has *not* been returned, so telling the user their money is coming back would be
 * a lie about their balance. It is also the one they cannot fix, so it names what happens next
 * rather than just refusing.
 *
 * `already-paid` is deliberately worded the same way whether the payout finished a second ago
 * or a month ago: a user who asks to cancel wants to know where their money is, not how long it
 * has been gone.
 */
const CANCEL_REFUSALS = {
    'not-found': { status: 404, error: 'That withdrawal does not exist.' },
    'already-paid': {
        status: 409,
        error: 'This withdrawal has already been paid, so it cannot be cancelled.'
    },
    'already-resolved': {
        status: 409,
        error: 'This withdrawal has already been closed. Your balance has already been updated.'
    },
    'already-sent': {
        status: 409,
        error: 'This withdrawal is already on its way and cannot be cancelled. '
            + 'Your balance has not been refunded, because the transfer may still complete. '
            + 'Support can confirm it for you.'
    }
};

router.post('/withdrawals/:id/cancel', async (req, res) => {
    const id = String(req.params.id);
    if (!RECORD_ID_PATTERN.test(id)) {
        // The id is malformed rather than absent, so it is reported as not-found rather than
        // as a validation error that describes the shape of the id back to the caller.
        return res.status(404).json({ error: 'That withdrawal does not exist.' });
    }

    try {
        const result = await withdrawalResolution.cancelWithdrawalByUser(Number(id), req.user.id);

        if (!result.changed) {
            const refusal = CANCEL_REFUSALS[result.reason] || {
                status: 409,
                error: 'This withdrawal cannot be cancelled right now.'
            };
            return res.status(refusal.status).json({ error: refusal.error });
        }

        // The new balance is returned rather than left for the client to infer, because the
        // client already holds a stale copy and the number it would otherwise show is the one
        // thing the user is looking at when they ask whether the money came back.
        return res.json({
            cancelled: true,
            withdrawalId: Number(id),
            refunded: result.refunded,
            balance: result.balance
        });
    } catch (error) {
        return sendDatabaseFailure(res, 'Withdrawal cancel error', error);
    }
});

router.get('/withdrawals', async (req, res) => {
    try {
        // The destination is included so the user can confirm a request was
        // recorded against the address they intended, which is the mistake that
        // is hardest to reverse once an operator has paid it.
        //
        // `failure_reason` and `refunded_at` are included because a rejected
        // withdrawal has the money returned to the balance, and a refund the
        // user cannot account for is the same support question as a withdrawal
        // that never arrived. Whether a refund actually happened is read from
        // the ledger rather than inferred from the status: a row edited outside
        // the app can say `failed` with no refund behind it, and telling the
        // user it was returned in that case would be a lie about their money.
        // `cancellable` is computed here rather than left to the client. The client would have
        // to reimplement the gate in `cancelWithdrawalByUser`, and the two copies would drift:
        // a UI that offers Cancel for a payout already in flight is one click away from
        // refunding a transfer that is still moving. One SQL expression, used by the one
        // function that enforces it, is the only way they cannot disagree.
        //
        // It is deliberately the same six columns the gate checks, negated. A withdrawal with
        // a claim, a status, a batch, a provider id, or a submitted timestamp has had the
        // payout machinery touch it and is no longer the user's to cancel.
        const result = await pool.query(
            `SELECT w.id, w.amount, w.payment_method, w.payment_address, w.asset_code, w.network,
                    w.status, w.failure_reason, w.created_at, w.paid_at, w.updated_at,
                    w.payout_status, w.payout_submitted_at, w.payout_coin_amount, w.payout_fee_coin,
                    w.payout_currency, w.payout_address, w.payout_error, w.provider_reference,
                    r.created_at AS refunded_at,
                    (w.status = ANY($4)
                     AND w.payout_claimed_at IS NULL
                     AND w.payout_status IS NULL
                     AND w.batch_id IS NULL
                     AND w.payout_provider_id IS NULL
                     AND w.payout_submitted_at IS NULL
                     AND w.provider_reference IS NULL) AS cancellable
             FROM withdrawals w
             LEFT JOIN balance_transactions r
                    ON r.transaction_type = 'refund'
                    AND r.source_id = $2 || w.id::TEXT
                    AND r.user_id = w.user_id
             WHERE w.user_id = $1
             ORDER BY w.created_at DESC, w.id DESC
             LIMIT $3`,
            [
                req.user.id,
                WITHDRAWAL_REFUND_SOURCE_PREFIX,
                HISTORY_PAGE_SIZE,
                [...withdrawalResolution.resolvableStatuses]
            ]
        );
        return res.json(result.rows.map(withWithdrawalDetails));
    } catch (error) {
        return sendDatabaseFailure(res, 'Withdrawal history error', error);
    }
});

// ---------------------------------------------------------------------------
// Deposit history
// ---------------------------------------------------------------------------

/**
 * The columns both deposit read endpoints project.
 *
 * Shared because these two queries answering the same question with different column lists is
 * not a style preference. It already happened: `pay_amount` and `expires_at` were added to the
 * history and not to the single-deposit lookup, so the receipt page -- whose entire purpose is
 * showing a customer the exact figure they were originally told to send -- silently fell back
 * to "send the exact amount" and told them nothing. The list and the detail view have to agree,
 * so they are one list.
 *
 * `credited_at` is here for the same reason it was originally selected: `status = 'confirmed'`
 * and "the money is on the balance" are the same thing only when the credit ran, and the person
 * reading is the one who cannot tell the two apart.
 */
const DEPOSIT_COLUMNS = 'id, amount, pay_amount, actually_paid, coin_credited, pay_currency, underpaid_at, expires_at, ' +
    // `tx_hash` is here so the explorer link below has something to build a *transaction* link
    // from. Without this column the receipt could only ever offer the address the payment was sent
    // to, which is the answer to a different question.
    'tx_hash, asset_code, currency_code, network, deposit_address, checkout_url, status, credited_at, created_at';

router.get('/deposits', async (req, res) => {
    try {
        // `cancellable` is computed here by the same SQL expression the cancel endpoint enforces,
        // rather than being reimplemented for the list. A second copy of the gate is a button
        // offered where cancelling would be refused, or hidden where it would work -- and neither
        // is a bug anybody reports, because both look like the app disagreeing with the provider.
        const result = await pool.query(
            `SELECT ${DEPOSIT_COLUMNS}, (${depositCancellation.CANCELLABLE_PREDICATE}) AS cancellable
             FROM deposits
             WHERE user_id = $1
             ORDER BY created_at DESC, id DESC
             LIMIT $2`,
            [req.user.id, HISTORY_PAGE_SIZE]
        );
        return res.json(await Promise.all(result.rows.map(async (row) => {
            const deposit = withDepositDetails(row);
            // A crypto deposit that is still awaiting payment is re-openable. The exact coin
            // amount and the deadline are read from the row (migration 013) rather than
            // recomputed, because the rate has moved since the deposit was created and the
            // same address serves every amount. The QR is rendered only for these rows:
            // generating one for a settled deposit is work whose result is never shown.
            const instructions = await paymentController.payableInstructionsFor(row);
            return instructions ? { ...deposit, ...instructions } : deposit;
        })));
    } catch (error) {
        return sendDatabaseFailure(res, 'Deposit history error', error);
    }
});

/**
 * One deposit, for its own receipt screen.
 *
 * A crypto deposit has no provider checkout to redirect to -- the customer is
 * shown an address and leaves the site -- so there was no page to send anyone
 * back to afterwards, and the only record of a $5,000 XRP deposit was a row of
 * JSON. This is what a "view your deposit" link points at, and what the
 * standalone receipt page polls.
 *
 * Scoped to the owner, so an id alone reveals nothing. Returns 404 rather than
 * 403 for someone else's deposit, so the response does not confirm that the id
 * exists.
 */
// Ahead of `/deposits/:id`. Express matches in registration order and `:id` accepts the literal
// string "addresses" as readily as a number, so registered after it this route was unreachable and
// every request answered `{"error":"Deposit not found."}` with a 404 -- naming a deposit that did
// not exist rather than the routing mistake that caused it.
router.get('/deposits/addresses', requireVerified, paymentController.listDepositAddresses);
router.get('/deposit-estimate', requireVerified, paymentController.depositEstimate);

router.get('/deposits/:id', async (req, res) => {
    const depositId = String(req.params.id);
    if (!RECORD_ID_PATTERN.test(depositId)) {
        return res.status(404).json({ error: 'Deposit not found.' });
    }
    try {
        const result = await pool.query(
            `SELECT ${DEPOSIT_COLUMNS}
             FROM deposits
             WHERE id = $1 AND user_id = $2`,
            [depositId, req.user.id]
        );
        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Deposit not found.' });
        }
        return res.json(withDepositDetails(result.rows[0]));
    } catch (error) {
        return sendDatabaseFailure(res, 'Deposit lookup error', error);
    }
});

/**
 * Cancels one of the caller's own pending deposits.
 *
 * The list has offered this button since the deposit history was built -- `cancellable` is
 * computed by the same SQL gate this endpoint enforces -- but the endpoint itself was never
 * registered, so the button answered 404 for every deposit and the refusal copy underneath it
 * was written for a route that did not exist. The service was already imported here for the
 * `cancellable` column; this is the half that acts on it.
 *
 * Nothing is debited when a deposit is created, so there is no balance to return. What the call
 * does is close an address the user is not going to use, and the refusals in
 * `depositCancellation.CANCEL_REFUSALS` explain the cases where it is too late to do that.
 */
router.post('/deposits/:id/cancel', async (req, res) => {
    const depositId = String(req.params.id);
    if (!RECORD_ID_PATTERN.test(depositId)) {
        return res.status(404).json({ error: 'Deposit not found.' });
    }
    try {
        const result = await depositCancellation.cancelDepositByUser(Number(depositId), req.user.id);
        if (!result.changed) {
            const refusal = depositCancellation.CANCEL_REFUSALS[result.reason] || {
                status: 409,
                error: 'This deposit cannot be cancelled right now.'
            };
            return res.status(refusal.status).json({ error: refusal.error });
        }
        return res.json({ cancelled: true, depositId: Number(depositId), status: 'cancelled' });
    } catch (error) {
        return sendDatabaseFailure(res, 'Deposit cancel error', error);
    }
});

/**
 * One withdrawal, for its own receipt screen.
 *
 * The counterpart to `GET /deposits/:id`, added with the withdrawal receipt page. The refund
 * lookup is joined rather than queried, because whether the money came back is the single fact
 * that decides how a receipt reads -- "Failed" and "Returned to your balance" are different
 * claims about the user's money, and a receipt that showed the first without the second would
 * be reporting a loss that did not happen.
 *
 * Scoped to the owner, and 404 rather than 403 for someone else's withdrawal, so the response
 * does not confirm that the id exists.
 */
router.get('/withdrawals/:id', async (req, res) => {
    const withdrawalId = String(req.params.id);
    if (!RECORD_ID_PATTERN.test(withdrawalId)) {
        return res.status(404).json({ error: 'Withdrawal not found.' });
    }
    try {
        const result = await pool.query(
            `SELECT w.id, w.amount, w.payment_method, w.payment_address, w.asset_code, w.network,
                    w.destination_tag, w.status, w.failure_reason, w.created_at, w.paid_at, w.updated_at,
                    w.payout_status, w.payout_submitted_at, w.payout_coin_amount, w.payout_fee_coin,
                    w.payout_currency, w.payout_address, w.payout_error, w.provider_reference,
                    r.created_at AS refunded_at
             FROM withdrawals w
             LEFT JOIN balance_transactions r
                    ON r.transaction_type = 'refund'
                    AND r.source_id = $2 || w.id::TEXT
                    AND r.user_id = w.user_id
             WHERE w.id = $1 AND w.user_id = $3`,
            [withdrawalId, WITHDRAWAL_REFUND_SOURCE_PREFIX, req.user.id]
        );
        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Withdrawal not found.' });
        }
        return res.json(withWithdrawalDetails(result.rows[0]));
    } catch (error) {
        return sendDatabaseFailure(res, 'Withdrawal lookup error', error);
    }
});

// ---------------------------------------------------------------------------
// Combined transaction history
// ---------------------------------------------------------------------------

/**
 * A flat list of every balance movement, in descending order.
 *
 * This is the single query the history page needs: deposits, withdrawals, and
 * reward credits all appear here in chronological order. The frontend does not
 * need to join separate deposit and withdrawal lists to tell the user a credit
 * followed a withdrawal refund, or that a reward landed between two deposits.
 *
 * Demo rows used to be excluded outright, on the reasoning that this list is rendered as
 * `+$1.00` against a header showing the real balance, so a demo reward in here reads as money
 * the user received when none of it is. The reasoning was sound and the conclusion was not:
 * excluding them meant a completed demo offer -- the entire point of the demo pages, and the
 * only thing a new user can actually do here -- produced a Rewards tab that stayed on "No
 * rewards yet" forever, with copy telling them to complete an offer they had just completed.
 * A reward that cannot be seen is indistinguishable from a reward that never paid.
 *
 * So they are included and flagged instead. `is_demo` is returned on every row and the client
 * renders a test reward as a test reward: no cash colouring, an explicit marker, and no sign
 * in front of the amount. The number is what the user earned against the test balance, which
 * is a true thing worth showing.
 *
 * Nothing here touches the cash invariant `npm run audit:balance` relies on -- that query reads
 * the table with its own `is_demo IS NOT TRUE` filter and is unaffected by what this endpoint
 * returns.
 *
 * `limit` and `offset` exist because a fixed twenty rows cannot support a paginated list. The
 * response is still a bare array, because two clients consume it -- the page and the CSV export
 * -- and the count they need is carried in `X-Total-Count` instead of by changing the shape.
 * A header rather than an envelope specifically so the CSV export, which iterates the body
 * directly, keeps working unchanged.
 *
 * `type` narrows to one `transaction_type` and is filtered here rather than in the client for
 * the same reason `limit` is honoured here: pagination over a client-side filter counts the
 * wrong rows. Fetching one page of twenty and filtering it to deposits would show a page of
 * three while the header reported the unfiltered total, and "page 2" would silently repeat or
 * skip rows depending on where the deposits happened to fall. The filter and the window have to
 * be applied to the same set for the count to mean anything.
 *
 * It is matched against a fixed list, and an unrecognised value is an error rather than a
 * silent "no filter": the column is a bound parameter, never interpolated, so this is about
 * answering the question the caller meant -- an unknown type is a client bug, and quietly
 * returning everything would hide it behind a list that looks right.
 */
router.get('/history', async (req, res) => {
    const limit = positiveIntFromQuery(req.query.limit, HISTORY_PAGE_SIZE, HISTORY_MAX_LIMIT);
    // No upper bound on the offset: it is not attacker-amplifiable the way an unbounded limit
    // is, and refusing a large one would make a deep page unreachable rather than merely slow.
    const offset = positiveIntFromQuery(req.query.offset, 0, Number.MAX_SAFE_INTEGER) || 0;

    // `all` and an absent filter both mean "unfiltered". Anything else must be a type this
    // endpoint can actually produce, so the list is derived from the same vocabulary the
    // client renders rather than from whatever the column happens to contain.
    // The slug the client sends, resolved through the map above into the ledger types it stands
    // for. `null` means unfiltered, which the SQL expresses as `$4::TEXT[] IS NULL`.
    const requestedType = String(req.query.type ?? '').trim().toLowerCase();
    const slug = requestedType === '' ? 'all' : requestedType;
    if (!HISTORY_FILTER_TYPES.has(slug)) {
        return res.status(400).json({ error: 'Unknown history type.' });
    }
    // Always an array, even for a single type, because a category can cover several ledger
    // types and writing the query twice for one type and many is how the two drift apart.
    const types = HISTORY_FILTERS[slug];

    try {
        // The count and the page come from one round trip via a window function, so the two
        // cannot describe different moments -- which is what makes `X-Total-Count` trustworthy
        // enough for the page number to be derived from it.
        const result = await pool.query(
            `SELECT id, amount, transaction_type, source_id, description, is_demo, created_at,
                    deposit_id,
                    COUNT(*) OVER () AS total_count
              FROM balance_transactions
              WHERE user_id = $1
                AND ($4::TEXT[] IS NULL OR transaction_type = ANY($4))
              ORDER BY created_at DESC, id DESC
              LIMIT $2 OFFSET $3`,
            [req.user.id, limit, offset, types]
        );

        // Reported on every response, including a page past the end where there are no rows. The
        // client needs the true total to keep its page count honest, and deriving it from the
        // rows returned would make the last page look like the only one.
        //
        // The window function cannot supply it on an empty page -- there are no rows to carry it
        // -- so the count is asked for separately. Substituting the offset instead would be
        // wrong in the one case a user reaches deliberately: a stale deep page would report a
        // total equal to its own offset and invent a screenful of pages that do not exist.
        let total = Number(result.rows[0]?.total_count ?? 0);
        if (result.rows.length === 0 && offset > 0) {
            const counted = await pool.query(
                `SELECT COUNT(*)::INT AS total
                   FROM balance_transactions
                   WHERE user_id = $1
                    AND ($2::TEXT[] IS NULL OR transaction_type = ANY($2))`,
                [req.user.id, types]
            );
            total = Number(counted.rows[0]?.total ?? 0);
        }
        res.set('X-Total-Count', String(total));


        // The window column is stripped rather than left on the row. It is a count for the
        // caller, not a field of a transaction, and both consumers of this body -- the page and
        // the CSV export -- iterate the rows as transactions, so an extra field on each is a
        // shape change disguised as a convenience.
        return res.json(result.rows.map(({ total_count, ...row }) => ({ ...row, record: historyRecordFrom(row) })));
    } catch (error) {
        return sendDatabaseFailure(res, 'History Error', error);
    }
});

// ---------------------------------------------------------------------------
// Options and financial mutations
// ---------------------------------------------------------------------------

/* -------------------------------------------------------------------------- */
/*                           Identity verification                            */
/* -------------------------------------------------------------------------- */

/**
 * The account's verification state, which is what the /verify page paints and
 * what the header banner reads.
 *
 * Available to any signed-in account, verified or not: it is the one endpoint a
 * blocked player must be able to reach, so it cannot sit behind the gate it
 * describes.
 */
router.get('/kyc', async (req, res) => {
    try {
        const status = await kycService.readStatus(req.user.id);
        const provider = didit.availability();
        const access = await roles.getRole(req.user.id);
        if (access.isOwner) {
            return res.json({
                ...status,
                status: 'verified',
                isOwner: true,
                ownerExempt: true,
                providerName: provider.configured ? 'Didit' : 'Manual review',
                providerConfigured: provider.configured,
                providerAvailable: provider.configured,
                providerCreditsBlocked: provider.creditsBlocked,
                provider
            });
        }
        return res.json({
            ...status,
            isOwner: false,
            ownerExempt: false,
            providerName: provider.configured ? 'Didit' : 'Manual review',
            providerConfigured: provider.configured,
            providerAvailable: provider.configured,
            providerCreditsBlocked: provider.creditsBlocked,
            provider
        });
    } catch (error) {
        return sendDatabaseFailure(res, 'KYC Status Error', error);
    }
});

/**
 * Binds a browser fingerprint to the account. Called by the verification page
 * before submitting, so a device already used on another account is visible to
 * the decision rather than discovered later.
 */
router.post('/kyc/device', financialMutationLimit, async (req, res) => {
    try {
        const result = await kycService.recordDevice(req.user.id, req.body?.visitorId, req);
        return res.json({ ok: true, recorded: result.recorded });
    } catch (error) {
        return sendDatabaseFailure(res, 'KYC Device Error', error);
    }
});

router.post('/kyc/submit', financialMutationLimit, async (req, res) => {
    try {
        const result = await kycService.submit(req.user.id, req.body || {}, req);
        if (!result.ok) {
            return res.status(result.statusCode || 400).json({ error: result.error, code: result.code, redirect: result.redirect });
        }
        return res.json(result);
    } catch (error) {
        return sendDatabaseFailure(res, 'KYC Submit Error', error);
    }
});

/**
 * Starts a hosted Didit check. The browser is sent to the URL Didit returns; no identity
 * data passes through this server, and the session belongs to the signed-in account because
 * `vendor_data` is the server's own user id, not something the client sends.
 */
router.post('/kyc/didit/start', financialMutationLimit, async (req, res) => {
    try {
        const result = await didit.createSession(req.user.id, req, req.body?.visitorId);
        if (!result.ok) {
            return res.status(result.statusCode || 500).json({ error: result.error, code: result.code, fallback: result.fallback });
        }
        res.set('Cache-Control', 'no-store');
        return res.json(result);
    } catch (error) {
        return sendDatabaseFailure(res, 'KYC Provider Start Error', error);
    }
});

/**
 * Re-fetches the decision after the browser returns from Didit, and is also safe to poll
 * while a decision is in review. Ownership is checked before the provider is called.
 */
router.post('/kyc/didit/refresh', financialMutationLimit, async (req, res) => {
    try {
        const sessionId = String(req.body?.sessionId || '').trim();
        if (!sessionId) {
            return res.status(400).json({ error: 'A verification session is required.', code: 'KYC_SESSION_REQUIRED' });
        }
        const result = await didit.refreshSession(req.user.id, sessionId, req, req.body?.visitorId);
        if (!result.ok) {
            return res.status(result.statusCode || 500).json({ error: result.error, code: result.code });
        }
        res.set('Cache-Control', 'no-store');
        return res.json({ ...result, redirect: result.banned ? '/banned' : null });
    } catch (error) {
        return sendDatabaseFailure(res, 'KYC Provider Refresh Error', error);
    }
});

// These list supported assets, not addresses or destinations. Keeping them ungated lets the
// existing page bootstrap finish without a thrown 403; the cashier itself is blocked before
// any address request, and the money-moving routes remain behind `requireVerified`.
router.get('/payment-options', paymentController.providerOptions);
router.get('/withdrawal-options', payoutController.withdrawalOptions);
router.post('/deposits', requireVerified, financialMutationLimit, checkSiteFeature('deposits'), enforceDepositLimit, paymentController.createDeposit);
router.post('/withdraw', requireVerified, financialMutationLimit, checkSiteFeature('withdrawals'), payoutController.requestWithdrawal);

registerMethod(/^\/api\/user\/history\/?$/, ['GET']);
registerMethod(/^\/api\/user\/balance\/?$/, ['GET']);
registerMethod(/^\/api\/user\/account-status\/?$/, ['GET']);
registerMethod(/^\/api\/user\/coins\/?$/, ['GET']);
registerMethod(/^\/api\/user\/referrals\/?$/, ['GET']);
registerMethod(/^\/api\/user\/referral-data\/?$/, ['GET']);
registerMethod(/^\/api\/user\/referral-code\/update\/?$/, ['POST']);
registerMethod(/^\/api\/user\/tips\/?$/, ['GET', 'POST']);
registerMethod(/^\/api\/user\/tips\/recipient\/?$/, ['GET']);
registerMethod(/^\/api\/user\/redeem\/?$/, ['POST']);
registerMethod(/^\/api\/user\/updates\/?$/, ['GET']);
registerMethod(/^\/api\/user\/profile\/?$/, ['GET', 'PATCH']);
registerMethod(/^\/api\/user\/sessions\/revoke\/?$/, ['POST']);
registerMethod(/^\/api\/user\/payment-options\/?$/, ['GET']);
registerMethod(/^\/api\/user\/kyc\/?$/, ['GET']);
registerMethod(/^\/api\/user\/kyc\/submit\/?$/, ['POST']);
registerMethod(/^\/api\/user\/kyc\/device\/?$/, ['POST']);
registerMethod(/^\/api\/user\/kyc\/didit\/start\/?$/, ['POST']);
registerMethod(/^\/api\/user\/kyc\/didit\/refresh\/?$/, ['POST']);
registerMethod(/^\/api\/user\/owner\/kyc\/?$/, ['GET']);
registerMethod(/^\/api\/user\/owner\/kyc\/\d{1,19}\/review\/?$/, ['POST']);
registerMethod(/^\/api\/user\/withdrawal-options\/?$/, ['GET']);
registerMethod(/^\/api\/user\/deposits\/?$/, ['GET', 'POST']);
// `addresses` ahead of the numeric pattern below it, for the same reason the route itself is
// ordered that way: `\d{1,19}` would not match it and the path would fall through to the 404
// handler, which answers an API route not found for a route that exists.
registerMethod(/^\/api\/user\/deposits\/addresses\/?$/, ['GET']);
registerMethod(/^\/api\/user\/deposit-estimate\/?$/, ['GET']);
registerMethod(/^\/api\/user\/deposits\/\d{1,19}\/?$/, ['GET']);
registerMethod(/^\/api\/user\/deposits\/\d{1,19}\/cancel\/?$/, ['POST']);
registerMethod(/^\/api\/user\/withdrawals\/\d{1,19}\/?$/, ['GET']);
registerMethod(/^\/api\/user\/email-preferences\/?$/, ['GET', 'PATCH']);
registerMethod(/^\/api\/user\/wallet-settings\/?$/, ['GET', 'PATCH']);
registerMethod(/^\/api\/user\/baccarat\/settings\/?$/, ['GET', 'PATCH']);
registerMethod(/^\/api\/user\/players\/\d{1,19}\/?$/, ['GET']);

// ---------------------------------------------------------------------------
// Referrals
// ---------------------------------------------------------------------------

/**
 * The accounts this one referred, newest first.
 *
 * What a referral code has brought in. Scoped to the caller's own `referred_by`, so there is no id
 * in the path to guard and no way to ask about somebody else's referrals. An empty list is the
 * honest answer for an account that has referred nobody, and it is a working feature rather than a
 * missing one.
 */
router.get('/referrals', async (req, res) => {
    try {
        const limit = Number(req.query.limit);
        const referrals = await profile.listReferrals(
            req.user.id,
            Number.isFinite(limit) ? limit : undefined
        );
        return res.json(referrals);
    } catch (error) {
        return sendDatabaseFailure(res, 'Referrals Error', error);
    }
});

/**
 * Add a referral code after signup (within 24-hour window).
 *
 * Allows a new user to enter a referral code they didn't enter at signup,
 * but only within 24 hours of account creation. This is a one-time action
 * and cannot be changed once set.
 */
router.post('/referral-code', checkSiteFeature('referrals'), async (req, res) => {
    try {
        const { identity } = require('../services/identity');
        const code = (req.body.referralCode ?? '').trim();

        if (!code) {
            return res.status(400).json({ error: 'Referral code is required.' });
        }

        const referrerId = await identity.addReferralCode(pool, req.user.id, code);
        if (!referrerId) {
            // Check if already has a referral
            const user = await pool.query(
                `SELECT referred_by, referred_at FROM users WHERE id = $1`,
                [req.user.id]
            );
            if (user.rows[0]?.referred_by) {
                return res.status(400).json({ error: 'A referral code is already set and cannot be changed.' });
            }
            return res.status(400).json({ error: 'Invalid referral code or the 24-hour window has expired.' });
        }

        return res.json({ success: true, message: 'Referral code added successfully.' });
    } catch (error) {
        return sendDatabaseFailure(res, 'Referral Code Error', error);
    }
});

/**
 * Get full referral data for the referral page.
 * Returns the user's referral code, earnings summary, and referred users with stats.
 */
router.get('/referral-data', async (req, res) => {
    try {
        const userId = req.user.id;

        // Get user's referral code and earnings
        const userResult = await pool.query(
            `SELECT referral_code, referral_earnings
             FROM users
             WHERE id = $1`,
            [userId]
        );
        const user = userResult.rows[0];
        const referralCode = user?.referral_code || null;
        const totalEarned = Number(user?.referral_earnings || 0);

        // Get referred users with their wagering stats
        const referralsResult = await pool.query(
            `SELECT u.id, u.username, u.display_name, u.created_at, u.email_verified_at,
                    COALESCE(cb_stats.total_wagered, 0) as total_wagered,
                    COALESCE(cb_stats.total_earned, 0) as total_earned
             FROM users u
             LEFT JOIN LATERAL (
                 SELECT
                     SUM(bet) as total_wagered,
                     SUM(CASE WHEN win THEN payout - bet ELSE 0 END) as total_earned
                 FROM casino_bets
                 WHERE user_id = u.id
             ) cb_stats ON true
             WHERE u.referred_by = $1
             ORDER BY u.created_at DESC
             LIMIT 100`,
            [userId]
        );

        const referrals = referralsResult.rows.map(row => ({
            id: row.id,
            username: row.username,
            displayName: row.display_name || null,
            emailVerified: Boolean(row.email_verified_at),
            joinedAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
            totalWagered: Number(row.total_wagered || 0),
            totalEarned: Number(row.total_earned || 0)
        }));

        const friendsCount = referrals.length;
        const theirBets = referrals.reduce((sum, r) => sum + r.totalWagered, 0);
        const referralEarnings = totalEarned;
        const ratePerDollar = 0.001; // 0.1%

        return res.json({
            referralCode,
            referralLink: referralCode ? `/r/${referralCode}` : null,
            totalEarned: referralEarnings,
            friendsCount,
            theirBets,
            ratePerDollar,
            referrals,
            canCustomizeCode: true // User can edit their code
        });
    } catch (error) {
        return sendDatabaseFailure(res, 'Referral Data Error', error);
    }
});

/**
 * Update the user's referral code.
 * The code must be 6-16 alphanumeric characters and unique.
 */
router.post('/referral-code/update', checkSiteFeature('referrals'), async (req, res) => {
    try {
        const code = (req.body.referralCode ?? '').trim().toUpperCase();
        const userId = req.user.id;

        if (!code) {
            return res.status(400).json({ error: 'Referral code is required.' });
        }

        // Validate format: 6-16 alphanumeric characters
        if (!/^[A-Za-z0-9]{6,16}$/.test(code)) {
            return res.status(400).json({ error: 'Code must be 6-16 alphanumeric characters.' });
        }

        // Check if code is already taken (case-insensitive)
        const existing = await pool.query(
            `SELECT id FROM users WHERE LOWER(referral_code) = LOWER($1) AND id <> $2`,
            [code, userId]
        );
        if (existing.rows.length > 0) {
            return res.status(400).json({ error: 'This code is already taken.' });
        }

        // Update the referral code
        const result = await pool.query(
            `UPDATE users SET referral_code = $1 WHERE id = $2 RETURNING referral_code`,
            [code, userId]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'User not found.' });
        }

        return res.json({
            success: true,
            referralCode: result.rows[0].referral_code,
            referralLink: `/r/${result.rows[0].referral_code}`,
            message: 'Referral code updated successfully.'
        });
    } catch (error) {
        return sendDatabaseFailure(res, 'Referral Code Update Error', error);
    }
});

// ---------------------------------------------------------------------------
// Tipping
// ---------------------------------------------------------------------------

/**
 * Tips in and out, and the one endpoint that sends money to another account.
 *
 * A tip is a withdrawal to an account on this site: no provider, no payout address, no address to
 * mistype. Behind the financial-mutation limiter for the same reason a withdrawal is -- it moves
 * money, and a limiter that covers everything except the one thing that spends money is not a
 * limiter.
 */
router.get('/tips', async (req, res) => {
    try {
        const limit = Number(req.query.limit);
        return res.json(await tips.listTips(req.user.id, Number.isFinite(limit) ? limit : undefined));
    } catch (error) {
        return sendDatabaseFailure(res, 'Tips Error', error);
    }
});

router.post('/tips', requireVerified, financialMutationLimit, checkSiteFeature('tipping'), async (req, res) => {
    try {
        const result = await tips.sendTip({
            senderId: req.user.id,
            recipientName: req.body.username,
            amount: req.body.amount,
            note: req.body.note
        });
        if (!result.ok) return res.status(result.status).json({ error: result.error });
        return res.status(201).json(result.tip);
    } catch (error) {
        return sendDatabaseFailure(res, 'Tip Error', error);
    }
});

router.post('/redeem', requireVerified, financialMutationLimit, async (req, res) => {
    try {
        const result = await promoCodes.redeemPromoCode(req.user.id, req.body?.code);
        if (!result.ok) return res.status(result.status).json({ error: result.error });
        return res.status(200).json(result);
    } catch (error) {
        return sendDatabaseFailure(res, 'Redeem Error', error);
    }
});

/**
 * Whether a username can be tipped.
 *
 * Says one thing -- does this account exist -- and nothing else. No balance, no email, no activity:
 * it is an existence check for a form field, and anything more would be an account-enumeration hole
 * on an endpoint whose entire job is to answer "yes or no".
 */
router.get('/tips/recipient', async (req, res) => {
    try {
        const found = await tips.findRecipient(req.query.username);
        if (!found) return res.status(404).json({ error: 'No account with that username.' });
        return res.json(found);
    } catch (error) {
        return sendDatabaseFailure(res, 'Tip Recipient Error', error);
    }
});

/**
 * The holdings behind the header's balance cluster: every coin this deployment can receive, with
 * what the account holds of each and the USD the provider actually credited for it.
 *
 * Every coin is listed, not only the ones held. A list built from holdings alone cannot
 * distinguish "no position" from "this failed to load" -- both render as an absent row -- and the
 * cluster is most useful exactly when it is empty. The figure is `0.00000000` rather than a dash
 * for the same reason: a dash is what a failure looks like.
 *
 * `fiatAmount` is what the provider credited, not a market rate. This application has no exchange
 * rate source and inventing one would print a number that changes between loads; null says the
 * honest thing, which is that there is nothing to price it at.
 */
router.get('/coins', async (req, res) => {
    try {
        // Aggregated from the deposits themselves rather than from a holdings table, because
        // there isn't one -- a coin balance is the sum of what arrived in it, and keeping a
        // second copy of that sum is a second thing to be wrong.
        //
        // Only credited deposits count. A `pending` row is an address someone may or may not have
        // paid, so it is not a holding, and a `failed` one is emphatically not.
        const holdings = await pool.query(
            `SELECT UPPER(asset_code) AS code,
                    COALESCE(SUM(COALESCE(actually_paid, pay_amount)), 0) AS amount,
                    COALESCE(SUM(amount), 0) AS fiat
               FROM deposits
              WHERE user_id = $1 AND status = 'confirmed'
              GROUP BY UPPER(asset_code)`,
            [req.user.id]
        );
        const held = new Map();
        for (const row of holdings.rows) {
            if (row.code) held.set(row.code, row);
        }

        const { DEPOSIT_ASSETS } = require('../services/depositAssets');
        return res.json(DEPOSIT_ASSETS.map((asset) => {
            const row = held.get(String(asset.code).toUpperCase());
            return {
                code: asset.code,
                label: asset.label,
                symbol: asset.symbol,
                amount: row ? String(row.amount) : '0.00000000',
                // The USD the provider actually credited, summed. Null rather than zero for a
                // coin never held: "worth nothing" and "no holding" are different facts, and the
                // client renders the first with a figure and the second by hiding the cell.
                fiatAmount: row ? Number(row.fiat) : null
            };
        }));
    } catch (error) {
        return sendDatabaseFailure(res, 'Coins Error', error);
    }
});

router.post('/withdrawals/code', requireVerified, financialMutationLimit, checkSiteFeature('withdrawals'), payoutController.sendWithdrawalCode);
router.post('/withdrawals', requireVerified, financialMutationLimit, checkSiteFeature('withdrawals'), payoutController.requestWithdrawal);
registerMethod(/^\/api\/user\/withdrawals\/?$/, ['GET', 'POST']);
registerMethod(/^\/api\/user\/withdrawals\/code\/?$/, ['POST']);
registerMethod(/^\/api\/user\/withdrawals\/\d{1,19}\/cancel\/?$/, ['POST']);
registerMethod(/^\/api\/user\/withdraw\/?$/, ['POST']);

// ---------------------------------------------------------------------------
// Owner controls (restricted strictly to OWNER_EMAIL via requireOwner)
// ---------------------------------------------------------------------------

router.get('/owner/overview', ownerService.requireOwner, async (req, res) => {
    try {
        const overview = await ownerService.getOwnerOverview();
        return res.json(overview);
    } catch (error) {
        return sendDatabaseFailure(res, 'Owner Overview Error', error);
    }
});

/**
 * Recent credit grants / removals (balance adjustments) across all users, so the
 * owner tab can show who changed whose balance, when, and why.
 */
router.get('/owner/adjustments', ownerService.requireOwner, async (req, res) => {
    try {
        const adjustments = await ownerService.getRecentAdjustments();
        return res.json({ adjustments });
    } catch (error) {
        return sendDatabaseFailure(res, 'Owner Adjustments Error', error);
    }
});

router.post('/owner/promos', ownerService.requireOwner, async (req, res) => {
    try {
        const result = await ownerService.createPromoCode(req.body || {});
        if (!result.ok) return res.status(result.status).json({ error: result.error });
        return res.status(result.status).json(result.promo);
    } catch (error) {
        return sendDatabaseFailure(res, 'Owner Create Promo Error', error);
    }
});

router.post('/owner/gambling-limits', ownerService.requireOwner, async (req, res) => {
    try {
        const result = await ownerService.saveGamblingLimits(req.body || {});
        if (!result.ok) return res.status(result.status).json({ error: result.error });
        return res.json(result.limits);
    } catch (error) {
        return sendDatabaseFailure(res, 'Owner Gambling Limits Error', error);
    }
});

router.get('/site-features', async (req, res) => {
    try {
        const features = await ownerService.getSiteFeatures();
        return res.json(features);
    } catch (error) {
        return sendDatabaseFailure(res, 'Site Features Error', error);
    }
});

router.get('/owner/site-features', ownerService.requireOwner, async (req, res) => {
    try {
        const features = await ownerService.getSiteFeatures();
        return res.json(features);
    } catch (error) {
        return sendDatabaseFailure(res, 'Owner Site Features Error', error);
    }
});

router.patch('/owner/site-features/:name', ownerService.requireOwner, async (req, res) => {
    try {
        const name = req.params.name;
        const enabled = req.body?.enabled === true;
        const result = await ownerService.updateSiteFeature(name, enabled);
        if (!result.ok) return res.status(result.status).json({ error: result.error });
        return res.json(result.feature);
    } catch (error) {
        return sendDatabaseFailure(res, 'Owner Update Site Feature Error', error);
    }
});

router.patch('/owner/promos/:id', ownerService.requireOwner, async (req, res) => {
    try {
        const result = await ownerService.updatePromoCode(req.params.id, req.body || {});
        if (!result.ok) return res.status(result.status).json({ error: result.error });
        return res.json(result.promo);
    } catch (error) {
        return sendDatabaseFailure(res, 'Owner Update Promo Error', error);
    }
});

router.delete('/owner/promos/:id', ownerService.requireOwner, async (req, res) => {
    try {
        const result = await ownerService.deletePromoCode(req.params.id);
        if (!result.ok) return res.status(result.status).json({ error: result.error });
        return res.json({ ok: true });
    } catch (error) {
        return sendDatabaseFailure(res, 'Owner Delete Promo Error', error);
    }
});

router.get('/owner/users', ownerService.requireOwner, async (req, res) => {
    try {
        const users = await ownerService.searchUsers(req.query.q);
        return res.json({ users });
    } catch (error) {
        return sendDatabaseFailure(res, 'Owner Users Search Error', error);
    }
});

/**
 * The payment-provider customer registry: every account that has deposited, with the identity
 * snapshot taken at its first deposit and the provider's customer id when one exists.
 *
 * `sync` says why the provider side may be empty, because "no provider ids" otherwise looks
 * like a bug rather than a deployment that has not switched customer creation on.
 */
// Both staff roles share the identity-review queue. `requireStaff` resolves a moderator only
// after their own KYC is verified (see services/roles.js), so this is not a path for an
// unverified moderator to approve themselves or anyone else.
router.get('/staff/kyc', roles.requireStaff, async (req, res) => {
    try {
        const limit = Number(req.query.limit);
        res.set('Cache-Control', 'no-store');
        return res.json({
            pending: await kycService.listPending(Number.isFinite(limit) ? limit : 50),
            staff: req.staff
        });
    } catch (error) {
        return sendDatabaseFailure(res, 'Staff KYC Error', error);
    }
});

router.post('/staff/kyc/:userId/review', roles.requireStaff, async (req, res) => {
    try {
        const decision = String(req.body?.decision || '').toLowerCase();
        const result = await kycService.review(
            Number(req.params.userId),
            decision,
            req.body?.reason,
            req.user.id
        );
        if (!result.ok) return res.status(result.statusCode || 400).json({ error: result.error });
        return res.json(result);
    } catch (error) {
        return sendDatabaseFailure(res, 'Staff KYC Review Error', error);
    }
});

router.get('/owner/kyc', ownerService.requireOwner, async (req, res) => {
    try {
        const limit = Number(req.query.limit);
        return res.json({ pending: await kycService.listPending(Number.isFinite(limit) ? limit : 50) });
    } catch (error) {
        return sendDatabaseFailure(res, 'Owner KYC Error', error);
    }
});

router.post('/owner/kyc/:userId/review', ownerService.requireOwner, async (req, res) => {
    try {
        const decision = String(req.body?.decision || '').toLowerCase();
        const result = await kycService.review(
            Number(req.params.userId),
            decision,
            req.body?.reason,
            req.user.id
        );
        if (!result.ok) return res.status(result.statusCode || 400).json({ error: result.error });
        return res.json(result);
    } catch (error) {
        return sendDatabaseFailure(res, 'Owner KYC Review Error', error);
    }
});

router.get('/owner/nowpayments-customers', ownerService.requireOwner, async (req, res) => {
    try {
        const customers = await nowPaymentsCustomers.listCustomers({
            limit: req.query.limit,
            status: req.query.status
        });
        return res.json({ customers, sync: nowPaymentsCustomers.customerSyncStatus() });
    } catch (error) {
        return sendDatabaseFailure(res, 'Owner NOWPayments Customers Error', error);
    }
});

router.post('/owner/users/:id/credit', ownerService.requireOwner, async (req, res) => {
    try {
        const result = await ownerService.adjustUserBalance({
            ownerId: req.user.id,
            targetUserId: req.params.id,
            amount: req.body?.amount,
            reason: req.body?.reason
        });
        if (!result.ok) return res.status(result.status).json({ error: result.error });
        return res.json(result);
    } catch (error) {
        return sendDatabaseFailure(res, 'Owner Adjust Balance Error', error);
    }
});

router.patch('/owner/users/:id/role', ownerService.requireOwner, async (req, res) => {
    try {
        const result = await roles.setStoredRole(Number(req.params.id), req.body?.role);
        if (!result.ok) return res.status(result.status || 400).json({ error: result.error });
        return res.json(result);
    } catch (error) {
        return sendDatabaseFailure(res, 'Owner Update Role Error', error);
    }
});

router.patch('/owner/users/:id/status', ownerService.requireOwner, async (req, res) => {
    try {
        const result = await accountStatusService.setUserAccountStatus(req.params.id, req.body?.status, req.body?.reason ?? null);
        if (!result.ok) return res.status(400).json({ error: result.error });
        accountStatusService.invalidateStatusCache(req.params.id);
        return res.json({ ok: true, status: req.body?.status });
    } catch (error) {
        return sendDatabaseFailure(res, 'Owner Update Account Status Error', error);
    }
});

// Revoke every session on another account by bumping its token_version. The same
// mechanism the user's own "sign out everywhere" uses, exposed to the owner as a
// moderation control (e.g. a compromised or shared account).
router.post('/owner/users/:id/revoke-sessions', ownerService.requireOwner, async (req, res) => {
    try {
        const result = await pool.query(
            'UPDATE users SET token_version = token_version + 1 WHERE id = $1 RETURNING id',
            [req.params.id]
        );
        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'User not found.' });
        }
        return res.json({ ok: true, signedOutEverywhere: true });
    } catch (error) {
        return sendDatabaseFailure(res, 'Owner Revoke Sessions Error', error);
    }
});

registerMethod(/^\/api\/user\/owner\/overview\/?$/, ['GET']);
registerMethod(/^\/api\/user\/owner\/promos\/?$/, ['POST']);
registerMethod(/^\/api\/user\/owner\/promos\/\d{1,19}\/?$/, ['PATCH', 'DELETE']);
registerMethod(/^\/api\/user\/owner\/gambling-limits\/?$/, ['POST']);
registerMethod(/^\/api\/user\/owner\/site-features\/?$/, ['GET']);
registerMethod(/^\/api\/user\/owner\/site-features\/[a-zA-Z0-9_-]+\/?$/, ['PATCH']);
registerMethod(/^\/api\/user\/owner\/users\/?$/, ['GET']);
registerMethod(/^\/api\/user\/owner\/users\/\d{1,19}\/credit\/?$/, ['POST']);
registerMethod(/^\/api\/user\/owner\/users\/\d{1,19}\/status\/?$/, ['PATCH']);
registerMethod(/^\/api\/user\/owner\/users\/\d{1,19}\/role\/?$/, ['PATCH']);
registerMethod(/^\/api\/user\/owner\/users\/\d{1,19}\/revoke-sessions\/?$/, ['POST']);
registerMethod(/^\/api\/user\/staff\/kyc\/?$/, ['GET']);
registerMethod(/^\/api\/user\/staff\/kyc\/\d{1,19}\/review\/?$/, ['POST']);

// ---------------------------------------------------------------------------
// Casino games (provably fair, single-shot)
// ---------------------------------------------------------------------------

router.get('/casino/games', (req, res) => {
    return res.json({ games: casinoService.GAMES });
});

router.post('/casino/play', requireVerified, async (req, res) => {
    try {
        const gate = await responsibleGaming.assertWagerAllowed(req.user.id, req.body?.bet);
        if (!gate.ok) return res.status(gate.status).json({ error: gate.error, code: gate.code });
        const result = await casinoService.playGame(req.user.id, {
            game: req.body?.game,
            bet: req.body?.bet,
            params: req.body?.params || {},
            clientSeed: req.body?.clientSeed,
            commitId: req.body?.commitId,
            currency: req.body?.currency
        });
        if (result.error) return res.status(400).json({ error: result.error, code: result.code });
        return res.json(result);
    } catch (error) {
        return sendDatabaseFailure(res, 'Casino Play Error', error);
    }
});

// Cross the Road is the one game played over several requests: the stake is held when the
// round opens, each lane is revealed on its own step, and the round settles on cash-out or
// on the lane that hits. These endpoints are the round; the generic /casino/play is not.
router.post('/casino/cross-road/start', requireVerified, async (req, res) => {
    try {
        const gate = await responsibleGaming.assertWagerAllowed(req.user.id, req.body?.bet);
        if (!gate.ok) return res.status(gate.status).json({ error: gate.error, code: gate.code });
        const result = await casinoService.startCrossRoad(req.user.id, {
            bet: req.body?.bet,
            mode: req.body?.mode,
            currency: req.body?.currency,
            clientSeed: req.body?.clientSeed
        });
        if (result.error) return res.status(400).json({ error: result.error, code: result.code });
        return res.json(result);
    } catch (error) {
        return sendDatabaseFailure(res, 'Cross the Road Start Error', error);
    }
});

router.post('/casino/cross-road/step', async (req, res) => {
    try {
        const result = await casinoService.crossRoadStep(req.user.id, req.body?.roundId);
        if (result.error) return res.status(400).json({ error: result.error, code: result.code });
        return res.json(result);
    } catch (error) {
        return sendDatabaseFailure(res, 'Cross the Road Step Error', error);
    }
});

router.post('/casino/cross-road/cashout', async (req, res) => {
    try {
        const result = await casinoService.cashOutCrossRoad(req.user.id, req.body?.roundId);
        if (result.error) return res.status(400).json({ error: result.error, code: result.code });
        return res.json(result);
    } catch (error) {
        return sendDatabaseFailure(res, 'Cross the Road Cashout Error', error);
    }
});

router.get('/casino/cross-road/active', async (req, res) => {
    try {
        const result = await casinoService.activeCrossRoad(req.user.id);
        return res.json(result);
    } catch (error) {
        return sendDatabaseFailure(res, 'Cross the Road Active Error', error);
    }
});

// Creates the next round's commitment. The response carries the hash the player sees
// before wagering; the seed itself stays on the server until the bet settles.
router.post('/casino/commit', async (req, res) => {
    try {
        const commit = await casinoService.createCommit(req.user.id, req.body?.clientSeed, req.body?.game);
        return res.json(commit);
    } catch (error) {
        return sendDatabaseFailure(res, 'Casino Commit Error', error);
    }
});

router.get('/casino/history', async (req, res) => {
    try {
        const limit = Math.min(100, Math.max(1, parseInt(req.query?.limit) || 20));
        const offset = Math.max(0, parseInt(req.query?.offset) || 0);
        const result = await casinoService.history(req.user.id, limit, offset);
        return res.json(result);
    } catch (error) {
        return sendDatabaseFailure(res, 'Casino History Error', error);
    }
});

router.get('/casino/live-bets', async (req, res) => {
    try {
        const tab = String(req.query?.tab || 'all-bets').toLowerCase();
        const limit = Math.min(50, Math.max(1, parseInt(req.query?.limit) || 20));

        // Base query: recent casino bets with user info
        let whereClause = '';
        const params = [limit];
        let paramIndex = 2;

        switch (tab) {
            case 'high-wins':
                whereClause = 'AND cb.multiplier >= 50';
                break;
            case 'lucky-wins':
                whereClause = 'AND cb.multiplier >= 100';
                break;
            case 'my-bets':
                whereClause = 'AND cb.user_id = $' + paramIndex;
                params.push(req.user.id);
                paramIndex++;
                break;
            default: // all-bets
                // No additional filter
                break;
        }

        const query = `
            SELECT cb.game, cb.bet, cb.multiplier, cb.payout, cb.win, cb.created_at,
                   cb.bet_number,
                   u.username, u.display_name,
                   COALESCE((to_jsonb(u)->>'privacy_show_bets')::boolean, TRUE) AS show_bets
            FROM casino_bets cb
            JOIN users u ON u.id = cb.user_id
            WHERE 1=1 ${whereClause}
            ORDER BY cb.created_at DESC
            LIMIT $1
        `;

        const result = await pool.query(query, params);
        const bets = result.rows.map(row => ({
            game: row.game,
            player: row.show_bets === false && tab !== 'my-bets'
                ? 'Hidden'
                : (row.display_name || row.username),
            bet: Number(row.bet),
            multiplier: Number(row.multiplier),
            payout: Number(row.payout),
            win: row.win,
            betNumber: row.bet_number,
            createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at
        }));

        return res.json({ bets, tab });
    } catch (error) {
        return sendDatabaseFailure(res, 'Live Bets Error', error);
    }
});

router.get('/casino/bet/:betNumber', async (req, res) => {
    try {
        const betNumber = parseInt(req.params.betNumber, 10);
        if (!Number.isInteger(betNumber) || betNumber < 0) {
            return res.status(400).json({ error: 'Invalid bet number.' });
        }
        const bet = await casinoService.betByNumber(req.user.id, betNumber);
        if (!bet) {
            return res.status(404).json({ error: 'Bet not found on this account.' });
        }
        return res.json({ bet });
    } catch (error) {
        return sendDatabaseFailure(res, 'Bet Lookup Error', error);
    }
});

// Blackjack is a multi-step hand rather than one settled bet, so it has its own pair of
// endpoints. `deal` opens a hand and returns the player's cards plus the dealer's up card;
// `action` takes hit, stand or double and either returns the next decision or the settled
// result, which is written to `casino_bets` like every other game.
router.post('/casino/blackjack/deal', requireVerified, async (req, res) => {
    try {
        const gate = await responsibleGaming.assertWagerAllowed(req.user.id, req.body?.bet);
        if (!gate.ok) return res.status(gate.status).json({ error: gate.error, code: gate.code });
        const result = await blackjackService.deal(req.user.id, {
            bet: req.body?.bet,
            clientSeed: req.body?.clientSeed,
            commitId: req.body?.commitId,
            currency: req.body?.currency
        });
        if (result.error) return res.status(400).json({ error: result.error, code: result.code });
        return res.json(result);
    } catch (error) {
        return sendDatabaseFailure(res, 'Blackjack Deal Error', error);
    }
});

router.post('/casino/blackjack/action', async (req, res) => {
    try {
        const result = await blackjackService.action(req.user.id, {
            handId: req.body?.handId,
            action: req.body?.action
        });
        if (result.error) return res.status(400).json({ error: result.error, code: result.code });
        return res.json(result);
    } catch (error) {
        return sendDatabaseFailure(res, 'Blackjack Action Error', error);
    }
});

// A hand survives a refresh. The table asks for it on load instead of dealing a second
// hand behind the one the player already has open.
router.get('/casino/blackjack/hand', async (req, res) => {
    try {
        const hand = await blackjackService.resume(req.user.id);
        return res.json({ hand });
    } catch (error) {
        return sendDatabaseFailure(res, 'Blackjack Hand Error', error);
    }
});

registerMethod(/^\/api\/user\/casino\/games\/?$/, ['GET']);
registerMethod(/^\/api\/user\/casino\/play\/?$/, ['POST']);
registerMethod(/^\/api\/user\/casino\/commit\/?$/, ['POST']);
registerMethod(/^\/api\/user\/casino\/history\/?$/, ['GET']);
registerMethod(/^\/api\/user\/casino\/live-bets\/?$/, ['GET']);
registerMethod(/^\/api\/user\/casino\/bet\/:betNumber\/?$/, ['GET']);
registerMethod(/^\/api\/user\/casino\/blackjack\/deal\/?$/, ['POST']);
registerMethod(/^\/api\/user\/casino\/blackjack\/action\/?$/, ['POST']);
registerMethod(/^\/api\/user\/casino\/blackjack\/hand\/?$/, ['GET']);

// ---------------------------------------------------------------------------
// Auto Roulette — shared, round-based table (15s betting window, then spin)
// ---------------------------------------------------------------------------

router.get('/casino/auto-roulette', async (req, res) => {
    try {
        const state = await autoRouletteService.getState(req.user.id, req.query?.currency);
        return res.json(state);
    } catch (error) {
        return sendDatabaseFailure(res, 'Auto Roulette State Error', error);
    }
});

router.post('/casino/auto-roulette/bet', requireVerified, async (req, res) => {
    try {
        const gate = await responsibleGaming.assertWagerAllowed(req.user.id, req.body?.amount);
        if (!gate.ok) return res.status(gate.status).json({ error: gate.error, code: gate.code });
        const result = await autoRouletteService.placeBet(req.user.id, {
            amount: req.body?.amount,
            pick: req.body?.pick,
            value: req.body?.value,
            currency: req.body?.currency
        });
        if (result.error) {
            return res.status(result.code === 'betting_closed' ? 409 : 400).json({ error: result.error, code: result.code });
        }
        return res.json(result);
    } catch (error) {
        return sendDatabaseFailure(res, 'Auto Roulette Bet Error', error);
    }
});

registerMethod(/^\/api\/user\/casino\/auto-roulette\/?$/, ['GET']);
registerMethod(/^\/api\/user\/casino\/auto-roulette\/bet\/?$/, ['POST']);


// ---------------------------------------------------------------------------
// User Rewards & Rakeback
// ---------------------------------------------------------------------------

router.get('/rewards', async (req, res) => {
    try {
        const levelsService = require('../services/levels');
        const data = await rewardsService.getUserRewards(req.user.id);
        const levelInfo = await levelsService.getUserLevelInfo(req.user.id);
        if (!levelInfo) return res.status(404).json({ error: 'Account not found.' });
        return res.json({
            ...data,
            level: levelInfo,
            tiers: levelsService.getVipTiers(),
            maxLevel: levelsService.MAX_LEVEL,
            maxWagered: levelsService.MAX_WAGERED
        });
    } catch (error) {
        return sendDatabaseFailure(res, 'Rewards Error', error);
    }
});

// Tier metadata on its own. The rewards screen loads this in parallel with the balances,
// so a failure in one cannot leave the Level Benefits panel reading "Loading tiers…"
// forever: the strip has its own request and its own error/retry state.
router.get(['/rewards/tiers', '/rewards/tiers/'], async (req, res) => {
    try {
        const levelsService = require('../services/levels');
        res.set('Cache-Control', 'no-store');
        return res.json({
            tiers: levelsService.getVipTiers(),
            maxLevel: levelsService.MAX_LEVEL,
            maxWagered: levelsService.MAX_WAGERED
        });
    } catch (error) {
        return sendDatabaseFailure(res, 'Reward Tiers Error', error);
    }
});

router.post('/rewards/claim', requireVerified, financialMutationLimit, async (req, res) => {
    try {
        const result = await rewardsService.claimUserReward(req.user.id, req.body?.rewardType);
        if (!result.ok) return res.status(result.status).json({ error: result.error });
        return res.json(result);
    } catch (error) {
        return sendDatabaseFailure(res, 'Reward Claim Error', error);
    }
});

// The weekly race board, with the reader's own place on it.
//
// The public board cannot tell who is asking, so it cannot highlight a row. This one is the
// same board plus `me`, which is the only thing a signed-in reader gets that a visitor does
// not: their rank, their points, and the prize their current place is worth.
router.get('/leaderboard', async (req, res) => {
    try {
        const weeklyRace = require('../services/weeklyRace');
        const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 100));
        const data = await weeklyRace.getLeaderboard({ userId: req.user.id, limit });
        res.set('Cache-Control', 'no-store');
        res.json(data);
        weeklyRace.settleDue().catch(() => {});
    } catch (error) {
        return sendDatabaseFailure(res, 'Leaderboard Error', error);
    }
});

// Level info endpoint
router.get('/level', async (req, res) => {
    try {
        const levelInfo = await require('../services/levels').getUserLevelInfo(req.user.id);
        if (!levelInfo) return res.status(404).json({ error: 'Account not found.' });
        return res.json(levelInfo);
    } catch (error) {
        return sendDatabaseFailure(res, 'Level Error', error);
    }
});

// XP history endpoint
router.get('/xp/history', async (req, res) => {
    try {
        const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 50));
        const history = await require('../services/levels').getXpHistory(req.user.id, limit);
        return res.json({ history });
    } catch (error) {
        return sendDatabaseFailure(res, 'XP History Error', error);
    }
});

// User stats endpoint - for profile page
router.get('/stats', async (req, res) => {
    try {
        const pool = require('../config/db');
        const userId = req.user.id;

        // Get user join date
        const userRes = await pool.query(
            'SELECT created_at, username, display_name, total_wagered FROM users WHERE id = $1',
            [userId]
        );
        if (!userRes.rows.length) {
            return res.status(404).json({ error: 'Account not found.' });
        }
        const user = userRes.rows[0];

        // Get casino bet stats
        const statsRes = await pool.query(
            `SELECT 
                COUNT(*) as total_bets,
                SUM(bet) as total_wagered,
                MAX(CASE WHEN win THEN payout ELSE 0 END) as highest_win,
                SUM(CASE WHEN win THEN payout - bet ELSE 0 END) as total_profit,
                COUNT(CASE WHEN win THEN 1 END) as wins,
                COUNT(CASE WHEN NOT win THEN 1 END) as losses
             FROM casino_bets WHERE user_id = $1`,
            [userId]
        );
        const stats = statsRes.rows[0];

        // Get by-game breakdown
        const gameStatsRes = await pool.query(
            `SELECT 
                game,
                COUNT(*) as bets,
                SUM(bet) as wagered,
                MAX(CASE WHEN win THEN payout ELSE 0 END) as highest_win,
                SUM(CASE WHEN win THEN payout - bet ELSE 0 END) as profit
             FROM casino_bets WHERE user_id = $1
             GROUP BY game
             ORDER BY wagered DESC`,
            [userId]
        );

        // Lifetime wagering is the account-level counter the VIP level is derived from. The
        // bet table can be pruned independently of that counter, so using its SUM here made
        // the profile's "Total wagered" and its VIP progress disagree by whatever history had
        // been removed. The counter is the number the player is actually levelling on.
        const lifetimeWagered = Math.max(0, Number(user.total_wagered) || 0);

        // Rakeback estimate = wager volume × house edge × current VIP Rewards Share.
        const levelInfo = await require('../services/levels').getUserLevelInfo(userId);
        const rewardsShare = Number(levelInfo?.rewardsShare) || 10;
        const rakebackEarned = lifetimeWagered * 0.01 * (rewardsShare / 100);

        // The money tracker on the player card: what has actually been deposited and what has
        // actually been paid out. Deposits are read from the ledger's credited rows rather than
        // the provider rows, so a pending (or failed) payment cannot inflate the figure; a
        // withdrawal counts once its status is `paid`, not when it was requested.
        const [depositsRes, withdrawalsRes] = await Promise.all([
            pool.query(
                `SELECT COALESCE(SUM(amount), 0) AS total
                   FROM balance_transactions
                  WHERE user_id = $1 AND transaction_type = 'deposit' AND amount > 0
                    AND is_demo = FALSE`,
                [userId]
            ),
            pool.query(
                `SELECT COALESCE(SUM(amount), 0) AS total
                   FROM withdrawals
                  WHERE user_id = $1 AND status = 'paid'`,
                [userId]
            )
        ]);
        const totalDeposited = Math.max(0, Number(depositsRes.rows[0]?.total) || 0);
        const totalWithdrawn = Math.max(0, Number(withdrawalsRes.rows[0]?.total) || 0);
        const totalProfit = Number(stats.total_profit) || 0;

        // Format by-game data
        const byGame = gameStatsRes.rows.map(row => ({
            game: row.game,
            bets: parseInt(row.bets),
            wagered: Number(row.wagered) || 0,
            highestWin: Number(row.highest_win) || 0,
            profit: Number(row.profit) || 0,
            share: lifetimeWagered ? ((Number(row.wagered) || 0) / lifetimeWagered) * 100 : 0
        }));

        return res.json({
            username: user.username,
            displayName: user.display_name,
            joinedAt: user.created_at,
            totalBets: parseInt(stats.total_bets) || 0,
            totalWagered: lifetimeWagered,
            highestWin: Number(stats.highest_win) || 0,
            totalProfit,
            wins: parseInt(stats.wins) || 0,
            losses: parseInt(stats.losses) || 0,
            totalDeposited,
            totalWithdrawn,
            netDeposits: Math.round((totalDeposited - totalWithdrawn) * 100) / 100,
            rakebackEarned,
            // The card has always read `rakeback`; this endpoint only ever sent
            // `rakebackEarned`, so the tile showed $0.00 for every account. Both names are
            // returned so neither the card nor any other caller has to guess.
            rakeback: rakebackEarned,
            byGame
        });
    } catch (error) {
        return sendDatabaseFailure(res, 'User Stats Error', error);
    }
});

// Unified activity history. One list feeds the All/Deposits/Withdrawals/Bets/Rewards
// filters, so a row can never appear on one screen and be missing from another. The SQL
// fragments share one column shape; counts are computed from the same union as the page.
router.get('/transactions', async (req, res) => {
    try {
        const userId = req.user.id;
        const tab = String(req.query?.tab || 'all').toLowerCase();
        const limit = Math.min(100, Math.max(1, parseInt(req.query?.limit, 10) || 20));
        const offset = Math.max(0, parseInt(req.query?.offset, 10) || 0);

        const bets = `
            SELECT 'bet' AS type,
                   cb.bet_number::text AS record_id,
                   CASE cb.game
                       WHEN 'rps' THEN 'Rock Paper Scissors'
                       WHEN 'dragon_tiger' THEN 'Dragon Tiger'
                       WHEN 'cross_road' THEN 'Cross the Road'
                       WHEN 'coinflip' THEN 'CoinFlip'
                       WHEN 'sic_bo' THEN 'Sic Bo'
                       WHEN 'auto_roulette' THEN 'Auto Roulette'
                       WHEN 'outlaw_hoodies' THEN 'Outlaw Hoodies'
                       WHEN 'candyhood' THEN 'Candyhood'
                       WHEN 'slots_outlaw' THEN 'Outlaw Hoodies'
                       WHEN 'slots_candy' THEN 'Candyhood'
                       WHEN 'blackjack' THEN 'Blackjack'
                       WHEN 'baccarat' THEN 'Baccarat'
                       WHEN 'plinko' THEN 'Plinko'
                       WHEN 'limbo' THEN 'Limbo'
                       WHEN 'keno' THEN 'Keno'
                       WHEN 'roulette' THEN 'Roulette'
                       WHEN 'wheel' THEN 'Wheel'
                       WHEN 'crash' THEN 'Crash'
                       WHEN 'dice' THEN 'Dice'
                       WHEN 'slots' THEN 'Slots'
                       ELSE COALESCE(cb.game, 'Casino')
                   END AS title,
                   'Stake $' || to_char(cb.bet, 'FM999999990.00') || ' · '
                       || to_char(COALESCE(cb.multiplier, 0), 'FM999990.00') || 'x' AS detail,
                   COALESCE(cb.payout, 0) AS amount,
                   COALESCE(cb.currency, 'USD') AS currency,
                   CASE WHEN cb.win THEN 'won' ELSE 'lost' END AS status,
                   cb.bet_number::text AS reference,
                   NULL::text AS network,
                   NULL::text AS address,
                   cb.created_at
              FROM casino_bets cb
             WHERE cb.user_id = $1`;

        const deposits = `
            SELECT 'deposit' AS type,
                   d.id::text AS record_id,
                   'Deposit' AS title,
                   COALESCE(d.network, d.asset_code, 'Crypto') AS detail,
                   d.amount AS amount,
                   COALESCE(d.asset_code, d.currency_code, 'USD') AS currency,
                   COALESCE(d.status, 'pending') AS status,
                   d.tx_hash AS reference,
                   d.network,
                   d.deposit_address AS address,
                   d.created_at
              FROM deposits d
             WHERE d.user_id = $1`;

        const withdrawals = `
            SELECT 'withdrawal' AS type,
                   w.id::text AS record_id,
                   'Withdrawal' AS title,
                   COALESCE(w.network, w.asset_code, 'Crypto') AS detail,
                   w.amount AS amount,
                   COALESCE(w.asset_code, 'USD') AS currency,
                   COALESCE(w.status, 'pending') AS status,
                   CASE WHEN w.provider_reference LIKE 'payout:%' OR w.provider_reference LIKE 'batch:%' THEN NULL ELSE w.provider_reference END AS reference,
                   w.network,
                   w.payment_address AS address,
                   w.created_at
              FROM withdrawals w
             WHERE w.user_id = $1`;

        // Tips have their own filter, so they are deliberately not repeated in `rewards`;
        // otherwise a received tip would appear twice under All.
        const rewards = `
            SELECT 'reward' AS type,
                   bt.id::text AS record_id,
                   CASE
                       WHEN bt.transaction_type = 'adjustment' THEN 'Reward'
                       ELSE 'Reward'
                   END AS title,
                   COALESCE(NULLIF(bt.description, ''), 'Account credit') AS detail,
                   bt.amount AS amount,
                   'USD' AS currency,
                   'confirmed' AS status,
                   bt.source_id AS reference,
                   NULL::text AS network,
                   NULL::text AS address,
                   bt.created_at
              FROM balance_transactions bt
             WHERE bt.user_id = $1
               AND bt.transaction_type IN ('adjustment', 'conversion')`;

        const tips = `
            SELECT 'tip' AS type,
                   bt.id::text AS record_id,
                   CASE
                       WHEN bt.transaction_type = 'tip_sent' THEN 'Tip sent'
                       ELSE 'Tip received'
                   END AS title,
                   COALESCE(NULLIF(bt.description, ''), 'Peer tip') AS detail,
                   bt.amount AS amount,
                   'USD' AS currency,
                   CASE
                       WHEN bt.transaction_type = 'tip_sent' THEN 'sent'
                       ELSE 'confirmed'
                   END AS status,
                   bt.source_id AS reference,
                   NULL::text AS network,
                   NULL::text AS address,
                   bt.created_at
              FROM balance_transactions bt
             WHERE bt.user_id = $1
               AND bt.transaction_type IN ('tip_sent', 'tip_received')`;

        const byTab = {
            all: [bets, deposits, withdrawals, rewards, tips],
            bets: [bets],
            deposits: [deposits],
            withdrawals: [withdrawals],
            rewards: [rewards],
            tips: [tips]
        };
        const fragments = byTab[tab] || byTab.all;
        const union = fragments.map((fragment) => `(${fragment})`).join('\nUNION ALL\n');

        const countRes = await pool.query(`SELECT COUNT(*)::int AS total FROM (${union}) activity`, [userId]);
        const total = Number(countRes.rows[0]?.total || 0);

        const result = await pool.query(
            `SELECT * FROM (${union}) activity
              ORDER BY created_at DESC, record_id DESC
              LIMIT $2 OFFSET $3`,
            [userId, limit, offset]
        );

        // The reference shown in history is a blockchain transaction, never a provider payment
        // id. A deposit row carries the on-chain hash (or nothing while the provider has not
        // published one), and a withdrawal carries the payout hash (or nothing while it is only
        // a `payout:`/`batch:` placeholder). The wallet address and quote columns are attached
        // here, in one extra read for the page, so the row's disclosure can name the coin that
        // actually moved instead of only its USD value.
        const detailByKey = new Map();
        const depositIds = result.rows.filter((row) => row.type === 'deposit').map((row) => Number(row.record_id));
        const withdrawalIds = result.rows.filter((row) => row.type === 'withdrawal').map((row) => Number(row.record_id));
        if (depositIds.length > 0) {
            const detail = await pool.query(
                `SELECT id, tx_hash, pay_amount, pay_currency, actually_paid, credited_at,
                        deposit_address, network, asset_code
                   FROM deposits WHERE user_id = $1 AND id = ANY($2::bigint[])`,
                [userId, depositIds]
            );
            for (const row of detail.rows) detailByKey.set(`deposit:${row.id}`, row);
        }
        if (withdrawalIds.length > 0) {
            const detail = await pool.query(
                `SELECT id,
                        CASE WHEN provider_reference LIKE 'payout:%' OR provider_reference LIKE 'batch:%'
                             THEN NULL ELSE provider_reference END AS tx_hash,
                        payout_coin_amount, payout_currency, payout_address, payment_address, paid_at
                   FROM withdrawals WHERE user_id = $1 AND id = ANY($2::bigint[])`,
                [userId, withdrawalIds]
            );
            for (const row of detail.rows) detailByKey.set(`withdrawal:${row.id}`, row);
        }

        const transactions = result.rows.map((row) => ({
            id: `${row.type}:${row.record_id}`,
            recordId: row.record_id,
            type: row.type,
            title: row.title,
            detail: row.detail,
            amount: Number(row.amount) || 0,
            currency: row.currency,
            status: row.status,
            reference: row.reference || null,
            // A receipt exists for every deposit, and for a withdrawal once it has settled.
            receipt_url: row.type === 'deposit'
                ? `/receipt/deposit/${encodeURIComponent(row.record_id)}`
                : row.type === 'withdrawal'
                    ? `/receipt/withdrawal/${encodeURIComponent(row.record_id)}`
                    : null,
            txHash: detailByKey.get(`${row.type}:${row.record_id}`)?.tx_hash || null,
            payAmount: detailByKey.get(`${row.type}:${row.record_id}`)?.pay_amount ?? null,
            payCurrency: detailByKey.get(`${row.type}:${row.record_id}`)?.pay_currency || null,
            actuallyPaid: detailByKey.get(`${row.type}:${row.record_id}`)?.actually_paid ?? null,
            creditedAt: detailByKey.get(`${row.type}:${row.record_id}`)?.credited_at || null,
            payoutCoinAmount: detailByKey.get(`${row.type}:${row.record_id}`)?.payout_coin_amount ?? null,
            payoutCurrency: detailByKey.get(`${row.type}:${row.record_id}`)?.payout_currency || null,
            payoutAddress: detailByKey.get(`${row.type}:${row.record_id}`)?.payout_address || null,
            createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
            explorer: explorerLinks({
                assetCode: row.currency,
                network: row.network,
                transactionReference: row.reference,
                address: row.address
            })
        }));

        return res.json({ transactions, total, tab: byTab[tab] ? tab : 'all', limit, offset });
    } catch (error) {
        return sendDatabaseFailure(res, 'Transactions Error', error);
    }
});

// ---------------------------------------------------------------------------
// Crypto bonus hub
// ---------------------------------------------------------------------------
//
// One read for every lobby tile, then one endpoint per claim. The claims are all guarded by
// unique keys inside `bonusHub`, so the rate limiter here is a throttle on abuse, not the
// thing that makes a claim single-use.

router.get('/bonus/hub', async (req, res) => {
    try {
        const hub = await require('../services/bonusHub').getHub(req.user.id);
        if (!hub) return res.status(404).json({ error: 'Account not found.' });
        res.set('Cache-Control', 'no-store');
        return res.json(hub);
    } catch (error) {
        return sendDatabaseFailure(res, 'Bonus Hub Error', error);
    }
});

function sendClaimResult(res, result, label) {
    if (!result?.ok) {
        return res.status(result?.status || 400).json({ error: result?.error || `${label} could not be claimed.` });
    }
    return res.json(result);
}

router.post('/bonus/daily', requireVerified, financialMutationLimit, async (req, res) => {
    try {
        return sendClaimResult(res, await require('../services/bonusHub').claimDaily(req.user.id), 'Daily bonus');
    } catch (error) {
        return sendDatabaseFailure(res, 'Daily Bonus Error', error);
    }
});

router.post('/bonus/spin', requireVerified, financialMutationLimit, async (req, res) => {
    try {
        return sendClaimResult(res, await require('../services/bonusHub').claimSpin(req.user.id), 'Free spin');
    } catch (error) {
        return sendDatabaseFailure(res, 'Free Spin Error', error);
    }
});

router.post('/bonus/rain', requireVerified, financialMutationLimit, async (req, res) => {
    try {
        return sendClaimResult(res, await require('../services/bonusHub').claimRain(req.user.id), 'Rain');
    } catch (error) {
        return sendDatabaseFailure(res, 'Rain Claim Error', error);
    }
});

router.post('/bonus/lottery', requireVerified, financialMutationLimit, async (req, res) => {
    try {
        const result = await require('../services/bonusHub').claimLottery(req.user.id, req.body?.number);
        return sendClaimResult(res, result, 'Lottery ticket');
    } catch (error) {
        return sendDatabaseFailure(res, 'Lottery Error', error);
    }
});

router.post('/bonus/missions/:code', requireVerified, financialMutationLimit, async (req, res) => {
    try {
        const result = await require('../services/bonusHub').claimMission(req.user.id, req.params.code);
        return sendClaimResult(res, result, 'Mission reward');
    } catch (error) {
        return sendDatabaseFailure(res, 'Mission Claim Error', error);
    }
});

router.post('/bonus/cashback', requireVerified, financialMutationLimit, async (req, res) => {
    try {
        return sendClaimResult(res, await require('../services/bonusHub').claimCashback(req.user.id), 'Cashback');
    } catch (error) {
        return sendDatabaseFailure(res, 'Cashback Claim Error', error);
    }
});

// Personal casino statistics, used by the stats panel and the RTP tile.
router.get('/casino/stats', async (req, res) => {
    try {
        res.set('Cache-Control', 'no-store');
        return res.json(await require('../services/bonusHub').getStats(req.user.id));
    } catch (error) {
        return sendDatabaseFailure(res, 'Casino Stats Error', error);
    }
});

// A player's own bet history as a spreadsheet. Bounded at 5,000 rows and streamed as text so
// it does not hold the pool connection while the client downloads it.
router.get('/casino/export', async (req, res) => {
    try {
        const csv = await require('../services/bonusHub').exportBetsCsv(req.user.id);
        res.set('Content-Type', 'text/csv; charset=utf-8');
        res.set('Content-Disposition', 'attachment; filename="hoodbits-bets.csv"');
        res.set('Cache-Control', 'no-store');
        return res.send(csv);
    } catch (error) {
        return sendDatabaseFailure(res, 'Casino Export Error', error);
    }
});

registerMethod(/^\/api\/user\/bonus\/hub\/?$/, ['GET']);
registerMethod(/^\/api\/user\/bonus\/daily\/?$/, ['POST']);
registerMethod(/^\/api\/user\/bonus\/spin\/?$/, ['POST']);
registerMethod(/^\/api\/user\/bonus\/rain\/?$/, ['POST']);
registerMethod(/^\/api\/user\/bonus\/lottery\/?$/, ['POST']);
registerMethod(/^\/api\/user\/bonus\/missions\/[a-z0-9_-]+\/?$/, ['POST']);
registerMethod(/^\/api\/user\/bonus\/cashback\/?$/, ['POST']);
registerMethod(/^\/api\/user\/casino\/stats\/?$/, ['GET']);
registerMethod(/^\/api\/user\/casino\/export\/?$/, ['GET']);

registerMethod(/^\/api\/user\/leaderboard\/?$/, ['GET']);
registerMethod(/^\/api\/user\/rewards\/?$/, ['GET']);
registerMethod(/^\/api\/user\/rewards\/tiers\/?$/, ['GET']);
registerMethod(/^\/api\/user\/rewards\/claim\/?$/, ['POST']);
registerMethod(/^\/api\/user\/level\/?$/, ['GET']);
registerMethod(/^\/api\/user\/xp\/history\/?$/, ['GET']);
registerMethod(/^\/api\/user\/stats\/?$/, ['GET']);
registerMethod(/^\/api\/user\/transactions\/?$/, ['GET']);
registerMethod(/^\/api\/user\/moderation\/access\/?$/, ['GET']);
registerMethod(/^\/api\/user\/account-settings\/?$/, ['GET']);
registerMethod(/^\/api\/user\/limits\/?$/, ['GET', 'PUT']);
registerMethod(/^\/api\/user\/account-settings\/preferences\/?$/, ['PATCH']);
registerMethod(/^\/api\/user\/account-settings\/2fa\/setup\/?$/, ['POST']);
registerMethod(/^\/api\/user\/account-settings\/2fa\/enable\/?$/, ['POST']);
registerMethod(/^\/api\/user\/account-settings\/2fa\/disable\/?$/, ['POST']);
registerMethod(/^\/api\/user\/account-settings\/oauth\/[a-z]+\/start\/?$/, ['POST']);
registerMethod(/^\/api\/user\/account-settings\/oauth\/[a-z]+\/callback\/?$/, ['GET']);
registerMethod(/^\/api\/user\/account-settings\/linked-accounts\/?$/, ['POST']);
registerMethod(/^\/api\/user\/account-settings\/linked-accounts\/[a-z]+\/?$/, ['DELETE']);
registerMethod(/^\/api\/user\/account-settings\/blocked\/?$/, ['POST']);
registerMethod(/^\/api\/user\/account-settings\/blocked\/\d{1,19}\/?$/, ['DELETE']);

module.exports = router;