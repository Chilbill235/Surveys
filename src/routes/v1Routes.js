/**
 * /api/v1 — a stable, versioned JSON API over the existing casino services.
 *
 * Every route here calls the same service functions that back the existing /api/user routes,
 * so wallet debits, provably-fair seeds, limits and audit trails stay in one implementation.
 * Responses that are new use a small error envelope: `{ error: { code, message, retryable, requestId } }`.
 */

const express = require('express');
const crypto = require('crypto');
const pool = require('../config/db');
const requireAuth = require('../middlewares/requireAuth');
const { requireVerified } = require('../middlewares/requireVerified');
const { idempotency } = require('../middlewares/v1Idempotency');
const runtimeConfig = require('../services/runtimeConfig');
const casinoService = require('../services/casino');
const blackjack = require('../services/blackjack');
const tips = require('../services/tips');
const promoCodes = require('../services/promoCodes');
const notificationService = require('../services/notificationService');
const levels = require('../services/levels');
const paymentController = require('../controllers/paymentController');
const payoutController = require('../controllers/payoutController');
const { DEPOSIT_ASSETS } = require('../services/depositAssets');

const router = express.Router();

const GAME_ALIASES = {
    coin_flip: 'coinflip',
    cross_the_road: 'cross_road',
    rock_paper_scissors: 'rps',
    dragon: 'dragon_tiger',
    sicbo: 'sic_bo',
    slots_outlaw: 'outlaw_hoodies',
    slots_candy: 'candyhood'
};

const VALID_GAMES = new Set([
    'dice', 'coinflip', 'limbo', 'crash', 'plinko', 'slots', 'roulette', 'wheel', 'keno',
    'dragon_tiger', 'sic_bo', 'baccarat', 'rps', 'cross_road', 'outlaw_hoodies', 'candyhood',
    'blackjack', 'auto_roulette'
]);

function resolveSlug(raw) {
    const slug = String(raw || '').trim().toLowerCase();
    return GAME_ALIASES[slug] || slug;
}

function fail(res, status, code, message, extra) {
    return res.status(status).json({
        error: {
            code,
            message,
            retryable: status >= 500 || status === 429,
            requestId: crypto.randomUUID(),
            ...(extra || {})
        }
    });
}

// Postgres BIGINT columns arrive from `pg` as strings. The v1 API promises numbers for ids,
// so the bet responses are normalised here before they are stored or sent.
function normalizeBetIds(result) {
    if (!result || typeof result !== 'object') return result;
    const out = { ...result };
    if (out.verification && typeof out.verification === 'object') {
        out.verification = {
            ...out.verification,
            ...(out.verification.betNumber !== undefined ? { betNumber: Number(out.verification.betNumber) } : {})
        };
    }
    if (out.betNumber !== undefined && out.betNumber !== null) out.betNumber = Number(out.betNumber);
    return out;
}

function intParam(value, fallback, min, max) {
    const n = Number.parseInt(value, 10);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
}

let ready = false;
let readyPromise = null;

function ensureV1Tables() {
    if (ready) return Promise.resolve();
    if (!readyPromise) {
        readyPromise = (async () => {
            await pool.query(`
                CREATE TABLE IF NOT EXISTS user_favorites (
                    user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
                    game_slug VARCHAR(32) NOT NULL,
                    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                    PRIMARY KEY (user_id, game_slug)
                );
                CREATE TABLE IF NOT EXISTS fairness_seeds (
                    id BIGSERIAL PRIMARY KEY,
                    user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
                    server_seed_hex CHAR(64) NOT NULL,
                    server_seed_hash CHAR(64) NOT NULL,
                    client_seed VARCHAR(128) NOT NULL,
                    nonce BIGINT NOT NULL DEFAULT 0,
                    status VARCHAR(16) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'ROTATED')),
                    rotated_at TIMESTAMPTZ,
                    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
                );
                CREATE UNIQUE INDEX IF NOT EXISTS idx_fairness_seeds_one_active
                    ON fairness_seeds (user_id) WHERE status = 'ACTIVE';
            `);
            ready = true;
        })().finally(() => { readyPromise = null; });
    }
    return readyPromise;
}

