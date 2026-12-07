/**
 * End-to-end check of the page addresses the app serves itself.
 *
 * This started as a check of the paths the old `vercel.json` rewrote to the SPA shell, back
 * when the site was an offer network and production was serving the wrong document with a
 * 200. The catalogue and its demo trail have since been removed, so the paths below are the
 * ones the casino actually answers: each page has to come back as the document it names, the
 * legacy addresses have to redirect to their replacements, and the public APIs the lobby
 * reads have to answer.
 *
 * The removed catalogue is asserted as gone rather than merely dropped from the list, so a
 * stale route cannot quietly come back and serve a shell to an old bookmark.
 */
process.env.NODE_ENV = process.env.SMOKE_ENV || 'development';
process.env.PORT = '3311';
process.env.APP_BASE_URL = 'http://localhost:3311';

const pool = require('../src/config/db');
const app = require('../src/app');

(async () => {
    const server = app.listen(Number(process.env.PORT));
    await new Promise((r) => server.once('listening', r));
    const origin = `http://127.0.0.1:${process.env.PORT}`;
    let failures = 0;

    const request = (path) => fetch(`${origin}${path}`, { redirect: 'manual' });

    const check = async (label, path, expect) => {
        const response = await request(path);
        const body = await response.text();
        const ok = expect(response, body);
        if (!ok) failures += 1;
        const marker = body.includes('<title>') ? (body.match(/<title>([^<]*)</) || [])[1] : '';
        console.log(`${ok ? 'ok  ' : 'FAIL'}  ${label.padEnd(34)} ${response.status}  ${marker}`);
    };

    // ---- Pages ------------------------------------------------------------------
    // Each of these used to be rewritten to the old offers page, so the assertion is that
    // the app served its own document: a title, and for the casino pages the shell's own
    // `data-page` marker, which the offer grid never carried.
    await check('home page', '/', (r, b) => r.status === 200 && b.includes('<title>Hoodbits'));
    await check('casino lobby', '/casino/originals', (r, b) => r.status === 200 && b.includes('data-page="casino"'));
    await check('leaderboard', '/leaderboard', (r, b) => r.status === 200 && b.includes('data-page="casino"'));
    await check('game deep link', '/casino/originals/dice', (r, b) => r.status === 200 && b.includes('data-page="casino"'));
    await check('password reset page', '/reset-password', (r, b) => r.status === 200 && b.includes('<title>Reset password'));
    await check('deposit receipt page', '/receipt/deposit/1', (r, b) => r.status === 200 && b.includes('<title>Deposit receipt'));
    await check('withdrawal receipt page', '/receipt/withdrawal/1', (r, b) => r.status === 200 && b.includes('<title>Withdrawal receipt'));
    await check('terms page', '/terms', (r, b) => r.status === 200 && b.includes('<title>Terms of Service'));

    // ---- Assets -----------------------------------------------------------------
    await check('static script', '/app.js', (r) => r.status === 200);
    await check('stylesheet', '/style.css', (r) => r.status === 200);

    // ---- Legacy addresses -------------------------------------------------------
    // An old bookmark still lands on the page that replaced it. A 301 rather than a second
    // 200 page keeps each address single-purpose.
    const redirects = [
        ['history redirect', '/history', '/account'],
        ['index.html redirect', '/index.html', '/casino/originals'],
        ['login.html redirect', '/login.html', '/identity/u/login']
    ];
    for (const [label, path, target] of redirects) {
        await check(label, path, (r) => r.status === 301 && (r.headers.get('location') || '') === target);
    }

    // ---- The removed catalogue ----------------------------------------------
    await check('offers page is gone', '/offers', (r) => r.status === 404);
    await check('demo page is gone', '/demo', (r) => r.status === 404);
    await check('offers API is gone', '/api/offers', (r, b) => r.status === 404 && b.includes('API route not found'));

    // ---- Public APIs ------------------------------------------------------------
    // `/api/casino/games` is the lobby's whole catalogue, so an empty or malformed body is
    // an empty lobby rather than a slow one.
    const gamesResponse = await request('/api/casino/games');
    const gamesBody = await gamesResponse.json().catch(() => ({}));
    const games = Array.isArray(gamesBody.games) ? gamesBody.games : [];
    const described = games.length > 0
        && games.every((game) => game.slug && game.name && game.desc && game.art);
    const unique = new Set(games.map((game) => game.slug)).size === games.length;
    console.log(`${described && unique ? 'ok  ' : 'FAIL'}  game catalogue                ${games.length} games`);
    if (!described || !unique) failures += 1;

    const leaderboardResponse = await request('/api/leaderboard');
    const leaderboard = await leaderboardResponse.json().catch(() => ({}));
    const board = leaderboardResponse.status === 200
        && leaderboard.period
        && Array.isArray(leaderboard.period.prizes);
    console.log(`${board ? 'ok  ' : 'FAIL'}  weekly race board             ${leaderboardResponse.status}`);
    if (!board) failures += 1;

    const liveResponse = await request('/api/casino/live-bets');
    const live = await liveResponse.json().catch(() => ({}));
    const liveBets = liveResponse.status === 200 && Array.isArray(live.bets);
    console.log(`${liveBets ? 'ok  ' : 'FAIL'}  live bets feed                ${liveResponse.status}`);
    if (!liveBets) failures += 1;

    // The bonus hub is the lobby's rewards read, and it is authenticated. Signed out it has
    // to answer 401. The `/api` catch-all answers 404 "API route not found", which is exactly
    // what a build without this route in it produces -- so the status is the check, not just
    // that *a* response came back.
    const bonusResponse = await request('/api/user/bonus/hub');
    console.log(`${bonusResponse.status === 401 ? 'ok  ' : 'FAIL'}  bonus hub routed              ${bonusResponse.status}`);
    if (bonusResponse.status !== 401) failures += 1;

    // A known path with the wrong verb is 405, which is the other half of "this route exists".
    const bonusWrongVerb = await fetch(`${origin}/api/user/bonus/hub`, { method: 'POST' });
    console.log(`${bonusWrongVerb.status === 405 ? 'ok  ' : 'FAIL'}  bonus hub verb check          ${bonusWrongVerb.status}`);
    if (bonusWrongVerb.status !== 405) failures += 1;

    // ---- Routes the frontend calls ---------------------------------------------
    // Every one of these is requested by a page on this site, and each was reported to the
    // user as `{"error":"API route not found."}` from an older build. The catch-all body is
    // the thing to assert against, not the status alone: `/api/user/*` answers 401 signed out
    // whether or not the route exists, so only a missing route produces this exact sentence.
    const notMissing = async (label, path, acceptStatuses) => {
        const response = await request(path);
        const body = await response.text();
        const ok = acceptStatuses.includes(response.status)
            && !body.includes('API route not found');
        if (!ok) failures += 1;
        console.log(`${ok ? 'ok  ' : 'FAIL'}  ${label.padEnd(34)} ${response.status}`);
    };
    await notMissing('oauth providers routed', '/api/auth/oauth/providers', [200]);
    await notMissing('reward tiers routed', '/api/user/rewards/tiers', [401]);
    await notMissing('deposit cancel routed', '/api/user/deposits/1/cancel', [401, 404, 405]);
    // The price feed talks to an exchange, and hot games/big wins read the database, so these
    // are allowed to fail -- they are not allowed to be an unregistered path.
    await notMissing('crypto prices routed', '/api/casino/prices', [200, 503]);
    await notMissing('hot games routed', '/api/casino/hot-games', [200, 500]);
    await notMissing('big wins routed', '/api/casino/big-wins', [200, 500]);
    // Cross the Road is played over several requests. A missing round route would only show
    // up when a player clicks Cross mid-round, so the three paths are checked here.
    await notMissing('cross road active routed', '/api/user/casino/cross-road/active', [401]);
    await notMissing('cross road start routed', '/api/user/casino/cross-road/start', [401, 405]);
    await notMissing('cross road step routed', '/api/user/casino/cross-road/step', [401, 405]);

    // ---- Payments ---------------------------------------------------------------
    // The signed IPN path refuses an unsigned callback.
    const unsigned = await fetch(`${origin}/api/payments/nowpayments/ipn`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-nowpayments-sig': 'nope' },
        body: JSON.stringify({ payment_id: 1, order_id: '1', payment_status: 'finished' })
    });
    console.log(`${unsigned.status === 401 ? 'ok  ' : 'FAIL'}  unsigned IPN refused          ${unsigned.status}`);
    if (unsigned.status !== 401) failures += 1;

    server.close();
    await pool.end().catch(() => {});
    console.log(`\n${failures === 0 ? 'All smoke checks passed.' : failures + ' smoke check(s) failed.'}`);
    process.exit(failures === 0 ? 0 : 1);
})();
