'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const jurisdictions = require('../src/services/gamblingJurisdictions');

const GEO_KEYS = [
    'GEO_ALLOW_US',
    'GEO_ALLOWED_US_STATES',
    'GEO_BLOCKED_US_STATES',
    'GEO_ALLOWED_COUNTRIES',
    'GEO_BLOCKED_COUNTRIES',
    'GEO_EXEMPT_COUNTRIES'
];

let previousNodeEnv = process.env.NODE_ENV;

function clearGeoEnv() {
    for (const key of GEO_KEYS) delete process.env[key];
}

function request(country, state = null) {
    return {
        hostname: 'www.example.com',
        headers: {
            'cf-ipcountry': country,
            ...(state ? { 'cf-region-code': state } : {})
        }
    };
}

test.beforeEach(() => {
    clearGeoEnv();
    previousNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
});

test.afterEach(() => {
    clearGeoEnv();
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnv;
});

test('Ohio is allowed by default', () => {
    const verdict = jurisdictions.checkRequest(request('US', 'OH'));
    assert.equal(verdict.blocked, false);
    assert.equal(verdict.country, 'US');
    assert.equal(verdict.region, 'OH');
});

test('other permissive states, including Texas, are allowed', () => {
    assert.equal(jurisdictions.checkRequest(request('US', 'TX')).blocked, false);
    assert.equal(jurisdictions.checkRequest(request('US', 'CO')).blocked, false);
    assert.equal(jurisdictions.checkRequest(request('US', 'NC')).blocked, false);
});

test('states with sweepstakes prohibitions are blocked', () => {
    for (const [state, name] of [
        ['CA', 'California'],
        ['NY', 'New York'],
        ['NJ', 'New Jersey'],
        ['TN', 'Tennessee'],
        ['WA', 'Washington']
    ]) {
        const verdict = jurisdictions.checkRequest(request('US', state));
        assert.equal(verdict.blocked, true, state);
        assert.equal(verdict.code, 'GEO_US_STATE_BLOCKED');
        assert.match(verdict.reason, new RegExp(name));
    }
});

test('a US connection without a state is refused', () => {
    const verdict = jurisdictions.checkRequest(request('US'));
    assert.equal(verdict.blocked, true);
    assert.equal(verdict.code, 'GEO_US_STATE_UNKNOWN');
});

test('the US is not blocked as a country', () => {
    assert.equal(jurisdictions.isBlockedCountry('US'), false);
    assert.equal(jurisdictions.isBlockedCountry('CA'), true);
});

test('GEO_ALLOW_US=false is an emergency country-wide switch', () => {
    process.env.GEO_ALLOW_US = 'false';
    const verdict = jurisdictions.checkRequest(request('US', 'OH'));
    assert.equal(verdict.blocked, true);
    assert.equal(verdict.code, 'GEO_US_BLOCKED');
});

test('an explicit state allowlist replaces the denylist', () => {
    process.env.GEO_ALLOWED_US_STATES = 'OH,TX';
    assert.equal(jurisdictions.checkRequest(request('US', 'OH')).blocked, false);
    assert.equal(jurisdictions.checkRequest(request('US', 'TX')).blocked, false);
    assert.equal(jurisdictions.checkRequest(request('US', 'CA')).blocked, true);
});

test('extra blocked states can be added by environment', () => {
    process.env.GEO_BLOCKED_US_STATES = 'OH';
    const verdict = jurisdictions.checkRequest(request('US', 'OH'));
    assert.equal(verdict.blocked, true);
    assert.equal(verdict.code, 'GEO_US_STATE_BLOCKED');
});

test('a country allowlist that omits the US still blocks every state', () => {
    process.env.GEO_ALLOWED_COUNTRIES = 'GB';
    const verdict = jurisdictions.checkRequest(request('US', 'OH'));
    assert.equal(verdict.blocked, true);
    assert.equal(verdict.code, 'GEO_COUNTRY_BLOCKED');
});
