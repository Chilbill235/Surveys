/**
 * Startup diagnostics for the secrets that silently disable a feature.
 *
 * ## Why this exists separately from `server.js`
 *
 * `server.js` has always warned about an unconfigured email provider, and that warning is still
 * there. It has never once run in production. Vercel does not start this project with
 * `npm start`: it builds `api/index.js`, which re-exports `src/app.js`. So on a deployed instance
 * the whole diagnostic block in `server.js` is dead code, and a misconfiguration that silences
 * every email in the app produced no output at all -- which is exactly what happened. The app
 * accepted registrations, returned `{ requiresVerification: true }`, and told every new user to
 * check an inbox that nothing was ever going to arrive in.
 *
 * `src/app.js` is the one module both entry points load, so this is called from there instead.
 *
 * ## Why these particular secrets
 *
 * Every secret checked here fails *quietly*. None of them throws, none of them returns an error a
 * caller can see, and in most cases the endpoint still answers 200. A missing `CRON_SECRET` makes
 * the reconciliation endpoints answer 503; a missing IPN secret makes the webhook refuse every
 * deposit callback, so money arrives and is never credited; a missing provider key makes the
 * deposit button refuse with a generic message. All of them look like a provider fault, a stuck
 * transaction, or a bug, and none of them look like a missing environment variable. Reporting them
 * by name at cold start is the difference between a five-second fix and an afternoon.
 */
const { emailConfiguration } = require('./mailer');
const { resolvePublicBaseUrl, resolvePublicSiteUrl, isPubliclyReachable } = require('./publicBaseUrl');

/** Set by the first call, so a process with many entry points reports once. */
let reported = false;

/**
 * Whether a variable is absent or still carrying an unusable example value.
 *
 * Two distinct failures, both of which leave a variable *set*:
 *
 *   - An obvious placeholder, from a deployment created by copying an example file. Checked by the
 *     leading word, which is how every placeholder in this project's own documentation is written.
 *   - A reserved documentation domain. `example.com` and its siblings are reserved by RFC 2606 and
 *     can never be a verified sender at Brevo, so an address on one is a configuration that is
 *     present, non-empty, passes every "is it set" check, and fails on every send. That combination
 *     is strictly worse than a missing value, because it also defeats the checks that do exist.
 */
function isMissing(value) {
    const trimmed = String(value ?? '').trim();
    if (!trimmed) return true;
    if (/^(your|example|changeme|placeholder|todo|xxx+)/i.test(trimmed)) return true;
    return /@(example\.(com|org|net)|test|invalid|localhost)\b/i.test(trimmed);
}

/**
 * The checks, as data, so a caller can render them rather than only log them.
 *
 * Split out because the same list backs the startup warning and the operator diagnostics endpoint,
 * and the two drifting apart would mean the endpoint reporting a healthy configuration that the
 * startup path had already warned about.
 */
