const test = require('node:test');
const assert = require('node:assert/strict');

const { serviceConfigurationProblems, reportServiceConfiguration, resetForTesting } =
    require('../src/services/startupDiagnostics');

/**
 * Why these are tested as data rather than by running the app.
 *
 * The failure this exists to prevent is one no test would otherwise catch. Vercel runs
 * `api/index.js`, which re-exports `src/app.js`; it never starts `npm start`. So the start-up
 * warnings in `server.js` are dead code in production, and a deployment with no email provider
 * reported nothing while silently dropping every message in the app.
 *
 * The check is therefore worth pinning down in three dimensions: it has to be reachable from the
 * module both entry points load, it has to say which variable is wrong rather than "email is
 * broken", and it has to catch the values that are *set* and useless as well as the ones missing.
 * The last is the one a plain presence check loses.
 */

/** A deployment with everything configured and nothing placeholder-shaped. */
const HEALTHY = {
    // A public origin, not the development default. Without it this fixture trips the base-URL
    // check, because an omitted APP_BASE_URL resolves to localhost and is correctly refused.
    APP_BASE_URL: 'https://revu-gamma.vercel.app',
    BREVO_API_KEY: 'xKDJ8sqfK2nP',
    EMAIL_FROM: 'no-reply@realdomain.co',
    NOWPAYMENTS_API_KEY: 'np-key',
    NOWPAYMENTS_IPN_SECRET: 'ipn-secret',
    CRON_SECRET: 'cron-secret'
};

const problemsFor = (env) => serviceConfigurationProblems(env);
const mentions = (problems, pattern) => problems.some((p) => pattern.test(p));

test('a fully configured environment reports nothing', () => {
    assert.deepEqual(problemsFor({ ...HEALTHY }), []);
});

test('a missing email provider is reported by name, not as "email is broken"', () => {
    // "Email is not configured" does not tell an operator which of three variables to go and set,
    // and the two ways it can be unset need different fixes.
    const problems = problemsFor({ ...HEALTHY, BREVO_API_KEY: '', EMAIL_FROM: '' });
    const email = problems.find((p) => p.startsWith('Email is not configured'));
    assert.ok(email, 'the email problem was not reported at all');
    assert.match(email, /BREVO_API_KEY|RESEND_API_KEY/, 'the provider key is not named');
    assert.match(email, /EMAIL_FROM/, 'the sender is not named');
});

test('a sender on a reserved documentation domain is caught even though it is set', () => {
    // The case a plain "is it set" check loses. `you@example.com` is non-empty, so every existing
    // check passes it, and Brevo rejects it on every send because RFC 2606 reserves the domain for
    // documentation. A variable that is set, passes every check, and fails on every use is worse
    // than one that is missing, because it also defeats the checks that do exist.
    const problems = problemsFor({ ...HEALTHY, EMAIL_FROM: 'you@example.com' });
    assert.ok(
        mentions(problems, /EMAIL_FROM is "you@example\.com"/),
        `a reserved-domain sender was reported as configured: ${JSON.stringify(problems)}`
    );
});

test('an example credential is caught even though it is set', () => {
    // The other half of the same problem: a deployment created by copying a template has every
    // variable present and every one of them useless.
    for (const key of ['your-brevo-key', 'YOUR_BREVO_KEY_HERE', 'changeme', 'placeholder', 'TODO']) {
        const problems = problemsFor({ ...HEALTHY, BREVO_API_KEY: key });
        assert.equal(problems.length, 1, `"${key}" was accepted as a real credential: ${JSON.stringify(problems)}`);
        assert.match(problems[0], /cannot deliver/);
    }
});

test('an example value in a non-email secret is caught too', () => {
    // The placeholder test is about the class, not the one variable it was written for: a copied
    // template fills in every secret at once.
    const problems = problemsFor({ ...HEALTHY, CRON_SECRET: 'changeme' });
    assert.match(problems.join(' '), /CRON_SECRET is not set/);
});

test('the IPN secret is reported, because without it no deposit is ever credited', () => {
    // The most expensive entry in the list: the webhook answers 503 rather than erroring, money
    // arrives at the address, and the balance never moves. Without a named warning this presents
    // as a provider fault and is investigated in the wrong place.
    const problems = problemsFor({ ...HEALTHY, NOWPAYMENTS_IPN_SECRET: '' });
    assert.ok(
        mentions(problems, /NOWPAYMENTS_IPN_SECRET is not set/),
        `the IPN secret was not reported: ${JSON.stringify(problems)}`
    );
    assert.ok(
        mentions(problems, /no deposit is ever credited/),
        `the IPN secret was reported without saying what it costs: ${JSON.stringify(problems)}`
    );
});

