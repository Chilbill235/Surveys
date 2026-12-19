require('dotenv').config();
const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const helmet = require('helmet');

const authRoutes = require('./routes/authRoutes');
const publicRoutes = require('./routes/publicRoutes');
const userRoutes = require('./routes/userRoutes');
const v1Routes = require('./routes/v1Routes');
const maintenanceRoutes = require('./routes/maintenanceRoutes');
const { methodsFor, register: registerMethod } = require('./routes/methodRegistry');
const paymentController = require('./controllers/paymentController');
const { geoGuard } = require('./middlewares/geoGuard');
const { reportServiceConfiguration } = require('./services/startupDiagnostics');
const pool = require('./config/db');
const runtimeConfig = require('./services/runtimeConfig');

const app = express();

// Called here rather than in `server.js`, and that placement is the whole point.
//
// Vercel does not run `npm start`. It builds `api/index.js`, which does nothing but re-export this
// module. So a diagnostic living in `server.js` never executes in production, which is how an
// unconfigured email provider went unreported on a deployment where every signup email silently
// failed. This module is the one both entry points load, so the check runs wherever the app does.
//
// Skipped under `NODE_ENV=test`: the suite loads this module to reach its routes, and a hundred
// stubbed environments with no real credentials would otherwise bury the one warning that matters
// in a wall of identical ones.
if (process.env.NODE_ENV !== 'test') {
    reportServiceConfiguration();
}

// Security HTTP headers.
//
// Three of helmet's defaults are deliberately overridden, and the reason is the same in
// each case: the policy is expressed in `vercel.json` at the edge, and a second,
// differently-scoped copy of the same header from the origin only produces a conflict that
// the stricter of the two silently wins.
//
//  - `contentSecurityPolicy: false`. The policy is set in vercel.json so it also covers the
//    files Vercel serves from its own CDN, which never reach this process. Emitting one
//    here as well would mean the two have to stay identical forever, with no signal when
//    they drift.
//  - `frameguard: false`. Helmet's default is `X-Frame-Options: SAMEORIGIN`, which is
//    *narrower* than the `frame-ancestors 'self' https:` the deployment allows, and it
//    cannot express "any https origin" at all. Left on, it silently overrides the intent
//    and blocks the site being embedded over https while looking like a security win.
//    `frame-ancestors` is the modern control and is the one that applies.
//  - `crossOriginResourcePolicy: 'cross-origin'`, because the site is meant to be embedded
//    and the same-origin default would block the embedded page's own subresources.
app.use(
    helmet({
        contentSecurityPolicy: false,
        frameguard: false,
        crossOriginResourcePolicy: { policy: 'cross-origin' }
    })
);

// Dynamic CORS configuration
const corsOrigins = (process.env.CORS_ORIGIN || '')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);

if (corsOrigins.length > 0) {
    app.use(
        cors({
            origin: corsOrigins,
            credentials: true
        })
    );
}

/* -------------------------------------------------------------------------- */
/*                            WEBHOOK ROUTES                                  */
/* -------------------------------------------------------------------------- */

/**
 * Rejects any non-POST request to a webhook endpoint.
 *
 * The provider only posts, so a GET here is a misconfigured scheduler or a probe.
 * `Allow: POST` is set per RFC 7231 so a scanner sees the correct method rather
 * than a bare 404 that leaves the endpoint looking unregistered.
 *
 * The method registry that powers the `/api` 405 handler is populated by the
 * route modules, and these two paths are registered directly on `app` rather
 * than through a router, so the registry does not know about them. Without this
 * guard, `GET /api/payments/nowpayments/ipn` falls through every route, reaches
 * the `/api` 405 handler, finds no entry, and continues to the `/api` 404 --
 * reporting "route not found" when the real answer is "POST only". That is the
 * exact behaviour the maintenance router's IPN guard was added to prevent.
 */
function webhookPostOnly(label) {
    return (req, res, next) => {
        if (req.method === 'POST') return next();
        res.set('Allow', 'POST');
        return res.status(405).json({
            error: `${label} only accepts POST requests.`,
            allowed: ['POST'],
        });
    };
}

// Raw body parsers are required for signature verification -- the handlers read
// the unparsed bytes, and `express.json()` cannot reconstruct them once parsed.
// Both must therefore be registered before the global JSON body middleware.
//
// `.all()` before `.post()` so a GET is rejected before the raw parser runs:
// buffering the body of a request that is about to be discarded is wasted work,
// and the `limit` on the NOWPayments parser makes it a small denial-of-service
// surface on a path an unauthenticated caller can reach.

// NOWPayments signs the *parsed and re-serialised* payload, so the parser has to
// accept whatever content type the provider chooses; `type: '*/*'` keeps the raw
// bytes available whatever the header says.
app.route('/api/payments/nowpayments/ipn')
    .all(webhookPostOnly('The NOWPayments IPN'))
    .post(express.raw({ type: '*/*', limit: '32kb' }), paymentController.nowPaymentsIpn);

/* -------------------------------------------------------------------------- */
/*                          GLOBAL BODY MIDDLEWARE                            */
/* -------------------------------------------------------------------------- */

app.use(express.json({ limit: '32kb' }));
app.use(express.urlencoded({ extended: false, limit: '32kb' }));

/* -------------------------------------------------------------------------- */
/*                              PROXY CONFIG                                  */
/* -------------------------------------------------------------------------- */

/**
 * How many proxy hops to trust when resolving `req.ip`.
 *
 * The default is `1`, not `true`, and the difference is a security boundary.
 *
 * `trust proxy: true` tells Express to trust the whole `X-Forwarded-For` chain, which makes
 * `req.ip` the **leftmost** entry -- the one the client wrote. Any client can set it. Vercel's
 * edge appends to that header rather than replacing it, so the leftmost entry survives all the
 * way to the app and `req.ip` becomes attacker-controlled.
 *
 * That matters because every per-IP limiter in this app is keyed on `req.ip`: login,
 * registration, password reset, verification resend, and the magic link. A spoofed header
 * makes all of them free, so the limits stop being limits.
 *
 * `1` means "trust exactly one hop", so Express takes the **rightmost** entry -- the one the
 * edge appended, which is the address the edge actually saw. A Vercel deployment has exactly
 * one proxy in front of the function, so `1` yields the real client address and cannot be
 * spoofed by anything the client sends.
 *
 * The failure mode of setting the count too low is that every visitor collapses into the
 * proxy's own address, which is why the number is a hop count and not a boolean. An operator
 * with a different chain overrides it with `TRUST_PROXY=<hops>`.
 */
const proxySetting = process.env.TRUST_PROXY;
if (proxySetting === 'false') {
    app.set('trust proxy', false);
} else if (proxySetting && proxySetting !== 'true') {
    app.set('trust proxy', proxySetting);
} else {
    app.set('trust proxy', 1);
}

