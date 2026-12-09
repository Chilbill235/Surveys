/**
 * Identity verification, at zero vendor cost.
 *
 * The platform has no GLI-certified provider and no budget for one, so this module
 * implements the free rung of a KYC stack: collect the identity details, run every
 * check that does not need a vendor (age, jurisdiction, document shape and
 * uniqueness, device reuse, optional IPQualityScore), and decide automatically.
 *
 * What this deliberately does not do is pretend to read a passport. There is no
 * document-scan or liveness API here. An account that passes the checks below is
 * verified to the standard this deployment can actually meet; a deployment that
 * signs a licensed provider can set `KYC_AUTO_APPROVE=false` and every submission
 * lands in the manual review queue instead, with the same evidence attached.
 *
 * The data-minimisation rule shapes the schema and this file: the raw document
 * number is validated, hashed with a server pepper for the duplicate check, and
 * discarded. Only the hash and the last four characters are stored.
 */

const crypto = require('crypto');
const axios = require('axios');
const pool = require('../config/db');
const notificationService = require('./notificationService');
const ageBan = require('./ageBan');
const didit = require('./didit');
const jurisdictions = require('./gamblingJurisdictions');
const { normaliseAddress, isPubliclyRoutableAddress } = require('../middlewares/fraudDetection');

const MIN_AGE = 18;
const MAX_AGE = 120;
const MAX_ATTEMPTS = 10;

const DOCUMENT_TYPES = new Set(['passport', 'drivers_license', 'national_id']);
const DOCUMENT_LABELS = {
    passport: 'Passport',
    drivers_license: "Driver's licence",
    national_id: 'National ID'
};

/**
 * One policy for verification and for the site guard. Reading a second, shorter list here
 * is how a country could be refused at sign-up but accepted by KYC, or the reverse.
 */
function blockedCountries() {
    return jurisdictions.blockedCountries();
}

// A short cache, same reason as `accountStatus`: the gate runs on every wager.
const STATUS_TTL_MS = 5000;
const statusCache = new Map();

function invalidate(userId) {
    if (userId == null) statusCache.clear();
    else statusCache.delete(Number(userId));
}

function normaliseCountry(value) {
    const code = String(value || '').trim().toUpperCase();
    return /^[A-Z]{2}$/.test(code) ? code : '';
}

function normaliseName(value) {
    return String(value || '').trim().replace(/\s+/g, ' ');
}

function isValidLegalName(value) {
    // Letters in any script, with the punctuation real names use.
    return /^[\p{L}][\p{L}\p{M}'.\- ]{1,79}$/u.test(value);
}

/**
 * Whole years between a date of birth and today.
 *
 * Uses UTC and compares month/day explicitly rather than dividing a millisecond
 * difference by a year constant, because a leap-year division makes a person
 * eighteen a day early once every four years.
 */
function ageFromDob(value) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value || ''))) return null;
    const dob = new Date(`${value}T00:00:00Z`);
    if (Number.isNaN(dob.getTime())) return null;
    const now = new Date();
    if (dob.getTime() > now.getTime()) return null;
    let age = now.getUTCFullYear() - dob.getUTCFullYear();
    const month = now.getUTCMonth() - dob.getUTCMonth();
    if (month < 0 || (month === 0 && now.getUTCDate() < dob.getUTCDate())) age -= 1;
    return age >= 0 ? age : null;
}

function documentPepper() {
    return process.env.KYC_HASH_PEPPER || process.env.JWT_SECRET || 'hoodbits-kyc-local-only';
}

function hashDocument(value) {
    const normalised = String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    return crypto.createHash('sha256').update(`${documentPepper()}:${normalised}`).digest('hex');
}

function isValidDocumentNumber(value, type) {
    const compact = String(value || '').replace(/[\s.]/g, '').toUpperCase();
    const pattern = type === 'passport' ? /^[A-Z0-9]{5,12}$/ : /^[A-Z0-9-]{4,24}$/;
    if (!pattern.test(compact)) return false;
    // `AAAAAA` and `000000` are the two things someone types to get past a form.
    return !/^(.)\1+$/.test(compact.replace(/-/g, ''));
}

