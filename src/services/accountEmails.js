const { sendEmail, isEmailConfigured } = require('./mailer');
const { renderEmail, renderEmailText } = require('./emailLayout');
const { resolvePublicSiteUrl } = require('./publicBaseUrl');

/**
 * The two messages that bracket account creation.
 *
 * A service that only sends a code and then goes quiet leaves the user with no confirmation
 * that anything happened: the code is proof of *work outstanding*, never proof that the
 * account now exists. So registration gets a welcome, and successful verification gets a
 * thank-you that also says what the account can now do -- which is the moment the user is
 * most likely to want to know.
 *
 * Both are advisory. Neither is allowed to fail the request that triggered it: the account
 * is already committed to the database by the time either is sent, so a provider fault at this
 * point is a missing nicety, not a failed registration, and reporting one as the other would
 * tell a user their account was not created when it was.
 */

/**
 * The site root, or null when there is nowhere public to point a link.
 *
 * A localhost base URL is legitimate for a provider callback during local development and
 * useless for a link a recipient has to click, so the button is dropped rather than sent
 * pointing at the sender's own machine. The message is still worth sending without it: the
 * address in it, and the fact that the account exists, are the point.
 */
function siteUrl() {
    const base = resolvePublicSiteUrl();
    if (!base.ok || !base.baseUrl) return null;
    return String(base.baseUrl).replace(/\/+$/, '');
}

function casinoUrl() {
    const root = siteUrl();
    return root ? `${root}/casino/originals` : null;
}

/** Sends the welcome that follows a successful registration. */
async function sendWelcomeEmail({ to }) {
    if (!isEmailConfigured()) {
        console.error('Welcome email was not sent (email is not configured).');
        return { sent: false, reason: 'email-not-configured' };
    }

    const casino = casinoUrl();
    const blocks = [
        { type: 'list', items: [
            'Play roulette, blackjack, crash and the rest of the originals.',
            'Deposit by card or crypto whenever you want to add funds.',
            'Withdraw to a card, a wallet, or PayPal once you have a balance.'
        ] },
        { type: 'callout', tone: 'neutral', text:
            'One more step: enter the 6-digit code we just emailed you to finish setting up your account.'
        }
    ];

    return sendEmail({
        to,
        subject: 'Welcome to HoodBits',
        text: renderEmailText({
            intro: 'Thanks for creating a HoodBits account. Your account is ready as soon as you confirm your email address.',
            blocks,
            action: casino ? { label: 'Explore the casino', url: casino } : null,
            footnote: 'If you did not create this account, ignore this email. Nothing happens until the address is confirmed.'
        }),
        html: renderEmail({
            preheader: 'Your account is almost ready - confirm your email to start playing.',
            heading: 'Welcome to HoodBits',
            intro: 'Thanks for creating an account. You are one short code away from the tables.',
            blocks,
            action: casino ? { label: 'Explore the casino', url: casino, note: 'You can do this now or after confirming your email.' } : null,
            footnote: 'If you did not create this account, you can ignore this message. Nothing happens until the address is confirmed.'
        })
    });
}

/** Sends the thank-you that follows a successful verification. */
async function sendAccountVerifiedEmail({ to }) {
    if (!isEmailConfigured()) {
        console.error('Verification thank-you was not sent (email is not configured).');
        return { sent: false, reason: 'email-not-configured' };
    }

    const casino = casinoUrl();
    const blocks = [
        { type: 'callout', tone: 'success', text: 'Your email address is confirmed and your account is fully active.' },
        { type: 'list', items: [
            'Open the originals and play with your balance right away.',
            'Add funds by card or crypto from the Deposit button.',
            'Withdraw your balance whenever you want, starting from $1.00.'
        ] }
    ];

    return sendEmail({
        to,
        // The subject carries the thanks, not just the heading. The subject is the only part
        // of a message most people read, and a list showing "Your HoodBits account is
        // confirmed" reads like a notification from a system rather than from the product.
        subject: 'Thank you for confirming your HoodBits account',
        text: renderEmailText({
            intro: 'Thank you for confirming your email. Your HoodBits account is now active and ready to use.',
            blocks,
            action: casino ? { label: 'Play now', url: casino } : null,
            footnote: 'If the confirmation code is still in your inbox you can delete this thread - it has already been used.'
        }),
        html: renderEmail({
            preheader: 'Your account is confirmed. Thanks for verifying.',
            heading: 'Thank you for confirming',
            intro: 'Your email address is verified and your account is active. Everything is unlocked.',
            blocks,
            action: casino ? { label: 'Play now', url: casino } : null,
            footnote: 'You can delete the confirmation email now - the code has been used and cannot be used again.'
        })
    });
}

/**
 * Tells a weekly race winner that their prize landed.
 *
 * A money notification, so it goes through the same `money_emails_enabled` switch as a
 * deposit receipt -- see `emailPreferences`. The winner has already been credited and
 * notified in the app by the time this runs, so a provider failure is a missing copy, not a
 * missing prize.
 */
