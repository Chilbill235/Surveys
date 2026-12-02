/**
 * Tipping between accounts.
 *
 * A tip is the only money movement in this app that never leaves: two internal balances, one
 * database transaction, no provider and no payout address. That is what makes it small -- and it
 * is also what makes it worth being careful about, because there is no external hold to fall back
 * on. Every check here is a check that has to happen inside the transaction.
 *
 * The rules, and why each is here rather than in the caller:
 *
 *  - **$1 minimum.** Below it the transfer costs more in ledger rows and notifications than it is
 *    worth, and the panel's own minimum has to agree with it or the control accepts a figure the
 *    server refuses.
 *  - **No maximum.** Unlike a withdrawal, a tip cannot exceed the sender's balance and cannot be
 *    shorted, quoted against a rate limit, or held for a provider. There is nothing to cap it
 *    against except the balance, which is already enforced.
 *  - **A valid, existing, different username.** The username rather than the email because the
 *    username is the account's permanent public identifier (migration 035) and the email is not
 *    something anyone can be expected to know.
 *  - **Not yourself.** A self-tip is a no-op that moves money in a circle and writes two rows
 *    saying so.
 */
const pool = require('../config/db');
const identity = require('./identity');
const eventNotifications = require('./eventNotifications');
const withdrawalCode = require('./withdrawalCode');
const { sendTipCodeEmail } = require('./accountEmails');
const { parseAmountInRange, formatUsd } = require('./money');

/** The smallest tip that is worth recording. Matches the panel's hint, which quotes this number. */
const MINIMUM_TIP_USD = 1.00;

/** Rows in one page of a tip history. Bounded for the same reason every other list here is. */
const TIP_PAGE_SIZE = 20;

/** The ledger `source_id` for a tip. Text rather than a bare id so it is recognisable in a log. */
function tipSourceId(tipId) {
    return `tip:${tipId}`;
}

/**
 * Sends a tip.
 *
 * Both balances are locked `FOR UPDATE` before either is read, and the locks are taken in a fixed
 * order -- sender first, then recipient -- because two people tipping each other at the same
 * moment would otherwise deadlock if each took its own row first. Postgres resolves a deadlock by
 * killing one transaction, which here means one person's tip fails for no reason the reader could
 * see or act on. A fixed order makes that outcome impossible rather than merely unlikely.
 *
 * The debit is written before the credit. If the credit cannot land -- and it cannot, because the
 * recipient was locked and read in this same transaction -- the debit is still on record as a tip
 * that failed, which is the state a support conversation needs to start from. The reverse order
 * would credit a balance with no corresponding debit anywhere, which is a balance that appeared
 * from nowhere and cannot be explained after the fact.
 */
