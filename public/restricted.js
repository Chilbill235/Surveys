/* The jurisdiction refusal page.
 *
 * `geoGuard` redirects here with the country, region and machine code in the query string.
 * This script only paints that explanation; it makes no API call and stores nothing.
 */
(function () {
    'use strict';

    const params = new URLSearchParams(window.location.search);

    function $(id) {
        return document.getElementById(id);
    }

    function regionName(code) {
        if (!code) return null;
        try {
            return new Intl.DisplayNames(['en'], { type: 'region' }).of(String(code).toUpperCase()) || code;
        } catch {
            return code;
        }
    }

    const code = String(params.get('code') || '').toUpperCase();
    const country = String(params.get('country') || '').toUpperCase();
    const region = String(params.get('region') || '').toUpperCase();

    const countryEl = $('restricted-country');
    const regionEl = $('restricted-region');
    const reasonEl = $('restricted-reason');
    const guidance = $('restricted-guidance');

    if (countryEl) {
        countryEl.textContent = country === 'T1'
            ? 'Tor exit node'
            : (regionName(country) || 'Not confirmed');
    }
    if (regionEl) regionEl.textContent = region || 'Not confirmed';

    const reasons = {
        GEO_TOR: 'Tor connections cannot use gambling features.',
        GEO_UNKNOWN: 'We could not confirm your jurisdiction from this connection.',
        GEO_US_BLOCKED: 'Online casino play is not offered to players in the United States.',
        GEO_US_STATE_UNKNOWN: 'We could not confirm a permitted US state for this connection.',
        GEO_US_STATE_BLOCKED: 'Online casino play is not offered in this US state.',
        GEO_COUNTRY_BLOCKED: 'Online gambling is not offered in this country.'
    };
    if (reasonEl) reasonEl.textContent = reasons[code] || 'This region is not served.';

    if (guidance && (code === 'GEO_TOR' || code === 'GEO_UNKNOWN')) {
        guidance.textContent = 'Disconnect any VPN, proxy or Tor connection and reload the page from your usual network. If it still fails, contact support.';
    }
})();