/* -------------------------------------------------------------------------- */
/*                          JURISDICTION ENFORCEMENT                          */
/* -------------------------------------------------------------------------- */

// Registered before every page and API route. Static assets and provider webhooks are
// skipped inside the middleware; money, account, identity and sign-up requests are not.
app.use(geoGuard);

/* -------------------------------------------------------------------------- */
/*                            STATIC FILE ROUTES                              */
/* -------------------------------------------------------------------------- */

const publicDirectory = path.join(__dirname, '..', 'public');

/**
 * Sends an HTML page with the copyright year already in it.
 *
 * The year in the footer used to be written by a script, which meant every page had to load
 * one. Three of them deliberately do not -- `home.html`, `terms.html` and `privacy.html` are
 * static pages that load no application bundle at all -- so the year was either wrong on those
 * or it was an exception in the frontend check teaching the next person that a missing element
 * is fine. Neither is a good trade for one integer.
 *
 * Rendering it here removes the dependency entirely: the year is correct in the first byte of
 * the response, it is correct with JavaScript disabled, and it cannot go stale, because it is
 * computed per request rather than written into a file once and forgotten until January.
 *
 * The file is read and sent rather than streamed. These pages are a few kilobytes each and
 * there are eleven of them, so the memory cost is negligible, and it is the only version of
 * this that is obviously correct: `sendFile` streams, and a stream cannot be rewritten in
 * flight. Caching is handled by the `Cache-Control` header below rather than by the platform,
 * because the year means the response genuinely differs from a cached copy once a year and
 * the default for a `sendFile` here is no-store anyway.
 *
 * Only the year is substituted. The pages are still the files on disk -- no template language,
 * no build step -- and the placeholder is a plain `<span data-current-year>`, so opening the
 * file in an editor still shows readable HTML containing a year.
 */
function sendHtml(res, fileName) {
    fs.readFile(path.join(publicDirectory, fileName), 'utf8', (error, markup) => {
        if (error) {
            res.status(500).send('Page unavailable.');
            return;
        }
        res.type('html').send(markup.replace(/<span data-current-year>\d*<\/span>/g,
            `<span data-current-year>${new Date().getFullYear()}</span>`));
    });
}

// The casino is the whole product now: the lobby and every individual game are the
// one `index.html` document, and `casino.js` decides which to paint from the path.
// `/casino/originals` is the lobby; `/casino/originals/<slug>` is a single game.
// Keeping one document means one header, one cashier, one set of dialogs to keep
// correct rather than a copy per game.
app.get(['/casino/originals', '/casino/originals/'], (req, res) => sendHtml(res, 'index.html'));

// Short aliases: `/originals` and `/originals/<game>` point at the same casino shell.
app.get(['/originals', '/originals/'], (req, res) => res.redirect(301, '/casino/originals'));
app.get(['/originals/:game', '/originals/:game/'], (req, res) => {
    res.redirect(301, `/casino/originals/${encodeURIComponent(req.params.game)}`);
});

// A single original game. The slug is validated client-side against the known game
// list; an unknown slug renders the lobby rather than a dead page.
app.get(['/casino/originals/:game', '/casino/originals/:game/'], (req, res) => {
    sendHtml(res, 'index.html');
});

// The weekly race board.
//
// It is served by the casino shell rather than as a page of its own, so the board arrives
// with the same header, account menu, cashier and navigation rail as the games it ranks. A
// separate document would be a second copy of all of that to keep in step, and the one
// thing this page must never do is look like it belongs to a different site.
app.get(['/leaderboard', '/leaderboard/'], (req, res) => {
    sendHtml(res, 'index.html');
});

// The bare `/` serves the casino landing page (home.html).
app.get('/', (req, res) => {
    sendHtml(res, 'home.html');
});

app.get(['/reset-password', '/reset-password/'], (req, res) => {
    sendHtml(res, 'reset-password.html');
});

app.get('/receipt/deposit/:id', (req, res) => {
    sendHtml(res, 'deposit-receipt.html');
});

app.get('/receipt/withdrawal/:id', (req, res) => {
    sendHtml(res, 'withdrawal-receipt.html');
});

app.get(['/history', '/history/'], (req, res) => {
    return res.redirect(301, '/account');
});

/**
 * The transaction lists have their own URLs, and they all render the one page.
 *
 * `/transactions/deposits` is the same screen as `/account#history` with the Deposits tab open,
 * and the difference between the two is the whole reason these exist. A fragment is not a place:
 * it is not linkable in a way a person can read out, it is not sent to the server, and it is
 * dropped by anything that touches the path -- a mail client's link checker rewrites them, a chat
 * client's unfurl strips them, and a reader who bookmarks one gets a page with a scroll position
 * rather than a list. So a link that says "your deposits" needs a path that says the same thing,
 * and this is that path.
 *
 * One handler for all four, not four. The page is one document; only the list it opens with
 * differs, and that is client state read from the path on load. A second page per list would be
 * four copies of the header, the balance panel, the wallet dialog and the notification bell to
 * keep in step, which is the mistake `/history.html` above records at length.
 *
 * `historyFilter` is what makes the unfiltered form above a redirect rather than a fourth copy of
 * this: `/account#history` still works, and it is what every in-page link uses, but the canonical
 * address for the list is `/account/transactions`.
 *
 * Two families of path, one document. `/account/transactions` is the one this page writes and the
 * one in the account menu, because a tab on this page should read like a tab on this page -- the
 * strip's other entries are `/account` and `/account/affiliates`, and a fourth one that starts
 * somewhere else is a reader asking what the difference is. `/transactions` is kept because it is
 * what every notification, receipt and bookmark from before the rename points at, and those links
 * are in inboxes: a 404 on a deposit receipt is worse than a redundant address.
 */
/**
 * Every address the transaction list answers on, derived from one table of slugs.
 *
 * This was sixteen literal strings, two per slug per family. Adding "Credit Grants" meant
 * remembering to add two more, and the one that was missed was `/account/transactions/credit-grants`
 * -- which 404'd. A 404 on a list the page itself writes the address for is the worst shape this
 * bug can take: the link in the account menu and the link the filter click produces come from the
 * same client table, so both worked, and the failure only appeared for a reader who pasted or
 * bookmarked the address.
 *
 * Derived rather than written, because the client has the same list in `TRANSACTION_PATHS` and
 * neither list can be trusted to stay in step with the other by hand.
 */
const TRANSACTION_SLUGS = ['credit-grants', 'deposits', 'withdrawals', 'bets', 'rewards', 'refunds'];

