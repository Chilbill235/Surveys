const express = require('express');
const { createHash, timingSafeEqual } = require('node:crypto');
const router = express.Router();
const pool = require('../config/db');
const { register: registerMethod, methodsFor } = require('./methodRegistry');
const { reconcilePendingDeposits } = require('../services/depositReconciliation');
const { listUnresolvedWithdrawals, sendWithdrawal, reverseWithdrawal } = require('../services/withdrawalResolution');
const ipnLog = require('../services/ipnLog');
const { serviceConfigurationProblems } = require('../services/startupDiagnostics');
const nowPayments = require('../services/nowPayments');
const autoPayouts = require('../services/autoPayouts');
const { resolvePublicBaseUrl, isPubliclyReachable } = require('../services/publicBaseUrl');

// ---------------------------------------------------------------------------
// Paths and bounds
// ---------------------------------------------------------------------------

const RECONCILE_PATH = '/api/maintenance/reconcile-deposits';
const RECONCILE_PAYOUTS_PATH = '/api/maintenance/reconcile-payouts';
/**
 * The single entry point an external scheduler is pointed at.
 *
 * cron-job.org and Vercel Cron both want one URL and one secret, so this runs deposits and payouts
 * together rather than leaving an operator to configure two. Both halves are independently
 * guarded: a payout pass that throws must not stop the deposit pass from crediting money, and vice
 * versa, because each is a recovery path for a callback that was simply never delivered.
 */
const CRON_RECONCILE_PATH = '/api/cron/reconcile';
/**
 * Its own scheduler entry point, and also folded into `/api/cron/reconcile` below.
 *
 * Payout of the weekly race is the one scheduled job that moves money to players rather than
 * recovering a transfer, and it had only a read-triggered path: the first person to open the
 * leaderboard after a week closed paid everyone. That works, but it makes the payout depend on
 * traffic, and a quiet Monday morning leaves last week's winners unpaid until somebody looks.
 * This gives an operator one URL to point a cron at.
 */
const CRON_WEEKLY_RACE_PATH = '/api/cron/weekly-race';
/** Read-only audit of what the race has paid, for an operator. */
const WEEKLY_RACE_HISTORY_PATH = '/api/maintenance/weekly-race/history';
const IPN_DIAGNOSTICS_PATH = '/api/maintenance/ipn-diagnostics';
const WEEKLY_RACE_HISTORY_METHOD = /^\/api\/maintenance\/weekly-race\/history\/?$/;
const WITHDRAWALS_PATH = '/api/maintenance/withdrawals';
const CREDIT_GRANT_PATH = '/api/maintenance/credit-grants';
const AUTO_PAYOUTS_PREFLIGHT_PATH = '/api/maintenance/payouts/preflight';
const AUTO_PAYOUTS_RUN_PATH = '/api/maintenance/payouts/run';
/**
 * A withdrawal id fits in a Postgres BIGINT (up to 19 digits), so anything
 * longer is not a valid id and does not need to reach the database. The bound
 * also stops a pathological numeric string from being parsed at all.
 */
const WITHDRAWAL_ID_PATTERN = /^\d{1,19}$/;

/** Provider references are opaque strings; the bound is just to prevent abuse. */
const MAX_PROVIDER_REFERENCE_LENGTH = 200;

/**
 * The maintenance paths, as anchored patterns for the method registry.
 *
 * The literal paths above are what the routes are registered against; these are what the
 * registry matches against to tell a wrong method apart from a wrong URL. Both are declared
 * next to each other deliberately -- the point of the registry is that the verb list cannot
 * drift away from the routes it describes.
 */
const MAINTENANCE_METHODS = {
    reconcile: /^\/api\/maintenance\/reconcile-deposits\/?$/,
    cronReconcile: /^\/api\/cron\/reconcile\/?$/,
    cronWeeklyRace: /^\/api\/cron\/weekly-race\/?$/,
    reconcilePayouts: /^\/api\/maintenance\/reconcile-payouts\/?$/,
    ipnDiagnostics: /^\/api\/maintenance\/ipn-diagnostics\/?$/,
    listWithdrawals: /^\/api\/maintenance\/withdrawals\/?$/,
    markPaid: /^\/api\/maintenance\/withdrawals\/\d{1,19}\/paid\/?$/,
    refund: /^\/api\/maintenance\/withdrawals\/\d{1,19}\/refund\/?$/,
    payoutPreflight: /^\/api\/maintenance\/payouts\/preflight\/?$/,
    payoutRun: /^\/api\/maintenance\/payouts\/run\/?$/,
    // POST only, for the same reason `payoutRun` is: this writes to somebody's balance, and a
    // GET would let a link preview or a crawler move money. A grant is not a reversible GET
    // away -- it is a ledger row the user will see forever under "Credit Grants".
    creditGrant: /^\/api\/maintenance\/credit-grants\/?$/
};

/**
 * The refund reason is shown to the user in their withdrawal history, so it is
 * required and has to be a sentence, not a payload.
 */
const MIN_REFUND_REASON_LENGTH = 3;
const MAX_REFUND_REASON_LENGTH = 500;

// ---------------------------------------------------------------------------
// Access control
// ---------------------------------------------------------------------------

