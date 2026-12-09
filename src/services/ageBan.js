/**
 * Immediate exclusion for a verification that comes back under 18.
 *
 * An underage attempt is not a failed form submission. It is a regulatory refusal: the
 * account must stop working at once, the player must be told why, and the evidence must
 * survive so support can answer a question about it later. This module is the one place
 * that performs that sequence, so the hosted provider and the manual fallback cannot
 * diverge in what "banned for being underage" means.
 */

const pool = require('../config/db');
const accountStatus = require('./accountStatus');

const MIN_AGE = 18;

function ageFromDate(value) {
    const text = String(value || '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return null;
    const dob = new Date(`${text}T00:00:00Z`);
    if (Number.isNaN(dob.getTime())) return null;
    const now = new Date();
    if (dob.getTime() > now.getTime()) return null;
    let age = now.getUTCFullYear() - dob.getUTCFullYear();
    const month = now.getUTCMonth() - dob.getUTCMonth();
    if (month < 0 || (month === 0 && now.getUTCDate() < dob.getUTCDate())) age -= 1;
    return age;
}

function maskIp(value) {
    const ip = String(value || '').replace(/^::ffff:/, '');
    if (!ip) return null;
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) {
        const parts = ip.split('.');
        return `${parts[0]}.${parts[1]}.${parts[2]}.x`;
    }
    if (ip.includes(':')) {
        const parts = ip.split(':').filter(Boolean);
        return `${parts.slice(0, 3).join(':')}:…`;
    }
    return null;
}

function deviceDetails(req, deviceId) {
    const visitorId = String(deviceId || req?.headers?.['x-device-id'] || '').trim();
    return {
        visitorId: visitorId ? visitorId.slice(0, 80) : null,
        userAgent: String(req?.headers?.['user-agent'] || '').slice(0, 300) || null,
        ip: maskIp(req?.ip || req?.socket?.remoteAddress),
        country: String(req?.headers?.['cf-ipcountry'] || req?.headers?.['x-vercel-ip-country'] || '').toUpperCase() || null
    };
}

/**
 * Bans the account and writes the record the banned page reads.
 *
 * The account status is written first because it is the control that actually stops the
 * account. The richer detail follows; if it failed, the player would still be banned, which
 * is the correct failure direction for an age refusal.
 */
async function banUnderageAccount({
    userId,
    dateOfBirth,
    provider = 'internal',
    reference = null,
    legalName = null,
    country = null,
    countryName = null,
    req = null,
    deviceId = null,
    device = null,
    providerStatus = null,
    extra = {}
}) {
    const age = ageFromDate(dateOfBirth);
    const reason = 'You must be at least 18 years old to use Hoodbits. This account has been closed.';
    const evidence = device || deviceDetails(req, deviceId);
    const details = {
        code: 'UNDERAGE',
        title: 'Account closed: under 18',
        message: reason,
        dateOfBirth: dateOfBirth || null,
        age: Number.isInteger(age) ? age : null,
        requiredAge: MIN_AGE,
        provider,
        providerStatus: providerStatus || null,
        reference: reference || null,
        legalName: legalName || null,
        country: country || null,
        countryName: countryName || null,
        device: evidence,
        detectedAt: new Date().toISOString(),
        ...extra
    };

    await accountStatus.setUserAccountStatus(userId, 'banned', reason);

    try {
        await pool.query(
            `UPDATE users
                SET account_status_changed_at = NOW(),
                    ban_reference = $2,
                    ban_details = $3::jsonb,
                    kyc_status = 'rejected',
                    kyc_verified_at = NULL
              WHERE id = $1`,
            [userId, reference || null, JSON.stringify(details)]
        );
    } catch (error) {
        console.error('Could not save ban details:', error.message);
    }

    try {
        await pool.query(
            `INSERT INTO kyc_verifications
                (user_id, status, legal_name, date_of_birth, country, country_name,
                 risk_level, risk_flags, provider, provider_ref, rejection_reason,
                 attempts, submitted_at, reviewed_at, updated_at)
             VALUES ($1, 'rejected', $2, $3, $4, $5, 'high', $6::jsonb, $7, $8, $9,
                     1, NOW(), NOW(), NOW())
             ON CONFLICT (user_id) DO UPDATE SET
                status = 'rejected',
                legal_name = COALESCE(EXCLUDED.legal_name, kyc_verifications.legal_name),
                date_of_birth = COALESCE(EXCLUDED.date_of_birth, kyc_verifications.date_of_birth),
                country = COALESCE(EXCLUDED.country, kyc_verifications.country),
                country_name = COALESCE(EXCLUDED.country_name, kyc_verifications.country_name),
                risk_level = 'high',
                risk_flags = EXCLUDED.risk_flags,
                provider = EXCLUDED.provider,
                provider_ref = COALESCE(EXCLUDED.provider_ref, kyc_verifications.provider_ref),
                rejection_reason = EXCLUDED.rejection_reason,
                reviewed_at = NOW(),
                updated_at = NOW()`,
            [
                userId,
                legalName || null,
                dateOfBirth || null,
                /^[A-Za-z]{2}$/.test(String(country || '')) ? String(country).toUpperCase() : null,
                countryName || null,
                JSON.stringify([{ code: 'underage', severity: 'critical', label: 'The verified date of birth is under 18.' }]),
                provider,
                reference || null,
                reason
            ]
        );
    } catch (error) {
        console.error('Could not save the underage verification record:', error.message);
    }

    try {
        await pool.query(
            `INSERT INTO access_risk_events (user_id, ip, event, severity, detail)
             VALUES ($1, $2, 'underage_ban', 'critical', $3)`,
            [userId, evidence.ip || null, `Provider ${provider}; reference ${reference || 'n/a'}; age ${age ?? 'unknown'}.`]
        );
    } catch (error) {
        console.warn('Could not record the underage ban event:', error.message);
    }

    return { banned: true, age, reason, details };
}

module.exports = {
    MIN_AGE,
    ageFromDate,
    banUnderageAccount,
    deviceDetails
};