const TRANSACTION_PATHS = [
    '/transactions',
    '/transactions/',
    ...TRANSACTION_SLUGS.flatMap((slug) => [`/transactions/${slug}`, `/transactions/${slug}/`]),
    '/account/transactions',
    '/account/transactions/',
    ...TRANSACTION_SLUGS.flatMap((slug) => [`/account/transactions/${slug}`, `/account/transactions/${slug}/`]),
];

app.get(TRANSACTION_PATHS, (req, res) => {
    sendHtml(res, 'account.html');
});

/**
 * Identity verification lives at its own address, not in a dialog on the account
 * page.
 *
 * A player is sent here from a refused deposit, a refused bet or the header banner,
 * and the page has one job: tell them their state and collect what is needed. As a
 * dialog it could be dismissed and the page behind it stayed visible, which makes a
 * gate look like a suggestion. As a page it is linkable, and the link is the same
 * one the API returns in `verifyUrl`.
 *
 * It requires a session, but not a verified one -- being the page that fixes an
 * unverified account, it cannot sit behind its own gate.
 */
app.get(['/verify', '/verify/'], (req, res) => {
    sendHtml(res, 'kyc.html');
});

app.get('/kyc.html', (req, res) => res.redirect(301, '/verify'));

// The decision page for a closed account. It is deliberately public to serve: a banned
// session cannot load any page that goes through the authenticated shell, and the page
// itself reads only the one endpoint that accepts a banned token.
app.get(['/banned', '/banned/'], (req, res) => {
    sendHtml(res, 'banned.html');
});

// The jurisdiction refusal. It is a page rather than a bare 451 so a visitor can see which
// rule applied and can still reach support; `geoGuard` skips this path in both directions.
app.get(['/restricted', '/restricted/'], (req, res) => {
    sendHtml(res, 'restricted.html');
});

app.get(['/account', '/account/'], (req, res) => {
    sendHtml(res, 'account.html');
});

/**
 * The account page's other sections have addresses too, for the same reason the transaction lists
 * do: a tab is a place, and a place is a path.
 *
 * The tab a reader is on is part of where they are, not a parameter on it.
 *
 * `/account/profile` - Profile tab
 * `/account/settings` - Settings tab
 * `/account/tools` - Casino tools tab (stats, house edge, feeds)
 * `/account/history` - History tab (All activity)
 * `/account/history/all` - All activity
 * `/account/history/bets` - Bets filter
 * `/account/history/deposits` - Deposits filter
 * `/account/history/withdrawals` - Withdrawals filter
 * `/account/history/rewards` - Rewards filter
 * `/account/moderation` - Staff support queue
 */
app.get([
    '/account/profile',
    '/account/profile/',
    '/account/settings',
    '/account/settings/',
    '/account/rewards',
    '/account/rewards/',
    '/account/limits',
    '/account/limits/',
    '/account/tools',
    '/account/tools/',
    '/account/history',
    '/account/history/',
    '/account/history/all',
    '/account/history/all/',
    '/account/history/bets',
    '/account/history/bets/',
    '/account/history/deposits',
    '/account/history/deposits/',
    '/account/history/withdrawals',
    '/account/history/withdrawals/',
    '/account/history/rewards',
    '/account/history/rewards/',
    '/account/moderation',
    '/account/moderation/'
], (req, res) => {
    sendHtml(res, 'account.html');
});

// Its own page, not `account.html` with a dialog on top.
app.get(['/referral', '/referral/'], (req, res) => {
    sendHtml(res, 'referral.html');
});

// Its own page, not `account.html` with a dialog on top.
//
// The gate sends signed-out visitors here, and the account page behind a dialog means the
// dashboard is visible around its edges and still there if the dialog is dismissed -- so a
// visitor who must sign in could see the page they are signing in to reach, and could stay
// on it. `login.html` is the sign-in screen and nothing else: no page content behind it, and
// no close control to dismiss.
app.get(['/identity/u/login', '/identity/u/login/'], (req, res) => {
    sendHtml(res, 'login.html');
});

/**
 * The create-account screen, at its own address.
 *
 * Registration and sign-in are the same form, switched by tabs in `login.html`, and the form
 * defaults to whichever tab was last active. A referral link therefore needs its own URL:
 * `/u/login?ref=CODE` arrives on the sign-in tab with the code sitting in a field that is not
 * on screen, and the visitor assumes the link is broken. This route serves the same document
 * but tells the page to open on "Create account", so the code is visible the moment the page
 * loads and the link does what it says.
 *
 * It is a redirect target, not a second document: keeping one file means the form, its
 * validation, and the verification step have one place to be. The mode is a query parameter
 * rather than a second copy of the page, so the address is shareable and the behaviour is
 * decided in one place (`checkReferralLinkReturn`).
 */
app.get(['/identity/u/register', '/identity/u/register/'], (req, res) => {
    // The query string is carried through, merged rather than appended. Appending with a second
    // `?` produces `/u/login?mode=register?ref=CODE`, which the browser parses as one parameter
    // named `mode` with a value of `register?ref=CODE` -- the code silently vanishes, and the
    // visitor lands on the register tab with an empty referral field, which is exactly the bug
    // this route exists to avoid. It is invisible unless you are tracing the redirect chain:
    // the first hop looks right, and the code is gone by the second.
    const params = new URLSearchParams(req.url.includes('?') ? req.url.slice(req.url.indexOf('?') + 1) : '');
    if (!params.has('mode')) params.set('mode', 'register');
    res.redirect(301, `/identity/u/login?${params}`);
});

/**
 * The address this page used to live at, redirected rather than removed.
 *
 * `/login` was the canonical URL for the sign-in screen before it moved under `/u/`. Every page's
 * footer links to it, the session gate sends signed-out visitors there, and a magic link and a
 * password reset both return a visitor to it -- so those links are in inboxes, in bookmarks and in
 * the history of every tab that has ever been signed in. A 404 on any of those is worse than a
 * redundant one, so the old address keeps working and points at the new one.
 *
 * A redirect rather than serving the same document at both, so there is one canonical URL: two
 * addresses for one page means a sign-in form reachable under two names, and the one that drifts is
 * the one nobody remembers to update.
 *
 * The query string is carried across explicitly. `?next=<where they were>` is how the gate returns
 * a visitor to the page they asked for, and dropping it here would send every signed-out visitor to
 * the account dashboard instead of the page they were actually trying to read.
 *
 * The path is rebuilt rather than sliced off the tail of `originalUrl`, because that would carry a
 * typed trailing slash across with it and leave `/login/` pointing at `/u/login/` -- two addresses
 * for the same redirect, which is the duplication this route exists to end. One target, always.
 */