/** True when the request came from this machine. */
function isLoopbackRequest(req) {
    const address = req.socket?.remoteAddress || '';
    return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

/**
 * Whether this caller may use a maintenance endpoint.
 *
 * The secret gate is right for production and useless for the thing these
 * endpoints are actually for. Reconciling a stuck deposit by hand and checking
 * whether callbacks are arriving are operator jobs done on the machine running
 * the app, and asking for a secret that is deliberately not set in development
 * produced an undiscoverable `{"error":"Page not found."}` -- which is
 * indistinguishable from the route not existing, and is exactly how a stuck
 * deposit ended up looking like a provider fault.
 *
 * So outside production the gate is "this request came from loopback", which
 * cannot be satisfied from off the machine. In production both must hold: a
 * configured secret and a matching one. A missing secret in production still
 * answers 503 rather than 404, so the difference between "unset" and "wrong"
 * stays visible to whoever is setting it up.
 */
function callerAllowed(req) {
    if (process.env.NODE_ENV === 'production') {
        const expected = process.env.CRON_SECRET;
        if (!expected) return { allowed: false, status: 503, reason: 'unset' };
        return secretsMatch(readProvidedSecret(req), expected)
            ? { allowed: true }
            : { allowed: false, status: 404, reason: 'mismatch' };
    }
    return isLoopbackRequest(req)
        ? { allowed: true }
        : { allowed: false, status: 403, reason: 'not-local' };
}

/**
 * Shared refusal/allowance handling for every maintenance route.
 *
 * Returns true when the caller may proceed, and false when it has already been
 * answered. It must not return the response object: `res.json()` resolves to
 * the response, which is truthy, so a caller written as
 * `if (!enforceAccess(...)) return;` would sail straight past the refusal and
 * try to send a second response -- which Express reports as
 * "Cannot set headers after they are sent".
 */
function enforceAccess(req, res) {
    const decision = callerAllowed(req);
    if (decision.allowed) {
        // Maintenance responses are per-call state. Caching them would let a
        // proxy show one operator another's diagnostics or a stale withdrawal
        // list, and a browser's back/forward cache would do the same.
        res.set('Cache-Control', 'no-store');
        return true;
    }

    if (decision.reason === 'unset') {
        console.error(
            'CRON_SECRET is not set, so the maintenance endpoints cannot authenticate a caller. ' +
            'Scheduled deposit reconciliation will not run until it is set.'
        );
        res.status(503).json({
            error: 'Maintenance endpoints are not configured.',
            detail: 'Set CRON_SECRET in the environment to enable them in production.',
        });
        return false;
    }
    if (decision.reason === 'not-local') {
        res.status(403).json({
            error: 'Maintenance endpoints are only available from this machine outside production.',
        });
        return false;
    }
    // Wrong secret: keep it undiscoverable, exactly as a wrong URL behaves.
    res.status(404).json({ error: 'Page not found.' });
    return false;
}

/**
 * Length-independent, timing-safe shared-secret comparison.
 *
 * The obvious implementation compares the two buffers directly and returns
 * early on a length mismatch. That leaks the *length* of the expected secret,
 * which is a meaningful reduction in search space for a guessing attacker.
 * Hashing both sides first gives two fixed-size digests, so neither the
 * comparison time nor the branch depends on the expected value's length.
 */
function secretsMatch(provided, expected) {
    if (typeof provided !== 'string' || typeof expected !== 'string' || !expected) {
        // Hash a fixed dummy so even the "no expected secret" path spends the
        // same time. This matters because the caller runs on every request.
        createHash('sha256').update('hoodbits-empty-secret').digest();
        return false;
    }
    const suppliedDigest = createHash('sha256').update(provided, 'utf8').digest();
    const expectedDigest = createHash('sha256').update(expected, 'utf8').digest();
    return timingSafeEqual(suppliedDigest, expectedDigest);
}

/**
 * Reads the secret from wherever the caller put it.
 *
 * Vercel Cron sends `Authorization: Bearer $CRON_SECRET`. The header and query
 * forms exist so the endpoint can also be triggered by hand from a terminal or
 * another scheduler without changing the method. The query form should be used
 * sparingly: it lands in access logs and referrer headers, which is why the
 * header is preferred in documentation.
 */
function readProvidedSecret(req) {
    const authorization = req.get('authorization') || '';
    // RFC 7235: the scheme is case-insensitive, so a client that sends
    // "bearer" in lowercase must still be accepted.
    const bearer = /^Bearer\s+(.+)$/i.exec(authorization);
    if (bearer) return bearer[1].trim();

    const headerSecret = req.get('x-cron-secret');
    if (typeof headerSecret === 'string' && headerSecret) return headerSecret;

    // `req.query` is not guaranteed to be an object in every Express version
    // or with every query parser, and a repeated `?secret=a&secret=b` yields an
    // array. Rejecting the array rather than coercing it keeps the ambiguity
    // from being resolved silently.
    const querySecret = req.query?.secret;
    return typeof querySecret === 'string' ? querySecret : '';
}

// ---------------------------------------------------------------------------
// Route registration
// ---------------------------------------------------------------------------

/**
 * Registers a handler on both GET and POST.
 *
 * Vercel Cron issues GET requests. POST is also accepted so the endpoint can be
 * triggered manually from a script that prefers to send a body. Registering
 * both in one place stops a future handler from being added on only one method.
 */
function registerGetAndPost(path, handler) {
    router.get(path, handler);
    router.post(path, handler);
}

// ---------------------------------------------------------------------------
// Deposit reconciliation
// ---------------------------------------------------------------------------

/**
 * Scheduled recovery endpoint for deposits whose provider callback never
 * arrived.
 *
 * A missing CRON_SECRET used to answer 404, the same as a wrong URL. That is
 * the correct response for a *wrong* secret, since it keeps the endpoint
 * undiscoverable, but it is actively misleading when the secret was simply
 * never configured: an operator following the URL in vercel.json saw "Page not
 * found." and concluded the route did not exist. The two cases are now
 * separated, and an unconfigured server says exactly what to set.
 */
async function handleReconcile(req, res) {
    if (!enforceAccess(req, res)) return;

    try {
        const summary = await reconcilePendingDeposits({ limit: 50 });
        return res.json({ ok: true, summary });
    } catch (error) {
        console.error('Scheduled deposit reconciliation failed:', error.message);
        return res.status(500).json({ ok: false, error: 'Reconciliation failed.' });
    }
}

registerGetAndPost(RECONCILE_PATH, handleReconcile);

/**
 * The combined recovery pass, for a scheduler configured against a single URL.
 *
 * Each half is run independently and reported separately. They are not joined into one summary
 * because they cannot fail together: the deposit half credits money and the payout half settles
 * transfers, and a throw in one leaves the other worth running. Reporting one `ok: false` for the
 * pair would tell an operator that both were skipped, which is the opposite of what happened.
 */
async function handleCronReconcile(req, res) {
    if (!enforceAccess(req, res)) return;

    const result = { deposits: null, payouts: null, weeklyRace: null };

    try {
        result.deposits = { ok: true, summary: await reconcilePendingDeposits({ limit: 50 }) };
    } catch (error) {
        console.error('Scheduled deposit reconciliation failed:', error.message);
        result.deposits = { ok: false, error: 'Deposit reconciliation failed.' };
    }

    try {
        const autoPayouts = require('../services/autoPayouts');
        const outcomes = await autoPayouts.reconcilePayouts({ limit: 50 });
        const settled = outcomes.filter((o) => o.outcome === 'sent' || o.outcome === 'refunded');
        result.payouts = {
            ok: true,
            summary: {
                checked: outcomes.length,
                settled: settled.length,
                // The number that matters most: rows whose fate the provider has not confirmed.
                // They stay claimed on purpose and are listed for the operator to reconcile.
                uncertain: outcomes.filter((o) => o.outcome === 'uncertain').length,
                skipped: outcomes.filter((o) => o.outcome === 'skipped').length
            }
        };
    } catch (error) {
        console.error('Scheduled payout reconciliation failed:', error.message);
        result.payouts = { ok: false, error: 'Payout reconciliation failed.' };
    }

    // The race is the third half, and it is the only one that credits players for something they
    // already did rather than recovering a transfer. It runs here as well as on its own path so a
    // deployment with one scheduler URL already configured starts paying the race without new
    // configuration.
    try {
        const weeklyRace = require('../services/weeklyRace');
        const settled = await weeklyRace.settleDue();
        result.weeklyRace = { ok: true, settled };
    } catch (error) {
        console.error('Scheduled weekly race settlement failed:', error.message);
        result.weeklyRace = { ok: false, error: 'Weekly race settlement failed.' };
    }

    // A 200 when any part worked: the scheduler's job is to keep coming back, and a 500 would
    // mark the whole pass failed even though the deposit half may have credited every deposit it
    // found. The body says which part failed, and each is already logged with its cause.
    const anySucceeded = result.deposits?.ok || result.payouts?.ok || result.weeklyRace?.ok;
    return res.status(anySucceeded ? 200 : 500).json({ ok: Boolean(anySucceeded), ...result });
}

registerGetAndPost(CRON_RECONCILE_PATH, handleCronReconcile);

/**
 * Pays the weekly race on a schedule, independent of deposits and payouts.
 *
 * Kept separate from the recovery pass so an operator can point a scheduler at just this, and so
 * a failure in deposit reconciliation cannot stop the prize run. `settleDue` is idempotent: the
 * settlement row it inserts is the lock, so running this every hour pays each week exactly once.
 */
async function handleCronWeeklyRace(req, res) {
    if (!enforceAccess(req, res)) return;

    try {
        const weeklyRace = require('../services/weeklyRace');
        const settled = await weeklyRace.settleDue();
        return res.json({
            ok: true,
            settled,
            paid: settled.reduce((sum, entry) => sum + entry.winners, 0)
        });
    } catch (error) {
        console.error('Scheduled weekly race settlement failed:', error.message);
        return res.status(500).json({ ok: false, error: 'Weekly race settlement failed.' });
    }
}

registerGetAndPost(CRON_WEEKLY_RACE_PATH, handleCronWeeklyRace);

/**
 * Past weekly race settlements, and the players each one paid.
 *
 * The operator view of the race. It is a maintenance endpoint rather than an account page
 * because it is bookkeeping, not a player feature, and it is behind the same secret as the
 * payout endpoints so it cannot be enumerated by a visitor.
 */
async function handleWeeklyRaceHistory(req, res) {
    if (!enforceAccess(req, res)) return;

    try {
        const weeklyRace = require('../services/weeklyRace');
        const limit = Math.min(52, Math.max(1, parseInt(req.query.limit, 10) || 12));
        const history = await weeklyRace.getHistory({ limit });
        return res.json({ ok: true, ...history });
    } catch (error) {
        console.error('Weekly race history failed:', error.message);
        return res.status(500).json({ ok: false, error: 'Could not read the race history.' });
    }
}

registerGetAndPost(WEEKLY_RACE_HISTORY_PATH, handleWeeklyRaceHistory);

// ---------------------------------------------------------------------------
// Payout reconciliation
// ---------------------------------------------------------------------------

/**
 * Scheduled recovery endpoint for payouts whose provider callback never arrived.
 *
 * This is the counterpart to `handleReconcile`, and it exists because deposits and payouts
 * fail in the same way for the same reason -- the provider POSTs a callback to a URL that
 * has to be publicly reachable -- but only deposits had an endpoint to recover them.
 *
 * The gap was not cosmetic. `reconcilePayouts` had been correct and tested the whole time,
 * and `server.js` runs it on a timer, but the deployed app does not run `server.js`: Vercel
 * serves `api/index.js`, which has no timer, so the in-process loop was a development-only
 * safety net. A payout that finished on-chain with its callback undeliverable therefore left
 * the withdrawal in `processing` with the balance already debited and the user told nothing,
 * which is the exact state that generates a support ticket about missing money.
 *
 * It only ever reads from the provider and settles rows that are already claimed, so running
 * it repeatedly is safe, and it needs no provider credentials beyond the ones reconciliation
 * already uses.
 */
async function handleReconcilePayouts(req, res) {
    if (!enforceAccess(req, res)) return;

    try {
        const autoPayouts = require('../services/autoPayouts');
        const outcomes = await autoPayouts.reconcilePayouts({ limit: 50 });
        const settled = outcomes.filter((o) => o.outcome === 'sent' || o.outcome === 'refunded');
        return res.json({
            ok: true,
            summary: {
                examined: outcomes.length,
                settled: settled.length,
                outcomes
            }
        });
    } catch (error) {
        console.error('Scheduled payout reconciliation failed:', error.message);
        return res.status(500).json({ ok: false, error: 'Payout reconciliation failed.' });
    }
}

registerGetAndPost(RECONCILE_PAYOUTS_PATH, handleReconcilePayouts);

// ---------------------------------------------------------------------------
// IPN diagnostics
// ---------------------------------------------------------------------------

/**
 * Reports whether provider callbacks are actually arriving.
 *
 * "The IPN is not being sent" and "the IPN is being sent and we are rejecting
 * it" produce exactly the same symptom from the dashboard: the balance does not
 * move. This endpoint separates them. An empty record with a null
 * `lastReceivedAt` means nothing has ever arrived, which almost always means
 * the callback URL is not reachable from the internet (a localhost
 * APP_BASE_URL) rather than that the provider is broken.
 *
 * Guarded by the same CRON_SECRET as reconciliation, and answers 404 for a
 * wrong secret so it is not discoverable. It exposes no signature, secret, or
 * wallet address -- only counts, timestamps, payment ids, and the reason a
 * callback was refused.
 */
function handleIpnDiagnostics(req, res) {
    if (!enforceAccess(req, res)) return;

    const publicBaseUrl = resolvePublicBaseUrl();
    return res.json({
        ok: true,
        callbacks: ipnLog.snapshot(),
        configuration: {
            publicBaseUrl: publicBaseUrl.ok ? publicBaseUrl.baseUrl.origin : null,
            // The single most common cause of "no callbacks arrive": the
            // provider posts to this origin and cannot resolve it, so the
            // delivery fails before it starts.
            publiclyReachable: publicBaseUrl.ok && isPubliclyReachable(publicBaseUrl.baseUrl),
            ipnSecretConfigured: Boolean(nowPayments.getIpnSecret()),
            apiKeyConfigured: nowPayments.isConfigured(),
            apiBaseUrl: nowPayments.getBaseUrl(),
            // The same list the cold-start warning reports, so an operator can ask "is this
            // deployment's mail actually working" and get an answer without waiting for a restart
            // and reading logs. Every entry is a sentence naming a variable and what it stops.
            serviceConfigurationProblems: serviceConfigurationProblems(),
        },
    });
}

registerGetAndPost(IPN_DIAGNOSTICS_PATH, handleIpnDiagnostics);

// ---------------------------------------------------------------------------
// Withdrawal review
// ---------------------------------------------------------------------------

/**
 * The operator side of a request the user has already been charged for.
 *
 * The balance is debited the moment a withdrawal is requested, so a request
 * that is never resolved -- rejected, or actually sent to the destination --
 * leaves the user short by that amount and the row sitting in `pending`
 * forever. Before these endpoints existed the only way out was to edit the
 * table by hand, which is how a withdrawal ends up marked `failed` with the
 * money still debited: the status says one thing and the ledger another, and
 * nothing in the app can detect or repair it.
 *
 * Both actions are single-shot and order-dependent, and the state they act on
 * is the only record that the money moved, so a repeat is reported rather than
 * repeated. `409` is used for "already in a state that cannot move" because the
 * request was understood and the answer is genuinely about the current state,
 * and a `200` there would read as success.
 */

/** Returns the validated withdrawal id, or null when the path parameter is unusable. */
function withdrawalId(req) {
    const id = String(req.params.id || '');
    return WITHDRAWAL_ID_PATTERN.test(id) ? id : null;
}

/** The consistent body for a path parameter that is not a valid withdrawal id. */
function sendNoSuchWithdrawal(res) {
    return res.status(404).json({ ok: false, error: 'No such withdrawal.' });
}

async function handleListWithdrawals(req, res) {
    if (!enforceAccess(req, res)) return;
    try {
        return res.json({ ok: true, withdrawals: await listUnresolvedWithdrawals() });
    } catch (error) {
        console.error('Could not list withdrawals:', error.message);
        return res.status(500).json({ ok: false, error: 'Could not list withdrawals.' });
    }
}

/**
 * Maps the service's refusal reasons onto a status and a message an operator
 * can act on. The fallback is deliberately explicit: an unrecognised reason is
 * a new state that was added without updating this table, and the operator
 * should see the raw reason rather than a message that pretends to understand.
 */
function describeRefusal(result) {
    switch (result?.reason) {
        case 'not-found':
            return { status: 404, error: 'No such withdrawal.' };
        case 'already-paid':
            return { status: 409, error: 'That withdrawal is already marked as paid; it cannot be reversed here.' };
        case 'missing-reference':
            return { status: 400, error: 'A provider reference is required to mark a withdrawal as paid.' };
        case 'reference-too-long':
            return { status: 400, error: 'That provider reference is too long.' };
        default: {
            const raw = String(result?.reason || 'in an unknown state');
            const trimmed = raw.replace(/^already-/, '');
            return {
                status: 409,
                error: `That withdrawal is already ${trimmed}.`,
            };
        }
    }
}

async function handleMarkPaid(req, res) {
    if (!enforceAccess(req, res)) return;
    const id = withdrawalId(req);
    if (!id) return sendNoSuchWithdrawal(res);

    // Trimmed here rather than in the service so the length bound is applied to
    // the value the operator actually typed, not to whatever whitespace the
    // caller happened to send.
    const rawReference = req.body?.providerReference;
    const providerReference = rawReference === undefined || rawReference === null
        ? ''
        : String(rawReference).trim();

    // Bounded up front so an oversized body never reaches the service or the
    // database. The service still validates, but this is the friendly error.
    if (providerReference.length > MAX_PROVIDER_REFERENCE_LENGTH) {
        return res.status(400).json({
            ok: false,
            error: `The provider reference cannot exceed ${MAX_PROVIDER_REFERENCE_LENGTH} characters.`,
        });
    }

    try {
        const result = await sendWithdrawal(id, providerReference);
        if (!result.changed) {
            const refusal = describeRefusal(result);
            return res.status(refusal.status).json({ ok: false, error: refusal.error });
        }
        return res.json({ ok: true, withdrawal: result.withdrawal });
    } catch (error) {
        console.error(`Could not mark withdrawal ${id} paid:`, error.message);
        return res.status(500).json({ ok: false, error: 'Could not update the withdrawal.' });
    }
}

async function handleRefund(req, res) {
    if (!enforceAccess(req, res)) return;
    const id = withdrawalId(req);
    if (!id) return sendNoSuchWithdrawal(res);

    // The reason is written to the user's withdrawal history, so it is required
    // rather than defaulted: "rejected" with no explanation is the version that
    // generates a support ticket. It is also bounded, because it is shown in a
    // UI and stored on the row, so an unbounded string is a slow database bloat.
    const reason = String(req.body?.reason || '').trim();
    if (reason.length < MIN_REFUND_REASON_LENGTH) {
        return res.status(400).json({
            ok: false,
            error: 'A reason is required so the user can see why.',
        });
    }
    if (reason.length > MAX_REFUND_REASON_LENGTH) {
        return res.status(400).json({
            ok: false,
            error: `The reason cannot exceed ${MAX_REFUND_REASON_LENGTH} characters.`,
        });
    }

    try {
        const result = await reverseWithdrawal(id, reason);
        if (!result.changed) {
            const refusal = describeRefusal(result);
            return res.status(refusal.status).json({ ok: false, error: refusal.error });
        }
        return res.json({
            ok: true,
            withdrawal: result.withdrawal,
            refunded: result.refunded,
            balance: result.balance,
        });
    } catch (error) {
        console.error(`Could not refund withdrawal ${id}:`, error.message);
        return res.status(500).json({ ok: false, error: 'Could not refund the withdrawal.' });
    }
}

// ---------------------------------------------------------------------------
// Credit grants
// ---------------------------------------------------------------------------

/** The largest grant, in dollars. A ceiling on the mistake, not a policy. */
const MAX_CREDIT_GRANT = 100000;

/** Long enough to say what the grant was for, short enough to read in a list. */
const MAX_CREDIT_GRANT_REASON = 200;

/**
 * Credits an account by hand and records why.
 *
 * This is the one way money appears that did not come from a deposit or an offer. It exists
 * because those two genuinely do not cover every case: a partner pays late, an offer is
 * approved outside the postback, a support agent agrees to make someone whole. Without it the
 * only options are editing `users.balance` directly -- which moves the number and leaves no
 * row, so the account's own transaction history silently disagrees with its balance -- or
 * inventing a fake deposit.
 *
 * So this writes the same ledger row every other money movement writes, and files it as
 * `adjustment`. That type already exists and is reserved for exactly this: an operator changing a
 * balance on purpose. The history page shows those rows to the user as "Credit Grants" rather
 * than as the word `adjustment`, because "adjustment" is what the database calls it and "we
 * credited your account" is what it means.
 *
 * The balance write and the ledger row are one transaction. A balance that moved with no
 * matching row is the unrecoverable version of this bug: the number is right, the history is
 * wrong, and nothing can tell you why. The unique key on `(transaction_type, source_id)` then
 * makes a retry of the same grant a conflict rather than a second payment, so an operator who
 * re-runs a curl after a timeout cannot pay twice from one command.
 *
 * `source_id` is the operator's own reference, required, for the same reason a provider
 * reference is required on a paid withdrawal: it is what makes the row reconcilable against
 * whatever ticket or email asked for it six months later.
 *
 * A negative amount is accepted and is how a grant is taken back, because the alternative -- an
 * operator reaching for a SQL client to write a negative adjustment -- is worse. It is recorded
 * with its sign and renders as a reduction, so the history shows what happened rather than
 * showing nothing.
 */
async function handleCreditGrant(req, res) {
    if (!enforceAccess(req, res)) return;

    const userId = Number.parseInt(String(req.body?.user_id ?? '').trim(), 10);
    if (!Number.isSafeInteger(userId) || userId <= 0) {
        return res.status(400).json({ ok: false, error: 'user_id must be a positive integer.' });
    }

    const amount = Number(req.body?.amount);
    if (!Number.isFinite(amount) || amount === 0) {
        return res.status(400).json({ ok: false, error: 'amount must be a non-zero number.' });
    }
    if (Math.abs(amount) > MAX_CREDIT_GRANT) {
        return res.status(400).json({ ok: false, error: `amount cannot exceed ${MAX_CREDIT_GRANT}.` });
    }
    // `users.balance` is NUMERIC(12,2) with a CHECK of `balance >= 0`, so a grant carrying more
    // than two decimals would be rounded by the column -- and the response would then report a
    // figure that is not the one in the database. Rounding here means the caller is told what
    // was written rather than what they asked for.
    // Rounded to the balance column's own resolution, and named for what it is rather than for a
    // unit it is not: this is dollars at two decimals, not an integer count of cents.
    const granted = Math.round(amount * 100) / 100;
    if (granted === 0) {
        return res.status(400).json({ ok: false, error: 'amount is too small to apply at this currency resolution.' });
    }

    const reference = String(req.body?.reference ?? '').trim();
    if (!reference) {
        return res.status(400).json({ ok: false, error: 'A reference is required so the grant can be reconciled.' });
    }
    if (reference.length > 100) {
        return res.status(400).json({ ok: false, error: 'reference cannot exceed 100 characters.' });
    }

    // Required, for the same reason as the refund reason: the user sees this string on their own
    // transaction list, and "Balance adjustment" on its own tells them nothing they can act on.
    const reason = String(req.body?.reason ?? '').trim();
    if (!reason) {
        return res.status(400).json({ ok: false, error: 'A reason is required so the user can see why.' });
    }
    if (reason.length > MAX_CREDIT_GRANT_REASON) {
        return res.status(400).json({ ok: false, error: `reason cannot exceed ${MAX_CREDIT_GRANT_REASON} characters.` });
    }

    try {
        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            const user = await client.query(
                'SELECT id, balance FROM users WHERE id = $1 FOR UPDATE',
                [userId]
            );
            if (user.rows.length === 0) {
                await client.query('ROLLBACK');
                return res.status(404).json({ ok: false, error: 'No such user.' });
            }

            // Checked here rather than left to the column. `users.balance` carries a
            // `CHECK (balance >= 0)`, so taking back more than the account holds would surface as
            // a 500 naming a constraint, which tells an operator nothing about what to change --
            // and it would do so after the statement failed, leaving them unsure whether the
            // grant had landed.
            if (granted < 0 && Number(user.rows[0].balance) + granted < 0) {
                await client.query('ROLLBACK');
                return res.status(400).json({
                    ok: false,
                    error: `That would take the balance below zero. The account holds ${user.rows[0].balance}.`,
                });
            }

            const updated = await client.query(
                'UPDATE users SET balance = balance + $1 WHERE id = $2 RETURNING balance',
                [granted, userId]
            );

            // `source_id` is what the unique key `(transaction_type, source_id)` is built on, so
            // it has to be stable for a given reference -- that is what makes a retried command
            // collide instead of paying twice. It is also a VARCHAR and not a number, so the
            // operator's own reference is used rather than a hash of it; the user id is prefixed
            // because two operators can legitimately pick the same ticket number, and without
            // the prefix the second of them would be told the first one's grant already exists.
            const sourceId = `${userId}:${reference}`;

            const written = await client.query(
                `INSERT INTO balance_transactions (user_id, amount, transaction_type, source_id, description)
                 VALUES ($1, $2, 'adjustment', $3, $4)
                 ON CONFLICT (transaction_type, source_id) DO NOTHING
                 RETURNING id`,
                [userId, granted, sourceId, reason]
            );

            if (written.rows.length === 0) {
                // The balance was already moved by an earlier run of this exact reference. Rolling
                // back is what keeps a retried command from paying twice; answering 409 says why.
                await client.query('ROLLBACK');
                return res.status(409).json({
                    ok: false,
                    error: 'That reference has already been granted. Nothing was changed.',
                });
            }

            await client.query('COMMIT');
            return res.json({
                ok: true,
                userId,
                amount: granted,
                balance: updated.rows[0].balance,
                transactionId: written.rows[0].id,
            });
        } catch (error) {
            await client.query('ROLLBACK');
            throw error;
        } finally {
            client.release();
        }
    } catch (error) {
        console.error(`Could not grant credit to user ${userId}:`, error.message);
        return res.status(500).json({ ok: false, error: 'Could not apply the credit grant.' });
    }
}