async function sendWeeklyRacePrizeEmail({ to, name, rank, amount, periodKey }) {
    if (!isEmailConfigured()) {
        console.error('Weekly race prize email was not sent (email is not configured).');
        return { sent: false, reason: 'email-not-configured' };
    }

    const root = siteUrl();
    const leaderboard = root ? `${root}/leaderboard` : null;
    const shown = format(amount);
    const winner = name ? `${name}, you` : 'You';
    const blocks = [
        { type: 'callout', tone: 'success', text: `+$${shown} has been paid into your balance.` },
        { type: 'list', items: [
            `Finish: #${rank} for the week of ${periodKey}`,
            `Prize: $${shown}`,
            'Every $1 wagered earns one race point for the next week.'
        ] }
    ];

    return sendEmail({
        to,
        subject: `You won $${shown} in the Weekly Race`,
        text: renderEmailText({
            intro: `${winner} finished #${rank} in the Weekly Race and won $${shown}. It is already in your balance.`,
            blocks,
            action: leaderboard ? { label: 'View the leaderboard', url: leaderboard } : null,
            footnote: 'The race restarts every Monday at 00:00 UTC. Points are earned per dollar wagered.'
        }),
        html: renderEmail({
            preheader: `You won $${shown} in the Weekly Race.`,
            heading: 'Weekly Race prize',
            intro: `${winner} finished #${rank} in the Weekly Race and won $${shown}. The money is already in your balance.`,
            blocks,
            action: leaderboard ? { label: 'View the leaderboard', url: leaderboard, note: 'See where everyone finished and who is leading this week.' } : null,
            footnote: 'The race restarts every Monday at 00:00 UTC. Points are earned per dollar wagered.'
        })
    });
}

module.exports = {
    sendWelcomeEmail,
    sendAccountVerifiedEmail,
    sendReferralEarnedEmail,
    sendTipCodeEmail,
    sendWeeklyRacePrizeEmail
};

/**
 * The confirmation code for a tip.
 *
 * Its own message rather than the withdrawal one, which reads "confirm your withdrawal" and "move
 * this money out of your account". Nothing leaves the account in a tip, and a reader who is told
 * they are withdrawing $20 when they are tipping someone $20 reads everything after that with the
 * wrong idea in their head -- including the line that tells them what this code authorises.
 */
async function sendTipCodeEmail({ to, code, amount, username }) {
    if (!isEmailConfigured()) {
        console.error('Tip confirmation email was not sent (email is not configured).');
        return { sent: false, reason: 'email-not-configured' };
    }
    const total = Number(amount);
    const shown = Number.isFinite(total) ? total.toFixed(2) : '0.00';
    return sendEmail({
        to,
        subject: `Confirm your $${shown} tip to ${username}`,
        text: renderEmailText({
            intro: `You asked to tip $${shown} to ${username}. Enter this code to confirm it.`,
            blocks: [
                { type: 'code', value: code },
                { type: 'callout', tone: 'neutral', text: `This code expires in ${require('./withdrawalCode').CODE_LIFETIME_MINUTES} minutes and can only be used for this tip.` }
            ],
            footnote: 'If you did not ask to tip anyone, ignore this message and change your account password.'
        }),
        html: renderEmail({
            preheader: `Confirm your $${shown} tip to ${username}.`,
            heading: 'Confirm your tip',
            intro: `You asked to tip $${shown} to ${username}. Enter this code to confirm it.`,
            blocks: [
                { type: 'code', value: code },
                { type: 'callout', tone: 'neutral', text: `This code expires in ${require('./withdrawalCode').CODE_LIFETIME_MINUTES} minutes and can only be used for this tip.` }
            ],
            footnote: 'If you did not ask to tip anyone, ignore this message and change your account password.'
        })
    });
}

/**
 * Tells a referrer that someone they brought in has confirmed their email and earned them
 * the referral credit.
 *
 * Sent from the same fire-and-forget path as the verification thank-you, and for the same
 * reason: the credit is already committed by the time this runs. A failure here is a missing
 * email, not a failed confirmation.
 *
 * The amount is quoted from the same constant the credit used, so the email and the panel
 * cannot drift. The total is the referrer's new earnings figure, so a reader who forwards the
 * message to support has the number they need without opening the site.
 */
async function sendReferralEarnedEmail({ to, amount, total }) {
    if (!isEmailConfigured()) {
        console.error('Referral-earned email was not sent (email is not configured).');
        return { sent: false, reason: 'email-not-configured' };
    }

    const root = siteUrl();
    const affiliates = root ? `${root}/account?tab=affiliates` : null;

    return sendEmail({
        to,
        subject: `You earned $${format(amount)} from a referral`,
        text: renderEmailText({
            intro: `Someone signed up with your referral link and confirmed their email, so you've been credited $${format(amount)}. Your total referral earnings are now $${format(total)}.`,
            blocks: [
                { type: 'callout', tone: 'success', text: `+$${format(amount)} to your referral earnings.` }
            ],
            action: affiliates ? { label: 'See your referral link', url: affiliates } : null,
            footnote: 'Nothing has been added to your balance. Referral earnings are tracked separately and are paid out on the payout schedule.'
        }),
        html: renderEmail({
            preheader: `You earned $${format(amount)} from a referral.`,
            heading: 'Referral earned',
            intro: `Someone signed up using your referral link and confirmed their email. You've been credited $${format(amount)}, and your total referral earnings are now $${format(total)}.`,
            blocks: [
                { type: 'callout', tone: 'success', text: `+$${format(amount)} to your referral earnings.` }
            ],
            action: affiliates ? { label: 'See your referral link', url: affiliates, note: 'Track who you have referred and share the link again.' } : null,
            footnote: 'Referral earnings are tracked separately from your balance and are paid out on the payout schedule.'
        })
    });
}

function format(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return '0.00';
    return n.toFixed(2);
}