function serviceConfigurationProblems(env = process.env) {
    const problems = [];
    const mail = emailConfiguration(env);

    if (!mail.configured) {
        // Spelled out per-variable rather than as "email is not configured", because the three
        // ways it can be unconfigured need three different fixes: a missing key, a missing sender,
        // or a deployment that copied `.env.example` and brought its placeholders with it.
        const detail = [];
        if (!mail.provider) detail.push('no provider key (BREVO_API_KEY or RESEND_API_KEY)');
        if (isMissing(mail.sender)) detail.push('EMAIL_FROM is unset or still a placeholder');
        if (mail.provider && !mail.apiKeyPresent) detail.push(`${mail.provider} is selected but its API key is missing`);
        problems.push(
            'Email is not configured (' + detail.join('; ') + '). No signup confirmation, password '
            + 'reset, magic link or receipt email can be delivered.'
        );
    } else {
        // Configured, but possibly with values that are set and useless. Both halves are checked
        // rather than short-circuiting on the first, because an operator fixing one of them and
        // redeploying should not have to come back for the other.
        const unusable = [];
        if (isMissing(mail.sender)) {
            unusable.push(`EMAIL_FROM is "${mail.sender}", which cannot be a verified sender`);
        }
        if (mail.provider === 'brevo' && isMissing(env.BREVO_API_KEY)) {
            unusable.push('BREVO_API_KEY is still the example value');
        }
        if (mail.provider === 'resend' && isMissing(env.RESEND_API_KEY)) {
            unusable.push('RESEND_API_KEY is still the example value');
        }
        if (unusable.length > 0) {
            problems.push(
                `Email looks configured but cannot deliver (${unusable.join('; ')}). ` +
                'Every send will be rejected until these are replaced with real values.'
            );
        }
    }

    // The webhook answers 503 when it cannot verify a signature, so a missing secret means deposits
    // are never credited no matter how much money arrives. It is the most expensive entry here.
    // Checked here rather than only where the link is built, because the two symptoms are far apart
    // and neither names the cause: the app refuses to send a link that cannot be opened, so the
    // user is told "check your email" and there is no email. Found by sending every email in the
    // app for real -- password reset and magic link were the only two that refused, and both
    // refused for this variable rather than for anything to do with email.
    //
    // `isPubliclyReachable` rather than `resolvePublicBaseUrl().ok` alone, because the senders gate
    // on the stronger of the two: a well-formed `http://localhost:3001` resolves fine and is still
    // refused, because a link that only opens on the server that generated it is not a link.
    const baseUrl = resolvePublicBaseUrl(env);
    const siteUrl = resolvePublicSiteUrl(env);
    if (!baseUrl.ok || !isPubliclyReachable(baseUrl.baseUrl)) {
        problems.push(
            'APP_BASE_URL is '
            + (baseUrl.ok ? `"${env.APP_BASE_URL}", whose first origin is not reachable from the public internet`
                : (env.APP_BASE_URL ? `"${env.APP_BASE_URL}", which is not a usable URL` : 'not set'))
            + '. Provider callbacks (deposits, payouts) are built from that first origin, so a provider '
            + 'cannot reach the app and a deposit can stay pending forever. Put the public HTTPS origin first.'
        );
    }
    if (!siteUrl.ok && baseUrl.ok) {
        problems.push(
            'APP_BASE_URL has no origin that is reachable from the public internet. Password reset and '
            + 'magic link emails are refused outright, because a link nobody can open is worse than no '
            + 'message. Add the public HTTPS origin to APP_BASE_URL.'
        );
    }

    if (isMissing(env.NOWPAYMENTS_IPN_SECRET)) {
        problems.push(
            'NOWPAYMENTS_IPN_SECRET is not set, so every deposit callback is refused and no deposit '
            + 'is ever credited.'
        );
    }
    if (isMissing(env.NOWPAYMENTS_API_KEY)) {
        problems.push('NOWPAYMENTS_API_KEY is not set, so crypto deposit addresses cannot be created.');
    }
    if (isMissing(env.CRON_SECRET)) {
        problems.push(
            'CRON_SECRET is not set, so scheduled deposit and payout reconciliation is disabled and '
            + 'the recovery endpoints answer 503.'
        );
    }

    return problems;
}

/**
 * Logs any missing secret, once per process.
 *
 * Never throws. Every one of these is a degraded feature rather than a broken server, and taking
 * the whole site down over an email provider would turn a missed signup email into an outage. A
 * loud line in the function's own logs is the proportionate response, and it is a line the
 * deployed app now actually produces.
 */
function reportServiceConfiguration({ env = process.env, logger = console } = {}) {
    if (reported) return [];
    reported = true;

    let problems;
    try {
        problems = serviceConfigurationProblems(env);
    } catch (error) {
        // A diagnostic that throws is worse than no diagnostic: it would break the module load
        // that both entry points depend on, and take the app down while reporting a config problem.
        // The logging is guarded for the same reason -- `console` is the one dependency here that
        // no caller controls, and this is the last thing to run before the app starts serving.
        try {
            logger.error(`Startup diagnostics could not run: ${error.message}`);
        } catch {
            // Nothing left to do. Returning no problems is the safe answer: it stays silent rather
            // than claiming a configuration it could not actually read is healthy.
        }
        return [];
    }

    if (problems.length > 0) {
        // The logging is guarded as well as the check. This runs during module load, where an
        // uncaught throw takes down every request the app would have served, so the worst possible
        // outcome for a diagnostic is a crash -- and `console` itself is the one dependency here
        // that no caller controls.
        try {
            logger.error(
                `Startup: ${problems.length} service configuration problem(s). Each one silently disables a `
                + 'feature rather than failing loudly:\n  - ' + problems.join('\n  - ')
            );
        } catch {
            // Nothing to do and nowhere to report it: the problems have already been computed and
            // returned to the caller, which is the durable path.
        }
    }
    return problems;
}

/** Exposed for tests, which need to re-run a check that is otherwise once-per-process. */
function resetForTesting() {
    reported = false;
}

module.exports = {
    serviceConfigurationProblems,
    reportServiceConfiguration,
    resetForTesting
};