/**
 * The country the connection came from, as the edge saw it.
 *
 * Cloudflare sets `cf-ipcountry`; Vercel sets `x-vercel-ip-country`. Both are
 * trustworthy only because they are overwritten by the edge, which is why the
 * deployment is expected to sit behind one. `XX` means unknown and `T1` means
 * Tor, and neither is a country.
 */
function requestCountry(req) {
    const raw = req.headers['cf-ipcountry'] || req.headers['x-vercel-ip-country'] || '';
    const code = String(raw).trim().toUpperCase();
    // T1 is Cloudflare's code for a Tor exit. It has a digit, so it has to be
    // recognised before the two-letter shape check rather than after it.
    if (code === 'T1') return 'T1';
    if (!/^[A-Z]{2}$/.test(code) || code === 'XX') return null;
    return code;
}

/* -------------------------------------------------------------------------- */
/*                          Optional IPQualityScore                            */
/* -------------------------------------------------------------------------- */

const ipqsCache = new Map();
const IPQS_TTL_MS = 15 * 60 * 1000;

/**
 * Screens the address at a critical moment only: verification submission, not
 * every page load. With no key this returns null and nothing is blocked -- the
 * rest of the checks still run, and the log says once why the vendor check did
 * not.
 */
async function screenIp(req) {
    const key = process.env.IPQS_API_KEY;
    if (!key) return null;

    const ip = normaliseAddress(req.ip || req.socket?.remoteAddress);
    if (!ip || !isPubliclyRoutableAddress(ip)) return null;

    const cached = ipqsCache.get(ip);
    if (cached && cached.expiresAt > Date.now()) return cached.value;

    try {
        const response = await axios.get(
            `https://www.ipqualityscore.com/api/json/ip/${encodeURIComponent(key)}/${encodeURIComponent(ip)}`,
            {
                params: { strictness: 1, allow_public_access_points: true },
                timeout: 4000,
                validateStatus: () => true
            }
        );
        const data = response.data;
        if (!data || typeof data !== 'object' || data.success === false) {
            console.warn('IPQS check did not return a verdict; continuing without it.');
            return null;
        }
        const value = {
            fraudScore: Number(data.fraud_score) || 0,
            proxy: data.proxy === true,
            vpn: data.vpn === true || data.active_vpn === true,
            tor: data.tor === true || data.active_tor === true,
            recentAbuse: data.recent_abuse === true
        };
        ipqsCache.set(ip, { value, expiresAt: Date.now() + IPQS_TTL_MS });
        if (ipqsCache.size > 200) {
            const oldest = ipqsCache.keys().next().value;
            if (oldest !== undefined) ipqsCache.delete(oldest);
        }
        return value;
    } catch (error) {
        // Fail open, never silently: a vendor outage must not stop sign-ups, and
        // the operator needs to know the check is not currently contributing.
        console.warn(`IPQS check failed (${error.message}); verification continued without it.`);
        return null;
    }
}

/* -------------------------------------------------------------------------- */
/*                              Risk bookkeeping                               */
/* -------------------------------------------------------------------------- */

async function recordRiskEvent({ userId, ip, country, event, severity = 'info', detail = null }) {
    try {
        await pool.query(
            `INSERT INTO access_risk_events (user_id, ip, country, event, severity, detail)
             VALUES ($1, $2, $3, $4, $5, $6)`,
            [userId, ip || null, country || null, event, severity, detail]
        );
    } catch (error) {
        // Audit is useful, never load-bearing. A failed insert must not lose the
        // verification decision it was describing.
        console.warn(`Could not record access-risk event "${event}": ${error.message}`);
    }
}

async function recordDevice(userId, visitorId, req) {
    const id = String(visitorId || '').trim();
    if (userId == null || id.length < 8 || id.length > 128) return { recorded: false, sharedWith: [] };
    const ip = normaliseAddress(req.ip || req.socket?.remoteAddress);
    const userAgent = String(req.headers['user-agent'] || '').slice(0, 300);

    try {
        await pool.query(
            `INSERT INTO device_fingerprints (user_id, visitor_id, ip, user_agent)
             VALUES ($1, $2, $3, $4)
             ON CONFLICT (user_id, visitor_id)
             DO UPDATE SET ip = EXCLUDED.ip, user_agent = EXCLUDED.user_agent, last_seen = NOW()`,
            [userId, id, ip, userAgent]
        );
        const shared = await pool.query(
            `SELECT DISTINCT user_id FROM device_fingerprints
              WHERE visitor_id = $1 AND user_id <> $2 LIMIT 5`,
            [id, userId]
        );
        const sharedWith = shared.rows.map((row) => row.user_id);
        if (sharedWith.length > 0) {
            await recordRiskEvent({
                userId,
                ip,
                event: 'shared_device',
                severity: 'warning',
                detail: `Fingerprint already seen on ${sharedWith.length} other account(s).`
            });
        }
        return { recorded: true, sharedWith };
    } catch (error) {
        console.warn(`Could not record device fingerprint: ${error.message}`);
        return { recorded: false, sharedWith: [] };
    }
}

