const BREVO_ENDPOINT = 'https://api.brevo.com/v3/smtp/email';
const RESEND_ENDPOINT = 'https://api.resend.com/emails';

/**
 * Transactional email delivery, independent of which provider carries it.
 *
 * This exists because each provider call used to be written inline next to the message that
 * needed sending, so the two flows (verification codes and password resets) had separate HTTP
 * calls, separate configuration checks, and separate failure handling. Changing provider then
 * meant editing both, which is how a provider that stopped working left half the app sending
 * mail one way and the other half another.
 *
 * One function, one configuration check, one error shape. Which provider answers is a
 * configuration value, not a code change.
 *
 * Default is Brevo, because it needs no domain: a Brevo account can send from its own
 * registered sender address straight away, whereas Resend refuses to send to any recipient
 * other than the account owner until a custom domain is verified with DNS. Resend is still
 * supported for a deployment that has done that verification.
 */

/**
 * The provider name, from configuration, or inferred from whichever key is present.
 *
 * `env` is a parameter rather than a direct `process.env` read so that the startup diagnostics can
 * describe an arbitrary environment. Without it, `serviceConfigurationProblems(env)` reported on
 * the environment it was handed for the NOWPayments and cron secrets while quietly reporting on
 * the real one for email -- which is how a deployment carrying `.env.example` placeholders was able
 * to answer "email looks configured" from the local `.env` next to it.
 */
function emailProvider(env = process.env) {
    const requested = String(env.EMAIL_PROVIDER || '').trim().toLowerCase();
    if (requested === 'brevo' || requested === 'resend') return requested;
    // Inferred only as a convenience, and Brevo wins the tie because it is the one that works
    // without a domain. An explicit `EMAIL_PROVIDER` always overrides this.
    if (env.BREVO_API_KEY) return 'brevo';
    if (env.RESEND_API_KEY) return 'resend';
    return null;
}

/** The registered sender address. Brevo rejects a `from` it has not verified. */
function senderAddress(env = process.env) {
    return String(env.EMAIL_FROM || '').trim();
}

function senderName(env = process.env) {
    return String(env.EMAIL_FROM_NAME || 'RewardZone').trim();
}

/**
 * Whether a message can actually be sent.
 *
 * Read by the registration path before an account is created: an address that can never be
 * confirmed is worse than a refused registration, because the user is told to check an inbox
 * that will never receive anything.
 */
function isEmailConfigured(env = process.env) {
    if (!senderAddress(env)) return false;
    const provider = emailProvider(env);
    if (provider === 'brevo') return Boolean(env.BREVO_API_KEY);
    if (provider === 'resend') return Boolean(env.RESEND_API_KEY);
    return false;
}

/** A short, non-secret description of the setup, for start-up logs and diagnostics. */
function emailConfiguration(env = process.env) {
    const provider = emailProvider(env);
    return {
        provider,
        configured: isEmailConfigured(env),
        sender: senderAddress(env) || null,
        senderName: senderName(env),
        // Never the key itself. Enough to tell "set" from "set but wrong".
        apiKeyPresent: provider === 'brevo'
            ? Boolean(env.BREVO_API_KEY)
            : Boolean(env.RESEND_API_KEY)
    };
}

/**
 * Sends one transactional message.
 *
 * Resolves to `{ sent: true }` or `{ sent: false, reason }` and never throws: a provider
 * outage must not take down the request that triggered a verification code, because the
 * account or the reset has already been recorded and the caller can only act on the outcome.
 *
 * The provider's own error body is kept in the reason. It names the real problem -- an
 * unverified sender, a rejected address, an exhausted daily quota -- and without it the
 * operator is left with a bare status code and no way to tell a configuration fault from a
 * bad recipient.
 *
 * `replyTo` is optional and only meaningful for messages a person is expected to answer.
 * The contact form is the case that matters: the site owner receives it from the site's own
 * address, and without a reply-to the reply goes to the site address too, so answering
 * "just reply" -- which the footer tells them to do -- reaches the support inbox instead of
 * the person who wrote. Brevo names it `replyTo` and Resend `reply_to`, and both require a
 * verified sender there, which is the same address already sending the message.
 */
async function sendEmail({ to, subject, text, html, replyTo }) {
    const provider = emailProvider();
    if (!provider) return { sent: false, reason: 'no email provider is configured' };
    if (!isEmailConfigured()) {
        return { sent: false, reason: `${provider} is selected but its API key or EMAIL_FROM is missing` };
    }

    // A message without a deliverable address is not a provider fault, and sending it anyway
    // makes the provider's rejection the only clue. Returning here keeps the reason accurate and
    // stops a typo in a caller from looking like an outage.
    const recipient = String(to || '').trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(recipient)) {
        return { sent: false, reason: 'no valid recipient address' };
    }

    const from = senderAddress();
    const name = senderName();
    // An address a person typed is only trusted enough to be a reply-to once it is a
    // well-formed address. Anything else is dropped rather than passed to the provider,
    // which would reject the whole message over a header.
    const replyToAddress = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(replyTo || '').trim())
        ? String(replyTo).trim()
        : null;

    try {
        const response = await fetch(provider === 'brevo' ? BREVO_ENDPOINT : RESEND_ENDPOINT, {
            method: 'POST',
            headers: provider === 'brevo'
                ? { 'api-key': process.env.BREVO_API_KEY, 'Content-Type': 'application/json' }
                : {
                    Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
                    'Content-Type': 'application/json'
                },
            body: JSON.stringify(provider === 'brevo'
                ? {
                    // Brevo requires a `sender` object and names the bodies differently from
                    // every other provider. This is the only place that shape is known.
                    sender: { name, email: from },
                    to: [{ email: recipient }],
                    subject,
                    htmlContent: html,
                    textContent: text,
                    ...(replyToAddress ? { replyTo: { email: replyToAddress } } : {})
                }
                : {
                    from: `${name} <${from}>`,
                    to: [recipient],
                    subject,
                    text,
                    html,
                    ...(replyToAddress ? { reply_to: replyToAddress } : {})
                }),
            // Without this the request can outlive the serverless invocation that started it,
            // and the caller is left waiting on a send that may already have happened.
            signal: AbortSignal.timeout(10000)
        });

        if (!response.ok) {
            const detail = await response.text().catch(() => '');
            return {
                sent: false,
                reason: `${provider} returned ${response.status}${detail ? `: ${detail.slice(0, 200)}` : ''}`
            };
        }
        return { sent: true };
    } catch (error) {
        return { sent: false, reason: error.message };
    }
}

module.exports = {
    sendEmail,
    isEmailConfigured,
    emailProvider,
    emailConfiguration,
    senderAddress
};
