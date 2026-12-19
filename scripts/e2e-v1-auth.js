/**
 * Authenticated end-to-end test for the /api/v1 endpoints against the configured database.
 *
 * Creates two throwaway accounts directly in the database, logs them in through the real
 * /api/auth/login endpoint to get real JWTs, then exercises bet, verify, multi-step rounds,
 * seed rotation, idempotency, tip, redeem, withdraw, notifications and favorites.
 *
 * Safety:
 *  - The spawned server has NOWPAYMENTS_AUTO_PAYOUTS forced off and payout credentials
 *    blanked, so no real payout can leave the platform.
 *  - Both test accounts and every row they created are deleted at the end.
 *
 * Usage: node scripts/e2e-v1-auth.js
 */

const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const path = require('node:path');
require('dotenv').config();
const pool = require('../src/config/db');

const PORT = 3998;
const BASE = `http://127.0.0.1:${PORT}`;
const PASSWORD = 'E2E-Test-Pass-2026!';
const suffix = crypto.randomBytes(4).toString('hex');
const userA = { username: `e2e_${suffix}_a`, email: `e2e-${suffix}-a@example.test` };
const userB = { username: `e2e_${suffix}_b`, email: `e2e-${suffix}-b@example.test` };
const PROMO = `E2E${suffix.toUpperCase()}`;
const idemKeys = [];

let passed = 0;
let failed = 0;
const failures = [];

function check(name, condition, detail) {
    if (condition) {
        passed += 1;
        console.log(`PASS  ${name}`);
    } else {
        failed += 1;
        failures.push(name);
        console.log(`FAIL  ${name}${detail ? ` -- ${detail}` : ''}`);
    }
}

function hashPassword(password) {
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = crypto.scryptSync(password, salt, 64);
    return `scrypt$${salt}$${hash.toString('hex')}`;
}

async function call(method, route, { token, body, headers = {} } = {}) {
    const h = { Accept: 'application/json', ...headers };
    if (body !== undefined) h['Content-Type'] = 'application/json';
    if (token) h.Authorization = `Bearer ${token}`;
    const res = await fetch(`${BASE}${route}`, {
        method,
        headers: h,
        body: body !== undefined ? JSON.stringify(body) : undefined
    });
    let json = null;
    try { json = await res.json(); } catch { json = null; }
    return { status: res.status, json, headers: res.headers };
}

function idem(key) {
    if (!idemKeys.includes(key)) idemKeys.push(key);
    return { 'Idempotency-Key': key };
}

async function waitForServer(timeoutMs = 30000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        try {
            const res = await fetch(`${BASE}/api/v1/config`);
            if (res.ok) return true;
        } catch { /* not up yet */ }
        await new Promise((r) => setTimeout(r, 400));
    }
    return false;
}

async function createUser(user, balance) {
    const inserted = await pool.query(
        `INSERT INTO users (username, email, password_hash, balance, email_verified_at,
                            kyc_status, kyc_verified_at, withdrawal_code_required, token_version)
         VALUES ($1, $2, $3, $4, NOW(), 'verified', NOW(), false, 0)
         RETURNING id`,
        [user.username, user.email, hashPassword(PASSWORD), balance]
    );
    return Number(inserted.rows[0].id);
}

async function cleanup(userIds) {
    try {
        if (idemKeys.length) {
            await pool.query('DELETE FROM idempotency_keys WHERE key = ANY($1::text[])', [idemKeys]);
        }
        await pool.query('DELETE FROM promo_redemptions WHERE user_id = ANY($1::int[])', [userIds]);
        await pool.query('DELETE FROM promo_codes WHERE code = $1', [PROMO]);
        await pool.query('DELETE FROM balance_transactions WHERE user_id = ANY($1::int[])', [userIds]);
        await pool.query('DELETE FROM withdrawals WHERE user_id = ANY($1::int[])', [userIds]);
        await pool.query('DELETE FROM deposits WHERE user_id = ANY($1::int[])', [userIds]);
        await pool.query('DELETE FROM users WHERE id = ANY($1::int[])', [userIds]);
        console.log('Cleanup: test accounts and rows deleted.');
    } catch (error) {
        console.error('Cleanup failed:', error.message);
    }
}