router.get(WITHDRAWALS_PATH, handleListWithdrawals);
router.post(`${WITHDRAWALS_PATH}/:id/paid`, handleMarkPaid);
router.post(`${WITHDRAWALS_PATH}/:id/refund`, handleRefund);
router.post(CREDIT_GRANT_PATH, handleCreditGrant);

// Declared after the routes so the file reads top-to-bottom as description, then
// registration. `register` only records what the routes above already accept.
registerMethod(MAINTENANCE_METHODS.reconcile, ['GET', 'POST']);
registerMethod(MAINTENANCE_METHODS.cronReconcile, ['GET', 'POST']);
registerMethod(MAINTENANCE_METHODS.cronWeeklyRace, ['GET', 'POST']);
registerMethod(WEEKLY_RACE_HISTORY_METHOD, ['GET', 'POST']);
registerMethod(MAINTENANCE_METHODS.ipnDiagnostics, ['GET', 'POST']);
registerMethod(MAINTENANCE_METHODS.listWithdrawals, ['GET']);
registerMethod(MAINTENANCE_METHODS.markPaid, ['POST']);
registerMethod(MAINTENANCE_METHODS.refund, ['POST']);
registerMethod(MAINTENANCE_METHODS.payoutPreflight, ['GET', 'POST']);
// POST only, deliberately. A read-only GET is safe to expose, but a send is not: allowing it
// on GET would mean a link preview, a crawler, or a browser prefetch could move money. The
// dry run is on POST too, and is the default, so the safe operation is still one curl away.
registerMethod(MAINTENANCE_METHODS.payoutRun, ['POST']);
registerMethod(MAINTENANCE_METHODS.creditGrant, ['POST']);