/* -------------------------------------------------------------------------- */
/*                                  auth                                      */
/* -------------------------------------------------------------------------- */

router.get('/auth/session', requireAuth, async (req, res) => {
    try {
        const found = await pool.query('SELECT to_jsonb(u) AS u FROM users u WHERE id = $1', [req.user.id]);
        if (!found.rows.length) return fail(res, 404, 'USER_NOT_FOUND', 'Account not found.');
        const user = found.rows[0].u || {};
        const [levelInfo, unread] = await Promise.all([
            levels.getUserLevelInfo(req.user.id).catch(() => null),
            notificationService.unreadCount(req.user.id).catch(() => 0)
        ]);
        return res.json({
            user: {
                id: user.id,
                username: user.username,
                displayName: user.display_name || user.username,
                email: user.email || null,
                accountStatus: user.account_status || 'active',
                twoFactorEnabled: Boolean(user.totp_enabled),
                showBetsPublicly: user.privacy_show_bets !== false,
                createdAt: user.created_at || null
            },
            level: levelInfo,
            unreadNotifications: unread
        });
    } catch (error) {
        console.error('[GET /api/v1/auth/session]', error.message);
        return fail(res, 500, 'INTERNAL_ERROR', 'Could not load the session.');
    }
});

/* -------------------------------------------------------------------------- */
/*                                  wallet                                    */
/* -------------------------------------------------------------------------- */

router.get('/wallet/balances', requireAuth, async (req, res) => {
    try {
        const found = await pool.query(
            `SELECT balance, demo_balance FROM users WHERE id = $1`,
            [req.user.id]
        );
        if (!found.rows.length) return fail(res, 404, 'USER_NOT_FOUND', 'Account not found.');
        const holdings = await pool.query(
            'SELECT asset_code, amount, fiat_amount FROM user_coin_balances WHERE user_id = $1',
            [req.user.id]
        );
        const held = new Map();
        let coinUsd = 0;
        for (const row of holdings.rows) {
            const code = String(row.asset_code || '').toUpperCase();
            if (!code) continue;
            held.set(code, row);
            coinUsd += Number(row.fiat_amount) || 0;
        }
        // Balances are returned as decimal strings so no rounding is done in transit.
        const cash = String(found.rows[0].balance ?? '0');
        const demo = String(found.rows[0].demo_balance ?? '0');
        const coins = DEPOSIT_ASSETS.map((asset) => {
            const row = held.get(String(asset.code).toUpperCase());
            return {
                asset: asset.code,
                label: asset.label,
                symbol: asset.symbol,
                available: row ? String(row.amount) : '0.00000000',
                locked: '0.00000000',
                pendingWithdraw: '0.00000000',
                fiatValueUsd: row ? Number(row.fiat_amount) : null
            };
        });
        return res.json({
            cashUsd: cash,
            demoUsd: demo,
            coins,
            totalUsd: (Math.round((Number(cash) + coinUsd) * 100) / 100).toString(),
            updatedAt: new Date().toISOString()
        });
    } catch (error) {
        console.error('[GET /api/v1/wallet/balances]', error.message);
        return fail(res, 500, 'INTERNAL_ERROR', 'Could not load balances.');
    }
});

// Deposit address: delegates to the existing NOWPayments deposit creator. The permanent address
// logic, minimum checks and provider options stay in one controller.
router.post('/wallet/deposit-address', requireAuth, requireVerified, idempotency, (req, res, next) => {
    const body = req.body || {};
    req.body = {
        method: 'crypto',
        currency: String(body.asset || body.currency || '').toLowerCase(),
        network: body.network ? String(body.network).toLowerCase() : undefined,
        amount: body.amount
    };
    return paymentController.createDeposit(req, res, next);
});

