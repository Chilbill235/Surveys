/* Identity verification page.
 *
 * The page has one primary path: a hosted provider session that scans a government ID,
 * checks liveness and compares the selfie to the document. The browser never collects an
 * ID number on that path. A free manual-review form is always the fallback when the
 * provider has no credentials or no credits, and it can only create a pending case -- it
 * can never auto-verify.
 *
 * The page also polls while a decision is pending, because the callback can arrive before
 * the provider has finished. The poll re-fetches the provider decision server-side; it does
 * not trust the query string that sent the browser back.
 */
(function () {
    'use strict';

    const TOKEN_KEY = 'hoodbitsCasinoSession';
    const SESSION_KEY = 'hoodbitsKycSession';
    const DEVICE_KEY = 'hoodbitsDeviceId';
    const POLL_MS = 7000;
    const POLL_LIMIT_MS = 15 * 60 * 1000;

    const ISO_COUNTRIES = ('AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ '
        + 'CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR '
        + 'GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP '
        + 'KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT '
        + 'MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW '
        + 'SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG '
        + 'UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW').split(' ');

    const PILL_CLASS = {
        unverified: 'is-unverified',
        pending: 'is-pending',
        verified: 'is-verified',
        rejected: 'is-rejected'
    };

    const STATE_COPY = {
        unverified: {
            title: 'Verify your ID to unlock the casino',
            copy: 'Start a secure check. You will scan a government ID and take a short live selfie.'
        },
        rejected: {
            title: 'That check was not approved',
            copy: 'You can try again with a valid, legible document that belongs to you.'
        },
        pending: {
            title: 'Your check is being reviewed',
            copy: 'Our review team has your details. This page updates automatically when a decision is made.'
        },
        verified: {
            title: 'Your identity is verified',
            copy: 'Every part of the casino is available to you.'
        }
    };

    function $(id) {
        return document.getElementById(id);
    }

    function sessionToken() {
        try {
            const token = sessionStorage.getItem(TOKEN_KEY);
            return typeof token === 'string' && token.split('.').length === 3 ? token : null;
        } catch {
            return null;
        }
    }

    function redirectToLogin() {
        const returnUrl = encodeURIComponent('/verify');
        window.location.replace(`/identity/u/login?ReturnUrl=${returnUrl}`);
    }

    function deviceId() {
        try {
            const existing = localStorage.getItem(DEVICE_KEY);
            if (existing && existing.length >= 8) return existing;
            const created = (window.crypto && typeof window.crypto.randomUUID === 'function')
                ? window.crypto.randomUUID()
                : `dev-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
            localStorage.setItem(DEVICE_KEY, created);
            return created;
        } catch {
            return '';
        }
    }

    function storedSession() {
        try {
            const value = sessionStorage.getItem(SESSION_KEY);
            return value && value.length >= 20 ? value : null;
        } catch {
            return null;
        }
    }

    function storeSession(value) {
        try {
            if (value) sessionStorage.setItem(SESSION_KEY, value);
            else sessionStorage.removeItem(SESSION_KEY);
        } catch {
            // Storage is an optimisation here; the URL still carries the callback id.
        }
    }

    const els = {
        pill: $('kyc-status-pill'),
        title: $('kyc-status-title'),
        copy: $('kyc-status-copy'),
        actions: $('kyc-actions'),
        start: $('kyc-start'),
        startLabel: $('kyc-start-label'),
        providerNote: $('kyc-provider-note'),
        providerLabel: $('kyc-provider-label'),
        stepsTitle: $('kyc-steps-title'),
        steps: $('kyc-steps'),
        manual: $('kyc-manual'),
        form: $('kyc-form'),
        name: $('kyc-name'),
        dob: $('kyc-dob'),
        country: $('kyc-country'),
        docType: $('kyc-doc-type'),
        docNumber: $('kyc-doc-number'),
        confirm: $('kyc-confirm'),
        submit: $('kyc-submit'),
        message: $('kyc-form-message'),
        success: $('kyc-success'),
        pending: $('kyc-pending'),
        pendingCopy: $('kyc-pending-copy'),
        checkStatus: $('kyc-check-status'),
        rejected: $('kyc-rejected'),
        rejectedReason: $('kyc-rejected-reason'),
        summaryName: $('kyc-summary-name'),
        summaryCountry: $('kyc-summary-country'),
        summaryDoc: $('kyc-summary-doc'),
        summaryDate: $('kyc-summary-date')
    };

    let currentStatus = 'unverified';
    let providerConfigured = false;
    let providerFallback = false;
    let activeSessionId = null;
    let pendingTimer = null;
    let pendingStartedAt = 0;
    let busy = false;

    function show(element, visible) {
        if (element) element.hidden = !visible;
    }

    function countryName(code) {
        const value = String(code || '').toUpperCase();
        if (!value) return '—';
        if (value.length === 3) return value;
        try {
            return new Intl.DisplayNames(['en'], { type: 'region' }).of(value) || value;
        } catch {
            return value;
        }
    }

    function formatDate(value) {
        if (!value) return '—';
        const date = new Date(value);
        if (Number.isNaN(date.getTime())) return '—';
        return date.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
    }

    function setMessage(text, tone) {
        if (!els.message) return;
        els.message.textContent = text || '';
        els.message.dataset.tone = tone || '';
    }

    function setStartBusy(value, label) {
        busy = value;
        if (els.start) els.start.disabled = value;
        if (els.startLabel) {
            els.startLabel.textContent = value
                ? (label || 'Opening secure check…')
                : (currentStatus === 'rejected' ? 'Try the secure check again' : 'Start secure ID check');
        }
    }

    function stopPolling() {
        if (pendingTimer) {
            clearInterval(pendingTimer);
            pendingTimer = null;
        }
    }

    function startPolling(sessionId) {
        // `render('pending')` runs on every poll response. Clearing and restarting here
        // would reset the 15-minute limit forever, so an existing poll for the same session
        // is left alone.
        if (pendingTimer && activeSessionId === sessionId) return;
        stopPolling();
        if (!sessionId) return;
        activeSessionId = sessionId;
        pendingStartedAt = Date.now();
        pendingTimer = setInterval(async () => {
            if (Date.now() - pendingStartedAt > POLL_LIMIT_MS) {
                stopPolling();
                if (els.pendingCopy) {
                    els.pendingCopy.textContent = 'This is taking longer than usual. Check again in a few minutes or contact support.';
                }
                return;
            }
            await refreshSession(sessionId, { quiet: true });
        }, POLL_MS);
    }

    function render(status, data = {}) {
        currentStatus = status || 'unverified';
        providerConfigured = data.providerConfigured === true || data.provider?.configured === true;
        if (data.ownerExempt) {
            document.body.classList.add('kyc-owner');
            if (els.pill) {
                els.pill.className = 'kyc-pill is-verified';
                els.pill.textContent = 'Owner access';
            }
            if (els.title) els.title.textContent = 'No identity check needed';
            if (els.copy) els.copy.textContent = 'This is the platform owner account. Player verification gates do not apply to it.';
            show(els.success, true);
            show(els.pending, false);
            show(els.rejected, false);
            show(els.actions, false);
            show(els.stepsTitle, false);
            show(els.steps, false);
            show(els.form, false);
            if (els.manual) els.manual.hidden = true;
            if (els.providerLabel) els.providerLabel.textContent = 'Owner exemption';
            const successTitle = els.success?.querySelector('.kyc-result-title');
            const successCopy = els.success?.querySelector('.kyc-result-copy');
            if (successTitle) successTitle.textContent = 'Owner account';
            if (successCopy) successCopy.textContent = 'You can deposit, withdraw, play and manage the site without a player identity check.';
            const summary = els.success?.querySelector('.kyc-summary');
            if (summary) summary.hidden = true;
                        stopPolling();
            return;
        }
        document.body.classList.remove('kyc-owner');

        const copy = STATE_COPY[currentStatus] || STATE_COPY.unverified;
        const providerStatus = data.providerStatus || data.provider?.status || '';

        if (els.pill) {
            els.pill.className = `kyc-pill ${PILL_CLASS[currentStatus] || PILL_CLASS.unverified}`;
            els.pill.textContent = {
                unverified: 'Not verified',
                pending: 'In progress',
                verified: 'Verified',
                rejected: 'Not approved'
            }[currentStatus] || 'Not verified';
        }
        if (els.title) els.title.textContent = copy.title;
        if (els.copy) {
            els.copy.textContent = currentStatus === 'pending' && providerStatus
                ? `Provider status: ${providerStatus}. This page updates automatically.`
                : copy.copy;
        }

        const verified = currentStatus === 'verified';
        const pending = currentStatus === 'pending';
        const rejected = currentStatus === 'rejected';
        // Once there is a decision the page is a result, not a form: the shell drops the
        // intro column and centres the panel, so the outcome is the whole page.
        const shell = document.querySelector('.kyc-v2-shell');
        if (shell) shell.classList.toggle('is-result', verified || pending || rejected);
        const canStart = providerConfigured && !providerFallback && !verified && !pending;
        const manualAvailable = !verified && !pending && (!providerConfigured || providerFallback);

        if (manualAvailable && els.title) els.title.textContent = 'Verify with the free review form';
        if (manualAvailable && els.copy) els.copy.textContent = 'The instant check is unavailable right now. Enter your details once and our team will review them manually — no payment and no provider needed.';

        show(els.success, verified);
        show(els.pending, pending);
        show(els.rejected, rejected);
        show(els.actions, canStart);
        show(els.stepsTitle, !verified && !pending && canStart);
        show(els.steps, !verified && !pending && canStart);
        show(els.form, manualAvailable);

        if (els.manual) {
            els.manual.hidden = !manualAvailable;
            if (manualAvailable && !els.manual.open) els.manual.open = true;
        }
        if (els.providerNote) {
            els.providerNote.textContent = canStart
                ? 'You will be redirected to our secure verification partner. Your ID and selfie are processed there, not on Hoodbits.'
                : 'The instant check is unavailable right now. Use the free review form below — our team verifies it manually.';
        }
        if (els.providerLabel) {
            els.providerLabel.textContent = canStart ? 'Secure hosted check' : 'Free manual review';
        }

        if (rejected) {
            const reason = data.rejectionReason || data.providerStatus
                ? (data.rejectionReason || `Provider status: ${data.providerStatus || 'Declined'}.`)
                : 'The identity check was not approved.';
            if (els.rejectedReason) els.rejectedReason.textContent = reason;
        }

        if (verified && data) {
            if (els.summaryName) els.summaryName.textContent = data.legalName || '—';
            if (els.summaryCountry) {
                els.summaryCountry.textContent = data.countryName || countryName(data.country);
            }
            if (els.summaryDoc) {
                els.summaryDoc.textContent = data.documentLast4
                    ? `${data.documentLabel || 'Document'} ···· ${data.documentLast4}`
                    : (data.selfieChecked ? 'ID document + selfie' : '—');
            }
            if (els.summaryDate) els.summaryDate.textContent = formatDate(data.verifiedAt);
        }

        if (!verified && !pending && els.name && !els.name.value && data.legalName) {
            els.name.value = data.legalName;
        }
        if (!verified && !pending && els.country && !els.country.value && data.country) {
            els.country.value = data.country;
        }
        if (!verified && !pending && els.docType && !els.docType.value && data.documentType) {
            els.docType.value = data.documentType;
        }

        if (pending) {
            const session = data.provider?.sessionId || activeSessionId || storedSession();
            if (session) startPolling(session);
            if (els.pendingCopy) {
                // Say which queue is actually holding the check. "In progress" was shown for
                // both a Didit session and a typed manual submission, so an unconfigured
                // deployment looked as if it had silently stopped using the provider.
                const provider = String(data.provider?.name || '').toLowerCase();
                const reviewCopy = provider === 'didit' || providerConfigured
                    ? 'Our verification partner is reviewing your ID and selfie.'
                    : 'Our team is reviewing your details.';
                els.pendingCopy.textContent = data.submittedAt
                    ? `${reviewCopy} Started ${formatDate(data.submittedAt)}. This page checks again automatically.`
                    : `${reviewCopy} This page checks again automatically. You can leave it open or come back later.`;
            }
        } else {
            stopPolling();
        }

        if (els.startLabel && !busy) {
            els.startLabel.textContent = rejected ? 'Try the secure check again' : 'Start secure ID check';
        }
    }

    async function api(path, options = {}) {
        const token = sessionToken();
        if (!token) {
            redirectToLogin();
            return { response: null, data: null };
        }
        const response = await fetch(path, {
            ...options,
            headers: {
                Authorization: `Bearer ${token}`,
                Accept: 'application/json',
                'x-device-id': deviceId(),
                ...(options.body ? { 'Content-Type': 'application/json' } : {}),
                ...(options.headers || {})
            },
            credentials: 'same-origin',
            cache: 'no-store'
        });
        const data = await response.json().catch(() => ({}));
        return { response, data };
    }

    async function loadStatus({ quiet = false } = {}) {
        if (!sessionToken()) {
            redirectToLogin();
            return null;
        }
        try {
            const { response, data } = await api('/api/user/kyc');
            if (!response) return null;
            if (response.status === 401) {
                redirectToLogin();
                return null;
            }
            if (response.status === 403 && data.code === 'account_disabled') {
                window.location.replace('/banned');
                return null;
            }
            if (!response.ok) throw new Error(data.error || `Status request failed (${response.status}).`);
            render(data.status, data);
            return data;
        } catch (error) {
            if (quiet) return null;
            if (els.title) els.title.textContent = 'We could not load your verification';
            if (els.copy) els.copy.textContent = 'Check your connection and refresh the page.';
            if (els.actions) els.actions.hidden = false;
            return null;
        }
    }

    async function refreshSession(sessionId, { quiet = false } = {}) {
        if (!sessionId) return null;
        activeSessionId = sessionId;
        try {
            const { response, data } = await api('/api/user/kyc/didit/refresh', {
                method: 'POST',
                body: JSON.stringify({ sessionId, visitorId: deviceId() })
            });
            if (!response) return null;
            if (response.status === 401) {
                redirectToLogin();
                return null;
            }
            if (data.redirect === '/banned' || data.status === 'banned' || data.banned === true) {
                stopPolling();
                window.location.replace('/banned');
                return null;
            }
            if (response.status === 403 && data.code === 'account_disabled') {
                window.location.replace('/banned');
                return null;
            }
            if (!response.ok) {
                if (data.code === 'KYC_SESSION_NOT_FOUND') storeSession(null);
                if (!quiet) setMessage(data.error || 'Could not check the provider decision.', 'error');
                return null;
            }
            if (data.status === 'verified' || data.status === 'rejected' || data.status === 'unverified') {
                storeSession(null);
                stopPolling();
                const fresh = await loadStatus({ quiet: true });
                if (!fresh) render(data.status, data);
                if (data.status === 'verified') {
                    setMessage('Your identity is verified.', 'success');
                }
                return fresh || data;
            }
            if (data.status === 'pending') {
                storeSession(sessionId);
                render('pending', { ...data, providerConfigured, provider: { status: data.providerStatus } });
            }
            return data;
        } catch (error) {
            if (!quiet) setMessage('Network error while checking the decision. Try again.', 'error');
            return null;
        }
    }

    async function startCheck() {
        if (busy) return;
        setStartBusy(true);
        setMessage('', '');
        try {
            const { response, data } = await api('/api/user/kyc/didit/start', {
                method: 'POST',
                body: JSON.stringify({ visitorId: deviceId() })
            });
            if (!response) return;
            if (response.status === 401) {
                redirectToLogin();
                return;
            }
            if (data.status === 'banned' || data.redirect === '/banned') {
                window.location.replace('/banned');
                return;
            }
            if (!response.ok) {
                const manualFallback = data.fallback === 'manual'
                    || data.code === 'KYC_MANUAL_REQUIRED'
                    || data.code === 'KYC_PROVIDER_ERROR';
                if (manualFallback) {
                    providerFallback = true;
                    setMessage('The instant check is unavailable. Use the free review form below — it works without a provider.', 'warning');
                    render(currentStatus === 'verified' ? 'unverified' : currentStatus, { providerConfigured: false });
                } else {
                    setMessage(data.error || 'Could not start the secure check.', 'error');
                }
                return;
            }
            if (data.alreadyVerified) {
                await loadStatus();
                return;
            }
            if (data.url && /^https:\/\//i.test(data.url)) {
                if (data.sessionId) storeSession(data.sessionId);
                window.location.assign(data.url);
                return;
            }
            setMessage('The provider did not return a secure session. Try again.', 'error');
        } catch (error) {
            setMessage('Network error. Check your connection and try again.', 'error');
        } finally {
            setStartBusy(false);
        }
    }

    function fillCountries() {
        if (!els.country) return;
        let displayNames = null;
        try {
            displayNames = new Intl.DisplayNames(['en'], { type: 'region' });
        } catch {
            displayNames = null;
        }
        const entries = ISO_COUNTRIES.map((code) => {
            let name = code;
            try {
                name = displayNames ? displayNames.of(code) : code;
            } catch {
                name = code;
            }
            return { code, name };
        }).sort((a, b) => a.name.localeCompare(b.name));

        /* A 250-entry flat list is a scroll, not a choice. The countries most
         * applicants come from are grouped at the top, then everything else in one
         * alphabetical list; values are the same ISO codes either way, so a saved
         * selection still resolves after this runs. */
        const common = ['US', 'GB', 'CA', 'AU', 'DE', 'FR', 'NL', 'IE', 'NZ', 'ES', 'IT', 'PT', 'SE', 'NO', 'DK', 'FI', 'PL', 'CH', 'AT', 'BE', 'BR', 'MX', 'AR', 'IN', 'NG', 'ZA', 'KE', 'PH', 'ID', 'MY', 'SG', 'TH', 'VN', 'JP', 'KR', 'AE', 'SA', 'TR', 'PK', 'BD'];
        const commonSet = new Set(common);
        const popular = common
            .map((code) => entries.find((entry) => entry.code === code))
            .filter(Boolean);
        const rest = entries.filter((entry) => !commonSet.has(entry.code));

        const fragment = document.createDocumentFragment();
        const addGroup = (label, list) => {
            const group = document.createElement('optgroup');
            group.label = label;
            for (const entry of list) {
                const option = document.createElement('option');
                option.value = entry.code;
                option.textContent = entry.name;
                group.append(option);
            }
            fragment.append(group);
        };
        addGroup('Common countries', popular);
        addGroup('All countries', rest);
        els.country.append(fragment);
    }

    function validate() {
        const name = String(els.name?.value || '').trim();
        if (name.length < 2) return 'Enter your full legal name.';
        if (!els.dob?.value) return 'Enter your date of birth.';
        const dob = new Date(`${els.dob.value}T00:00:00`);
        if (Number.isNaN(dob.getTime())) return 'Enter a valid date of birth.';
        const now = new Date();
        let age = now.getFullYear() - dob.getFullYear();
        const month = now.getMonth() - dob.getMonth();
        if (month < 0 || (month === 0 && now.getDate() < dob.getDate())) age -= 1;
        if (age < 18) return 'You must be at least 18 to use Hoodbits.';
        if (age > 120) return 'Enter a valid date of birth.';
        if (!els.country?.value) return 'Choose your country of residence.';
        if (!els.docType?.value) return 'Choose your document type.';
        const doc = String(els.docNumber?.value || '').replace(/[\s.]/g, '');
        if (doc.length < 4) return 'Enter your document number.';
        if (!els.confirm?.checked) return 'Confirm the declaration before submitting.';
        return null;
    }

    async function submitManual(event) {
        event.preventDefault();
        const problem = validate();
        if (problem) {
            setMessage(problem, 'error');
            return;
        }
        if (els.submit) els.submit.disabled = true;
        setMessage('', '');
        try {
            const { response, data } = await api('/api/user/kyc/submit', {
                method: 'POST',
                body: JSON.stringify({
                    legalName: els.name.value,
                    dateOfBirth: els.dob.value,
                    country: els.country.value,
                    documentType: els.docType.value,
                    documentNumber: els.docNumber.value,
                    consent: true,
                    visitorId: deviceId()
                })
            });
            if (!response) return;
            if (data.redirect === '/banned' || data.code === 'KYC_UNDERAGE_BANNED') {
                window.location.replace('/banned');
                return;
            }
            if (!response.ok) {
                setMessage(data.error || 'We could not complete the check. Try again.', 'error');
                if (data.code === 'KYC_PROVIDER_REQUIRED') {
                    providerConfigured = true;
                    render('unverified', { providerConfigured: true });
                }
                return;
            }
            providerFallback = false;
            render(data.status || 'pending', data);
            if (data.status === 'verified') setMessage('Your identity is verified.', 'success');
            else setMessage('Sent to the review queue. You will be verified as soon as staff review it.', 'success');
        } catch (error) {
            setMessage('Network error. Check your connection and try again.', 'error');
        } finally {
            if (els.submit) els.submit.disabled = false;
        }
    }

    async function bindDevice() {
        try {
            await api('/api/user/kyc/device', {
                method: 'POST',
                body: JSON.stringify({ visitorId: deviceId() })
            });
        } catch {
            // Binding is an extra signal, not a precondition.
        }
    }

    function callbackSessionId() {
        const params = new URLSearchParams(window.location.search);
        const id = params.get('verificationSessionId')
            || params.get('verification_session_id')
            || params.get('session_id');
        if (!id) return null;
        try {
            const clean = new URL(window.location.href);
            clean.searchParams.delete('verificationSessionId');
            clean.searchParams.delete('verification_session_id');
            clean.searchParams.delete('session_id');
            clean.searchParams.delete('status');
            window.history.replaceState({}, '', clean.pathname + (clean.search ? `?${clean.searchParams}` : ''));
        } catch {
            // History is cosmetic here.
        }
        return id;
    }

    async function init() {
        fillCountries();
        if (els.form) els.form.addEventListener('submit', submitManual);
        if (els.start) els.start.addEventListener('click', startCheck);
        if (els.checkStatus) {
            els.checkStatus.addEventListener('click', async () => {
                const session = activeSessionId || storedSession();
                if (!session) {
                    await loadStatus();
                    return;
                }
                els.checkStatus.disabled = true;
                await refreshSession(session);
                els.checkStatus.disabled = false;
            });
        }

        if (els.dob) {
            const today = new Date();
            const max = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
            els.dob.max = max;
        }

        const callback = callbackSessionId();
        if (callback) {
            storeSession(callback);
            await refreshSession(callback);
        }
        const data = await loadStatus();
        if (!callback && data && data.status === 'pending') {
            const session = data.provider?.sessionId || storedSession();
            if (session) startPolling(session);
        }
        if (data && (data.status === 'unverified' || data.status === 'rejected')) {
            bindDevice();
        }
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init, { once: true });
    } else {
        init();
    }
})();
