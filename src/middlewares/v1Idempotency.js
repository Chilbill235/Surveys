/**
 * Idempotency for the /api/v1 write endpoints.
 *
 * A client may send `Idempotency-Key: <string>` on a POST. The first request runs normally and
 * its JSON response is stored under the key. A retry with the same key and the same body gets
 * the stored response back instead of moving money a second time. The same key with a different
 * body is rejected with 409, because that is a client bug, not a retry.
 */

const crypto = require('crypto');
const pool = require('../config/db');

let tableReady = false;
let tablePromise = null;

function ensureTable() {
    if (tableReady) return Promise.resolve();
    if (!tablePromise) {
        tablePromise = pool.query(`
            CREATE TABLE IF NOT EXISTS idempotency_keys (
                key TEXT PRIMARY KEY,
                route TEXT NOT NULL,
                request_hash CHAR(64) NOT NULL,
                status INTEGER,
                body_json TEXT,
                created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
            )
        `).then(() => { tableReady = true; }).finally(() => { tablePromise = null; });
    }
    return tablePromise;
}

function stableStringify(value) {
    if (value === null || typeof value !== 'object') return JSON.stringify(value);
    if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
    const keys = Object.keys(value).sort();
    return '{' + keys.map((k) => JSON.stringify(k) + ':' + stableStringify(value[k])).join(',') + '}';
}

function hashRequest(req) {
    return crypto.createHash('sha256')
        .update(stableStringify({ method: req.method, path: req.originalUrl.split('?')[0], body: req.body || {} }))
        .digest('hex');
}

function errorEnvelope(res, status, code, message) {
    return res.status(status).json({
        error: { code, message, retryable: status >= 500, requestId: crypto.randomUUID() }
    });
}

async function idempotency(req, res, next) {
    const key = String(req.headers['idempotency-key'] || '').trim();
    if (!key) return next();
    if (key.length > 200) return errorEnvelope(res, 400, 'INVALID_IDEMPOTENCY_KEY', 'Idempotency-Key is too long.');

    try {
        await ensureTable();
        const requestHash = hashRequest(req);
        const found = await pool.query(
            'SELECT request_hash, status, body_json FROM idempotency_keys WHERE key = $1',
            [key]
        );
        if (found.rows.length) {
            const row = found.rows[0];
            if (row.request_hash !== requestHash) {
                return errorEnvelope(res, 409, 'IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was used with a different request.');
            }
            res.set('X-Idempotent-Replay', 'true');
            let body = {};
            try { body = row.body_json ? JSON.parse(row.body_json) : {}; } catch { body = {}; }
            return res.status(Number(row.status) || 200).json(body);
        }

        const originalJson = res.json.bind(res);
        res.json = (body) => {
            const status = res.statusCode;
            // Only store successful or deterministic client-error results. A transient 5xx must not
            // be cached, or the retry would keep replaying a failure that has since been fixed.
            if (status < 500) {
                pool.query(
                    `INSERT INTO idempotency_keys (key, route, request_hash, status, body_json)
                     VALUES ($1, $2, $3, $4, $5)
                     ON CONFLICT (key) DO NOTHING`,
                    [key, req.method + ' ' + req.originalUrl.split('?')[0], requestHash, status, JSON.stringify(body ?? {})]
                ).catch((error) => console.error('[idempotency] store error:', error.message));
            }
            return originalJson(body);
        };
        return next();
    } catch (error) {
        console.error('[idempotency] lookup error:', error.message);
        return next();
    }
}

module.exports = { idempotency, errorEnvelope };