registerGetAndPost(AUTO_PAYOUTS_PREFLIGHT_PATH, handlePayoutPreflight);
router.post(AUTO_PAYOUTS_RUN_PATH, handlePayoutRun);

/**
 * Answers a maintenance path that no route matched.
 *
 * The access check runs first, deliberately. These endpoints answer a wrong secret with
 * 404 so they stay undiscoverable, and a 405 placed ahead of the check would advertise both
 * the existence of the endpoint and its verb to anyone who guessed the URL -- which is the
 * one thing the 404-on-wrong-secret rule exists to prevent. Authorising first keeps
 * "unauthenticated" and "unauthorised" answering exactly as they did before, and only lets a
 * caller who has already proved they hold the secret learn which verb was wanted.
 *
 * Requests that reach the app and match nothing still fall through to the ordinary 404.
 */
router.use((req, res, next) => {
    if (!req.path.startsWith('/api/maintenance')) return next();
    if (!enforceAccess(req, res)) return;

    const allowed = methodsFor(req.path);
    if (!allowed) return next();

    const verbs = [...allowed, 'OPTIONS'];
    res.set('Allow', verbs.join(', '));
    // Answered 200 rather than 204 on purpose: a 204 must carry no body, and the body-less
    // response drops the very `Allow` header this exists to publish, so the discovery
    // request answered without the information it was asked for.
    if (req.method === 'OPTIONS') {
        return res.status(200).json({ ok: true, allowed: verbs });
    }
    if (allowed.includes(req.method)) return next();

    return res.status(405).json({
        error: `${req.method} is not allowed for this endpoint.`,
        allowed: verbs,
        hint: `Use ${allowed.join(' or ')} with ${req.path}.`,
    });
});