async function main() {
    console.log(`Using test accounts ${userA.username}, ${userB.username} and promo ${PROMO}.`);
    const idA = await createUser(userA, 500);
    const idB = await createUser(userB, 500);
    await pool.query(
        `INSERT INTO promo_codes (code, amount, max_uses, active) VALUES ($1, 5, 5, true)`,
        [PROMO]
    );

    const server = spawn(process.execPath, ['server.js'], {
        cwd: path.resolve(__dirname, '..'),
        env: {
            ...process.env,
            PORT: String(PORT),
            NOWPAYMENTS_AUTO_PAYOUTS: 'false',
            NOWPAYMENTS_API_KEY: '',
            NOWPAYMENTS_EMAIL: '',
            NOWPAYMENTS_PASSWORD: '',
            NOWPAYMENTS_PAYOUT_PROXY: ''
        },
        stdio: ['ignore', 'pipe', 'pipe']
    });
    let serverLog = '';
    server.stdout.on('data', (d) => { serverLog += d.toString(); });
    server.stderr.on('data', (d) => { serverLog += d.toString(); });

    try {
        const up = await waitForServer();
        if (!up) {
            console.error('Server did not start.\n', serverLog.slice(-3000));
            process.exitCode = 1;
            return;
        }

        // --- auth ---
        const loginA = await call('POST', '/api/auth/login', { body: { identifier: userA.username, password: PASSWORD } });
        check('POST /api/auth/login (A) returns a token', loginA.status === 200 && typeof loginA.json?.token === 'string', `status ${loginA.status} ${JSON.stringify(loginA.json)}`);
        const tokenA = loginA.json?.token;

        const loginB = await call('POST', '/api/auth/login', { body: { identifier: userB.username, password: PASSWORD } });
        check('POST /api/auth/login (B) returns a token', loginB.status === 200 && typeof loginB.json?.token === 'string', `status ${loginB.status}`);
        const tokenB = loginB.json?.token;

        const unauth = await call('GET', '/api/v1/auth/session');
        check('GET /api/v1/auth/session without token is 401', unauth.status === 401);

        const session = await call('GET', '/api/v1/auth/session', { token: tokenA });
        check('GET /api/v1/auth/session returns the account', session.status === 200 && session.json?.user?.username === userA.username && session.json?.user?.twoFactorEnabled === false, `status ${session.status}`);

        const bal0 = await call('GET', '/api/v1/wallet/balances', { token: tokenA });
        check('GET /api/v1/wallet/balances shows starting cash', bal0.status === 200 && Number(bal0.json?.cashUsd) === 500 && Array.isArray(bal0.json?.coins), `status ${bal0.status} cash ${bal0.json?.cashUsd}`);

        // --- provably fair ---
        const seed0 = await call('GET', '/api/v1/fairness/seed', { token: tokenA });
        check('GET /api/v1/fairness/seed creates an active seed', seed0.status === 200 && /^[a-f0-9]{64}$/.test(seed0.json?.active?.serverSeedHash || ''), `status ${seed0.status}`);
        const initialHash = seed0.json?.active?.serverSeedHash;

        const csKey = idem(`e2e-${suffix}-client-seed`);
        const cs1 = await call('POST', '/api/v1/fairness/client-seed', { token: tokenA, body: { clientSeed: 'e2e-client-seed' }, headers: csKey });
        check('POST /api/v1/fairness/client-seed updates the seed', cs1.status === 200 && cs1.json?.active?.clientSeed === 'e2e-client-seed', `status ${cs1.status}`);
        const cs2 = await call('POST', '/api/v1/fairness/client-seed', { token: tokenA, body: { clientSeed: 'e2e-client-seed' }, headers: csKey });
        check('Idempotent replay returns the stored response', cs2.status === 200 && cs2.headers.get('x-idempotent-replay') === 'true' && cs2.json?.active?.clientSeed === 'e2e-client-seed', `status ${cs2.status} replay ${cs2.headers.get('x-idempotent-replay')}`);
        const csConflict = await call('POST', '/api/v1/fairness/client-seed', { token: tokenA, body: { clientSeed: 'different-seed' }, headers: csKey });
        check('Same idempotency key with a different body is 409', csConflict.status === 409 && csConflict.json?.error?.code === 'IDEMPOTENCY_KEY_REUSED', `status ${csConflict.status}`);

        // --- single bet (dice) + idempotency + verify ---
        const betKey = idem(`e2e-${suffix}-dice`);
        const dice1 = await call('POST', '/api/v1/games/dice/bet', { token: tokenA, body: { bet: 1, params: { target: 50 }, clientSeed: 'e2e-client-seed' }, headers: betKey });
        check('POST /api/v1/games/dice/bet settles a bet', dice1.status === 201 && dice1.json?.game === 'dice' && Number.isInteger(dice1.json?.verification?.betNumber), `status ${dice1.status} ${JSON.stringify(dice1.json)?.slice(0, 300)}`);
        const betNumber = dice1.json?.verification?.betNumber;

        const dice2 = await call('POST', '/api/v1/games/dice/bet', { token: tokenA, body: { bet: 1, params: { target: 50 }, clientSeed: 'e2e-client-seed' }, headers: betKey });
        const betsAfterReplay = await call('GET', '/api/v1/bets/mine?limit=100', { token: tokenA });
        check('Idempotent bet retry replays the same bet without a second wager', dice2.status === 201 && dice2.headers.get('x-idempotent-replay') === 'true' && dice2.json?.verification?.betNumber === betNumber && betsAfterReplay.json?.total === 1, `status ${dice2.status} replay ${dice2.headers.get('x-idempotent-replay')} total ${betsAfterReplay.json?.total}`);

        const verify = await call('GET', `/api/v1/bets/${betNumber}/verify`, { token: tokenA });
        check('GET /api/v1/bets/:betId/verify recomputes a valid seed hash', verify.status === 200 && verify.json?.verification?.serverSeedHashValid === true, `status ${verify.status}`);

        // --- alias + coinflip ---
        const coin = await call('POST', '/api/v1/games/coin_flip/bet', { token: tokenA, body: { bet: 1, params: { side: 'heads' } } });
        check('POST /api/v1/games/coin_flip/bet resolves the slug alias', coin.status === 201 && coin.json?.game === 'coinflip', `status ${coin.status} ${JSON.stringify(coin.json)?.slice(0, 200)}`);

        // --- blackjack deal + stand + active ---
        // A natural blackjack settles at deal, so the open-hand checks only run when the deal is live.
        let bj = await call('POST', '/api/v1/games/blackjack/bet', { token: tokenA, body: { bet: 1 } });
        for (let attempt = 0; attempt < 4 && bj.status === 201 && bj.json?.status !== 'player'; attempt += 1) {
            bj = await call('POST', '/api/v1/games/blackjack/bet', { token: tokenA, body: { bet: 1 } });
        }
        check('POST /api/v1/games/blackjack/bet returns a hand id', bj.status === 201 && Number.isInteger(bj.json?.handId), `status ${bj.status} ${JSON.stringify(bj.json)?.slice(0, 300)}`);
        if (bj.status === 201 && Number.isInteger(bj.json?.handId) && bj.json?.status === 'player') {
            const bjActive = await call('GET', '/api/v1/games/blackjack/active', { token: tokenA });
            check('GET /api/v1/games/blackjack/active lists the open hand', bjActive.status === 200 && bjActive.json?.round?.hand?.handId === bj.json.handId, `status ${bjActive.status} ${JSON.stringify(bjActive.json)?.slice(0, 200)}`);
            const bjStand = await call('POST', '/api/v1/games/blackjack/cashout', { token: tokenA, body: { handId: bj.json.handId } });
            check('POST /api/v1/games/blackjack/cashout stands and settles', bjStand.status === 200 && bjStand.json?.status !== 'player', `status ${bjStand.status} ${JSON.stringify(bjStand.json)?.slice(0, 300)}`);
            const bjActive2 = await call('GET', '/api/v1/games/blackjack/active', { token: tokenA });
            check('GET /api/v1/games/blackjack/active is empty after settling', bjActive2.status === 200 && bjActive2.json?.round === null, `status ${bjActive2.status}`);
        }

        // --- cross road: start, rotate blocked, step/cashout, then rotate ---
        const cr = await call('POST', '/api/v1/games/cross_road/bet', { token: tokenA, body: { bet: 1, mode: 'easy' } });
        check('POST /api/v1/games/cross_road/bet opens a round', cr.status === 201 && Number.isInteger(cr.json?.roundId), `status ${cr.status} ${JSON.stringify(cr.json)?.slice(0, 300)}`);
        const roundId = cr.json?.roundId;
        if (roundId) {
            const blocked = await call('POST', '/api/v1/fairness/rotate', { token: tokenA, body: {} });
            check('POST /api/v1/fairness/rotate is blocked while a round is open', blocked.status === 409 && blocked.json?.error?.code === 'ACTIVE_ROUND_EXISTS', `status ${blocked.status} ${JSON.stringify(blocked.json)?.slice(0, 200)}`);

            let open = true;
            let cashed = false;
            for (let i = 0; i < 10 && open; i += 1) {
                const step = await call('POST', '/api/v1/games/cross_road/step', { token: tokenA, body: { roundId } });
                if (step.status !== 200) break;
                if (step.json?.busted) {
                    open = false;
                } else if (step.json?.safe) {
                    const cash = await call('POST', '/api/v1/games/cross_road/cashout', { token: tokenA, body: { roundId } });
                    check('POST /api/v1/games/cross_road/cashout settles the round', cash.status === 200, `status ${cash.status} body ${JSON.stringify(cash.json)?.slice(0, 200)}`);
                    open = false;
                    cashed = true;
                }
            }
            if (!cashed && open) {
                const cash = await call('POST', '/api/v1/games/cross_road/cashout', { token: tokenA, body: { roundId } });
                check('POST /api/v1/games/cross_road/cashout settles the round', cash.status === 200, `status ${cash.status}`);
            }
            const activeAfter = await call('GET', '/api/v1/games/cross_road/active', { token: tokenA });
            check('GET /api/v1/games/cross_road/active is empty after settling', activeAfter.status === 200 && activeAfter.json?.round === null, `status ${activeAfter.status}`);
        }

        const rotate = await call('POST', '/api/v1/fairness/rotate', { token: tokenA, body: {} });
        const revealed = rotate.json?.revealed;
        const revealedHash = revealed?.serverSeed ? crypto.createHash('sha256').update(revealed.serverSeed).digest('hex') : '';
        check('POST /api/v1/fairness/rotate reveals the old seed and creates a new one', rotate.status === 200 && revealedHash === revealed?.serverSeedHash && rotate.json?.active?.serverSeedHash !== initialHash, `status ${rotate.status}`);
        const seedAfter = await call('GET', '/api/v1/fairness/seed', { token: tokenA });
        check('GET /api/v1/fairness/seed history stores the rotated seed', seedAfter.status === 200 && seedAfter.json?.history?.some((h) => h.serverSeedHash === revealed?.serverSeedHash), `status ${seedAfter.status}`);

        // --- tip ---
        const tipKey = idem(`e2e-${suffix}-tip`);
        const tip1 = await call('POST', '/api/v1/wallet/tip', { token: tokenA, body: { recipientHandle: userB.username, amount: 2, note: 'e2e tip' }, headers: tipKey });
        check('POST /api/v1/wallet/tip moves money to the recipient', tip1.status === 201 && tip1.json?.recipientUsername === userB.username && Number(tip1.json?.amount) === 2, `status ${tip1.status} ${JSON.stringify(tip1.json)?.slice(0, 200)}`);
        const tip2 = await call('POST', '/api/v1/wallet/tip', { token: tokenA, body: { recipientHandle: userB.username, amount: 2, note: 'e2e tip' }, headers: tipKey });
        check('Idempotent tip retry returns the same tip', tip2.status === 201 && tip2.headers.get('x-idempotent-replay') === 'true' && tip2.json?.id === tip1.json?.id, `status ${tip2.status}`);

        const balB = await call('GET', '/api/v1/wallet/balances', { token: tokenB });
        check('GET /api/v1/wallet/balances for B shows the tip credit', balB.status === 200 && Number(balB.json?.cashUsd) === 502, `cash ${balB.json?.cashUsd}`);

        // --- redeem ---
        const redeem = await call('POST', '/api/v1/wallet/redeem', { token: tokenA, body: { code: PROMO }, headers: idem(`e2e-${suffix}-redeem`) });
        check('POST /api/v1/wallet/redeem credits the promo code', redeem.status === 200 && redeem.json?.ok === true && Number(redeem.json?.amount) === 5, `status ${redeem.status} ${JSON.stringify(redeem.json)?.slice(0, 200)}`);
        const redeemAgain = await call('POST', '/api/v1/wallet/redeem', { token: tokenA, body: { code: PROMO } });
        check('Redeeming the same code twice is refused with an error envelope', redeemAgain.status === 409 && redeemAgain.json?.error?.code === 'REDEEM_REJECTED', `status ${redeemAgain.status} ${JSON.stringify(redeemAgain.json)?.slice(0, 200)}`);
        const redeemBad = await call('POST', '/api/v1/wallet/redeem', { token: tokenA, body: { code: 'NOPE_NOT_REAL' } });
        check('Unknown promo code returns an error envelope', redeemBad.status === 404 && redeemBad.json?.error?.code === 'REDEEM_REJECTED', `status ${redeemBad.status}`);

        // --- withdraw ---
        const withdrawKey = idem(`e2e-${suffix}-withdraw`);
        const withdrawBody = { asset: 'ETH', network: 'ethereum', paymentAddress: '0x0000000000000000000000000000000000000001', amount: 5, sourceAsset: 'USD' };
        const wd1 = await call('POST', '/api/v1/wallet/withdraw', { token: tokenA, body: withdrawBody, headers: withdrawKey });
        check('POST /api/v1/wallet/withdraw queues a withdrawal', wd1.status === 200 && Number.isInteger(wd1.json?.withdrawalId) && wd1.json?.payout?.sent === false, `status ${wd1.status} ${JSON.stringify(wd1.json)?.slice(0, 300)}`);
        const wd2 = await call('POST', '/api/v1/wallet/withdraw', { token: tokenA, body: withdrawBody, headers: withdrawKey });
        check('Idempotent withdraw retry returns the same withdrawal', wd2.status === 200 && wd2.headers.get('x-idempotent-replay') === 'true' && wd2.json?.withdrawalId === wd1.json?.withdrawalId, `status ${wd2.status} replay ${wd2.headers.get('x-idempotent-replay')}`);

        // --- transactions ---
        const tx = await call('GET', '/api/v1/wallet/transactions?limit=100', { token: tokenA });
        const txTypes = new Set((tx.json?.items || []).map((item) => item.type));
        check('GET /api/v1/wallet/transactions lists bet and withdrawal rows', tx.status === 200 && txTypes.has('bet') && txTypes.has('withdrawal'), `status ${tx.status} types ${[...txTypes].join(',')}`);

        // --- notifications ---
        const notes = await call('GET', '/api/v1/notifications', { token: tokenA });
        check('GET /api/v1/notifications returns a list', notes.status === 200 && Array.isArray(notes.json?.items), `status ${notes.status}`);
        const readAll = await call('POST', '/api/v1/notifications/read-all', { token: tokenA });
        check('POST /api/v1/notifications/read-all succeeds', readAll.status === 200 && Number.isInteger(readAll.json?.updated), `status ${readAll.status}`);

        // --- favorites ---
        const favAdd = await call('POST', '/api/v1/favorites/coin_flip', { token: tokenA });
        check('POST /api/v1/favorites/:slug saves a favorite', favAdd.status === 201 && favAdd.json?.gameSlug === 'coinflip', `status ${favAdd.status}`);
        const favList = await call('GET', '/api/v1/favorites', { token: tokenA });
        check('GET /api/v1/favorites lists the saved game', favList.status === 200 && favList.json?.items?.includes('coinflip'), `status ${favList.status}`);
        const favDel = await call('DELETE', '/api/v1/favorites/coin_flip', { token: tokenA });
        check('DELETE /api/v1/favorites/:slug removes the favorite', favDel.status === 200 && favDel.json?.favorite === false, `status ${favDel.status}`);
        const favList2 = await call('GET', '/api/v1/favorites', { token: tokenA });
        check('GET /api/v1/favorites is empty after removal', favList2.status === 200 && !favList2.json?.items?.includes('coinflip'), `status ${favList2.status}`);

        // --- error envelope for unknown game ---
        const unknown = await call('POST', '/api/v1/games/not_a_game/bet', { token: tokenA, body: { bet: 1 } });
        check('Unknown game returns 404 error envelope', unknown.status === 404 && unknown.json?.error?.code === 'UNKNOWN_GAME' && typeof unknown.json?.error?.requestId === 'string', `status ${unknown.status} ${JSON.stringify(unknown.json)?.slice(0, 200)}`);
    } finally {
        try { server.kill(); } catch { /* already gone */ }
        await cleanup([idA, idB]);
        console.log(`\nRESULT: ${passed} passed, ${failed} failed.`);
        if (failed) console.log('Failed checks:', failures.join(' | '));
        process.exitCode = failed ? 1 : 0;
        await pool.end().catch(() => {});
    }
}

main().catch(async (error) => {
    console.error('E2E crashed:', error);
    process.exitCode = 1;
    await pool.end().catch(() => {});
});
