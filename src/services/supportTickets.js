'use strict';

/**
 * Support tickets, kept as records rather than as one-shot emails.
 *
 * A request has a reference the player can quote, a topic and priority for triage, and a
 * thread. Email is still how support replies, but the site can now show "request received"
 * with something real behind it and let a signed-in player see their recent requests.
 *
 * Anonymous visitors are supported. The creation response carries a one-time bearer token;
 * only its SHA-256 hash is stored, and the token is what permits a follow-up. A signed-in
 * player's account is also recorded so the ticket appears in their list.
 */

const crypto = require('node:crypto');
const pool = require('../config/db');

const MAX_MESSAGE = 5000;
const MAX_SUBJECT = 200;
const MAX_NAME = 200;
const MAX_EMAIL = 254;

const TOPICS = Object.freeze({
    deposit: { label: 'Deposit', priority: 'high' },
    withdrawal: { label: 'Withdrawal', priority: 'high' },
    payment: { label: 'Payment', priority: 'high' },
    account: { label: 'Account and sign-in', priority: 'normal' },
    game: { label: 'Game or bet', priority: 'normal' },
    bonus: { label: 'Bonus', priority: 'normal' },
    responsible: { label: 'Responsible gambling', priority: 'urgent' },
    security: { label: 'Security', priority: 'urgent' },
    other: { label: 'Something else', priority: 'normal' }
});

const PRIORITY_RANK = Object.freeze({ low: 0, normal: 1, high: 2, urgent: 3 });

function topicConfig(topic) {
    return TOPICS[String(topic || '').toLowerCase()] || TOPICS.other;
}

/** A short, unambiguous reference: HB-YYMMDD-XXXX. */
function makeReference(now = new Date()) {
    const year = String(now.getUTCFullYear()).slice(-2);
    const month = String(now.getUTCMonth() + 1).padStart(2, '0');
    const day = String(now.getUTCDate()).padStart(2, '0');
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const bytes = crypto.randomBytes(6);
    let suffix = '';
    for (const byte of bytes) suffix += alphabet[byte % alphabet.length];
    return `HB-${year}${month}${day}-${suffix}`;
}

function tokenHash(token) {
    return crypto.createHash('sha256').update(String(token || '')).digest('hex');
}

function safeTokenEqual(given, storedHash) {
    const givenHash = Buffer.from(tokenHash(given), 'hex');
    const expected = Buffer.from(String(storedHash || ''), 'hex');
    return givenHash.length === expected.length && crypto.timingSafeEqual(givenHash, expected);
}

function normaliseText(value, max) {
    return String(value ?? '').trim().slice(0, max);
}

/**
 * Inserts a ticket and its first message.
 *
 * The reference is retried on a unique conflict rather than trusted: Randomness makes a
 * collision unlikely, not impossible, and a duplicate reference would point two players at
 * one request. The transaction means a ticket never exists without the message that explains
 * why it does.
 */
async function createTicket({ userId = null, name, email, subject, topic = 'other', message, priority = null } = {}) {
    const cleanName = normaliseText(name, MAX_NAME);
    const cleanEmail = normaliseText(email, MAX_EMAIL);
    const cleanSubject = normaliseText(subject, MAX_SUBJECT) || 'Support request';
    const cleanMessage = normaliseText(message, MAX_MESSAGE);
    const cleanTopic = String(topic || 'other').toLowerCase();
    const topicInfo = topicConfig(cleanTopic);
    const cleanPriority = PRIORITY_RANK[priority] !== undefined ? priority : topicInfo.priority;
    const accessToken = crypto.randomBytes(32).toString('base64url');
    const hash = tokenHash(accessToken);

    if (!cleanName || !cleanEmail || !cleanMessage) {
        return { ok: false, status: 400, error: 'Name, email and message are required.' };
    }

    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        let ticket = null;
        for (let attempt = 0; attempt < 4 && !ticket; attempt += 1) {
            const reference = makeReference();
            const inserted = await client.query(
                `INSERT INTO support_tickets
                     (reference, user_id, name, email, subject, topic, priority, access_token_hash)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
                 ON CONFLICT (reference) DO NOTHING
                 RETURNING id, reference, status, priority, subject, topic, created_at`,
                [reference, userId, cleanName, cleanEmail, cleanSubject, cleanTopic, cleanPriority, hash]
            );
            ticket = inserted.rows[0] || null;
        }
        if (!ticket) {
            await client.query('ROLLBACK');
            return { ok: false, status: 503, error: 'Could not create a support reference. Try again.' };
        }

        await client.query(
            `INSERT INTO support_ticket_messages (ticket_id, author, body)
             VALUES ($1, 'player', $2)`,
            [ticket.id, cleanMessage]
        );
        await client.query('COMMIT');

        return {
            ok: true,
            ticket: {
                id: Number(ticket.id),
                reference: ticket.reference,
                status: ticket.status,
                priority: ticket.priority,
                subject: ticket.subject,
                topic: ticket.topic,
                createdAt: ticket.created_at,
                message: cleanMessage,
                accessToken
            }
        };
    } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
    } finally {
        client.release();
    }
}

