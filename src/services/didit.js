/**
 * Didit hosted identity verification.
 *
 * Didit performs the checks that a form cannot: an ID document scan, passive liveness and
 * a face match between the selfie and the document portrait. The player never types an
 * identity into our page and we never receive the document images. We receive a session
 * and, once the provider has decided, a decision.
 *
 * Two rules shape this module:
 *
 *   1. A redirect is not a decision. The callback only tells the browser to come back; the
 *      decision is always fetched from Didit's API with our server key.
 *   2. A webhook body is not a decision either. The signature proves Didit sent something,
 *      but the fields that matter are re-fetched. That makes a replay or a forged body
 *      unable to verify an account.
 *
 * The provider's status strings are case-sensitive (`Approved`, `In Review`, `Kyc Expired`),
 * so they are compared exactly after trimming, not lower-cased.
 */

const crypto = require('crypto');
const pool = require('../config/db');
const notificationService = require('./notificationService');
const ageBan = require('./ageBan');

const API_BASE = 'https://verification.didit.me';
const SESSION_STATUSES = new Set([
    'Approved', 'Declined', 'In Review', 'In Progress', 'Not Started', 'Expired',
    'Abandoned', 'Kyc Expired', 'Resubmitted', 'Awaiting User'
]);

function apiKey() {
    return String(process.env.DIDIT_API_KEY || '').trim();
}

function workflowId() {
    return String(process.env.DIDIT_WORKFLOW_ID || '').trim();
}

function webhookSecret() {
    return String(process.env.DIDIT_WEBHOOK_SECRET || '').trim();
}

// A provider account with no credits fails every session with the same billing error.
// Keeping that state in memory stops the page advertising a check that cannot start and,
// more importantly, lets the zero-cost manual review path accept the player instead of
// refusing the fallback because "a provider is configured".
let creditsBlockedUntil = 0;
let providerUnavailableUntil = 0;

function hasCredentials() {
    return Boolean(apiKey() && workflowId());
}

function isCreditsBlocked() {
    return creditsBlockedUntil > Date.now();
}

function isTemporarilyUnavailable() {
    return providerUnavailableUntil > Date.now();
}

function isConfigured() {
    return hasCredentials() && !isCreditsBlocked() && !isTemporarilyUnavailable();
}

function blockForCredits() {
    creditsBlockedUntil = Date.now() + 6 * 60 * 60 * 1000;
}

function blockForFallback() {
    providerUnavailableUntil = Date.now() + 10 * 60 * 1000;
}

function availability() {
    const missing = [];
    if (!apiKey()) missing.push('DIDIT_API_KEY');
    if (!workflowId()) missing.push('DIDIT_WORKFLOW_ID');
    if (!webhookSecret()) missing.push('DIDIT_WEBHOOK_SECRET');
    return {
        name: 'Didit',
        configured: isConfigured(),
        webhookConfigured: Boolean(webhookSecret()),
        creditsBlocked: isCreditsBlocked(),
        temporarilyUnavailable: isTemporarilyUnavailable(),
        missing
    };
}

function publicBaseUrl(req) {
    const configured = String(process.env.APP_BASE_URL || '').trim().replace(/\/+$/, '');
    if (/^https?:\/\/[^/]+/i.test(configured)) return configured;

    // Didit has to be able to call this URL back. Behind a proxy `req.protocol` is the
    // internal hop (often http) and `req.get('host')` can be the origin host, which would
    // send the callback to an address the provider cannot reach. Honour the forwarded
    // values when the proxy supplies them, and keep the direct request as the fallback.
    const forwardedProto = String(req.get('x-forwarded-proto') || '')
        .split(',')[0].trim().toLowerCase();
    const forwardedHost = String(req.get('x-forwarded-host') || '')
        .split(',')[0].trim();
    const proto = /^https?$/.test(forwardedProto) ? forwardedProto : req.protocol;
    const host = forwardedHost || req.get('host');
    return `${proto}://${host}`;
}

function safeJson(value) {
    try {
        return JSON.parse(value);
    } catch {
        return null;
    }
}

async function diditRequest(pathname, options = {}) {
    const response = await fetch(`${API_BASE}${pathname}`, {
        ...options,
        headers: {
            'x-api-key': apiKey(),
            Accept: 'application/json',
            ...(options.body ? { 'Content-Type': 'application/json' } : {}),
            ...(options.headers || {})
        },
        signal: AbortSignal.timeout(15000)
    });
    const text = await response.text();
    const body = text ? safeJson(text) : null;
    return { response, body, text };
}

