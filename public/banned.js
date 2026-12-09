/* The banned page.
 *
 * Deliberately independent of app.js: a banned token is refused by every ordinary API
 * route, so this page cannot rely on the casino client booting. It reads the one endpoint
 * that accepts a banned session, paints exactly what that endpoint returns, and offers the
 * two exits that matter: support and signing out.
 */
(function () {
    'use strict';

    const TOKEN_KEYS = ['hoodbitsCasinoSession', 'hoodbitsToken', 'token'];

    function token() {
        for (const key of TOKEN_KEYS) {
            try {
                const value = sessionStorage.getItem(key) || localStorage.getItem(key);
                if (value && value.split('.').length === 3) return value;
            } catch {
                // Storage can be disabled; try the next key.
            }
        }
        return null;
    }

    function $(id) {
        return document.getElementById(id);
    }

    function text(value) {
        return value == null || value === '' ? '—' : String(value);
    }

    function formatDate(value) {
        if (!value) return '—';
        const date = new Date(value);
        if (Number.isNaN(date.getTime())) return '—';
        return date.toLocaleString(undefined, {
            year: 'numeric', month: 'short', day: 'numeric',
            hour: 'numeric', minute: '2-digit'
        });
    }

    function detailRow(label, value, options = {}) {
        if (value == null || value === '') return null;
        const row = document.createElement('div');
        row.className = 'banned-detail';
        const term = document.createElement('dt');
        term.textContent = label;
        const description = document.createElement('dd');
        description.textContent = String(value);
        if (options.mono) description.className = 'is-mono';
        row.append(term, description);
        return row;
    }

    function paintDetails(payload) {
        const details = payload.details || {};
        const list = $('banned-details');
        const note = $('banned-note');
        if (!list) return;

        const rows = [
            detailRow('Decision', details.title || (details.code === 'UNDERAGE' ? 'Under 18' : 'Account closed')),
            detailRow('Decided', formatDate(payload.changedAt || details.detectedAt)),
            detailRow('Date of birth', details.dateOfBirth),
            detailRow('Age at check', details.age != null ? `${details.age}` : null),
            detailRow('Required age', details.requiredAge != null ? `${details.requiredAge}+` : '18+'),
            detailRow('Verification provider', details.provider ? String(details.provider).replace(/^./, (c) => c.toUpperCase()) : null),
            detailRow('Provider status', details.providerStatus),
            detailRow('Reference', payload.reference || details.reference, { mono: true }),
            detailRow('Account', payload.username, { mono: true })
        ].filter(Boolean);

        list.replaceChildren(...rows);
        list.hidden = rows.length === 0;

        const device = details.device || {};
        const deviceGrid = $('banned-device-grid');
        const deviceRows = [
            detailRow('Device ID', device.visitorId, { mono: true }),
            detailRow('Browser', device.userAgent),
            detailRow('IP address', device.ip, { mono: true }),
            detailRow('Country', device.country)
        ].filter(Boolean);
        if (deviceGrid && deviceRows.length > 0) {
            deviceGrid.replaceChildren(...deviceRows);
            const deviceBlock = $('banned-device');
            if (deviceBlock) deviceBlock.hidden = false;
        }

        if (note) note.hidden = false;
    }

        /*
     * This page is a decision, not a destination.
     *
     * It used to stay open for an active account and explain that no ban existed, which
     * meant anyone could type /banned and read an "account decision" page -- and a banned
     * player's decision was only one hand-typed URL away. An account that is not closed has
     * nothing to read here, so it is sent back into the product.
     */
    function leaveDecisionPage() {
        window.location.replace('/');
    }

    function paintError(message) {
        const title = $('banned-reason-title');
        const reason = $('banned-reason');
        if (title) title.textContent = 'We could not load the decision';
        if (reason) reason.textContent = message || 'Check your connection, then refresh this page.';
        const pill = $('banned-status-pill');
        if (pill) pill.textContent = 'Unavailable';
    }

    async function load() {
        const bearer = token();
        if (!bearer) {
            // No session, no decision to show. The sign-in page is the only place that can
            // establish whether this visitor is actually the closed account.
            window.location.replace('/identity/u/login');
            return;
        }
        try {
            const response = await fetch('/api/auth/ban-status', {
                headers: { Authorization: `Bearer ${bearer}`, Accept: 'application/json' },
                credentials: 'same-origin',
                cache: 'no-store'
            });
            if (response.status === 401) {
                for (const key of TOKEN_KEYS) {
                    try { sessionStorage.removeItem(key); } catch { /* ignore */ }
                    try { localStorage.removeItem(key); } catch { /* ignore */ }
                }
                window.location.replace('/identity/u/login');
                return;
            }
            const payload = await response.json().catch(() => ({}));
            if (!response.ok) throw new Error(payload.error || `Request failed (${response.status})`);
            if (!payload.banned) {
                leaveDecisionPage();
                return;
            }

            const title = $('banned-reason-title');
            const reason = $('banned-reason');
            const lead = $('banned-lead');
            if (title) title.textContent = payload.details?.title || 'Account closed';
            if (reason) reason.textContent = payload.reason || payload.details?.message || 'This account can no longer access Hoodbits.';
            if (lead) {
                lead.textContent = payload.details?.code === 'UNDERAGE'
                    ? 'We cannot accept players under 18. This account has been closed and cannot be reopened.'
                    : 'This account is closed and can no longer deposit, withdraw or play.';
            }
            const pill = $('banned-status-pill');
            if (pill) pill.textContent = payload.details?.code === 'UNDERAGE' ? 'Under 18' : 'Closed';
            paintDetails(payload);
            document.title = 'Account closed | Hoodbits';
        } catch (error) {
            paintError(error.message || 'The decision could not be loaded.');
        }
    }

    function signOut() {
        for (const key of TOKEN_KEYS) {
            try { sessionStorage.removeItem(key); } catch { /* ignore */ }
            try { localStorage.removeItem(key); } catch { /* ignore */ }
        }
        window.location.replace('/identity/u/login');
    }

    function init() {
        const signout = $('banned-signout');
        if (signout) signout.addEventListener('click', signOut);
        load();
        // The support trigger is handled by helpdesk.js; if it did not load there is still a
        // mail-free route through the footer links.
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init, { once: true });
    } else {
        init();
    }
})();
