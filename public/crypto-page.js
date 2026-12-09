/**
 * Crypto page.
 *
 * Prices come from the same cached `/api/casino/prices` endpoint the casino uses, so one tab
 * never quotes a different number from another. The converter is arithmetic on that ticker.
 * Linked wallets are read from the account settings document -- the same one the account page
 * renders -- so a wallet added or removed there is reflected here without a second source of
 * truth.
 */
(function () {
    'use strict';

    const TOKEN_KEY = 'hoodbitsCasinoSession';
    const COINS = ['BTC', 'ETH', 'SOL', 'XRP', 'DOGE', 'LTC', 'BCH', 'BNB', 'TON', 'TRX', 'USDT', 'USDC', 'ADA', 'AVAX', 'DOT', 'MATIC'];
    const NAMES = {
        BTC: 'Bitcoin', ETH: 'Ethereum', SOL: 'Solana', XRP: 'XRP', DOGE: 'Dogecoin',
        LTC: 'Litecoin', BCH: 'Bitcoin Cash', BNB: 'BNB', TON: 'Toncoin', TRX: 'TRON',
        USDT: 'Tether', USDC: 'USD Coin', ADA: 'Cardano', AVAX: 'Avalanche',
        DOT: 'Polkadot', MATIC: 'Polygon'
    };
    const ICON_FILE = { MATIC: 'matic', POL: 'matic' };

    const state = { prices: null, fetchedAt: 0, timer: null };

    function token() {
        try { return sessionStorage.getItem(TOKEN_KEY); } catch { return null; }
    }

    function money(value) {
        const n = Number(value);
        return Number.isFinite(n)
            ? `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
            : '—';
    }

    function priceText(value) {
        const n = Number(value);
        if (!Number.isFinite(n) || n <= 0) return '—';
        const digits = n < 1 ? 6 : n < 100 ? 2 : 0;
        return `$${n.toLocaleString('en-US', { maximumFractionDigits: digits, minimumFractionDigits: Math.min(2, digits) })}`;
    }

    function escapeHtml(value) {
        return String(value == null ? '' : value)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    }

    function shortAddress(address) {
        const text = String(address || '');
        return text.length > 18 ? `${text.slice(0, 8)}…${text.slice(-6)}` : text;
    }

    function paintPrices() {
        const grid = document.getElementById('crypto-price-grid');
        const updated = document.getElementById('crypto-updated');
        if (!grid) return;
        const assets = state.prices?.assets || {};
        const rows = COINS.filter((code) => Number(assets[code]) > 0);
        grid.setAttribute('aria-busy', 'false');
        grid.innerHTML = rows.length
            ? rows.map((code) => `
                <article class="crypto-price">
                    <img class="crypto-price-icon" src="/crypto/${ICON_FILE[code] || code.toLowerCase()}.svg" alt="" width="34" height="34" loading="lazy">
                    <div class="crypto-price-copy">
                        <strong>${escapeHtml(code)}</strong>
                        <small>${escapeHtml(NAMES[code] || code)}</small>
                    </div>
                    <span class="crypto-price-value">${priceText(assets[code])}</span>
                </article>`).join('')
            : '<p class="crypto-empty">Prices are unavailable right now.</p>';
        if (updated) {
            updated.textContent = state.fetchedAt
                ? `Updated ${new Date(state.fetchedAt).toLocaleTimeString()} · refreshes automatically`
                : 'Live from the shared ticker';
        }
    }

    function paintConverterOptions() {
        const select = document.getElementById('crypto-coin');
        if (!select) return;
        const assets = state.prices?.assets || {};
        select.innerHTML = COINS.filter((code) => Number(assets[code]) > 0)
            .map((code) => `<option value="${code}">${escapeHtml(code)} — ${escapeHtml(NAMES[code] || code)}</option>`)
            .join('');
        if (!select.value) select.value = 'BTC';
    }

    function paintConversion() {
        const out = document.getElementById('crypto-convert-out');
        if (!out) return;
        const amount = Number(document.getElementById('crypto-amount')?.value);
        const coin = document.getElementById('crypto-coin')?.value || 'BTC';
        const price = Number(state.prices?.assets?.[coin]);
        if (!Number.isFinite(amount) || amount <= 0 || !Number.isFinite(price) || price <= 0) {
            out.textContent = 'Pick a coin and an amount.';
            return;
        }
        out.innerHTML = `${money(amount)} ≈ <strong>${(amount / price).toLocaleString('en-US', { maximumFractionDigits: 8 })} ${escapeHtml(coin)}</strong>`;
    }

    async function loadPrices() {
        try {
            const response = await fetch('/api/casino/prices', { cache: 'no-store' });
            if (!response.ok) throw new Error('Prices unavailable.');
            state.prices = await response.json();
            state.fetchedAt = Date.now();
            paintPrices();
            paintConverterOptions();
            paintConversion();
        } catch {
            const grid = document.getElementById('crypto-price-grid');
            if (grid) {
                grid.setAttribute('aria-busy', 'false');
                grid.innerHTML = '<p class="crypto-empty">Prices are unavailable right now.</p>';
            }
        }
    }

    function walletRow(wallet, index) {
        const chain = String(wallet.chain || 'evm').toLowerCase() === 'solana' ? 'Solana' : 'EVM';
        const address = String(wallet.label || '');
        return `
            <div class="crypto-wallet" data-wallet-index="${index}">
                <span class="crypto-wallet-chain">${chain}</span>
                <span class="crypto-wallet-address" title="${escapeHtml(address)}">${escapeHtml(shortAddress(address))}</span>
                <button type="button" class="link-button crypto-wallet-copy" data-copy="${escapeHtml(address)}">Copy</button>
            </div>`;
    }

    async function loadWallets() {
        const host = document.getElementById('crypto-wallet-list');
        if (!host) return;
        if (!token()) {
            host.innerHTML = '<p class="crypto-empty">Sign in to see the wallets linked to your account.</p><a class="button button-light" href="/identity/u/login">Sign in</a>';
            return;
        }
        try {
            const response = await fetch('/api/user/account-settings', {
                headers: { Authorization: `Bearer ${token()}` },
                cache: 'no-store'
            });
            if (!response.ok) throw new Error('Account unavailable.');
            const data = await response.json();
            const wallets = (Array.isArray(data.linkedAccounts) ? data.linkedAccounts : [])
                .filter((account) => account.provider === 'wallet');
            const rows = wallets.map(walletRow).join('');
            host.innerHTML = (rows || '<p class="crypto-empty">No wallets linked yet.</p>')
                + `<a class="crypto-wallet-add" href="/account/settings">${wallets.length ? 'Add another wallet' : 'Link a wallet'}</a>`;
        } catch {
            host.innerHTML = '<p class="crypto-empty">Your linked wallets could not be loaded right now.</p><a class="crypto-wallet-add" href="/account/settings">Open account settings</a>';
        }
    }

    function init() {
        loadPrices();
        loadWallets();

        document.getElementById('crypto-refresh')?.addEventListener('click', loadPrices);
        document.getElementById('crypto-amount')?.addEventListener('input', paintConversion);
        document.getElementById('crypto-coin')?.addEventListener('change', paintConversion);
        document.getElementById('crypto-wallet-list')?.addEventListener('click', async (event) => {
            const button = event.target.closest('[data-copy]');
            if (!button) return;
            try {
                await navigator.clipboard.writeText(button.dataset.copy || '');
                button.textContent = 'Copied';
                setTimeout(() => { button.textContent = 'Copy'; }, 1600);
            } catch {
                button.textContent = 'Copy failed';
            }
        });

        // One refresh per 90 seconds, matching the server cache. A hidden tab does nothing.
        state.timer = window.setInterval(() => {
            if (document.hidden) return;
            if (Date.now() - state.fetchedAt > 85_000) loadPrices();
        }, 90_000);
        window.addEventListener('pagehide', () => {
            if (state.timer) window.clearInterval(state.timer);
        });
    }

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
    else init();
})();