function uuid(value) {
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(value || ''));
}

function normaliseStatus(value) {
    const status = String(value || '').trim();
    return SESSION_STATUSES.has(status) ? status : (status || 'In Progress');
}

function documentType(value) {
    const text = String(value || '').toLowerCase();
    if (text.includes('passport')) return 'passport';
    if (text.includes('driver') || text.includes('licence') || text.includes('license')) return 'drivers_license';
    if (text.includes('identity') || text.includes('id card') || text.includes('national')) return 'national_id';
    return null;
}

function lastFour(value) {
    const compact = String(value || '').replace(/[^A-Za-z0-9]/g, '').toUpperCase();
    return compact ? compact.slice(-4) : null;
}

/**
 * The decision can arrive with `decision` nested or at the top level depending on the
 * endpoint. Reading both is cheaper than maintaining two extraction paths and forgetting
 * one during a provider change.
 */
function decisionBody(payload) {
    if (!payload || typeof payload !== 'object') return {};
    if (payload.decision && typeof payload.decision === 'object') return payload.decision;
    return payload;
}

function firstByStatus(list) {
    if (!Array.isArray(list) || list.length === 0) return null;
    return list.find((item) => String(item?.status || '') === 'Approved') || list[0];
}

function warningList(decision) {
    const combined = [];
    for (const key of ['status_warnings', 'warnings']) {
        if (Array.isArray(decision?.[key])) combined.push(...decision[key]);
    }
    for (const key of ['id_verifications', 'liveness_checks', 'face_matches', 'database_validations']) {
        if (!Array.isArray(decision?.[key])) continue;
        for (const item of decision[key]) {
            if (Array.isArray(item?.warnings)) {
                combined.push(...item.warnings.map((warning) => ({ ...warning, feature: warning.feature || key })));
            }
        }
    }
    const seen = new Set();
    return combined.filter((warning) => {
        const key = `${warning?.feature || ''}|${warning?.risk || warning?.code || ''}|${warning?.log_type || ''}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
    });
}

function warningLabel(warning) {
    const feature = {
        ID_VERIFICATION: 'ID document',
        LIVENESS: 'Liveness check',
        FACEMATCH: 'Face match',
        AML: 'AML screening',
        LOCATION: 'Location check'
    }[String(warning?.feature || '').toUpperCase()] || 'Verification';
    const risk = String(warning?.risk || warning?.code || '').replace(/_/g, ' ').toLowerCase() || 'did not pass';
    return `${feature}: ${risk}`;
}

function extractDecision(payload) {
    const decision = decisionBody(payload);
    const idVerification = firstByStatus(decision?.id_verifications);
    const liveness = firstByStatus(decision?.liveness_checks);
    const faceMatch = firstByStatus(decision?.face_matches);
    const warnings = warningList(decision);

    const fullName = String(
        idVerification?.full_name
        || [idVerification?.first_name, idVerification?.last_name].filter(Boolean).join(' ')
        || ''
    ).trim();

    const dateOfBirth = String(idVerification?.date_of_birth || decision?.date_of_birth || '').trim() || null;
    const issuingState = String(idVerification?.issuing_state || '').trim().toUpperCase();
    const country = /^[A-Z]{2}$/.test(issuingState) ? issuingState : null;
    const countryName = String(idVerification?.issuing_state_name || '').trim() || null;

    return {
        status: normaliseStatus(payload?.status || decision?.status),
        legalName: fullName || null,
        dateOfBirth,
        country,
        countryName,
        documentType: documentType(idVerification?.document_type),
        documentLast4: lastFour(idVerification?.document_number || idVerification?.personal_number),
        idStatus: idVerification?.status || null,
        livenessStatus: liveness?.status || null,
        faceMatchStatus: faceMatch?.status || null,
        faceMatchScore: Number(faceMatch?.similarity_percentage) || null,
        warnings,
        warningText: warnings.map(warningLabel).slice(0, 5).join('; '),
        decision: {
            status: normaliseStatus(payload?.status || decision?.status),
            idStatus: idVerification?.status || null,
            livenessStatus: liveness?.status || null,
            faceMatchStatus: faceMatch?.status || null,
            faceMatchScore: Number(faceMatch?.similarity_percentage) || null,
            documentType: idVerification?.document_type || null,
            issuingState: issuingState || null,
            issuingStateName: idVerification?.issuing_state_name || null,
            warnings: warnings.map((warning) => ({
                feature: warning?.feature || null,
                risk: warning?.risk || warning?.code || null,
                logType: warning?.log_type || null
            })),
            checkedAt: new Date().toISOString()
        }
    };
}

function publicStatus(status) {
    if (status === 'verified') return 'verified';
    if (status === 'rejected' || status === 'banned') return status;
    if (status === 'pending') return 'pending';
    return 'unverified';
}

async function createSession(userId, req, deviceId = null) {
    if (!isConfigured()) {
        return {
            ok: false,
            statusCode: 503,
            code: 'KYC_MANUAL_REQUIRED',
            fallback: 'manual',
            error: isCreditsBlocked()
                ? 'The instant ID check is temporarily unavailable. Use the free review form below and our team will verify you.'
                : 'The instant ID check is not configured. Use the free review form below.'
        };
    }

    const account = await pool.query(
        'SELECT id, kyc_status, account_status, is_banned FROM users WHERE id = $1',
        [userId]
    );
    if (account.rows.length === 0) {
        return { ok: false, statusCode: 404, code: 'ACCOUNT_NOT_FOUND', error: 'Account not found.' };
    }
    if (account.rows[0].is_banned === true || account.rows[0].account_status === 'banned') {
        return { ok: false, statusCode: 403, code: 'ACCOUNT_BANNED', error: 'This account is closed.' };
    }
    if (account.rows[0].kyc_status === 'verified') {
        return { ok: true, alreadyVerified: true, status: 'verified' };
    }

    const callback = `${publicBaseUrl(req)}/verify`;
    // The request is the player's here. Capture the device now so a decision applied by
    // webhook later can still explain which device it came from.
    const device = ageBan.deviceDetails(req, deviceId || req.headers['x-device-id']);
    const created = await diditRequest('/v3/session/', {
        method: 'POST',
        body: JSON.stringify({
            workflow_id: workflowId(),
            vendor_data: String(userId),
            callback,
            metadata: {
                user_id: String(userId),
                device_id: String(deviceId || req.headers['x-device-id'] || '').slice(0, 120)
            }
        })
    }).catch((error) => ({ error }));

    if (created.error) {
        console.error('Didit session request failed:', created.error.message);
        blockForFallback();
        return {
            ok: false,
            statusCode: 502,
            code: 'KYC_PROVIDER_ERROR',
            fallback: 'manual',
            error: 'The instant ID check is temporarily unavailable. Use the free review form below.'
        };
    }
    const body = created.body || {};
    if (!created.response.ok) {
        console.error('Didit session error:', created.response.status, created.text.slice(0, 300));
        const providerText = String(created.text || '').toLowerCase();
        if (created.response.status === 402 || providerText.includes('credit') || providerText.includes('business.didit.me')) {
            blockForCredits();
            return {
                ok: false,
                statusCode: 503,
                code: 'KYC_MANUAL_REQUIRED',
                fallback: 'manual',
                error: 'The instant ID check is temporarily unavailable. Use the free review form below and our team will verify you.'
            };
        }
        blockForFallback();
        return {
            ok: false,
            statusCode: 502,
            code: 'KYC_PROVIDER_ERROR',
            fallback: 'manual',
            error: 'The instant ID check is temporarily unavailable. Use the free review form below.'
        };
    }

    const sessionId = String(body.session_id || body.sessionId || body.id || '').trim();
    const url = String(body.url || body.session_url || body.sessionUrl || '').trim();
    if (!uuid(sessionId) || !/^https:\/\//i.test(url)) {
        console.error('Didit session response was missing a session id or URL:', created.text.slice(0, 300));
        return {
            ok: false,
            statusCode: 502,
            code: 'KYC_PROVIDER_ERROR',
            error: 'The verification provider returned an incomplete session.'
        };
    }

    await pool.query(
        `INSERT INTO kyc_verifications
            (user_id, status, provider, provider_ref, provider_session_id, provider_status,
             device_id, device_user_agent, device_ip, device_country,
             submitted_at, updated_at)
         VALUES ($1, 'pending', 'didit', $2, $2, $3, $4, $5, $6, $7, NOW(), NOW())
         ON CONFLICT (user_id) DO UPDATE SET
            status = CASE WHEN kyc_verifications.status = 'verified' THEN 'verified' ELSE 'pending' END,
            provider = 'didit',
            provider_ref = EXCLUDED.provider_ref,
            provider_session_id = EXCLUDED.provider_session_id,
            provider_status = EXCLUDED.provider_status,
            device_id = EXCLUDED.device_id,
            device_user_agent = EXCLUDED.device_user_agent,
            device_ip = EXCLUDED.device_ip,
            device_country = EXCLUDED.device_country,
            provider_checked_at = NULL,
            rejection_reason = NULL,
            submitted_at = NOW(),
            updated_at = NOW()`,
        [
            userId, sessionId, normaliseStatus(body.status), device.visitorId,
            device.userAgent, device.ip, /^[A-Za-z]{2}$/.test(String(device.country || ''))
                ? String(device.country).toUpperCase() : null
        ]
    );
    await pool.query(
        `UPDATE users SET kyc_status = CASE WHEN kyc_status = 'verified' THEN 'verified' ELSE 'pending' END
          WHERE id = $1`,
        [userId]
    );

    // The status cache is five seconds. A player who just started a session must not see
    // "unverified" in the header for the next few seconds and start the flow again.
    const kyc = require('./kyc');
    kyc.invalidate(userId);

    try {
        await pool.query(
            `INSERT INTO access_risk_events (user_id, ip, event, severity, detail)
             VALUES ($1, $2, 'kyc_didit_started', 'info', $3)`,
            [userId, req.ip || null, `Session ${sessionId}.`]
        );
    } catch {
        // Audit is not load-bearing.
    }

    return {
        ok: true,
        status: 'pending',
        sessionId,
        url,
        provider: 'didit'
    };
}

async function fetchDecision(sessionId) {
    if (!uuid(sessionId)) {
        return { ok: false, statusCode: 400, code: 'KYC_SESSION_INVALID', error: 'That verification session is not valid.' };
    }
    const fetched = await diditRequest(`/v3/session/${encodeURIComponent(sessionId)}/decision/`).catch((error) => ({ error }));
    if (fetched.error) {
        console.error('Didit decision request failed:', fetched.error.message);
        return { ok: false, statusCode: 502, code: 'KYC_PROVIDER_ERROR', error: 'Could not reach the verification provider.' };
    }
    if (fetched.response.status === 404) {
        return { ok: false, statusCode: 404, code: 'KYC_SESSION_NOT_FOUND', error: 'That verification session was not found.' };
    }
    if (!fetched.response.ok) {
        console.error('Didit decision error:', fetched.response.status, fetched.text.slice(0, 300));
        return { ok: false, statusCode: 502, code: 'KYC_PROVIDER_ERROR', error: 'The verification provider could not return a decision.' };
    }
    return { ok: true, payload: fetched.body || {} };
}

/**
 * Applies one provider decision. Idempotent: a webhook and a callback polling at the same
 * moment can both call this, and the second one sees the account already in the target
 * state rather than writing it twice.
 */
async function applyDecision({ userId, sessionId, payload, req = null, deviceId = null, device = null }) {
    const extracted = extractDecision(payload);
    const age = extracted.dateOfBirth ? ageBan.ageFromDate(extracted.dateOfBirth) : null;

    if (Number.isInteger(age) && age < ageBan.MIN_AGE) {
        const result = await ageBan.banUnderageAccount({
            userId,
            dateOfBirth: extracted.dateOfBirth,
            provider: 'didit',
            reference: sessionId,
            legalName: extracted.legalName,
            country: extracted.country,
            countryName: extracted.countryName,
            providerStatus: extracted.status,
            req,
            deviceId,
            device,
            extra: {
                sessionId,
                idStatus: extracted.idStatus,
                livenessStatus: extracted.livenessStatus,
                faceMatchStatus: extracted.faceMatchStatus
            }
        });
        return { ok: true, status: 'banned', underage: true, ...result };
    }

    let status;
    if (extracted.status === 'Approved') {
        // An approval without a date of birth cannot prove the player is 18. Hold it rather
        // than accepting an identity whose age we cannot check.
        status = extracted.dateOfBirth ? 'verified' : 'pending';
    } else if (extracted.status === 'Declined') {
        status = 'rejected';
    } else if (['Expired', 'Kyc Expired', 'Abandoned'].includes(extracted.status)) {
        status = 'unverified';
    } else {
        status = 'pending';
    }

    const rejectionReason = status === 'rejected'
        ? (extracted.warningText || 'The identity check was not approved. Make sure the document is valid, legible and yours.')
        : status === 'pending' && extracted.status === 'Approved'
            ? 'The provider approved the document but did not return a date of birth. Our team is reviewing it.'
            : null;

    const riskFlags = extracted.warnings.map((warning) => ({
        code: warning?.risk || warning?.code || 'provider_warning',
        severity: warning?.log_type === 'error' ? 'critical' : 'warning',
        label: warningLabel(warning)
    }));

    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const current = await client.query(
            'SELECT account_status, is_banned, kyc_status FROM users WHERE id = $1 FOR UPDATE',
            [userId]
        );
        if (current.rows.length === 0) {
            await client.query('ROLLBACK');
            return { ok: false, statusCode: 404, code: 'ACCOUNT_NOT_FOUND', error: 'Account not found.' };
        }
        if (current.rows[0].is_banned === true || current.rows[0].account_status === 'banned') {
            await client.query('ROLLBACK');
            return { ok: true, status: 'banned', banned: true };
        }
        if (current.rows[0].kyc_status === 'verified' && status !== 'verified') {
            // A late retry of an older session must not take a verified account backwards.
            await client.query('ROLLBACK');
            const kyc = require('./kyc');
            const currentStatus = await kyc.readStatus(userId);
            return { ok: true, ...currentStatus };
        }

        await client.query(
            `UPDATE kyc_verifications SET
                status = $2,
                legal_name = COALESCE($3, legal_name),
                date_of_birth = COALESCE($4::date, date_of_birth),
                country = COALESCE($5, country),
                country_name = COALESCE($6, country_name),
                document_type = COALESCE($7, document_type),
                document_last4 = COALESCE($8, document_last4),
                selfie_checked = ($9 = 'Approved'),
                risk_level = $10,
                risk_flags = $11::jsonb,
                provider = 'didit',
                provider_ref = $12,
                provider_session_id = $12,
                provider_status = $13,
                provider_decision = $14::jsonb,
                provider_checked_at = NOW(),
                rejection_reason = $15,
                reviewed_at = CASE WHEN $2 IN ('verified', 'rejected') THEN NOW() ELSE reviewed_at END,
                updated_at = NOW()
              WHERE user_id = $1`,
            [
                userId,
                status,
                extracted.legalName,
                extracted.dateOfBirth,
                extracted.country,
                extracted.countryName,
                extracted.documentType,
                extracted.documentLast4,
                extracted.livenessStatus || 'Not Finished',
                riskFlags.some((flag) => flag.severity === 'critical') ? 'high' : (riskFlags.length ? 'medium' : 'low'),
                JSON.stringify(riskFlags),
                sessionId,
                extracted.status,
                JSON.stringify(extracted.decision),
                rejectionReason
            ]
        );

        await client.query(
            `UPDATE users
                SET kyc_status = $1,
                    kyc_verified_at = CASE WHEN $1 = 'verified' THEN NOW() ELSE NULL END
              WHERE id = $2`,
            [status, userId]
        );
        await client.query('COMMIT');
    } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        console.error('Could not apply Didit decision:', error.message);
        return { ok: false, statusCode: 500, code: 'KYC_DECISION_FAILED', error: 'Could not save the verification decision.' };
    } finally {
        client.release();
    }

    const kyc = require('./kyc');
    kyc.invalidate(userId);

    if (status === 'verified') {
        notificationService.recordInBackground({
            userId,
            category: 'account',
            tone: 'success',
            title: 'Identity verified',
            message: 'Your ID, selfie and age were confirmed. Deposits, withdrawals and all games are unlocked.',
            href: '/verify'
        });
    } else if (status === 'rejected') {
        notificationService.recordInBackground({
            userId,
            category: 'account',
            tone: 'error',
            title: 'Verification not approved',
            message: rejectionReason || 'The identity check was not approved.',
            href: '/verify'
        });
    }

    return {
        ok: true,
        status,
        providerStatus: extracted.status,
        underage: false,
        legalName: extracted.legalName,
        rejectionReason
    };
}

async function refreshSession(userId, sessionId, req, deviceId = null) {
    if (!isConfigured()) {
        return {
            ok: false,
            statusCode: 503,
            code: 'KYC_PROVIDER_UNAVAILABLE',
            error: 'Secure ID verification is not configured yet.'
        };
    }
    const owned = await pool.query(
        `SELECT v.provider_session_id, v.status, v.device_id, v.device_user_agent,
                v.device_ip, v.device_country,
                u.kyc_status, u.account_status, u.is_banned
           FROM kyc_verifications v
           JOIN users u ON u.id = v.user_id
          WHERE v.user_id = $1 AND v.provider_session_id = $2`,
        [userId, sessionId]
    );
    if (owned.rows.length === 0) {
        return { ok: false, statusCode: 404, code: 'KYC_SESSION_NOT_FOUND', error: 'That verification session does not belong to this account.' };
    }
    if (owned.rows[0].is_banned === true || owned.rows[0].account_status === 'banned') {
        return { ok: true, status: 'banned', banned: true };
    }
    if (owned.rows[0].kyc_status === 'verified') {
        const kyc = require('./kyc');
        return { ok: true, ...(await kyc.readStatus(userId)) };
    }

    const fetched = await fetchDecision(sessionId);
    if (!fetched.ok) {
        // A just-returned browser can arrive before the provider has a decision. That is a
        // pending state, not an error the player should have to interpret.
        if (fetched.statusCode === 404) return { ok: true, status: 'pending', providerStatus: 'Not Started' };
        return fetched;
    }
    const stored = owned.rows[0];
    const storedDevice = (stored.device_id || stored.device_user_agent || stored.device_ip || stored.device_country)
        ? {
            visitorId: stored.device_id || null,
            userAgent: stored.device_user_agent || null,
            ip: stored.device_ip || null,
            country: stored.device_country || null
        }
        : null;
    return applyDecision({ userId, sessionId, payload: fetched.payload, req, deviceId, device: storedDevice });
}

async function refreshFromWebhook(sessionId, req = null) {
    const found = await pool.query(
        `SELECT user_id, device_id, device_user_agent, device_ip, device_country
           FROM kyc_verifications WHERE provider_session_id = $1`,
        [sessionId]
    );
    if (found.rows.length === 0) return { ok: true, ignored: true };
    const fetched = await fetchDecision(sessionId);
    if (!fetched.ok) return fetched;
    const row = found.rows[0];
    const storedDevice = (row.device_id || row.device_user_agent || row.device_ip || row.device_country)
        ? {
            visitorId: row.device_id || null,
            userAgent: row.device_user_agent || null,
            ip: row.device_ip || null,
            country: row.device_country || null
        }
        : null;
    return applyDecision({ userId: row.user_id, sessionId, payload: fetched.payload, req, device: storedDevice });
}

function secureEqual(left, right) {
    const a = Buffer.from(String(left || ''));
    const b = Buffer.from(String(right || ''));
    if (a.length === 0 || a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
}

/**
 * Didit's simple webhook signature is an HMAC over four fields, not over the raw body:
 * `timestamp:session_id:status:webhook_type`. It is accepted only as a reason to re-fetch
 * the decision; the body itself is never trusted. V2 signature verification is available
 * too, but requires reproducing Didit's canonical JSON exactly, and the re-fetch makes the
 * simpler documented signature sufficient for this deployment.
 */
function verifyWebhook(req) {
    const secret = webhookSecret();
    if (!secret) return { ok: false, code: 'WEBHOOK_NOT_CONFIGURED' };

    const signature = String(req.get('x-signature-simple') || req.get('x-signature') || '').trim();
    const timestamp = String(req.get('x-timestamp') || req.get('x-didit-timestamp') || '').trim();
    const sessionId = String(req.body?.session_id || req.body?.sessionId || '').trim();
    const status = String(req.body?.status || '').trim();
    const webhookType = String(req.body?.webhook_type || req.body?.webhookType || '').trim();

    if (!signature || !timestamp || !uuid(sessionId) || !status) {
        return { ok: false, code: 'WEBHOOK_INVALID' };
    }
    const timestampNumber = Number(timestamp);
    if (!Number.isFinite(timestampNumber)) return { ok: false, code: 'WEBHOOK_INVALID' };
    const timestampMs = timestampNumber > 1e12 ? timestampNumber : timestampNumber * 1000;
    if (Math.abs(Date.now() - timestampMs) > 5 * 60 * 1000) {
        return { ok: false, code: 'WEBHOOK_EXPIRED' };
    }

    const candidates = [
        `${timestamp}:${sessionId}:${status}:${webhookType}`,
        `${timestamp}:${sessionId}:${status}`
    ];
    const valid = candidates.some((payload) => secureEqual(
        signature,
        crypto.createHmac('sha256', secret).update(payload).digest('hex')
    ));
    if (!valid) return { ok: false, code: 'WEBHOOK_INVALID_SIGNATURE' };
    return { ok: true, sessionId, status, webhookType };
}

module.exports = {
    availability,
    hasCredentials,
    isConfigured,
    isCreditsBlocked,
    createSession,
    fetchDecision,
    applyDecision,
    refreshSession,
    refreshFromWebhook,
    verifyWebhook,
    normaliseStatus,
    extractDecision,
    publicStatus
};