/* -------------------------------------------------------------------------- */
/*                                  Reading                                   */
/* -------------------------------------------------------------------------- */

async function readStatus(userId) {
    const cached = statusCache.get(Number(userId));
    if (cached && cached.expiresAt > Date.now()) return cached.value;

    let result;
    try {
        result = await pool.query(
            `SELECT u.kyc_status, u.kyc_verified_at,
                    v.status AS verification_status, v.legal_name, v.country, v.country_name,
                    v.document_type, v.document_last4, v.risk_level, v.risk_flags,
                    v.rejection_reason, v.attempts, v.submitted_at, v.reviewed_at,
                    v.provider, v.provider_status, v.provider_session_id,
                    v.provider_checked_at, v.selfie_checked
               FROM users u
               LEFT JOIN kyc_verifications v ON v.user_id = u.id
              WHERE u.id = $1`,
            [userId]
        );
    } catch (error) {
        if (/column "kyc_status" does not exist/i.test(String(error.message))) {
            console.error('users.kyc_status is missing; run migration 066_identity_verification.sql.');
            return { status: 'unverified', verifiedAt: null, submittedAt: null, rejectionReason: null, flags: [] };
        }
        throw error;
    }

    const row = result.rows[0];
    if (!row) {
        const missing = { status: 'unverified', verifiedAt: null, submittedAt: null, rejectionReason: null, flags: [] };
        statusCache.set(Number(userId), { value: missing, expiresAt: Date.now() + STATUS_TTL_MS });
        return missing;
    }

    let flags = [];
    if (Array.isArray(row.risk_flags)) flags = row.risk_flags;
    else if (typeof row.risk_flags === 'string') {
        try { flags = JSON.parse(row.risk_flags); } catch { flags = []; }
    }

    const value = {
        status: row.kyc_status || 'unverified',
        verifiedAt: row.kyc_verified_at ? new Date(row.kyc_verified_at).toISOString() : null,
        submittedAt: row.submitted_at ? new Date(row.submitted_at).toISOString() : null,
        reviewedAt: row.reviewed_at ? new Date(row.reviewed_at).toISOString() : null,
        legalName: row.legal_name || null,
        country: row.country || null,
        countryName: row.country_name || null,
        documentType: row.document_type || null,
        documentLabel: DOCUMENT_LABELS[row.document_type] || null,
        documentLast4: row.document_last4 || null,
        selfieChecked: row.selfie_checked === true,
        riskLevel: row.risk_level || 'low',
        flags,
        rejectionReason: row.rejection_reason || null,
        attempts: Number(row.attempts) || 0,
        provider: {
            name: row.provider || 'internal',
            status: row.provider_status || null,
            checkedAt: row.provider_checked_at ? new Date(row.provider_checked_at).toISOString() : null,
            sessionId: row.provider_session_id || null,
            configured: didit.isConfigured()
        }
    };
    statusCache.set(Number(userId), { value, expiresAt: Date.now() + STATUS_TTL_MS });
    return value;
}

async function statusValue(userId) {
    const value = await readStatus(userId);
    return value.status;
}

/* -------------------------------------------------------------------------- */
/*                                  Submitting                                */
/* -------------------------------------------------------------------------- */

function validationError(error, code = 'INVALID_KYC_DETAILS') {
    return { ok: false, statusCode: 400, error, code };
}