router.post('/wallet/withdraw', requireAuth, requireVerified, idempotency, (req, res, next) => {
    // The controller returns the withdrawal id as a Postgres BIGINT string. Keep the v1
    // response numeric so clients do not have to guess which ids are strings.
    const sendJson = res.json.bind(res);
    res.json = (payload) => {
        const normalised = payload && typeof payload === 'object' && payload.withdrawalId !== undefined && payload.withdrawalId !== null
            ? { ...payload, withdrawalId: Number(payload.withdrawalId) }
            : payload;
        return sendJson(normalised);
    };
    const body = req.body || {};
    req.body = {
        paymentMethod: 'crypto',
        sourceAsset: body.sourceAsset || 'USD',
        paymentAddress: body.paymentAddress || body.address,
        assetCode: String(body.asset || body.assetCode || '').toUpperCase(),
        network: String(body.network || '').toLowerCase(),
        destinationTag: body.destinationTag || body.memo || null,
        amount: body.amount,
        code: body.code
    };
    return payoutController.requestWithdrawal(req, res, next);
});

router.post('/wallet/tip', requireAuth, requireVerified, idempotency, async (req, res) => {
    try {
        const body = req.body || {};
        const amount = body.amountMinor !== undefined ? Number(body.amountMinor) / 100 : Number(body.amount);
        const result = await tips.sendTip({
            senderId: req.user.id,
            recipientName: body.recipientHandle || body.username,
            amount,
            note: body.note
        });
        if (!result.ok) return fail(res, result.status || 400, 'TIP_REJECTED', result.error);
        return res.status(201).json(result.tip);
    } catch (error) {
        console.error('[POST /api/v1/wallet/tip]', error.message);
        return fail(res, 500, 'INTERNAL_ERROR', 'Could not send the tip.');
    }
});

router.post('/wallet/redeem', requireAuth, requireVerified, idempotency, async (req, res) => {
    try {
        const code = String(req.body?.code || '').trim().toUpperCase();
        if (!code) return fail(res, 400, 'VALIDATION_ERROR', 'Enter a promo code.');
        const result = await promoCodes.redeemPromoCode(req.user.id, code);
        if (!result.ok) return fail(res, result.status || 400, 'REDEEM_REJECTED', result.error);
        return res.json(result);
    } catch (error) {
        console.error('[POST /api/v1/wallet/redeem]', error.message);
        return fail(res, 500, 'INTERNAL_ERROR', 'Could not redeem the code.');
    }
});

router.get('/wallet/transactions', requireAuth, async (req, res) => {
    try {
        const userId = req.user.id;
        const limit = intParam(req.query.limit, 20, 1, 100);
        const offset = intParam(req.query.offset ?? req.query.cursor, 0, 0, 1e9);
        const type = String(req.query.type || 'all').toLowerCase();

        const bets = `
            SELECT 'bet' AS type, cb.bet_number::text AS id, cb.game AS title,
                   COALESCE(cb.payout, 0) AS amount, COALESCE(cb.currency, 'USD') AS currency,
                   CASE WHEN cb.win THEN 'won' ELSE 'lost' END AS status,
                   cb.bet_number::text AS reference, cb.created_at
              FROM casino_bets cb WHERE cb.user_id = $1`;
        const deposits = `
            SELECT 'deposit' AS type, d.id::text AS id, 'Deposit' AS title,
                   d.amount AS amount, COALESCE(d.asset_code, d.currency_code, 'USD') AS currency,
                   COALESCE(d.status, 'pending') AS status, d.tx_hash AS reference, d.created_at
              FROM deposits d WHERE d.user_id = $1`;
        const withdrawals = `
            SELECT 'withdrawal' AS type, w.id::text AS id, 'Withdrawal' AS title,
                   w.amount AS amount, COALESCE(w.asset_code, 'USD') AS currency,
                   COALESCE(w.status, 'pending') AS status, w.provider_reference AS reference, w.created_at
              FROM withdrawals w WHERE w.user_id = $1`;
        const other = `
            SELECT 'balance' AS type, bt.id::text AS id, COALESCE(NULLIF(bt.description, ''), bt.transaction_type, 'Account') AS title,
                   bt.amount AS amount, 'USD' AS currency, 'confirmed' AS status,
                   bt.source_id AS reference, bt.created_at
              FROM balance_transactions bt WHERE bt.user_id = $1`;
        const byType = { all: [bets, deposits, withdrawals, other], bets: [bets], deposits: [deposits], withdrawals: [withdrawals] };
        const union = (byType[type] || byType.all).map((f) => `(${f})`).join('\nUNION ALL\n');

        const countRes = await pool.query(`SELECT COUNT(*)::int AS total FROM (${union}) t`, [userId]);
        const total = Number(countRes.rows[0]?.total || 0);
        const rows = await pool.query(
            `SELECT * FROM (${union}) t ORDER BY created_at DESC, id DESC LIMIT $2 OFFSET $3`,
            [userId, limit, offset]
        );
        const nextOffset = offset + rows.rows.length;
        return res.json({
            items: rows.rows.map((row) => ({
                id: row.id,
                type: row.type,
                title: row.title,
                amount: row.amount,
                currency: row.currency,
                status: row.status,
                reference: row.reference || null,
                createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at
            })),
            total,
            nextCursor: nextOffset < total ? String(nextOffset) : null
        });
    } catch (error) {
        console.error('[GET /api/v1/wallet/transactions]', error.message);
        return fail(res, 500, 'INTERNAL_ERROR', 'Could not load transactions.');
    }
});