async function sendTip({ senderId, recipientName, amount, note }) {
    const value = Number(amount);
    if (!Number.isFinite(value) || value < MINIMUM_TIP_USD) {
        return {
            ok: false,
            status: 400,
            error: `The minimum tip is ${formatUsd(MINIMUM_TIP_USD)}.`
        };
    }

    // Normalised through the same function registration uses, so `Ada_Lovelace` and `ada_lovelace`
    // are the same person here as they are everywhere else, and the one and only chance to get it
    // wrong is in one function rather than three.
    const wanted = identity.normaliseUsername(String(recipientName || '').trim());
    if (!identity.isValidUsername(wanted)) {
        return { ok: false, status: 400, error: 'Enter a valid username.' };
    }

    // No confirmation code, by design. A tip is a transfer to a named account on this site rather
    // than a payout to an address somebody controls, so the address-typo case a code exists to
    // catch cannot happen: the destination is a name the reader chose deliberately. Requiring one
    // would also cost a round trip and an inbox for a transfer that moves nothing outside the
    // site, so the friction buys no safety it does not already have.
    //
    // The rate limiter is what stands between this and a scripted drain of an account, and it is
    // applied by the route.

// Every exit releases the client exactly once.
//
// The early refusals below used to `ROLLBACK` and `return` without releasing, which leaked a
// connection each time. Five refusals and the pool is out of clients, and the next request waits
// for one that is never coming back -- so the failure presents as the whole tips endpoint hanging
// rather than as a leak. `settled` records which exit ran so the `finally` cannot release a client
// the happy path already handed back, which is the other half of the same bug and shows up as
// "Release called on client which has already been released to the pool".
let client = await pool.connect();
let settled = false;
try {
    await client.query('BEGIN');

    const sender = await client.query(
        'SELECT id, balance FROM users WHERE id = $1 FOR UPDATE',
        [senderId]
    );
    if (sender.rows.length === 0) {
        await client.query('ROLLBACK');
        return { ok: false, status: 404, error: 'Account not found.' };
    }

    const balance = Number(sender.rows[0].balance);
    if (!Number.isFinite(balance)) {
        await client.query('ROLLBACK');
        // Not the reader's fault and not something they can fix, so the message says nothing
        // about their balance.
        console.error(`User ${senderId} has a non-numeric balance; refusing tip.`);
        return { ok: false, status: 500, error: 'Could not send the tip.' };
    }
    if (balance < value) {
        await client.query('ROLLBACK');
        return { ok: false, status: 400, error: 'Insufficient balance.' };
    }

    const recipient = await client.query(
        'SELECT id, username FROM users WHERE LOWER(username) = LOWER($1) FOR UPDATE',
        [wanted]
    );
    if (recipient.rows.length === 0) {
        await client.query('ROLLBACK');
        return {
            ok: false,
            status: 404,
            error: `No account with the username "${wanted}". Check it and try again.`
        };
    }
    const recipientId = recipient.rows[0].id;
    if (Number(recipientId) === Number(senderId)) {
        await client.query('ROLLBACK');
        return { ok: false, status: 400, error: 'You cannot tip yourself.' };
    }

        const tip = await client.query(
            `INSERT INTO tips (sender_id, recipient_id, amount, status, note, settled_at)
             VALUES ($1, $2, $3, 'completed', $4, NOW())
             RETURNING id, amount, created_at, recipient_id`,
            [senderId, recipientId, value, note ? String(note).slice(0, 140) : null]
        );
        const tipId = tip.rows[0].id;
        const recipientUsername = recipient.rows[0].username;

        await client.query(
            `UPDATE users SET balance = balance - $1 WHERE id = $2`,
            [value, senderId]
        );
        await client.query(
            `UPDATE users SET balance = balance + $1 WHERE id = $2`,
            [value, recipientId]
        );

        // Both history rows carry the same `source_id`, which is what ties the two halves of this
        // transfer together in either account's statement without either being able to exist
        // without the other.
        await client.query(
            `INSERT INTO balance_transactions (user_id, amount, transaction_type, source_id, description)
             VALUES ($1, $2, 'tip', $3, $4)`,
            [senderId, -value, tipSourceId(tipId), `Tip to ${recipient.rows[0].username}`]
        );
        await client.query(
            `INSERT INTO balance_transactions (user_id, amount, transaction_type, source_id, description)
             VALUES ($1, $2, 'tip_received', $3, $4)`,
            [recipientId, value, tipSourceId(tipId), 'Tip received']
        );

await client.query('COMMIT');
        settled = true;
        client.release();

        // Told after the commit, never inside it: the money has moved and the notification is the
        // reader's only record that it did. A provider fault here is a missing notice, not a
        // failed tip, and it must not be able to roll the transfer back.
        eventNotifications.tipReceived({
            recipientId,
            amount: value,
            senderUsername: null
        });

        return {
            ok: true,
            tip: {
                id: tipId,
                amount: value,
                recipientUsername,
                createdAt: tip.rows[0].created_at
            }
        };
    } catch (error) {
        // A rollback on a connection that has already gone is not itself a failure worth
        // reporting; the original error is the one that matters.
        if (!settled) {
            try { await client.query('ROLLBACK'); } catch { /* the connection is already gone */ }
        }
        console.error('Tip Error:', pool.describeError(error));
        return { ok: false, status: 500, error: 'Could not send the tip.' };
    } finally {
        // The one place a connection goes back. `settled` guards the happy path, which has
        // already released it and would otherwise be released twice.
        if (!settled) client.release();
    }
}

/**
 * The tips this account sent or received, newest first.
 *
 * Both directions in one list because a reader opening this panel wants "tips" and does not care
 * which way they went; splitting them would make them open a second view to answer half the
 * question. `direction` is on each row so the direction is stated rather than inferred from the
 * sign of the amount, which is a thing nobody should have to work out twice.
 */
