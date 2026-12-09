/* Verification prompt and header banner.
 *
 * The server is the gate: every money-moving route answers 403 with
 * `code: "KYC_REQUIRED"` until the account is verified. This file makes that
 * refusal visible and useful rather than a generic error.
 *
 * It does two things:
 *   1. Reads the account's verification state once per page and shows a slim
 *      banner while it is not verified.
 *   2. Wraps `fetch` to notice that one code and open the prompt. Wrapping the
 *      single entry point covers the cashier, every game and the bonus hub
 *      without editing any of them -- the alternative was a check in each caller,
 *      and the one that gets forgotten is the one that deposits money.
 *
 * Nothing here is a security boundary. A player who ignores the prompt still
 * cannot move money: the route refuses it.
 */
(function () {
    'use strict';

    const TOKEN_KEY = 'hoodbitsCasinoSession';
    const DISMISS_KEY = 'hoodbitsKycBannerDismissed';

    if (/^\/verify\/?$/.test(window.location.pathname || '')) return;

    function token() {
        try {
            const value = sessionStorage.getItem(TOKEN_KEY);
            return typeof value === 'string' && value.split('.').length === 3 ? value : null;
        } catch {
            return null;
        }
    }

    if (!token()) return;

    const COPY = {
        unverified: {
            label: 'Verification required',
            banner: 'Verify your identity to deposit, withdraw and play.',
            prompt: 'Your account needs a quick identity check before you can move money or place a bet. It takes about two minutes and most players are approved instantly.'
        },
        pending: {
            label: 'Verification in review',
            banner: 'Your identity check is in review. Cashier actions and betting are paused until it completes.',
            prompt: 'Your verification is with our review team. You can keep browsing, but deposits, withdrawals and bets stay paused until the check is complete.'
        },
        rejected: {
            label: 'Verification needs attention',
            banner: 'Your identity check was not approved. Update your details to continue.',
            prompt: 'The last identity check could not be approved. Update your details and submit again, or contact support if nothing has changed.'
        }
    };

    let status = null;
    let banner = null;
    let prompt = null;
    let promptOpen = false;

    function copyFor(value) {
        return COPY[value] || COPY.unverified;
    }

    function dismissed() {
        try {
            return sessionStorage.getItem(DISMISS_KEY) === '1';
        } catch {
            return false;
        }
    }

    function dismissBanner() {
        if (banner) banner.hidden = true;
        try {
            sessionStorage.setItem(DISMISS_KEY, '1');
        } catch { /* storage disabled: the banner returns on the next page. */ }
    }

    function buildBanner() {
        const element = document.createElement('div');
        element.className = 'kyc-banner';
        element.setAttribute('role', 'status');
        element.innerHTML = `
            <div class="kyc-banner-inner">
                <span class="kyc-banner-icon" aria-hidden="true">
                    <svg viewBox="0 0 24 24"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z"/><path d="m9 12 2 2 4-4"/></svg>
                </span>
                <span class="kyc-banner-copy">
                    <strong class="kyc-banner-strong">${copyFor(status).label}</strong>
                    <span class="kyc-banner-text">${copyFor(status).banner}</span>
                </span>
                <span class="kyc-banner-actions">
                    <a class="kyc-banner-cta" href="/verify">Verify now</a>
                    <button class="kyc-banner-dismiss" type="button" aria-label="Dismiss verification reminder">Not now</button>
                </span>
            </div>
        `;
        element.querySelector('.kyc-banner-dismiss').addEventListener('click', dismissBanner);
        return element;
    }

    function mountBanner() {
        if (banner || dismissed()) return;
        banner = buildBanner();
        const topbar = document.querySelector('.topbar');
        if (topbar && topbar.parentNode) {
            topbar.insertAdjacentElement('afterend', banner);
        } else {
            document.body.prepend(banner);
        }
    }

    function unmountBanner() {
        if (banner) {
            banner.remove();
            banner = null;
        }
    }

    function buildPrompt() {
        const dialog = document.createElement('dialog');
        dialog.className = 'kyc-prompt';
        dialog.id = 'kyc-prompt';
        dialog.setAttribute('aria-labelledby', 'kyc-prompt-title');
        dialog.innerHTML = `
            <div class="kyc-prompt-panel">
                <button class="kyc-prompt-close" type="button" aria-label="Close verification prompt">
                    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m18 6-12 12M6 6l12 12"/></svg>
                </button>
                <span class="kyc-prompt-badge" aria-hidden="true">
                    <svg viewBox="0 0 24 24"><rect x="4" y="10" width="16" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/></svg>
                </span>
                <p class="kyc-prompt-eyebrow">Identity verification</p>
                <h2 class="kyc-prompt-title" id="kyc-prompt-title">Verify to continue</h2>
                <p class="kyc-prompt-copy"></p>
                <div class="kyc-prompt-actions">
                    <a class="kyc-prompt-link" href="/verify">Verify my identity</a>
                    <button class="kyc-prompt-dismiss" type="button">Not now</button>
                </div>
                <p class="kyc-prompt-note">Your document number is never stored in full. Verification is free.</p>
            </div>
        `;
        dialog.querySelector('.kyc-prompt-close').addEventListener('click', closePrompt);
        dialog.querySelector('.kyc-prompt-dismiss').addEventListener('click', closePrompt);
        dialog.addEventListener('click', (event) => {
            if (event.target === dialog) closePrompt();
        });
        dialog.addEventListener('close', () => { promptOpen = false; });
        return dialog;
    }

    function openPrompt(value) {
        status = value || status || 'unverified';
        if (!prompt) {
            prompt = buildPrompt();
            document.body.append(prompt);
        }
        const copy = copyFor(status);
        const copyNode = prompt.querySelector('.kyc-prompt-copy');
        if (copyNode) copyNode.textContent = copy.prompt;
        if (!prompt.open) {
            try {
                prompt.showModal();
                promptOpen = true;
            } catch {
                promptOpen = false;
            }
        }
    }

    function closePrompt() {
        if (prompt && prompt.open) prompt.close();
        promptOpen = false;
    }

    async function loadStatus() {
        const session = token();
        if (!session) return null;
        try {
            const response = await fetch('/api/user/kyc', {
                headers: { Authorization: `Bearer ${session}`, Accept: 'application/json' },
                credentials: 'same-origin'
            });
            if (!response.ok) return null;
            const data = await response.json();
            status = data.status || 'unverified';
            if (status === 'verified') {
                unmountBanner();
                document.dispatchEvent(new CustomEvent('hoodbits:kyc-verified'));
            } else {
                mountBanner();
            }
            return status;
        } catch {
            return null;
        }
    }

    // One wrapper around fetch. It only clones a 403 to read the code, and never
    // consumes the body the real caller is about to read.
    const nativeFetch = window.fetch ? window.fetch.bind(window) : null;
    if (nativeFetch) {
        window.fetch = function hoodbitsFetch(...args) {
            return nativeFetch(...args).then((response) => {
                if (response && response.status === 403) {
                    response.clone().json().then((data) => {
                        if (data && data.code === 'account_disabled') {
                            // The decision page has the provider reference and device evidence;
                            // a verification prompt would be the wrong explanation entirely.
                            if (window.location.pathname !== '/banned') window.location.replace('/banned');
                            return;
                        }
                        if (data && data.code === 'KYC_REQUIRED') {
                            status = data.kycStatus || status || 'unverified';
                            openPrompt(status);
                        }
                    }).catch(() => {});
                }
                return response;
            });
        };
    }

    function start() {
        if (dismissed()) {
            // Still resolve the status so the prompt knows which message to show.
            loadStatus().then(() => { if (banner) banner.hidden = true; });
            return;
        }
        loadStatus();
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', start, { once: true });
    } else {
        start();
    }

    window.HoodbitsKyc = {
        refresh: loadStatus,
        prompt: () => openPrompt(status),
        close: closePrompt,
        getStatus: () => status,
        isPromptOpen: () => promptOpen
    };
})();