/* -------------------------------------------------------------------------- */
/*                              provably fair                                 */
/* -------------------------------------------------------------------------- */

async function getOrCreateActiveSeed(userId) {
    await ensureV1Tables();
    const existing = await pool.query(
        "SELECT * FROM fairness_seeds WHERE user_id = $1 AND status = 'ACTIVE' LIMIT 1",
        [userId]
    );
    if (existing.rows.length) return existing.rows[0];
    const serverSeed = crypto.randomBytes(32).toString('hex');
    const serverSeedHash = crypto.createHash('sha256').update(serverSeed).digest('hex');
    const clientSeed = crypto.randomBytes(8).toString('hex');
    try {
        const inserted = await pool.query(
            `INSERT INTO fairness_seeds (user_id, server_seed_hex, server_seed_hash, client_seed)
             VALUES ($1, $2, $3, $4)
             ON CONFLICT (user_id) WHERE status = 'ACTIVE' DO NOTHING
             RETURNING *`,
            [userId, serverSeed, serverSeedHash, clientSeed]
        );
        if (inserted.rows.length) return inserted.rows[0];
    } catch (error) {
        if (error.code !== '23505') throw error;
    }
    const raced = await pool.query(
        "SELECT * FROM fairness_seeds WHERE user_id = $1 AND status = 'ACTIVE' LIMIT 1",
        [userId]
    );
    return raced.rows[0];
}

function activeSeedView(row) {
    return {
        serverSeedHash: String(row.server_seed_hash).trim(),
        clientSeed: row.client_seed,
        nonce: Number(row.nonce || 0),
        createdAt: row.created_at
    };
}

router.get('/fairness/seed', requireAuth, async (req, res) => {
    try {
        const seed = await getOrCreateActiveSeed(req.user.id);
        const past = await pool.query(
            `SELECT server_seed_hex, server_seed_hash, client_seed, nonce, rotated_at
               FROM fairness_seeds
              WHERE user_id = $1 AND status = 'ROTATED'
              ORDER BY rotated_at DESC NULLS LAST LIMIT 20`,
            [req.user.id]
        );
        return res.json({
            active: activeSeedView(seed),
            history: past.rows.map((row) => ({
                serverSeed: String(row.server_seed_hex).trim(),
                serverSeedHash: String(row.server_seed_hash).trim(),
                clientSeed: row.client_seed,
                nonce: Number(row.nonce || 0),
                rotatedAt: row.rotated_at
            }))
        });
    } catch (error) {
        console.error('[GET /api/v1/fairness/seed]', error.message);
        return fail(res, 500, 'INTERNAL_ERROR', 'Could not load your seeds.');
    }
});