/** Adds a player follow-up when the caller holds the ticket's token. */
async function addMessage({ reference, accessToken, message, userId = null }) {
    const body = normaliseText(message, MAX_MESSAGE);
    if (!body) return { ok: false, status: 400, error: 'Write a message first.' };

    const found = await pool.query(
        `SELECT id, reference, status, access_token_hash, subject, topic, priority, name, email, user_id
           FROM support_tickets WHERE reference = $1`,
        [String(reference || '').trim().toUpperCase()]
    );
    const ticket = found.rows[0];
    // A signed-in owner can continue a request from the account list even though the
    // creation token is not returned by the list endpoint. Everyone else needs the token.
    const ownsTicket = userId !== null && userId !== undefined
        && Number(ticket?.user_id) === Number(userId);
    if (!ticket || (!ownsTicket && !safeTokenEqual(accessToken, ticket.access_token_hash))) {
        return { ok: false, status: 404, error: 'That support request could not be found.' };
    }
    if (ticket.status === 'closed') {
        return { ok: false, status: 409, error: 'This request is closed. Open a new request instead.' };
    }

    const client = await pool.connect();
    let messageId = null;
    try {
        await client.query('BEGIN');
        const inserted = await client.query(
            `INSERT INTO support_ticket_messages (ticket_id, author, body)
             VALUES ($1, 'player', $2) RETURNING id`,
            [ticket.id, body]
        );
        messageId = Number(inserted.rows[0].id);
        await client.query(
            `UPDATE support_tickets
                SET status = CASE WHEN status = 'resolved' THEN 'open' ELSE status END,
                    updated_at = NOW()
              WHERE id = $1`,
            [ticket.id]
        );
        await client.query('COMMIT');
    } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
    } finally {
        client.release();
    }
    return {
        ok: true,
        ticket: {
            id: Number(ticket.id),
            reference: ticket.reference,
            subject: ticket.subject,
            topic: ticket.topic,
            priority: ticket.priority,
            name: ticket.name,
            email: ticket.email
        },
        messageId,
        body
    };
}

/** Removes a follow-up whose notification email could not be delivered. */
async function deleteMessage(messageId) {
    if (!Number.isInteger(Number(messageId))) return;
    await pool.query('DELETE FROM support_ticket_messages WHERE id = $1', [messageId]);
}

/** The signed-in player's own recent requests, newest first. */
async function listForUser(userId, limit = 8) {
    const result = await pool.query(
        `SELECT t.reference, t.subject, t.topic, t.priority, t.status, t.created_at, t.updated_at,
                (SELECT body FROM support_ticket_messages m
                  WHERE m.ticket_id = t.id ORDER BY m.created_at DESC, m.id DESC LIMIT 1) AS last_message,
                (SELECT count(*) FROM support_ticket_messages m WHERE m.ticket_id = t.id) AS message_count
           FROM support_tickets t
          WHERE t.user_id = $1
          ORDER BY t.created_at DESC
          LIMIT $2`,
        [userId, Math.min(Math.max(Number(limit) || 8, 1), 20)]
    );
    return result.rows.map((row) => ({
        reference: row.reference,
        subject: row.subject,
        topic: row.topic,
        priority: row.priority,
        status: row.status,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        lastMessage: row.last_message,
        messageCount: Number(row.message_count)
    }));
}

/** One request and its thread, scoped to its owner. */
async function getForUser(userId, reference) {
    const found = await pool.query(
        `SELECT id, reference, subject, topic, priority, status, created_at, updated_at
           FROM support_tickets
          WHERE user_id = $1 AND reference = $2`,
        [userId, String(reference || '').trim().toUpperCase()]
    );
    const ticket = found.rows[0];
    if (!ticket) return null;
    const messages = await pool.query(
        `SELECT author, body, created_at FROM support_ticket_messages
          WHERE ticket_id = $1 ORDER BY created_at ASC, id ASC`,
        [ticket.id]
    );
    return {
        reference: ticket.reference,
        subject: ticket.subject,
        topic: ticket.topic,
        priority: ticket.priority,
        status: ticket.status,
        createdAt: ticket.created_at,
        updatedAt: ticket.updated_at,
        messages: messages.rows
    };
}

/** Removes a ticket whose notification email could not be delivered, so a retry is clean. */
async function deleteTicket(id) {
    await pool.query('DELETE FROM support_tickets WHERE id = $1', [id]);
}

module.exports = {
    TOPICS,
    topicConfig,
    createTicket,
    addMessage,
    listForUser,
    getForUser,
    deleteTicket,
    deleteMessage,
    makeReference,
    normaliseText
};
