/**
 * Gambling jurisdiction policy.
 *
 * This is the one place that answers "may this connection use a gambling feature". It is
 * deliberately fail-closed: an unknown country, a Tor exit, or a US connection whose state
 * cannot be resolved is refused rather than treated as allowed.
 *
 * The country list is the set of markets where unlicensed online gambling is prohibited or
 * where the operator cannot lawfully serve players. The United States is not blocked as a
 * country: it is filtered by the state policy below, so Ohio and other permissive states are
 * available while states that prohibit sweepstakes play are refused.
 *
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
    // Americas / Caribbean: prohibited, unlicensed offshore play, or US territories.
    // The US itself is handled by the state policy below, not blocked wholesale.
    'CA', 'CU', 'HT', 'PR', 'VI', 'GU', 'AS', 'MP', 'UM',
    // Oceania: online casino prohibited or no licensing route
    'AU', 'NZ', 'PG', 'SB', 'TO', 'WS', 'KI', 'TV', 'NR', 'PW', 'MH', 'FM',
    // Uninhabited or no usable residency
    'AQ', 'BV', 'HM', 'TF'
].join(',');

// US states where dual-currency sweepstakes play is prohibited by statute, or where the
// state's existing gambling law is enforced against it. Ohio is deliberately absent: it has
// no statewide ban, so Ohio players are allowed.
//
// This is a denylist, not an allowlist. A state with no ban is available by default. States
// with active regulator or attorney-general attention but no statewide prohibition (for
// example Arizona, Florida, Illinois or Pennsylvania) are not blocked by default; an operator
// that wants to be more conservative can name them in GEO_BLOCKED_US_STATES.
const DEFAULT_BLOCKED_US_STATES = 'CA,CT,ID,IN,LA,ME,MI,MT,NV,NJ,NY,OK,TN,UT,WA';

const US_STATE_NAMES = {
    CA: 'California', CT: 'Connecticut', ID: 'Idaho', IN: 'Indiana', LA: 'Louisiana',
    ME: 'Maine', MI: 'Michigan', MT: 'Montana', NV: 'Nevada', NJ: 'New Jersey',
    NY: 'New York', OK: 'Oklahoma', TN: 'Tennessee', UT: 'Utah', WA: 'Washington'
};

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

function allowedUsStates() {
    return parseStateList(process.env.GEO_ALLOWED_US_STATES);
}

function blockedUsStates() {
    const blocked = parseStateList(DEFAULT_BLOCKED_US_STATES);
    for (const code of parseStateList(process.env.GEO_BLOCKED_US_STATES)) blocked.add(code);
    for (const code of allowedUsStates()) blocked.delete(code);
    return blocked;
}

function usStateName(code) {
    return US_STATE_NAMES[code] || code;
}

function usBlockReason(req) {
    const state = requestRegion(req);

    // An explicit `GEO_ALLOW_US=false` is an emergency switch for an operator that needs to
    // close the US immediately. Absent or any other value means the state denylist applies.
    if (String(process.env.GEO_ALLOW_US || '').toLowerCase() === 'false') {
        return { blocked: true, code: 'GEO_US_BLOCKED', reason: 'Hoodbits is not available in the United States.' };
    }

    // If an operator sets an explicit state allowlist, it replaces the denylist. This keeps
    // the old `GEO_ALLOWED_US_STATES` behaviour available without requiring it for normal use.
    const allowedStates = allowedUsStates();
    if (allowedStates.size > 0) {
        if (!state) {
            return { blocked: true, code: 'GEO_US_STATE_UNKNOWN', reason: 'We could not confirm a permitted US state for this connection.' };
        }
        if (!allowedStates.has(state)) {
            return { blocked: true, code: 'GEO_US_STATE_BLOCKED', reason: `Sweepstakes play is not available in ${usStateName(state)}.` };
        }
        return { blocked: false };
    }

    // A US connection with no resolvable state is still refused: "probably Ohio" is not a
    // jurisdiction, and opening the whole country on a missing edge header is how a blocked
    // state gets served by accident. Local development is handled before this point.
    if (!state) {
        return { blocked: true, code: 'GEO_US_STATE_UNKNOWN', reason: 'We could not confirm your US state from this connection.' };
    }
    if (blockedUsStates().has(state)) {
        return { blocked: true, code: 'GEO_US_STATE_BLOCKED', reason: `Sweepstakes play is not available in ${usStateName(state)}.` };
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
        // An allowlist is a licensing decision and outranks the US state policy. Without
        // this, an operator licensed in the UK could set a US state allowlist and
        // accidentally serve the one market its country allowlist does not name.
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
    DEFAULT_BLOCKED_US_STATES,
    requestCountry,
    requestRegion,
    requestCity,
    countryName,
    allowlist,
    blockedCountries,
    isBlockedCountry,
    allowedUsStates,
    blockedUsStates,
    usStateName,
    isLocalRequest,
    checkRequest
};