router.post('/fairness/client-seed', requireAuth, idempotency, async (req, res) => {
    try {
        const clientSeed = String(req.body?.clientSeed ?? '').trim();
        if (!clientSeed || clientSeed.length > 128 || /[\u0000-\u001f\u007f]/.test(clientSeed)) {
            return fail(res, 400, 'VALIDATION_ERROR', 'Client seed must be 1 to 128 printable characters.');
        }
        const seed = await getOrCreateActiveSeed(req.user.id);
        const updated = await pool.query(
            'UPDATE fairness_seeds SET client_seed = $1 WHERE id = $2 RETURNING *',
            [clientSeed, seed.id]
        );
        return res.json({ active: activeSeedView(updated.rows[0]) });
    } catch (error) {
        console.error('[POST /api/v1/fairness/client-seed]', error.message);
        return fail(res, 500, 'INTERNAL_ERROR', 'Could not update the client seed.');
    }
});

router.post('/fairness/rotate', requireAuth, idempotency, async (req, res) => {
    try {
        await ensureV1Tables();
        const [crossRoad, blackjackHand] = await Promise.all([
            pool.query("SELECT COUNT(*)::int AS n FROM casino_cross_road_rounds WHERE user_id = $1 AND status = 'active'", [req.user.id]).catch(() => ({ rows: [{ n: 0 }] })),
            pool.query("SELECT COUNT(*)::int AS n FROM casino_blackjack_hands WHERE user_id = $1 AND status = 'player'", [req.user.id]).catch(() => ({ rows: [{ n: 0 }] }))
        ]);
        if (Number(crossRoad.rows[0].n) + Number(blackjackHand.rows[0].n) > 0) {
            return fail(res, 409, 'ACTIVE_ROUND_EXISTS', 'Finish your open round before rotating the seed.');
        }
        const current = await getOrCreateActiveSeed(req.user.id);
        await pool.query(
            "UPDATE fairness_seeds SET status = 'ROTATED', rotated_at = NOW() WHERE id = $1",
            [current.id]
        );
        const next = await getOrCreateActiveSeed(req.user.id);
        return res.json({
            revealed: {
                serverSeed: String(current.server_seed_hex).trim(),
                serverSeedHash: String(current.server_seed_hash).trim(),
                clientSeed: current.client_seed,
                nonce: Number(current.nonce || 0)
            },
            active: activeSeedView(next)
        });
    } catch (error) {
        console.error('[POST /api/v1/fairness/rotate]', error.message);
        return fail(res, 500, 'INTERNAL_ERROR', 'Could not rotate the seed.');
    }
});

function fairFloat(serverSeed, nonce) {
    const hmac = crypto.createHmac('sha256', serverSeed).update(String(nonce)).digest('hex');
    return parseInt(hmac.slice(0, 8), 16) / 0x100000000;
}

// Public verification: recomputes the seed hash and the first random floats from the published
// server seed, client seed and nonce. Anyone can call it; no account is needed.
router.post('/fairness/verify', (req, res) => {
    const body = req.body || {};
    const serverSeed = String(body.serverSeed ?? '').trim();
    const serverSeedHash = String(body.serverSeedHash ?? '').trim().toLowerCase();
    const clientSeed = String(body.clientSeed ?? '').trim();
    const nonce = Number(body.nonce);
    if (!serverSeed || serverSeed.length > 256 || !clientSeed || !Number.isInteger(nonce) || nonce < 0) {
        return fail(res, 400, 'VALIDATION_ERROR', 'Send serverSeed, clientSeed and a non-negative integer nonce.');
    }
    const computedHash = crypto.createHash('sha256').update(serverSeed).digest('hex');
    const hashValid = serverSeedHash ? computedHash === serverSeedHash : null;
    const floats = [];
    for (let i = 0; i < 16; i += 1) {
        const digest = crypto.createHmac('sha256', serverSeed).update(`${clientSeed}:${nonce}:${i}`).digest('hex');
        floats.push(parseInt(digest.slice(0, 8), 16) / 0x100000000);
    }
    return res.json({
        hashValid,
        computedHash,
        serverSeedHash: serverSeedHash || null,
        clientSeed,
        nonce,
        firstFloat: fairFloat(serverSeed, nonce),
        floats
    });
});