app.get(['/login', '/login/'], (req, res) => {
    const queryAt = req.originalUrl.indexOf('?');
    const search = queryAt === -1 ? '' : req.originalUrl.slice(queryAt);
    res.redirect(301, `/identity/u/login${search}`);
});

/**
 * `/u/login` is the address every footer on the site still links to.
 *
 * The sign-in page has moved twice: it was `/login`, then `/u/login`, and now
 * `/identity/u/login`. Each move left a redirect for the address before it, but the middle one
 * was missed -- so the "Sign in" link at the bottom of every page, and a `next=` return address
 * written by an older session gate, all landed on a 404. The route is a redirect rather than a
 * second document so there is still one canonical sign-in URL, and the query string rides along
 * because `?next=` is what returns a visitor to the page they were trying to read.
 *
 * Not limited to `GET /u/login/` either: a link typed with a trailing slash has to reach the same
 * place rather than becoming a third address for the same page.
 */
app.get(['/u/login', '/u/login/'], (req, res) => {
    const queryAt = req.originalUrl.indexOf('?');
    const search = queryAt === -1 ? '' : req.originalUrl.slice(queryAt);
    res.redirect(301, `/identity/u/login${search}`);
});

// The same compatibility hop for the registration address, which is quoted in older referral
// links and in the frontend's own comments as `/u/register?ref=CODE`. The query string carries
// the referral code, so it is preserved exactly rather than rebuilt.
app.get(['/u/register', '/u/register/'], (req, res) => {
    const queryAt = req.originalUrl.indexOf('?');
    const search = queryAt === -1 ? '' : req.originalUrl.slice(queryAt);
    res.redirect(301, `/identity/u/register${search}`);
});

// `login.html` is a real file in the public directory, so static would serve it directly at
// this path, bypassing the route above. Same problem and same answer as `/index.html`: one
// canonical URL for the page, so a link that reaches the file form still goes through the
// route and the redirect behaviour stays in one place.
app.get('/login.html', (req, res) => res.redirect(301, '/identity/u/login'));

app.get(['/terms', '/terms/'], (req, res) => {
    sendHtml(res, 'terms.html');
});

app.get(['/privacy', '/privacy/'], (req, res) => {
    sendHtml(res, 'privacy.html');
});

// The cookie and AML policies are their own pages rather than sections of the Terms.
//
// A link that goes nowhere is worse than no link: a footer entry pointing at a document that
// does not exist implies the document exists, and a reader who cannot find it concludes the
// worst. These two are referenced from every page's footer, so they have to be real, and they
// have to have their own URLs so a compliance reviewer or a partner can be sent straight to
// one without being made to find it inside a longer document.
app.get(['/cookies', '/cookies/'], (req, res) => {
    sendHtml(res, 'cookies.html');
});

app.get(['/aml', '/aml/'], (req, res) => {
    sendHtml(res, 'aml.html');
});

// Live prices, the converter and every linked wallet on one page of their own. The casino
// lobby used to carry a crypto card between the games; a page can go in the sidebar, a card in
// a game grid cannot.
app.get(['/crypto', '/crypto/'], (req, res) => {
    sendHtml(res, 'crypto.html');
});

app.get(['/fairness', '/fairness/'], (req, res) => {
    sendHtml(res, 'fairness.html');
});

// Same reason as `/index.html` and `/login.html` above: the file is real and static would serve
// it directly, giving the same content a second URL with no canonical form and no redirect
// behaviour, so a link that arrives at the file form skips the route.
app.get('/cookies.html', (req, res) => res.redirect(301, '/cookies'));
app.get('/aml.html', (req, res) => res.redirect(301, '/aml'));
app.get('/fairness.html', (req, res) => res.redirect(301, '/fairness'));

// `/index.html` is a valid file in the public directory and static would serve
// it directly, bypassing the route above. Redirected so the catalog has one
// canonical URL and any tracking that lands on the file form goes through it.
app.get('/index.html', (req, res) => res.redirect(301, '/casino/originals'));

// Same problem, same answer, for the history page. `/account` absorbed it: it serves
// `account.html`, which already loads `history.js` and owns `#history-list` and the
// filter row. `history.html` is still on disk and `express.static` would serve it
// directly, giving the same content a second URL with no canonical link back and a
// second copy of the markup that will drift from the one that is actually served.
// This is a redirect, not a deletion -- removing the file is a separate decision.
app.get('/history.html', (req, res) => res.redirect(301, '/account'));

app.use(
    express.static(publicDirectory, {
        index: false,
        // `/crypto` is a page and `public/crypto/` is the folder of coin icons it uses.
        // `express.static` redirects a request that names a directory to the same path with a
        // trailing slash, which would answer the page's own URL with a 301 before the route
        // below is ever reached. Turning the redirect off lets the route claim the path and
        // leaves `/crypto/btc.svg` served as a normal file.
        redirect: false,
        maxAge: process.env.NODE_ENV === 'production' ? '1d' : '0'
    })
);

/* -------------------------------------------------------------------------- */
/*                                API ROUTES                                  */
/* -------------------------------------------------------------------------- */

// Maintenance mode route must evaluate prior to API routes to allow short-circuiting
//
// Before the registry on purpose. These endpoints move money and authenticate with
// `CRON_SECRET`, and the design is that they do not disclose themselves to a caller who
// cannot present it: a wrong verb on a maintenance path answers 404, not 405, until the
// secret is supplied. Hoisting the registry above them answered 405 to anyone, which turned
// an operator-only path into one an unauthenticated caller could enumerate and probe.
app.use(maintenanceRoutes);

// Public runtime configuration: game economics, assets and networks, limits and
// feature flags. Conditional requests are answered with 304 from the ETag.
app.get(['/api/v1/config', '/api/v1/config/'], (req, res) => {
    const payload = runtimeConfig.getPublicConfig();
    res.set('Cache-Control', 'public, max-age=30, stale-while-revalidate=120');
    res.set('ETag', payload.etag);
    if (req.headers['if-none-match'] === payload.etag) return res.status(304).end();
    res.type('application/json; charset=utf-8').send(payload.body);
});

// Versioned API surface. Mounted before the legacy routers so /api/v1 never falls through
// to the 404 handler at the end of the stack.
app.use('/api/v1', v1Routes);

