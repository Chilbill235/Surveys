/**
 * Enforces the jurisdiction policy before a request reaches a route that can move money,
 * create an account, or start a verification.
 *
 * Pages get a readable refusal at `/restricted`; API calls get a machine-readable 451 so the
 * client can show the same explanation without pretending it was a server error. Static
 * assets and webhooks are skipped: a webhook is not a player, and a blocked visitor still
 * needs the CSS for the page that explains the block.
 */

const jurisdictions = require('../services/gamblingJurisdictions');

const SKIP_PREFIXES = [
    '/api/payments/nowpayments/ipn',
    '/api/kyc/didit/webhook',
    '/api/auth/ban-status',
    '/api/maintenance',
    '/health',
    '/restricted',
    '/banned',
    '/assets/',
    '/images/',
    '/fonts/'
];

const GUARDED_PAGE = /^\/(verify|account|casino|referral|identity|transactions|leaderboard)(\/|$)/i;

function isStaticAsset(pathname) {
    return /\.(?:css|js|mjs|map|png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|otf|json|webmanifest|txt|xml)$/i.test(pathname);
}

function geoGuard(req, res, next) {
    const pathname = String(req.path || '/').toLowerCase();
    if (SKIP_PREFIXES.some((prefix) => pathname.startsWith(prefix))) return next();
    if (isStaticAsset(pathname)) return next();

    const verdict = jurisdictions.checkRequest(req, { strict: true });
    if (!verdict.blocked) {
        req.geo = verdict;
        return next();
    }

    const acceptsJson = String(req.headers.accept || '').includes('application/json')
        || pathname.startsWith('/api/');

    if (acceptsJson) {
        res.set('Cache-Control', 'no-store');
        return res.status(451).json({
            error: verdict.reason || 'This region is not served.',
            code: verdict.code || 'GEO_BLOCKED',
            country: verdict.country || null,
            region: verdict.region || null
        });
    }

    // Only product pages are redirected. A legal page or the home page remains readable,
    // and the restriction page itself is explicitly skipped above.
    if (GUARDED_PAGE.test(pathname)) {
        const target = new URL('/restricted', `${req.protocol}://${req.get('host')}`);
        if (verdict.country) target.searchParams.set('country', verdict.country);
        if (verdict.region) target.searchParams.set('region', verdict.region);
        if (verdict.code) target.searchParams.set('code', verdict.code);
        res.set('Cache-Control', 'no-store');
        return res.redirect(302, target.toString());
    }
    return next();
}

module.exports = { geoGuard };
