/**
 * The verified-identity gate.
 *
 * Sits after `requireAuth` and answers one question: has this account completed
 * identity verification? Everything that stakes, deposits, withdraws or claims
 * money is behind it.
 *
 * A 403 with `code: 'KYC_REQUIRED'` is deliberate rather than a generic refusal.
 * The client has one hook on that code that opens the verification prompt, so the
 * next screen a player sees is the check that unblocks them rather than a toast
 * that says "forbidden".
 *
 * The status read is cached for a few seconds inside `services/kyc`, because the
 * gate runs on every wager. A verified account therefore costs one indexed read
 * per five seconds at most, and the cache is invalidated immediately when a
 * submission or an operator decision changes the answer.
 */

const kyc = require('../services/kyc');
const roles = require('../services/roles');

const MESSAGES = {
    unverified: 'Verify your identity before you can deposit, withdraw or play.',
    pending: 'Your identity check is under review. Betting and cashier actions are paused until it is complete.',
    rejected: 'Your identity verification was not approved. Update your details to continue.',
    verified: ''
};

async function requireVerified(req, res, next) {
    if (!req.user?.id) {
        return res.status(401).json({ error: 'Authentication is required.', code: 'missing_token' });
    }

    let status;
    try {
        status = await kyc.statusValue(req.user.id);
    } catch (error) {
        console.error('KYC gate could not read account status:', error.message);
        return res.status(503).json({
            error: 'Could not confirm your verification status. Try again.',
            code: 'KYC_UNAVAILABLE'
        });
    }

    if (status === 'verified') return next();

    // The platform owner does not complete a player identity check. The owner email is
    // verified server-side here, not from a client role, so this bypass cannot be copied to
    // another account by editing a database row.
    try {
        const access = await roles.getRole(req.user.id);
        if (access.isOwner) return next();
    } catch (error) {
        console.error('KYC gate could not resolve the owner exemption:', error.message);
        return res.status(503).json({
            error: 'Could not confirm your verification status. Try again.',
            code: 'KYC_UNAVAILABLE'
        });
    }

    res.set('Cache-Control', 'no-store');
    return res.status(403).json({
        error: MESSAGES[status] || MESSAGES.unverified,
        code: 'KYC_REQUIRED',
        kycStatus: status,
        verifyUrl: '/verify'
    });
}

module.exports = { requireVerified };