// Public casino live bets API (no auth required)
app.get('/api/casino/live-bets', async (req, res) => {
    try {
        const tab = String(req.query.tab || 'all-bets').toLowerCase();
        const limit = Math.min(50, Math.max(1, parseInt(req.query.limit) || 20));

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
            case 'my-trades':
                // These require auth - return empty for public endpoint
                return res.json({ bets: [], tab, total: 0, timestamp: new Date().toISOString() });
            case 'all-trades':
                // For trades, filter to crash/limbo games which are "trade-like"
                whereClause = "AND cb.game IN ('crash', 'limbo')";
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
            player: row.show_bets === false ? 'Hidden' : (row.display_name || row.username),
            bet: Number(row.bet),
            multiplier: Number(row.multiplier),
            payout: Number(row.payout),
            win: row.win,
            betNumber: row.bet_number,
            createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at
        }));

        return res.json({ bets, tab, total: bets.length, timestamp: new Date().toISOString() });
    } catch (err) {
        console.error('Live bets error:', err);
        res.status(500).json({ error: 'Failed to fetch live bets' });
    }
});

/**
 * The weekly race board, public.
 *
 * Signed-out readers get the same board minus `me`, because the race is the thing that
 * makes a visitor sign up. Ranking is read from wagering that already happened, so there is
 * nothing private on it: names and points are what a leaderboard is for.
 *
 * A read also settles any finished week that has not been paid yet. That is the only timer
 * this deployment has (Vercel bills for invocations, so there is no worker), and the write
 * is guarded by a unique period key, so concurrent readers cannot double-pay.
 */
app.get(['/api/leaderboard', '/api/leaderboard/'], async (req, res) => {
    try {
        const weeklyRace = require('./services/weeklyRace');
        const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 100));
        const data = await weeklyRace.getLeaderboard({ limit });
        res.set('Cache-Control', 'no-store');
        res.json(data);
        // After the response: a slow settlement must not hold the page. `settleDue` catches
        // its own failures, so an unhandled rejection cannot reach the process here.
        weeklyRace.settleDue().catch(() => {});
    } catch (err) {
        console.error('Leaderboard error:', pool.describeError(err));
        res.status(500).json({ error: 'Failed to load the leaderboard.' });
    }
});