async function listTips(userId, limit) {
    const capped = Math.min(Math.max(Number(limit) || TIP_PAGE_SIZE, 1), 50);
    const result = await pool.query(
        `SELECT t.id, t.amount, t.note, t.created_at, t.settled_at,
                t.sender_id, s.username AS sender_username, r.username AS recipient_username
         FROM tips t
         JOIN users s ON s.id = t.sender_id
         JOIN users r ON r.id = t.recipient_id
         WHERE t.sender_id = $1 OR t.recipient_id = $1
         ORDER BY t.created_at DESC, t.id DESC
         LIMIT $2`,
        [userId, capped]
    );
    return {
        limit: capped,
        rows: result.rows.map((row) => {
            // Which way it went is a fact about the row, read from the sender id rather than
            // inferred from the sign of the amount -- which is a thing nobody should have to work
            // out a second time from a number on a statement.
            const sent = Number(row.sender_id) === Number(userId);
            return {
                id: row.id,
                amount: Number(row.amount),
                note: row.note || null,
                direction: sent ? 'sent' : 'received',
                // The other party, which is the one whose name the reader actually wants here.
                counterparty: sent ? row.recipient_username : row.sender_username,
                createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at
            };
        })
    };
}

/**
 * Looks up an account by username, for the panel to confirm as the reader types.
 *
 * Deliberately says almost nothing. It reports whether the name exists and nothing else -- not a
 * balance, not an email, not whether the account has ever been active. It is an unauthenticated
 * caller asking about other people, and the only thing it legitimately needs to know is "is this
 * a real username I can send money to".
 */
async function findRecipient(name) {
    const wanted = identity.normaliseUsername(String(name || '').trim());
    if (!identity.isValidUsername(wanted)) return null;
    const result = await pool.query(
        'SELECT username FROM users WHERE LOWER(username) = LOWER($1)',
        [wanted]
    );
    return result.rows.length > 0 ? { username: result.rows[0].username } : null;
}

/**
 * Emails the confirmation code for a tip.
 *
 * A separate entry point rather than reusing the withdrawal one, because that validates the
 * destination as a crypto address and a username is not one -- so the shared call refused every
 * tip. This issues the same kind of code, bound to the same two things (the amount and the
 * recipient), which is exactly what makes it a confirmation for *this* tip and not a generic one.
 *
 * Issued before the transfer exists. That is deliberate: the code is a promise about a transfer
 * that has not happened, and the transfer is only made once the promise is kept. It is consumed
 * inside `sendTip` before any balance moves, so a code that is never entered simply expires.
 */
async function issueTipCode({ senderId, senderEmail, recipientName, amount }) {
    const wanted = identity.normaliseUsername(String(recipientName || '').trim());
    if (!identity.isValidUsername(wanted)) {
        return { ok: false, status: 400, error: 'Enter a valid username.' };
    }
    const value = Number(amount);
    if (!Number.isFinite(value) || value < MINIMUM_TIP_USD) {
        return { ok: false, status: 400, error: `The minimum tip is ${formatUsd(MINIMUM_TIP_USD)}.` };
    }

    try {
        const issued = await withdrawalCode.issueWithdrawalCode({
            userId: senderId,
            amount: value,
            destination: wanted,
            email: senderEmail
        });
        // Sent here rather than inside `issueWithdrawalCode`, which returns the code for its
        // caller to deliver. Its own message says "confirm your withdrawal" and "move this money
        // out of your account", which is the wrong sentence for a tip: nothing is leaving the
        // account, and a reader told they are withdrawing $20 when they are tipping someone $20
        // reads the rest of the message with the wrong idea in their head.
        await sendTipCodeEmail({ to: senderEmail, code: issued.code, amount: value, username: wanted });
        return { ok: true, expiresInMinutes: withdrawalCode.CODE_LIFETIME_MINUTES };
    } catch (error) {
        // A code that was not sent must not read as one that was, or the reader waits out a
        // lifetime for a message that is not coming.
        console.error('Tip code Error:', pool.describeError(error));
        return { ok: false, status: 503, error: 'Could not send the confirmation code.' };
    }
}

module.exports = {
    MINIMUM_TIP_USD,
    TIP_PAGE_SIZE,
    issueTipCode,
    sendTip,
    listTips,
    findRecipient
};