test('every quietly-disabling secret is covered, not just email', () => {
    // The class is the point, not the individual variable. A secret added later that also fails
    // silently has to be added here too, and this is the test that makes the list worth reading.
    const problems = problemsFor({});
    for (const name of ['BREVO_API_KEY', 'EMAIL_FROM', 'NOWPAYMENTS_API_KEY', 'NOWPAYMENTS_IPN_SECRET', 'CRON_SECRET']) {
        assert.ok(
            mentions(problems, new RegExp(name)),
            `${name} can be missing with no diagnostic: ${JSON.stringify(problems)}`
        );
    }
});

test('the check reads the environment it is handed, not the process', () => {
    // Caught while building this: `serviceConfigurationProblems(env)` described email from
    // `process.env` while describing everything else from `env`, so the two halves could disagree
    // and a caller could be told an environment was healthy using values from a different one.
    const problems = problemsFor({ BREVO_API_KEY: '', EMAIL_FROM: '' });
    assert.ok(
        mentions(problems, /Email is not configured/),
        'an explicit empty environment was reported as configured because process.env was read instead'
    );
});

test('an unusable APP_BASE_URL is reported, because it silently disables two emails', async () => {
    // Found by sending every email in the app for real: password reset and magic link were the only
    // two that refused, and they refused for this variable rather than for anything to do with
    // email. Both symptoms point somewhere else entirely -- "check your inbox" for the user, and
    // `no-public-url` in a log nobody reads -- so nothing named the actual cause.
    //
    // Written against the injected fixture rather than the real environment: this file does not
    // load `.env`, so `process.env` carries no credentials here and an ambient read would report
    // every other secret as missing and bury the assertion.
    const at = (appBaseUrl) => problemsFor({ ...HEALTHY, APP_BASE_URL: appBaseUrl });

    // A well-formed localhost URL. `resolvePublicBaseUrl` accepts this one, which is the trap: the
    // senders gate on reachability, so checking only that the URL parses would report a healthy
    // configuration for one that cannot send.
    const localhost = at('http://localhost:3001');
    assert.ok(
        localhost.some((p) => /APP_BASE_URL is "http:\/\/localhost:3001"/),
        `an unreachable base URL was reported as healthy: ${JSON.stringify(localhost)}`
    );
    assert.ok(
        localhost.some((p) => /Password reset and magic link/),
        `the cost was not stated: ${JSON.stringify(localhost)}`
    );

    // An omitted value falls back to the development default, which is localhost, so it is caught
    // by the same check rather than being treated as "unset" and passing.
    const omitted = problemsFor({ ...HEALTHY, APP_BASE_URL: undefined });
    assert.ok(
        omitted.some((p) => /APP_BASE_URL/),
        `an omitted APP_BASE_URL was not reported: ${JSON.stringify(omitted)}`
    );

    // Unparseable is a different mistake from unreachable, and the message says which.
    const nonsense = at('not a url');
    assert.ok(
        nonsense.some((p) => /not a usable URL/),
        `an unparseable base URL was not reported as such: ${JSON.stringify(nonsense)}`
    );

    // The public origin is what a deployment actually runs with, and must stay silent.
    assert.deepEqual(at('https://revu-gamma.vercel.app'), []);
});

test('the report runs once per process and never throws', () => {
    // Once, because `src/app.js` is required by both entry points and by every test that reaches
    // the routes; a repeat would fill the log with the same line. Never throwing, because this runs
    // during module load -- a diagnostic that crashes the module load takes the whole site down
    // while reporting a configuration problem.
    resetForTesting();
    const logged = [];
    const logger = { error: (m) => logged.push(m), warn: (m) => logged.push(m) };

    const first = reportServiceConfiguration({ env: {}, logger });
    const second = reportServiceConfiguration({ env: {}, logger });

    assert.ok(first.length > 0, 'nothing was reported for an empty environment');
    assert.deepEqual(second, [], 'the report ran a second time');
    assert.equal(logged.length, 1, `expected one line of output, got ${logged.length}`);
    assert.match(logged[0], /BREVO_API_KEY/, 'the reported line does not name the missing variable');

    // A logger that throws, standing in for any failure inside the check itself.
    resetForTesting();
    const hostile = reportServiceConfiguration({
        env: { get BREVO_API_KEY() { throw new Error('boom'); } },
        logger: { error() { throw new Error('logger is also broken'); } }
    });
    assert.deepEqual(hostile, [], 'a broken environment made the diagnostic throw');

    resetForTesting();
});