// Public casino games list API (no auth required)
app.get('/api/casino/games', async (req, res) => {
    try {
        const GAME_META = {
            dice: { name: 'Dice', icon: '🎲', desc: 'Roll under your target.', grad: 'linear-gradient(135deg,#0f2027,#203a43,#2c5364)' },
            coinflip: { name: 'Coinflip', icon: '🪙', desc: 'Heads or tails.', grad: 'linear-gradient(135deg,#3a1c0b,#7a3b12,#b5651d)' },
            limbo: { name: 'Limbo', icon: '🚀', desc: 'Pick a target multiplier.', grad: 'linear-gradient(135deg,#1a0b3a,#3b1c7a,#5b2bb5)' },
            crash: { name: 'Crash', icon: '📈', desc: 'Cash out before the crash.', grad: 'linear-gradient(135deg,#0b1d2a,#123a52,#1c5a7a)' },
            plinko: { name: 'Plinko', icon: '🔻', desc: 'Drop a ball, hit a multiplier.', grad: 'linear-gradient(135deg,#2a0b1a,#5b1c3a,#8a2b5b)' },
            slots: { name: 'Slots', icon: '🎰', desc: 'Five reels, ten paylines and the Bandit bonus.', grad: 'linear-gradient(135deg,#3d0d20,#7a1f34,#c08a2e)' },
            roulette: { name: 'Roulette', icon: '🎡', desc: 'Number, colour or parity.', grad: 'linear-gradient(135deg,#2a1c0b,#5b3a1c,#8a5b2b)' },
            wheel: { name: 'Wheel', icon: '🎯', desc: 'Spin for a multiplier.', grad: 'linear-gradient(135deg,#0b1a2a,#1c3a5b,#2b5b8a)' },
            keno: { name: 'Keno', icon: '🔢', desc: 'Pick numbers, match the draw.', grad: 'linear-gradient(135deg,#0b1a2a,#123a5b,#1c5b8a)' },
            dragon_tiger: { name: 'Dragon Tiger', icon: '🐉', desc: 'Dragon, Tiger or Tie.', grad: 'linear-gradient(135deg,#2a0b0b,#5b1c1c,#8a2b2b)' },
            sic_bo: { name: 'Sic Bo', icon: '🎲', desc: 'Three dice, big or small.', grad: 'linear-gradient(135deg,#0b2a1a,#1c5b3a,#2b8a5b)' },
            baccarat: { name: 'Baccarat', icon: '🃝', desc: 'Player, Banker or Tie.', grad: 'linear-gradient(135deg,#1a0b2a,#3b1c5b,#5b2b8a)' },
            rps: { name: 'Rock Paper Scissors', icon: '✂️', desc: 'Best of one, winner takes 1.97×.', grad: 'linear-gradient(135deg,#0b1a1a,#1c5b5b,#2b8a8a)' },
            blackjack: { name: 'Blackjack', icon: '🃏', desc: 'Beat the dealer to 21. Hit, stand, double or split.', grad: 'linear-gradient(135deg,#081a11,#0d3d25,#17693f)' },
            auto_roulette: { name: 'Auto Roulette', icon: '🎡', desc: 'Live table. 15s to bet, then the wheel spins.', grad: 'linear-gradient(135deg,#2a1c0b,#5b3a1c,#8a5b2b)' },
            cross_road: { name: 'Cross the Road', icon: '🐓', desc: 'Cross lane by lane. Cash out before the traffic.', grad: 'linear-gradient(135deg,#2f2108,#5b3d0c,#9a6a10)' },
            slots_outlaw: { name: 'Outlaw Hoodies', icon: '🏹', desc: 'Five reels, ten paylines, outlaw wilds.', grad: 'linear-gradient(135deg,#10291a,#1c5230,#2c7a45)' },
            slots_candy: { name: 'Candyhood', icon: '🍬', desc: 'Five reels of candy. Sweet sticky wilds.', grad: 'linear-gradient(135deg,#3a0f2a,#7a1f55,#c04a8a)' }
        };

        const GAME_ART = {
            dice: `<svg viewBox="0 0 120 120" role="img" aria-label="Dice"><defs><linearGradient id="dA" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#ffffff"/><stop offset="1" stop-color="#c7d2fe"/></linearGradient><linearGradient id="dB" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#34d399"/><stop offset="1" stop-color="#047857"/></linearGradient><radialGradient id="dg" cx=".5" cy=".5" r=".5"><stop offset="0" stop-color="#6366f1" stop-opacity=".5"/><stop offset="1" stop-color="#6366f1" stop-opacity="0"/></radialGradient></defs><circle cx="60" cy="64" r="52" fill="url(#dg)"/><ellipse cx="60" cy="104" rx="40" ry="7" fill="#000" opacity=".35"/><g transform="rotate(-16 42 48)"><rect x="16" y="22" width="52" height="52" rx="13" fill="url(#dA)" stroke="#a5b4fc" stroke-width="2"/><g fill="#4338ca"><circle cx="29" cy="35" r="4.2"/><circle cx="55" cy="61" r="4.2"/><circle cx="42" cy="48" r="4.2"/></g></g><g transform="rotate(14 82 80)"><rect x="56" y="54" width="48" height="48" rx="12" fill="url(#dB)" stroke="#065f46" stroke-width="2"/><g fill="#022c22"><circle cx="68" cy="66" r="3.8"/><circle cx="80" cy="66" r="3.8"/><circle cx="92" cy="66" r="3.8"/><circle cx="68" cy="90" r="3.8"/><circle cx="92" cy="90" r="3.8"/></g></g></svg>`,
            coinflip: `<svg viewBox="0 0 120 120" role="img" aria-label="Coinflip"><defs><linearGradient id="cg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#fef3c7"/><stop offset=".5" stop-color="#fbbf24"/><stop offset="1" stop-color="#b45309"/></linearGradient></defs><ellipse cx="60" cy="106" rx="34" ry="6" fill="#000" opacity=".35"/><circle cx="60" cy="60" r="42" fill="url(#cg)" stroke="#92400e" stroke-width="3"/><circle cx="60" cy="60" r="33" fill="none" stroke="#92400e" stroke-width="2" opacity=".55"/><g fill="#92400e"><rect x="58" y="18" width="4" height="6"/><rect x="58" y="96" width="4" height="6"/><rect x="18" y="58" width="6" height="4"/><rect x="96" y="58" width="6" height="4"/></g><text x="60" y="80" font-size="50" font-weight="900" text-anchor="middle" fill="#7c2d12" font-family="sans-serif">$</text><ellipse cx="44" cy="40" rx="15" ry="7" fill="#fff" opacity=".5" transform="rotate(-30 44 40)"/></svg>`,
            limbo: `<svg viewBox="0 0 120 120" role="img" aria-label="Limbo"><defs><linearGradient id="lb" x1="0" y1="1" x2="0" y2="0"><stop offset="0" stop-color="#7c3aed"/><stop offset="1" stop-color="#c4b5fd"/></linearGradient><linearGradient id="lf" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fbbf24"/><stop offset="1" stop-color="#ef4444"/></linearGradient></defs><path d="M60 26 C80 46 80 78 60 100 C40 78 40 46 60 26 Z" fill="url(#lb)" stroke="#5b21b6" stroke-width="2"/><circle cx="60" cy="58" r="9" fill="#0b1020" stroke="#ddd6fe" stroke-width="3"/><path d="M52 96 L46 116 L60 106 L74 116 L68 96 Z" fill="url(#lf)"/><g fill="#fde68a"><circle cx="28" cy="30" r="2.4"/><circle cx="94" cy="40" r="2"/><circle cx="88" cy="22" r="1.6"/><circle cx="24" cy="60" r="1.6"/></g></svg>`,
            crash: `<svg viewBox="0 0 120 120" role="img" aria-label="Crash"><defs><linearGradient id="crg" x1="0" y1="1" x2="1" y2="0"><stop offset="0" stop-color="#10b981"/><stop offset="1" stop-color="#a7f3d0"/></linearGradient></defs><path d="M14 102 L14 18" stroke="#334155" stroke-width="3"/><path d="M14 102 L110 102" stroke="#334155" stroke-width="3"/><path d="M16 98 C40 92 54 70 68 52 C82 34 94 26 106 18 L106 102 L16 102 Z" fill="#10b981" opacity=".12"/><path d="M16 98 C40 92 54 70 68 52 C82 34 94 26 106 18" fill="none" stroke="url(#crg)" stroke-width="5" stroke-linecap="round"/><g transform="translate(98 10) rotate(38)"><path d="M0 0 L12 5 L0 10 L4 5 Z" fill="#f8fafc"/><rect x="-7" y="3" width="9" height="4" rx="2" fill="#f59e0b"/></g><text x="66" y="84" font-size="22" font-weight="900" fill="#34d399" font-family="sans-serif">2.4×</text></svg>`,
            plinko: `<svg viewBox="0 0 120 120" role="img" aria-label="Plinko"><g fill="#64748b"><circle cx="60" cy="22" r="3"/><circle cx="48" cy="38" r="3"/><circle cx="72" cy="38" r="3"/><circle cx="36" cy="54" r="3"/><circle cx="60" cy="54" r="3"/><circle cx="84" cy="54" r="3"/><circle cx="24" cy="70" r="3"/><circle cx="48" cy="70" r="3"/><circle cx="72" cy="70" r="3"/><circle cx="96" cy="70" r="3"/></g><circle cx="60" cy="14" r="7" fill="#22d3ee"/><path d="M60 14 L60 54 L48 70" stroke="#22d3ee" stroke-width="2" opacity=".4" fill="none"/><g><rect x="14" y="92" width="15" height="16" rx="3" fill="#ef4444"/><rect x="35" y="92" width="15" height="16" rx="3" fill="#f59e0b"/><rect x="56" y="92" width="15" height="16" rx="3" fill="#10b981"/><rect x="77" y="92" width="15" height="16" rx="3" fill="#f59e0b"/><rect x="98" y="92" width="15" height="16" rx="3" fill="#ef4444"/></g></svg>`,
            slots: `<svg viewBox="0 0 120 120" role="img" aria-label="Slots"><defs><linearGradient id="sg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fbbf24"/><stop offset="1" stop-color="#b45309"/></linearGradient></defs><rect x="10" y="30" width="100" height="58" rx="12" fill="url(#sg)" stroke="#78350f" stroke-width="2"/><rect x="16" y="36" width="88" height="46" rx="8" fill="#0b1020"/><g><rect x="20" y="40" width="24" height="38" rx="5" fill="#f8fafc"/><rect x="48" y="40" width="24" height="38" rx="5" fill="#f8fafc"/><rect x="76" y="40" width="24" height="38" rx="5" fill="#f8fafc"/></g><g font-size="26" font-weight="900" text-anchor="middle" font-family="sans-serif"><text x="32" y="68" fill="#dc2626">7</text><text x="60" y="68" fill="#dc2626">7</text><text x="88" y="68" fill="#dc2626">7</text></g><g fill="#fef08a"><circle cx="18" cy="34" r="3"/><circle cx="102" cy="34" r="3"/><circle cx="60" cy="26" r="3"/></g><rect x="52" y="86" width="16" height="10" rx="3" fill="#78350f"/></svg>`,
            roulette: `<svg viewBox="0 0 120 120" role="img" aria-label="Roulette"><circle cx="60" cy="60" r="46" fill="#0b1020" stroke="#b45309" stroke-width="4"/><g><path d="M60 60 L60 14 A46 46 0 0 1 106 60 Z" fill="#dc2626"/><path d="M60 60 L106 60 A46 46 0 0 1 60 106 Z" fill="#111827"/><path d="M60 60 L60 106 A46 46 0 0 1 14 60 Z" fill="#dc2626"/><path d="M60 60 L14 60 A46 46 0 0 1 60 14 Z" fill="#111827"/></g><circle cx="60" cy="60" r="18" fill="#065f46" stroke="#fbbf24" stroke-width="2"/><circle cx="60" cy="60" r="4" fill="#fbbf24"/><circle cx="90" cy="32" r="5" fill="#f8fafc"/></svg>`,
            wheel: `<svg viewBox="0 0 120 120" role="img" aria-label="Wheel"><g><path d="M60 60 L60 12 A48 48 0 0 1 108 60 Z" fill="#10b981"/><path d="M60 60 L108 60 A48 48 0 0 1 60 108 Z" fill="#3b82f6"/><path d="M60 60 L60 108 A48 48 0 0 1 12 60 Z" fill="#8b5cf6"/><path d="M60 60 L12 60 A48 48 0 0 1 60 12 Z" fill="#f59e0b"/></g><circle cx="60" cy="60" r="15" fill="#0b1020" stroke="#f8fafc" stroke-width="3"/><path d="M60 4 L53 22 L67 22 Z" fill="#f8fafc"/></svg>`,
            keno: `<svg viewBox="0 0 120 120" role="img" aria-label="Keno"><rect x="10" y="10" width="100" height="100" rx="14" fill="#0b1020" stroke="#1c5b8a" stroke-width="3"/><g font-family="sans-serif" font-weight="800" font-size="15" text-anchor="middle"><g fill="#334155"><circle cx="30" cy="34" r="12"/><circle cx="60" cy="34" r="12"/><circle cx="90" cy="34" r="12"/><circle cx="30" cy="64" r="12"/><circle cx="60" cy="64" r="12"/><circle cx="90" cy="64" r="12"/><circle cx="30" cy="94" r="12"/><circle cx="60" cy="94" r="12"/><circle cx="90" cy="94" r="12"/></g><g fill="#e2e8f0"><text x="30" y="39">7</text><text x="60" y="39">12</text><text x="90" y="39">23</text><text x="30" y="69">34</text><text x="60" y="69">45</text><text x="90" y="69">56</text><text x="30" y="99">68</text><text x="60" y="99">72</text><text x="90" y="99">80</text></g><circle cx="60" cy="64" r="12" fill="#10b981"/><text x="60" y="69" fill="#04130d">45</text></g></svg>`,
            dragon_tiger: `<svg viewBox="0 0 120 120" role="img" aria-label="Dragon Tiger"><g transform="rotate(-12 40 60)"><rect x="12" y="28" width="46" height="64" rx="8" fill="#0b1020" stroke="#ef4444" stroke-width="3"/><text x="35" y="72" font-size="30" text-anchor="middle" font-family="sans-serif">🐉</text></g><g transform="rotate(12 82 60)"><rect x="62" y="28" width="46" height="64" rx="8" fill="#0b1020" stroke="#f59e0b" stroke-width="3"/><text x="85" y="72" font-size="30" text-anchor="middle" font-family="sans-serif">🐅</text></g><circle cx="60" cy="60" r="13" fill="#0b1020" stroke="#f8fafc" stroke-width="2"/><text x="60" y="65" font-size="12" font-weight="900" text-anchor="middle" fill="#f8fafc" font-family="sans-serif">VS</text></svg>`,
            sic_bo: `<svg viewBox="0 0 120 120" role="img" aria-label="Sic Bo"><g><rect x="12" y="54" width="40" height="40" rx="8" fill="#f8fafc" stroke="#1c5b3a" stroke-width="2"/><g fill="#0b1020"><circle cx="24" cy="66" r="4"/><circle cx="40" cy="82" r="4"/></g></g><g><rect x="42" y="30" width="40" height="40" rx="8" fill="#f8fafc" stroke="#1c5b3a" stroke-width="2"/><g fill="#0b1020"><circle cx="54" cy="42" r="4"/><circle cx="70" cy="58" r="4"/></g></g><g><rect x="70" y="56" width="40" height="40" rx="8" fill="#f8fafc" stroke="#1c5b3a" stroke-width="2"/><g fill="#ef4444"><circle cx="82" cy="68" r="4"/><circle cx="98" cy="68" r="4"/><circle cx="90" cy="84" r="4"/></g></g></svg>`,
            baccarat: `<svg viewBox="0 0 120 120" role="img" aria-label="Baccarat"><g transform="rotate(-10 40 60)"><rect x="12" y="26" width="46" height="66" rx="8" fill="#f8fafc" stroke="#5b2b8a" stroke-width="3"/><text x="35" y="56" font-size="20" font-weight="900" text-anchor="middle" fill="#dc2626" font-family="sans-serif">A</text><text x="35" y="82" font-size="22" text-anchor="middle" font-family="sans-serif">♠</text></g><g transform="rotate(10 82 60)"><rect x="62" y="26" width="46" height="66" rx="8" fill="#0b1020" stroke="#5b2b8a" stroke-width="3"/><text x="85" y="56" font-size="20" font-weight="900" text-anchor="middle" fill="#f8fafc" font-family="sans-serif">K</text><text x="85" y="82" font-size="22" text-anchor="middle" font-family="sans-serif">♣</text></g></svg>`,
            rps: `<svg viewBox="0 0 120 120" role="img" aria-label="Rock Paper Scissors"><circle cx="60" cy="60" r="50" fill="none" stroke="#2b8a8a" stroke-width="2" stroke-dasharray="4 6"/><text x="30" y="54" font-size="32" text-anchor="middle" font-family="sans-serif">✊</text><text x="60" y="94" font-size="32" text-anchor="middle" font-family="sans-serif">✋</text><text x="90" y="54" font-size="32" text-anchor="middle" font-family="sans-serif">✌</text></svg>`
        };

        // The lobby's order, shared with the client catalogue. Keeping this explicit means a
        // new game is never left out of the lobby because it was added to one list and not
        // the other: the home page and the casino grid read this response.
        const ORDER = [
            'cross_road', 'dice', 'plinko', 'roulette', 'crash', 'wheel', 'blackjack', 'coinflip',
            'slots', 'slots_outlaw', 'slots_candy', 'baccarat', 'limbo', 'keno',
            'dragon_tiger', 'sic_bo', 'rps', 'auto_roulette'
        ];

        // The card artwork the lobby actually paints comes from `game-card-artwork.js`, which
        // knows every slug including the themed slots. The inline art here is the API's own
        // fallback, so the newer games reuse the closest family drawing rather than shipping
        // a second copy of the same SVG in this route.
        const ART_FALLBACK = {
            blackjack: 'baccarat',
            auto_roulette: 'roulette',
            cross_road: 'dice',
            slots_outlaw: 'slots',
            slots_candy: 'slots'
        };
        const games = ORDER.map(slug => ({
            slug,
            name: GAME_META[slug].name,
            desc: GAME_META[slug].desc,
            grad: GAME_META[slug].grad,
            icon: GAME_META[slug].icon,
            art: GAME_ART[slug] || GAME_ART[ART_FALLBACK[slug]] || GAME_ART.dice
        }));

        res.json({ games });
    } catch (err) {
        console.error('Games list error:', err);
        res.status(500).json({ error: 'Failed to fetch games list' });
    }
});