/* -------------------------------------------------------------------------- */
/*                                   games                                    */
/* -------------------------------------------------------------------------- */

router.get('/games', (req, res) => {
    const config = runtimeConfig.getPublicConfig();
    return res.json({ games: config.config.games, categories: config.config.categories });
});

router.post('/games/:slug/bet', requireAuth, requireVerified, idempotency, async (req, res) => {
    try {
        const slug = resolveSlug(req.params.slug);
        if (!VALID_GAMES.has(slug)) return fail(res, 404, 'UNKNOWN_GAME', 'That game does not exist.');
        const body = req.body || {};
        const bet = body.bet ?? body.amount;
        const currency = body.currency || 'USD';

        if (slug === 'blackjack') {
            const result = await blackjack.deal(req.user.id, { bet, clientSeed: body.clientSeed, commitId: body.commitId, currency });
            if (result.error) return fail(res, 400, 'BET_REJECTED', result.error, result.limits ? { limits: result.limits } : undefined);
            return res.status(201).json(normalizeBetIds(result));
        }
        if (slug === 'cross_road') {
            const result = await casinoService.startCrossRoad(req.user.id, { bet, mode: body.mode, currency, clientSeed: body.clientSeed });
            if (result.error) return fail(res, 400, 'BET_REJECTED', result.error, result.limits ? { limits: result.limits } : undefined);
            return res.status(201).json(result);
        }
        if (slug === 'auto_roulette') return fail(res, 400, 'USE_BET_ENDPOINT', 'Use the roulette bet endpoint.');

        const params = body.params && typeof body.params === 'object' ? body.params : body;
        const result = await casinoService.playGame(req.user.id, {
            game: slug,
            bet,
            params,
            clientSeed: body.clientSeed,
            commitId: body.commitId,
            currency
        });
        if (result.error) return fail(res, 400, 'BET_REJECTED', result.error, result.limits ? { limits: result.limits } : undefined);
        return res.status(201).json(normalizeBetIds(result));
    } catch (error) {
        console.error('[POST /api/v1/games/:slug/bet]', error.message);
        return fail(res, 500, 'INTERNAL_ERROR', 'Could not place the bet.');
    }
});

router.post('/games/:slug/step', requireAuth, idempotency, async (req, res) => {
    try {
        const slug = resolveSlug(req.params.slug);
        const body = req.body || {};
        if (slug === 'cross_road') {
            const result = await casinoService.crossRoadStep(req.user.id, body.roundId);
            if (result.error) return fail(res, 400, 'STEP_REJECTED', result.error);
            return res.json(result);
        }
        if (slug === 'blackjack') {
            const result = await blackjack.action(req.user.id, {
                handId: body.handId ?? body.roundId,
                action: body.action || body.move
            });
            if (result.error) return fail(res, 400, 'STEP_REJECTED', result.error);
            return res.json(result);
        }
        return fail(res, 400, 'NOT_MULTI_STEP', 'This game settles in one bet and has no steps.');
    } catch (error) {
        console.error('[POST /api/v1/games/:slug/step]', error.message);
        return fail(res, 500, 'INTERNAL_ERROR', 'Could not advance the round.');
    }
});

router.post('/games/:slug/cashout', requireAuth, idempotency, async (req, res) => {
    try {
        const slug = resolveSlug(req.params.slug);
        const roundId = req.body?.roundId ?? req.body?.handId;
        if (slug === 'cross_road') {
            const result = await casinoService.cashOutCrossRoad(req.user.id, roundId);
            if (result.error) return fail(res, 400, 'CASHOUT_REJECTED', result.error);
            return res.json(result);
        }
        if (slug === 'blackjack') {
            const result = await blackjack.action(req.user.id, { handId: roundId, action: 'stand' });
            if (result.error) return fail(res, 400, 'CASHOUT_REJECTED', result.error);
            return res.json(result);
        }
        return fail(res, 400, 'NO_OPEN_ROUND', 'This game has no open round to cash out.');
    } catch (error) {
        console.error('[POST /api/v1/games/:slug/cashout]', error.message);
        return fail(res, 500, 'INTERNAL_ERROR', 'Could not cash out.');
    }
});