// ---------------------------------------------------------------------------
// Automatic crypto payouts
// ---------------------------------------------------------------------------

/**
 * Reports whether automatic payouts could run, and why not if they cannot.
 *
 * Separate from the run itself because the operator's first question is always "is this
 * switched on and configured", and that is a different question from "did it send". It
 * touches no user data, so it is safe to poll while setting things up.
 */
function handlePayoutPreflight(req, res) {
    if (!enforceAccess(req, res)) return;
    return res.json({ ok: true, preflight: autoPayouts.preflight() });
}

/**
 * Claims and sends the eligible crypto withdrawals.
 *
 * `dryRun` is the default and it is not a formality. This endpoint moves real money to
 * third-party wallet addresses with no human reading each one, so the safe reading of a
 * request must be "tell me what you would do". A run that actually sends has to be asked for
 * explicitly, and the response reports per-withdrawal what was claimed, sent, skipped, or
 * left in an unknown state -- because a run that reported only a count could not tell an
 * operator whether a silent failure had left a user waiting.
 *
 * PayPal and Venmo withdrawals are never in scope. NOWPayments cannot pay either, and the
 * claim query filters on `payment_method = 'crypto'`, so they stay with the operator no
 * matter what this endpoint is asked to do.
 */
async function handlePayoutRun(req, res) {
    if (!enforceAccess(req, res)) return;

    // Every other async handler here is wrapped, and this one has to be too. Express 4 does
    // not attach a rejection handler to a handler's returned promise, so a throw below
    // escapes as an unhandled rejection: on the Node this app runs, that terminates the
    // process rather than failing one request, taking deposits and payouts down with it.
    //
    // The throws are not hypothetical. `claimPayoutCandidates` rethrows a failed transaction
    // and the queue listing is an ordinary query, so a dropped database connection is enough.
    // `submitClaimedPayouts` swallows provider failures by design, but the writes that record
    // or release a claim are not inside that protection, so it can reject after the provider
    // has already taken the batch.
    try {
        const preflight = autoPayouts.preflight();
        if (!preflight.ready) {
            // Reported as 409 rather than attempted. A run without the IPN secret would send
            // money the app could never learn had arrived, and one without credentials would
            // fail after the rows had already been claimed.
            return res.status(409).json({
                ok: false,
                error: 'Automatic payouts are not ready to run.',
                preflight
            });
        }

        const dryRun = req.body?.dryRun !== false;
        const limit = Math.min(Math.max(Number(req.body?.limit) || 10, 1), 50);

        if (dryRun) {
            // Claims nothing, so this is a count of what is waiting rather than a preview of
            // specific rows: the real candidate list depends on the claim, and claiming would
            // hold rows the operator then has to release.
            const pending = await listCryptoPayoutQueue(limit);
            return res.json({
                ok: true,
                dryRun: true,
                preflight,
                queued: pending.length,
                withdrawals: pending,
                hint: 'Send with {"dryRun": false} to claim and send these.'
            });
        }

        const { claimed, skipped } = await autoPayouts.claimPayoutCandidates({
            limit,
            convertToCoin: autoPayouts.usdToCoin
        });
        const outcome = await autoPayouts.submitClaimedPayouts(claimed);

        // One line per withdrawal, so a run that reports only a count cannot leave an operator
        // wondering whether a silent failure left a user waiting.
        console.log(`Payout run: ${claimed.length} claimed, ${outcome.submitted} submitted, ` +
            `${outcome.released} released, ${outcome.uncertain} uncertain` +
            (outcome.error ? `, error: ${outcome.error}` : ''));

        return res.json({
            ok: true,
            dryRun: false,
            preflight,
            claimed: claimed.length,
            submitted: outcome.submitted,
            batchId: outcome.batchId,
            // The number that matters most: rows whose fate the provider has not confirmed.
            // They stay claimed on purpose and are listed for the operator to reconcile.
            uncertain: outcome.uncertain,
            skipped,
            // Per-withdrawal verdict, so the operator can see which rows were sent, released,
            // or held -- and why.
            outcomes: outcome.outcomes || [],
            // The provider's own words, when it refused. A bare "NOWPayments /v1/payout returned
            // 400." says the batch was refused and nothing else; the useful part is the sentence
            // naming what would work, which is exactly what an operator needs to fix the row.
            ...(outcome.providerMessage ? { providerMessage: outcome.providerMessage } : {}),
            ...(outcome.error ? { error: outcome.error } : {})
        });
    } catch (error) {
        // Not a clean refusal. A failure after the claim may have left rows held, and the
        // operator has to be told that, because "check the dashboard" is the only correct
        // next step and nothing else in the response would say so.
        console.error('Automatic payout run failed:', error.message);
        return res.status(500).json({
            ok: false,
            error: 'The payout run could not complete.',
            detail: 'Any withdrawals already claimed may still be held. Check `npm run withdrawals -- list` before running again.',
        });
    }
}

/** The crypto withdrawals currently waiting to be sent, for the dry run. */
async function listCryptoPayoutQueue(limit) {
    const result = await pool.query(
        `SELECT w.id, w.amount, w.payment_address, w.asset_code, w.network, w.status,
                w.payout_status, w.created_at
         FROM withdrawals w
         WHERE w.status = 'pending'
           AND w.payment_method = 'crypto'
           AND w.payout_status IS NULL
         ORDER BY w.created_at ASC
         LIMIT $1`,
        [limit]
    );
    return result.rows;
}

// No second registration for the payout paths: they were declared with the block above, and
// re-declaring `payoutPreflight` here with `['GET']` would contradict the route registered on
// GET *and* POST. The registry unions overlapping patterns, so today it only widens the entry
// back out -- but the whole point of the table is that the verb list cannot drift from the
// routes, and a narrower second declaration is exactly that drift waiting to be tightened.

// ---------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------

module.exports = router;
module.exports.routePath = RECONCILE_PATH;
module.exports.ipnDiagnosticsPath = IPN_DIAGNOSTICS_PATH;
module.exports.withdrawalsPath = WITHDRAWALS_PATH;
module.exports.secretsMatch = secretsMatch;
module.exports.callerAllowed = callerAllowed;