// A known path reached with the wrong verb is 405, not 404.
    //
    // This sits above the user and auth routers, not below them, and that placement is the
    // whole fix. `userRoutes` installs `router.use(requireAuth)`, which runs before Express
    // matches a route -- so with the check after the mount, every wrong verb on `/api/user/*` was
    // answered 401 "Authentication is required." That is not a slightly unhelpful status: an
    // authenticated user was told they were not authenticated. From the front end it is
    // indistinguishable from a lapsed session, which is precisely the report it produces -- a
    // form that "will not save" and a sign-in that appears to work.
    //
    // It discloses nothing new to an anonymous caller. A correct verb on a registered path with
    // no token already answers 401, which confirms the path exists just as a 405 would; the
    // `Allow` header simply names the verbs.
    //
    // Mounted at the root rather than under `/api`, so the same answer reaches the public routes
    // that declare their verbs -- the referral link `/r/CODE` is one, and a `POST` to it was
    // reaching the route's own 404 rather than a 405 naming `GET`. A path that matches nothing
    // in the registry is passed through unchanged, so this never turns an unknown URL into a 405.
    app.use((req, res, next) => {
        // `req.path` inside a mounted router is relative to the mount, so the registry is asked
        // about the full path.
        const pathname = req.originalUrl.split('?')[0];
        const allowed = methodsFor(pathname);
        if (!allowed) return next();

        // OPTIONS is the CORS preflight and discovery verb, and is answered for every known
        // path regardless of what the caller sent. Advertised so a client can find the verb.
        const verbs = allowed.includes('OPTIONS') ? allowed : [...allowed, 'OPTIONS'];
        res.set('Allow', verbs.join(', '));

        // 200 with a body, not 204: a 204 must carry no body, and the body-less response drops
        // the `Allow` header this exists to publish.
        if (req.method === 'OPTIONS') {
            return res.status(200).json({ allowed: verbs });
        }
        if (allowed.includes(req.method)) return next();

        return res.status(405).json({
            error: `${req.method} is not allowed for this endpoint.`,
            allowed: verbs,
            hint: `Use ${verbs.filter((verb) => verb !== 'OPTIONS').join(' or ')} with ${pathname}.`,
        });
    });

    app.use('/api/auth', authRoutes);
    app.use('/', publicRoutes);
    app.use('/api/user', userRoutes);

