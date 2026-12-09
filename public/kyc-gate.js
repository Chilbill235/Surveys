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
    const PROMPT_NEXT_KEY = 'hoodbitsKycPromptNextAt';
    const PROMPT_INTERVAL_MS = 10 * 60 * 1000;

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
            title: 'Verify your identity',
            banner: 'Verify your identity to deposit, withdraw and play.',
            prompt: 'Your account needs a quick identity check before you can deposit, withdraw or place a bet. The free review form takes about two minutes, and you can only use wallet settings until it is complete.'
        },
        pending: {
            label: 'Verification in review',
            title: 'Your check is being reviewed',
            banner: 'Your identity check is in review. Cashier actions and betting are paused until it completes.',
            prompt: 'Your verification is with our review team. You can change wallet settings while you wait, but deposits, withdrawals and betting stay locked until the check is approved.'
        },
        rejected: {
            label: 'Verification needs attention',
            title: 'Update your verification',
            banner: 'Your identity check was not approved. Update your details to continue.',
            prompt: 'The last identity check could not be approved. Submit new details or contact support. Deposits, withdrawals and betting are still locked.'
        }
    };

    let status = null;
    let banner = null;
    let prompt = null;
    let promptOpen = false;
    let promptTimer = null;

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
                    <a class="kyc-banner-cta" href="/verify">${status === 'pending' ? 'View status' : 'Verify now'}</a>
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
        dialog.setAttribute('aria-describedby', 'kyc-prompt-copy');
        dialog.innerHTML = `
            <div class="kyc-prompt-panel">
                <div class="kyc-prompt-visual" aria-hidden="true">
                    <span class="kyc-prompt-orbit kyc-prompt-orbit-a"></span>
                    <span class="kyc-prompt-orbit kyc-prompt-orbit-b"></span>
                    <span class="kyc-prompt-badge">
                        <svg viewBox="0 0 24 24"><rect x="4" y="10" width="16" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/></svg>
                    </span>
                    <p class="kyc-prompt-visual-caption"><strong>One check.</strong><span>Every game, deposit and withdrawal unlocked.</span></p>
                </div>
                <div class="kyc-prompt-content">
                    <p class="kyc-prompt-eyebrow">Identity verification</p>
                    <h2 class="kyc-prompt-title" id="kyc-prompt-title">Verify your identity</h2>
                    <p class="kyc-prompt-copy" id="kyc-prompt-copy"></p>
                    <ul class="kyc-prompt-locks">
                        <li>Deposits are locked</li>
                        <li>Withdrawals are locked</li>
                        <li>Games and betting are locked</li>
                    </ul>
                    <p class="kyc-prompt-wallet-note">You can still change wallet settings while you are unverified.</p>
                    <div class="kyc-prompt-actions">
                        <a class="kyc-prompt-link" href="/verify">Verify now</a>
                        <button class="kyc-prompt-dismiss" type="button">Not now</button>
                    </div>
                    <p class="kyc-prompt-note">Verification is free. Your document number is never stored in full. This reminder returns in 10 minutes until you are verified.</p>
                </div>
            </div>
        `;
        dialog.querySelector('.kyc-prompt-dismiss').addEventListener('click', dismissPrompt);
        // Escape and backdrop clicks do not close the prompt. "Not now" is the only exit,
        // and it schedules the next reminder rather than turning the gate off.
        dialog.addEventListener('cancel', (event) => event.preventDefault());
        dialog.addEventListener('close', () => { promptOpen = false; });
        return dialog;
    }

    function nextPromptAt() {
        try {
            const value = Number(sessionStorage.getItem(PROMPT_NEXT_KEY) || 0);
            return Number.isFinite(value) ? value : 0;
        } catch {
            return 0;
        }
    }

    function schedulePrompt(delay = PROMPT_INTERVAL_MS) {
        if (promptTimer) clearTimeout(promptTimer);
        // A check already with the review team is not an action item. Repeating a modal while
        // somebody waits for approval reads as a failure and hides the page they are using.
        if (status === 'pending') return;
        promptTimer = setTimeout(() => {
            if (status && status !== 'verified' && status !== 'pending') openPrompt(status);
        }, Math.max(1000, delay));
    }

    function dismissPrompt() {
        const next = Date.now() + PROMPT_INTERVAL_MS;
        try { sessionStorage.setItem(PROMPT_NEXT_KEY, String(next)); } catch { /* storage disabled */ }
        closePrompt();
        schedulePrompt(PROMPT_INTERVAL_MS);
    }

    function openPrompt(value) {
        status = value || status || 'unverified';
        if (status === 'verified' || status === 'pending') return;
        if (!prompt) {
            prompt = buildPrompt();
            document.body.append(prompt);
        }
        const copy = copyFor(status);
        const copyNode = prompt.querySelector('.kyc-prompt-copy');
        if (copyNode) copyNode.textContent = copy.prompt;
        const titleNode = prompt.querySelector('.kyc-prompt-title');
        if (titleNode) titleNode.textContent = copy.title;
        const eyebrow = prompt.querySelector('.kyc-prompt-eyebrow');
        if (eyebrow) eyebrow.textContent = copy.label;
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
            status = data.ownerExempt ? 'verified' : (data.status || 'unverified');
            if (status === 'verified') {
                unmountBanner();
                closePrompt();
                if (promptTimer) clearTimeout(promptTimer);
                document.dispatchEvent(new CustomEvent('hoodbits:kyc-verified'));
                return status;
            }
            mountBanner();
            if (status === 'pending') {
                // Waiting for staff is not the same as needing to submit anything. Keep the
                // status banner, but stop the recurring full-screen reminder.
                closePrompt();
                if (promptTimer) clearTimeout(promptTimer);
                return status;
            }
            if (!promptOpen && Date.now() >= nextPromptAt()) openPrompt(status);
            else schedulePrompt(Math.max(1000, nextPromptAt() - Date.now()));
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
        // The status decides whether the prompt appears, so it is always read. A dismissed
        // banner only hides the banner; the full-screen reminder still runs on its schedule.
        loadStatus().then(() => {
            if (banner && dismissed()) banner.hidden = true;
        });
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