async function submit(userId, input, req) {
    // When a real provider is configured, typed metadata is not an alternative route to
    // access. It can never prove a document, so accepting it here would reintroduce the
    // exact hole the provider was added to close.
    if (didit.isConfigured()) {
        return {
            ok: false,
            statusCode: 409,
            error: 'Use secure ID verification so we can confirm your document, selfie and age.',
            code: 'KYC_PROVIDER_REQUIRED'
        };
    }

    const legalName = normaliseName(input?.legalName);
    const country = normaliseCountry(input?.country);
    const documentType = String(input?.documentType || '').toLowerCase();
    const documentNumber = String(input?.documentNumber || '').replace(/\s+/g, '');
    const consented = input?.consent === true || input?.consent === 'true';

    const age = ageFromDob(input?.dateOfBirth);
    if (age === null) return validationError('Enter a valid date of birth.');
    if (age < MIN_AGE) {
        // A declared underage attempt is an exclusion, not a validation message. The account
        // is banned immediately and the page can explain the refusal with the device details.
        await ageBan.banUnderageAccount({
            userId,
            dateOfBirth: input?.dateOfBirth,
            provider: 'internal',
            legalName: legalName || null,
            country,
            req,
            deviceId: input?.visitorId
        });
        return {
            ok: false,
            statusCode: 403,
            error: `You must be at least ${MIN_AGE} to use Hoodbits. This account has been closed.`,
            code: 'KYC_UNDERAGE_BANNED',
            redirect: '/banned'
        };
    }
    if (age > MAX_AGE) return validationError('Enter a valid date of birth.');

    if (!isValidLegalName(legalName)) {
        return validationError('Enter your full legal name as it appears on your ID.');
    }

    if (!country) return validationError('Choose your country of residence.');

    if (!DOCUMENT_TYPES.has(documentType)) {
        return validationError('Choose the type of document you are using.');
    }
    if (!isValidDocumentNumber(documentNumber, documentType)) {
        return validationError('Enter a valid document number.');
    }
    if (!consented) {
        return validationError('Confirm that the details are yours and that you are 18 or older.', 'KYC_CONSENT_REQUIRED');
    }

    const edgeCountry = requestCountry(req);
    const ip = normaliseAddress(req.ip || req.socket?.remoteAddress);

    if (jurisdictions.isBlockedCountry(country)) {
        await recordRiskEvent({
            userId, ip, country, event: 'blocked_jurisdiction', severity: 'critical',
            detail: 'Verification refused: declared country is not served.'
        });
        return {
            ok: false,
            statusCode: 403,
            error: 'We cannot offer accounts to residents of this jurisdiction.',
            code: 'KYC_COUNTRY_BLOCKED'
        };
    }

    if (edgeCountry === 'T1' || (edgeCountry && jurisdictions.isBlockedCountry(edgeCountry))) {
        await recordRiskEvent({
            userId, ip, country: edgeCountry, event: 'blocked_network', severity: 'critical',
            detail: 'Connection arrived from Tor or a blocked country.'
        });
        return {
            ok: false,
            statusCode: 403,
            error: 'Disable your VPN or proxy and try again from your usual connection.',
            code: 'KYC_NETWORK_BLOCKED'
        };
    }

    // Critical-moment vendor screen: one call per submission, not per page load.
    const ipScreen = await screenIp(req);

    const flags = [];
    let hardDuplicate = false;

    if (ipScreen) {
        if (ipScreen.vpn || ipScreen.tor || ipScreen.proxy) {
            flags.push({
                code: 'vpn_or_proxy',
                severity: 'critical',
                label: 'The connection looks like a VPN, proxy or Tor exit.'
            });
        }
        if (ipScreen.fraudScore >= 85 || ipScreen.recentAbuse) {
            flags.push({
                code: 'high_risk_ip',
                severity: 'critical',
                label: 'The connection has a poor fraud reputation.'
            });
        }
    }

    if (edgeCountry && edgeCountry !== 'T1' && edgeCountry !== country) {
        flags.push({
            code: 'country_mismatch',
            severity: 'medium',
            label: 'Your connection location does not match the country you entered.'
        });
    }

    const device = await recordDevice(userId, input?.visitorId, req);
    if (device.sharedWith.length > 0) {
        flags.push({
            code: 'shared_device',
            severity: 'critical',
            label: 'This device has already been used on another account.'
        });
    }

    const documentHash = hashDocument(documentNumber);
    const documentLast4 = documentNumber.replace(/[^A-Za-z0-9]/g, '').slice(-4).toUpperCase();

    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        const account = await client.query(
            'SELECT id, kyc_status, created_at FROM users WHERE id = $1 FOR UPDATE',
            [userId]
        );
        if (account.rows.length === 0) {
            await client.query('ROLLBACK');
            return { ok: false, statusCode: 404, error: 'Account not found.', code: 'ACCOUNT_NOT_FOUND' };
        }
        if (account.rows[0].kyc_status === 'verified') {
            await client.query('ROLLBACK');
            const status = await readStatus(userId);
            return { ok: true, alreadyVerified: true, ...status };
        }

        const attemptRows = await client.query(
            'SELECT attempts FROM kyc_verifications WHERE user_id = $1',
            [userId]
        );
        const attempts = (Number(attemptRows.rows[0]?.attempts) || 0) + 1;
        if (attempts > MAX_ATTEMPTS) {
            await client.query('ROLLBACK');
            return {
                ok: false,
                statusCode: 429,
                error: 'Too many verification attempts. Contact support.',
                code: 'KYC_TOO_MANY_ATTEMPTS'
            };
        }

        const documentInsert = await client.query(
            `INSERT INTO kyc_documents (document_hash, user_id, document_last4)
             VALUES ($1, $2, $3)
             ON CONFLICT (document_hash) DO NOTHING
             RETURNING user_id`,
            [documentHash, userId, documentLast4]
        );
        if (documentInsert.rows.length === 0) {
            const owner = await client.query(
                'SELECT user_id FROM kyc_documents WHERE document_hash = $1',
                [documentHash]
            );
            hardDuplicate = owner.rows[0]?.user_id !== userId;
            if (hardDuplicate) {
                flags.push({
                    code: 'duplicate_document',
                    severity: 'critical',
                    label: 'This document is already linked to another account.'
                });
            }
        }

        const critical = flags.some((flag) => flag.severity === 'critical');
        // Off unless the operator explicitly turns it on. Metadata alone cannot prove an ID,
        // so the safe default is manual review, not an automatic yes.
        const autoApprove = String(process.env.KYC_AUTO_APPROVE || 'false').toLowerCase() === 'true';
        let status;
        let rejectionReason = null;

        if (hardDuplicate) {
            status = 'rejected';
            rejectionReason = 'This identity document is already linked to another account.';
        } else if (critical || !autoApprove) {
            status = 'pending';
        } else {
            status = 'verified';
        }

        const riskLevel = flags.some((flag) => flag.severity === 'critical')
            ? 'high'
            : flags.length > 0 ? 'medium' : 'low';

        await client.query(
            `INSERT INTO kyc_verifications
                (user_id, status, legal_name, date_of_birth, country, document_type,
                 document_last4, risk_level, risk_flags, provider, rejection_reason,
                 attempts, submitted_at, reviewed_at, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, 'internal', $10, $11, NOW(), $12, NOW())
             ON CONFLICT (user_id) DO UPDATE SET
                status = EXCLUDED.status,
                legal_name = EXCLUDED.legal_name,
                date_of_birth = EXCLUDED.date_of_birth,
                country = EXCLUDED.country,
                document_type = EXCLUDED.document_type,
                document_last4 = EXCLUDED.document_last4,
                risk_level = EXCLUDED.risk_level,
                risk_flags = EXCLUDED.risk_flags,
                rejection_reason = EXCLUDED.rejection_reason,
                attempts = EXCLUDED.attempts,
                submitted_at = NOW(),
                reviewed_at = EXCLUDED.reviewed_at,
                updated_at = NOW()`,
            [
                userId, status, legalName, input.dateOfBirth, country, documentType,
                documentLast4, riskLevel, JSON.stringify(flags), rejectionReason, attempts,
                status === 'pending' ? null : new Date()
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
        invalidate(userId);

        await recordRiskEvent({
            userId, ip, country,
            event: `kyc_${status}`,
            severity: status === 'verified' ? 'info' : 'warning',
            detail: flags.map((flag) => flag.code).join(', ') || null
        });

        if (status === 'verified') {
            notificationService.recordInBackground({
                userId,
                category: 'account',
                tone: 'success',
                title: 'Identity verified',
                message: 'Your identity has been verified. Deposits, withdrawals and all games are unlocked.',
                href: '/verify'
            });
        } else if (status === 'pending') {
            notificationService.recordInBackground({
                userId,
                category: 'account',
                tone: 'warning',
                title: 'Verification under review',
                message: 'Your documents were received and are being reviewed. We will notify you when the check is complete.',
                href: '/verify'
            });
        }

        if (hardDuplicate) {
            return {
                ok: false,
                statusCode: 409,
                error: 'This identity document is already linked to another account.',
                code: 'KYC_DOCUMENT_IN_USE'
            };
        }

        const fresh = await readStatus(userId);
        return { ok: true, ...fresh };
    } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        console.error('KYC submission failed:', error.message);
        return {
            ok: false,
            statusCode: 500,
            error: 'Could not complete verification right now. Try again.',
            code: 'KYC_SUBMIT_FAILED'
        };
    } finally {
        client.release();
    }
}