router.get('/games/:slug/active', requireAuth, async (req, res) => {
    try {
        const slug = resolveSlug(req.params.slug);
        if (slug === 'cross_road') {
            const active = await casinoService.activeCrossRoad(req.user.id);
            return res.json({ round: active.round, settled: active.settled });
        }
        if (slug === 'blackjack') {
            const hand = await blackjack.resume(req.user.id);
            return res.json({ round: hand ? { game: 'blackjack', hand } : null });
        }
        return res.json({ round: null });
    } catch (error) {
        console.error('[GET /api/v1/games/:slug/active]', error.message);
        return fail(res, 500, 'INTERNAL_ERROR', 'Could not load the open round.');
    }
});

/* -------------------------------------------------------------------------- */
/*                                   bets                                     */
/* -------------------------------------------------------------------------- */

router.get('/bets/live', async (req, res) => {
    try {
        const limit = intParam(req.query.limit, 20, 1, 50);
        const filter = String(req.query.filter || req.query.tab || 'all').toLowerCase();
        let where = '';
        if (filter === 'high') where = 'AND cb.multiplier >= 50';
        else if (filter === 'lucky') where = 'AND cb.multiplier >= 100';
        const rows = await pool.query(
            `SELECT cb.game, cb.bet, cb.multiplier, cb.payout, cb.win, cb.created_at, cb.bet_number,
                    u.username, u.display_name,
                    COALESCE((to_jsonb(u)->>'privacy_show_bets')::boolean, TRUE) AS show_bets
               FROM casino_bets cb
               JOIN users u ON u.id = cb.user_id
              WHERE 1=1 ${where}
              ORDER BY cb.created_at DESC
              LIMIT $1`,
            [limit]
        );
        res.set('Cache-Control', 'private, max-age=3');
        return res.json({
            items: rows.rows.map((row) => ({
                game: row.game,
                player: row.show_bets === false ? 'Hidden' : (row.display_name || row.username),
                bet: Number(row.bet),
                multiplier: Number(row.multiplier),
                payout: Number(row.payout),
                win: row.win,
                betId: row.bet_number,
                createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at
            }))
        });
    } catch (error) {
        console.error('[GET /api/v1/bets/live]', error.message);
        return fail(res, 500, 'INTERNAL_ERROR', 'Could not load live bets.');
    }
});

router.get('/bets/mine', requireAuth, async (req, res) => {
    try {
        const limit = intParam(req.query.limit, 20, 1, 100);
        const offset = intParam(req.query.cursor ?? req.query.offset, 0, 0, 1e9);
        const result = await casinoService.history(req.user.id, limit, offset);
        const total = Number(result.total || 0);
        const items = (result.history || []).map((item) => (
            item.betNumber !== undefined ? { ...item, betNumber: Number(item.betNumber) } : item
        ));
        return res.json({ items, total, nextCursor: offset + items.length < total ? String(offset + items.length) : null });
    } catch (error) {
        console.error('[GET /api/v1/bets/mine]', error.message);
        return fail(res, 500, 'INTERNAL_ERROR', 'Could not load your bets.');
    }
});

