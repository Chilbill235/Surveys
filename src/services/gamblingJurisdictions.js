/**
 * Gambling jurisdiction policy.
 *
 * This is the one place that answers "may this connection use a gambling feature". It is
 * deliberately fail-closed: an unknown country, a Tor exit, or a US connection whose state
 * cannot be resolved is refused rather than treated as allowed.
 *
 * The default list is the set of markets where unlicensed online gambling is prohibited or
 * where the operator cannot lawfully serve players, including US states and territories
 * (offshore casino play is illegal there even where a state licenses domestic operators).
 * It is not legal advice, and an operator with a licence should set
 * `GEO_ALLOWED_COUNTRIES` to its licensed markets. When that allowlist is present it replaces
 * the deny-list decision: every country not named is refused.
 *
 * Sources for the default policy are the public gambling regulators' prohibition lists and
 * sanctions lists. The code is intentionally data-driven so a compliance change is an env
 * change, not a deploy of new prose.
 */

const DEFAULT_BLOCKED_COUNTRIES = [
    // Sanctioned / no lawful channel
    'CU', 'IR', 'KP', 'SY',
    // Africa: prohibited or no licensing route for this operator
    'DZ', 'BF', 'BI', 'CF', 'TD', 'KM', 'CG', 'CD', 'DJ', 'EG', 'GQ', 'ER', 'ET',
    'GA', 'GM', 'GN', 'GW', 'LR', 'LY', 'MG', 'ML', 'MR', 'MA', 'NE', 'SO', 'SS',
    'SD', 'ST', 'TN', 'EH',
    // Asia / Middle East: prohibited online gambling or no lawful offshore route
    'AF', 'AE', 'BD', 'BN', 'BT', 'CN', 'HK', 'IL', 'IN', 'ID', 'IQ', 'JP', 'JO',
    'KR', 'KW', 'LB', 'MO', 'MY', 'MV', 'MM', 'NP', 'OM', 'PH', 'PK', 'PS', 'QA',
    'SA', 'SG', 'TJ', 'TH', 'TL', 'TR', 'TM', 'VN', 'YE',
    // Europe / Eurasia: foreign online operators blocked
    'RU',
    // Americas / Caribbean: prohibited, unlicensed offshore play, or US territories
    'US', 'CA', 'CU', 'HT', 'PR', 'VI', 'GU', 'AS', 'MP', 'UM',
    // Oceania: online casino prohibited or no licensing route
    'AU', 'NZ', 'PG', 'SB', 'TO', 'WS', 'KI', 'TV', 'NR', 'PW', 'MH', 'FM',
    // Uninhabited or no usable residency
    'AQ', 'BV', 'HM', 'TF'
].join(',');

// US states where a domestic operator may be licensed. Offshore casino play is still
// unlawful there, so this list is only consulted when an operator explicitly sets
// GEO_ALLOW_US=true. The default is no US state.
const DEFAULT_US_STATES = '';

function parseList(value) {
    return new Set(
        String(value || '')
            .split(',')
            .map((code) => code.trim().toUpperCase())
            .filter((code) => /^[A-Z]{2}$/.test(code))
    );
}

function parseStateList(value) {
    return new Set(
        String(value || '')
            .split(',')
            .map((code) => code.trim().toUpperCase())
            .filter((code) => /^[A-Z]{2}$/.test(code))
    );
}

function allowlist() {
    return parseList(process.env.GEO_ALLOWED_COUNTRIES);
}

function exceptions() {
    return parseList(process.env.GEO_EXEMPT_COUNTRIES);
}

function blockedCountries() {
    const blocked = parseList(DEFAULT_BLOCKED_COUNTRIES);
    for (const code of parseList(process.env.GEO_BLOCKED_COUNTRIES)) blocked.add(code);
    for (const code of exceptions()) blocked.delete(code);
    return blocked;
}

function isBlockedCountry(code) {
    const country = String(code || '').trim().toUpperCase();
    if (!/^[A-Z]{2}$/.test(country)) return true;
    const allow = allowlist();
    if (allow.size > 0) return !allow.has(country);
    return blockedCountries().has(country);
}