/* -------------------------------------------------------------------------- */
/*                               Operator review                              */
/* -------------------------------------------------------------------------- */

async function review(userId, decision, reason, reviewerId = null) {
    const status = decision === 'approve' ? 'verified' : 'rejected';
    if (decision !== 'approve' && decision !== 'reject') {
        return { ok: false, statusCode: 400, error: 'Decision must be approve or reject.' };
    }
    const storedReason = decision === 'reject'
        ? (String(reason || '').trim() || 'The verification details could not be confirmed.')
        : null;

    try {
        const result = await pool.query(
            `UPDATE kyc_verifications
                SET status = $1, rejection_reason = $2, reviewed_at = NOW(), updated_at = NOW()
              WHERE user_id = $3
              RETURNING user_id`,
            [status, storedReason, userId]
        );
        if (result.rows.length === 0) {
            return { ok: false, statusCode: 404, error: 'No verification submission for this account.' };
        }
        await pool.query(
            `UPDATE users
                SET kyc_status = $1,
                    kyc_verified_at = CASE WHEN $1 = 'verified' THEN NOW() ELSE NULL END
              WHERE id = $2`,
            [status, userId]
        );
        invalidate(userId);
        await recordRiskEvent({
            userId,
            event: `kyc_manual_${status}`,
            severity: status === 'verified' ? 'info' : 'warning',
            detail: reviewerId ? `Reviewed by operator ${reviewerId}.` : 'Reviewed by operator.'
        });
        notificationService.recordInBackground({
            userId,
            category: 'account',
            tone: status === 'verified' ? 'success' : 'error',
            title: status === 'verified' ? 'Identity verified' : 'Verification needs attention',
            message: status === 'verified'
                ? 'Your identity has been verified. Deposits, withdrawals and all games are unlocked.'
                : (storedReason || 'Your verification could not be approved. Submit new details or contact support.'),
            href: '/verify'
        });
        return { ok: true, status };
    } catch (error) {
        console.error('KYC review failed:', error.message);
        return { ok: false, statusCode: 500, error: 'Could not update this verification.' };
    }
}

