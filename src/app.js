require('dotenv').config();
const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const helmet = require('helmet');

const authRoutes = require('./routes/authRoutes');
const publicRoutes = require('./routes/publicRoutes');
const userRoutes = require('./routes/userRoutes');
const maintenanceRoutes = require('./routes/maintenanceRoutes');
const { methodsFor } = require('./routes/methodRegistry');
const paymentController = require('./controllers/paymentController');
const { isDemoModeEnabled } = require('./services/demoMode');
const { reportServiceConfiguration } = require('./services/startupDiagnostics');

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

// A single original game. The slug is validated client-side against the known game
// list; an unknown slug renders the lobby rather than a dead page.
app.get(['/casino/originals/:game', '/casino/originals/:game/'], (req, res) => {
    sendHtml(res, 'index.html');
});

// The bare `/` and the legacy `/offers` both resolve to the casino lobby so old
// links and bookmarks land on the product rather than a 404.
app.get(['/', '/offers', '/offers/'], (req, res) => {
    res.redirect(301, '/casino/originals');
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

app.get(['/demo', '/demo/'], (req, res) => {
    if (!isDemoModeEnabled()) {
        return res.status(404).send('Page not found.');
    }
    return sendHtml(res, 'demo.html');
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
const TRANSACTION_SLUGS = ['credit-grants', 'deposits', 'withdrawals', 'rewards', 'offers', 'refunds'];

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

app.get(['/account', '/account/'], (req, res) => {
    sendHtml(res, 'account.html');
});

/**
 * The account page's other sections have addresses too, for the same reason the transaction lists
 * do: a tab is a place, and a place is a path.
 *
 * `?tab=profile` would have been shorter and worse. A query string is not something a person can
 * read out or recognise in a link preview, it is not what a browser's address bar highlights as
 * the current page, and it survives into every referrer header on the site. The tab a reader is on
 * is part of where they are, not a parameter on it.
 *
 * `/transactions` and its sub-paths live in the handler above, because that list is a different
 * thing from a tab on this page: it is the one a reader arrives at from a notification or an
 * email, and it has filters of its own. The tab strip here selects it too, so a reader who lands
 * on `/transactions` sees the same four sections as a reader who landed on `/account` -- with
 * Transactions already open.
 */
app.get([
    '/account/profile',
    '/account/profile/',
    '/account/affiliates',
    '/account/affiliates/',
    '/account/transactions',
    '/account/transactions/'
], (req, res) => {
    sendHtml(res, 'account.html');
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

// Same reason as `/index.html` and `/login.html` above: the file is real and static would serve
// it directly, giving the same content a second URL with no canonical form and no redirect
// behaviour, so a link that arrives at the file form skips the route.
app.get('/cookies.html', (req, res) => res.redirect(301, '/cookies'));
app.get('/aml.html', (req, res) => res.redirect(301, '/aml'));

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

module.exports = app;