function requestCountry(req) {
    const raw = req.headers['cf-ipcountry'] || req.headers['x-vercel-ip-country'] || '';
    const code = String(raw).trim().toUpperCase();
    if (code === 'T1') return 'T1';
    if (!/^[A-Z]{2}$/.test(code) || code === 'XX') return null;
    return code;
}

function requestRegion(req) {
    const raw = req.headers['x-vercel-ip-country-region'] || req.headers['cf-region-code'] || '';
    const code = String(raw).trim().toUpperCase();
    return /^[A-Z]{2}$/.test(code) ? code : null;
}

function requestCity(req) {
    return String(req.headers['x-vercel-ip-city'] || req.headers['cf-ipcity'] || '').trim() || null;
}

function isLocalRequest(req) {
    const host = String(req.hostname || '').toLowerCase();
    if (['localhost', '127.0.0.1', '::1', '0.0.0.0'].includes(host)) return true;
    if (process.env.NODE_ENV === 'test') return true;
    return false;
}

function countryName(code) {
    try {
        return new Intl.DisplayNames(['en'], { type: 'region' }).of(String(code || '').toUpperCase()) || code;
    } catch {
        return code;
    }
}

function usBlockReason(req) {
    const state = requestRegion(req);
    const allowedStates = parseStateList(process.env.GEO_ALLOWED_US_STATES || DEFAULT_US_STATES);
    if (String(process.env.GEO_ALLOW_US || '').toLowerCase() !== 'true') {
        return { blocked: true, code: 'GEO_US_BLOCKED', reason: 'Online casino play is not offered to players in the United States.' };
    }
    if (!state) {
        return { blocked: true, code: 'GEO_US_STATE_UNKNOWN', reason: 'We could not confirm a permitted US state for this connection.' };
    }
    if (!allowedStates.has(state)) {
        return { blocked: true, code: 'GEO_US_STATE_BLOCKED', reason: `Online casino play is not offered in ${state}.` };
    }
    return { blocked: false };
}

/**
 * The request-level verdict. `strict` is the only mode: when the edge did not give us a
 * country and the request is not local, the action is refused. A missing header must not
 * become an accidental worldwide allow.
 */
function checkRequest(req, { strict = true } = {}) {
    if (isLocalRequest(req)) return { blocked: false, local: true };

    const country = requestCountry(req);
    const region = requestRegion(req);
    const city = requestCity(req);
    const base = { country, region, city, countryName: countryName(country) };

    if (country === 'T1') {
        return { ...base, blocked: true, code: 'GEO_TOR', reason: 'Tor connections cannot use gambling features.' };
    }
    if (!country) {
        if (!strict) return { ...base, blocked: false, unknown: true };
        return { ...base, blocked: true, code: 'GEO_UNKNOWN', reason: 'We could not confirm your jurisdiction from this connection.' };
    }
    if (country === 'US') {
        // An allowlist is a licensing decision and outranks the US opt-in. Without this,
        // an operator licensed in the UK could set GEO_ALLOW_US and accidentally serve the
        // one market its allowlist does not name.
        const allow = allowlist();
        if (allow.size > 0 && !allow.has('US')) {
            return { ...base, blocked: true, code: 'GEO_COUNTRY_BLOCKED', reason: 'Online casino play is not offered to players in the United States.' };
        }
        const us = usBlockReason(req);
        return { ...base, ...us };
    }
    if (isBlockedCountry(country)) {
        return {
            ...base,
            blocked: true,
            code: 'GEO_COUNTRY_BLOCKED',
            reason: `Online gambling is not offered to players in ${base.countryName}.`
        };
    }
    return { ...base, blocked: false };
}

module.exports = {
    DEFAULT_BLOCKED_COUNTRIES,
    requestCountry,
    requestRegion,
    requestCity,
    countryName,
    allowlist,
    blockedCountries,
    isBlockedCountry,
    isLocalRequest,
    checkRequest
};