async function listPending(limit = 50) {
    const result = await pool.query(
        `SELECT v.user_id, v.legal_name, v.date_of_birth, v.country, v.country_name,
                v.document_type, v.document_last4, v.risk_level, v.risk_flags,
                v.attempts, v.provider, v.provider_status, v.submitted_at,
                u.email, u.username, COALESCE(u.display_name, '') AS display_name,
                u.account_status, u.role, u.kyc_verified_at
           FROM kyc_verifications v
           JOIN users u ON u.id = v.user_id
          WHERE v.status = 'pending'
          ORDER BY v.submitted_at ASC NULLS LAST
          LIMIT $1`,
        [Math.min(200, Math.max(1, Number(limit) || 50))]
    );
    return result.rows.map((row) => {
        let riskFlags = row.risk_flags;
        if (typeof riskFlags === 'string') {
            try { riskFlags = JSON.parse(riskFlags); } catch { riskFlags = []; }
        }
        if (!Array.isArray(riskFlags)) riskFlags = [];
        return { ...row, risk_flags: riskFlags };
    });
}

module.exports = {
    MIN_AGE,
    DOCUMENT_TYPES,
    DOCUMENT_LABELS,
    normaliseCountry,
    ageFromDob,
    requestCountry,
    readStatus,
    statusValue,
    submit,
    review,
    listPending,
    recordDevice,
    invalidate
};