// 404 Handlers
app.use('/api', (req, res) => res.status(404).json({ error: 'API route not found.' }));
app.use((req, res) => res.status(404).send('Page not found.'));

/* -------------------------------------------------------------------------- */
/*                          GLOBAL ERROR HANDLER                              */
/* -------------------------------------------------------------------------- */

app.use((error, req, res, next) => {
    if (res.headersSent) {
        return next(error);
    }

    // Handle Body-Parser & Syntax Errors
    if (error instanceof SyntaxError && error.status === 400 && 'body' in error) {
        return res.status(400).json({ error: 'Invalid JSON payload format.' });
    }

    const status = Number(error.status || error.statusCode);

    if (status === 413) {
        return res.status(413).json({ error: 'Request body exceeds maximum size limit (32kb).' });
    }

    if (Number.isInteger(status) && status >= 400 && status < 500) {
        return res.status(status).json({ error: error.message || 'Invalid request parameters.' });
    }

    console.error('Unhandled Application Error:', error);
    return res.status(500).json({ error: 'An unexpected internal server error occurred.' });
});

// Public casino routes that live in this file rather than a router still need registry
// entries, or a wrong verb answers 404 instead of the 405 every other API path returns.
registerMethod(/^\/api\/v1\/config\/?$/, ['GET']);
registerMethod(/^\/api\/v1\/auth\/session\/?$/, ['GET']);
registerMethod(/^\/api\/v1\/wallet\/balances\/?$/, ['GET']);
registerMethod(/^\/api\/v1\/wallet\/deposit-address\/?$/, ['POST']);
registerMethod(/^\/api\/v1\/wallet\/withdraw\/?$/, ['POST']);
registerMethod(/^\/api\/v1\/wallet\/tip\/?$/, ['POST']);
registerMethod(/^\/api\/v1\/wallet\/redeem\/?$/, ['POST']);
registerMethod(/^\/api\/v1\/wallet\/transactions\/?$/, ['GET']);
registerMethod(/^\/api\/v1\/fairness\/seed\/?$/, ['GET']);
registerMethod(/^\/api\/v1\/fairness\/client-seed\/?$/, ['POST']);
registerMethod(/^\/api\/v1\/fairness\/rotate\/?$/, ['POST']);
registerMethod(/^\/api\/v1\/fairness\/verify\/?$/, ['POST']);
registerMethod(/^\/api\/v1\/games\/?$/, ['GET']);
registerMethod(/^\/api\/v1\/games\/[^/]+\/bet\/?$/, ['POST']);
registerMethod(/^\/api\/v1\/games\/[^/]+\/step\/?$/, ['POST']);
registerMethod(/^\/api\/v1\/games\/[^/]+\/cashout\/?$/, ['POST']);
registerMethod(/^\/api\/v1\/games\/[^/]+\/active\/?$/, ['GET']);
registerMethod(/^\/api\/v1\/bets\/live\/?$/, ['GET']);
registerMethod(/^\/api\/v1\/bets\/mine\/?$/, ['GET']);
registerMethod(/^\/api\/v1\/bets\/[^/]+\/verify\/?$/, ['GET']);
registerMethod(/^\/api\/v1\/notifications\/?$/, ['GET']);
registerMethod(/^\/api\/v1\/notifications\/read-all\/?$/, ['POST']);
registerMethod(/^\/api\/v1\/favorites\/?$/, ['GET']);
registerMethod(/^\/api\/v1\/favorites\/[^/]+\/?$/, ['POST', 'DELETE']);
registerMethod(/^\/api\/casino\/live-bets\/?$/, ['GET']);
registerMethod(/^\/api\/casino\/games\/?$/, ['GET']);
registerMethod(/^\/api\/leaderboard\/?$/, ['GET']);

module.exports = app;