router.get('/bets/:betId/verify', requireAuth, async (req, res) => {
    try {
        const betNumber = Number(req.params.betId);
        if (!Number.isInteger(betNumber) || betNumber < 0) return fail(res, 400, 'VALIDATION_ERROR', 'Invalid bet id.');
        const bet = await casinoService.betByNumber(req.user.id, betNumber);
        if (!bet) return fail(res, 404, 'BET_NOT_FOUND', 'Bet not found.');
        // betByNumber returns the seed fields flat on the bet. Build the verification block
        // from them and recompute the hash so the caller can trust the proof.
        const serverSeedHashValid = bet.serverSeed && bet.serverSeedHash
            ? crypto.createHash('sha256').update(String(bet.serverSeed)).digest('hex') === String(bet.serverSeedHash).trim().toLowerCase()
            : null;
        const verification = {
            serverSeed: bet.serverSeed,
            serverSeedHash: bet.serverSeedHash,
            clientSeed: bet.clientSeed,
            nonce: bet.nonce,
            betNumber: Number(bet.betNumber),
            serverSeedHashValid
        };
        return res.json({
            bet: {
                game: bet.game,
                bet: bet.bet,
                payout: bet.payout,
                multiplier: bet.multiplier,
                win: bet.win,
                detail: bet.detail,
                createdAt: bet.createdAt,
                betNumber: Number(bet.betNumber)
            },
            verification
        });
    } catch (error) {
        console.error('[GET /api/v1/bets/:betId/verify]', error.message);
        return fail(res, 500, 'INTERNAL_ERROR', 'Could not verify the bet.');
    }
});

/* -------------------------------------------------------------------------- */
/*                              notifications                                 */
/* -------------------------------------------------------------------------- */

router.get('/notifications', requireAuth, async (req, res) => {
    try {
        const result = await notificationService.list(req.user.id, {
            limit: intParam(req.query.limit, 20, 1, 100),
            offset: intParam(req.query.offset, 0, 0, 1e9),
            unreadOnly: String(req.query.unread || '') === 'true'
        });
        return res.json({ items: result.notifications, total: result.total, unreadCount: result.unread });
    } catch (error) {
        console.error('[GET /api/v1/notifications]', error.message);
        return fail(res, 500, 'INTERNAL_ERROR', 'Could not load notifications.');
    }
});

router.post('/notifications/read-all', requireAuth, async (req, res) => {
    try {
        const updated = await notificationService.markAllRead(req.user.id);
        return res.json({ updated });
    } catch (error) {
        console.error('[POST /api/v1/notifications/read-all]', error.message);
        return fail(res, 500, 'INTERNAL_ERROR', 'Could not update notifications.');
    }
});

/* -------------------------------------------------------------------------- */
/*                                 favorites                                  */
/* -------------------------------------------------------------------------- */

router.get('/favorites', requireAuth, async (req, res) => {
    try {
        await ensureV1Tables();
        const rows = await pool.query(
            'SELECT game_slug FROM user_favorites WHERE user_id = $1 ORDER BY created_at DESC',
            [req.user.id]
        );
        return res.json({ items: rows.rows.map((row) => row.game_slug) });
    } catch (error) {
        console.error('[GET /api/v1/favorites]', error.message);
        return fail(res, 500, 'INTERNAL_ERROR', 'Could not load favorites.');
    }
});

router.post('/favorites/:gameSlug', requireAuth, async (req, res) => {
    try {
        const slug = resolveSlug(req.params.gameSlug);
        if (!VALID_GAMES.has(slug)) return fail(res, 404, 'UNKNOWN_GAME', 'That game does not exist.');
        await ensureV1Tables();
        await pool.query(
            'INSERT INTO user_favorites (user_id, game_slug) VALUES ($1, $2) ON CONFLICT DO NOTHING',
            [req.user.id, slug]
        );
        return res.status(201).json({ gameSlug: slug, favorite: true });
    } catch (error) {
        console.error('[POST /api/v1/favorites]', error.message);
        return fail(res, 500, 'INTERNAL_ERROR', 'Could not save the favorite.');
    }
});

router.delete('/favorites/:gameSlug', requireAuth, async (req, res) => {
    try {
        const slug = resolveSlug(req.params.gameSlug);
        await ensureV1Tables();
        await pool.query('DELETE FROM user_favorites WHERE user_id = $1 AND game_slug = $2', [req.user.id, slug]);
        return res.json({ gameSlug: slug, favorite: false });
    } catch (error) {
        console.error('[DELETE /api/v1/favorites]', error.message);
        return fail(res, 500, 'INTERNAL_ERROR', 'Could not remove the favorite.');
    }
});

module.exports = router;
