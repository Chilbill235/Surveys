const fs = require('fs');
const puppeteer = require('puppeteer-core');

const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const BASE = 'http://localhost:3101';
const TOKEN = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl';

const coins = [
    { code: 'BTC', label: 'Bitcoin', symbol: 'BTC', amount: '0.02150000', fiatAmount: 1418.42 },
    { code: 'ETH', label: 'Ethereum', symbol: 'ETH', amount: '0.45000000', fiatAmount: 1520.13 },
    { code: 'AVAX', label: 'Avalanche', symbol: 'AVAX', amount: '0.00000000', fiatAmount: null },
    { code: 'BCH', label: 'Bitcoin Cash', symbol: 'BCH', amount: '0.00000000', fiatAmount: null },
    { code: 'LTC', label: 'Litecoin', symbol: 'LTC', amount: '0.00000000', fiatAmount: null }
];

let servedSettings = {
    showFiatValues: true,
    hideEmptyBalances: false,
    sounds: false,
    requireWithdrawalCode: true,
    defaultDepositCoin: 'BTC',
    defaultWithdrawCoin: 'ETH',
    defaultNetwork: 'bitcoin',
    autoCopyAddress: false
};
let failNextPatch = false;
const patches = [];

const depositOptions = {
    cryptoAvailable: true,
    callbacksReachable: true,
    cryptoCurrencies: ['BTC', 'ETH', 'AVAX', 'BCH', 'LTC'],
    assets: [
        { code: 'BTC', networks: [{ value: 'bitcoin', label: 'Bitcoin' }] },
        { code: 'ETH', networks: [{ value: 'ethereum', label: 'Ethereum (ERC-20)' }] },
        { code: 'AVAX', networks: [{ value: 'avalanche', label: 'Avalanche' }] },
        { code: 'BCH', networks: [{ value: 'bitcoin-cash', label: 'Bitcoin Cash' }] },
        { code: 'LTC', networks: [{ value: 'litecoin', label: 'Litecoin' }] }
    ]
};

const results = [];
function check(ok, label, extra) {
    results.push({ ok, label, extra });
    console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${ok ? '' : ' -> ' + JSON.stringify(extra)}`);
}
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

(async () => {
    const browser = await puppeteer.launch({
        executablePath: CHROME,
        headless: 'new',
        args: ['--no-sandbox', '--disable-dev-shm-usage']
    });
    const page = await browser.newPage();
    await page.setViewport({ width: 1440, height: 1000 });
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });

    await page.evaluateOnNewDocument((token) => {
        try { sessionStorage.setItem('hoodbitsCasinoSession', token); } catch { /* ignore */ }
    }, TOKEN);

    await page.setRequestInterception(true);
    page.on('request', (request) => {
        const url = request.url();
        const method = request.method();
        if (url === BASE + '/account' || url === BASE + '/fairness') {
            const file = url.endsWith('/account') ? 'public/account.html' : 'public/fairness.html';
            const html = fs.readFileSync(file, 'utf8')
                .replace(/<script src="\/session-gate\.js"[^>]*><\/script>/g, '');
            return request.respond({ status: 200, contentType: 'text/html', headers: { 'Cache-Control': 'no-store' }, body: html });
        }
        if (url.includes('/api/user/wallet-settings')) {
            if (method === 'PATCH') {
                let body = {};
                try { body = JSON.parse(request.postData() || '{}'); } catch { /* ignore */ }
                patches.push(body);
                if (failNextPatch) {
                    failNextPatch = false;
                    return request.respond({ status: 500, contentType: 'application/json', body: '{"error":"nope"}' });
                }
                servedSettings = { ...servedSettings, ...body };
                if (servedSettings.defaultDepositCoin) servedSettings.defaultDepositCoin = String(servedSettings.defaultDepositCoin).toUpperCase();
                return request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(servedSettings) });
            }
            return request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(servedSettings) });
        }
        if (url.includes('/api/user/balance')) {
            return request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ balance: '500.00', demoBalance: '0.00', coins }) });
        }
        if (url.includes('/api/user/payment-options')) {
            return request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(depositOptions) });
        }
        if (url.includes('/api/user/withdrawal-options')) {
            return request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ assets: depositOptions.assets, minimumUsd: 1, maximumUsd: 10000 }) });
        }
        if (url.includes('/api/')) {
            return request.respond({ status: 200, contentType: 'application/json', body: '{}' });
        }
        request.continue();
    });

    await page.goto(BASE + '/account', { waitUntil: 'domcontentloaded' });
    await wait(1200);

    // Force the wallet panel visible with a known list, whatever the account page's own load did.
    const wallet = await page.evaluate((sampleCoins) => {
        document.getElementById('balance-cluster').hidden = false;
        document.getElementById('balance-panel').hidden = false;
        renderCoinList(sampleCoins);
        return [...document.querySelectorAll('#coin-list .coin-list-row')].map((row) => row.dataset.coin);
    }, coins);
    check(wallet.includes('USD') && wallet.includes('LTC'), 'zero-balance coins and USD are listed in the wallet', wallet);

    // Clicking a zero-balance coin switches the header; it must not open the cashier.
    const selected = await page.evaluate(() => {
        const row = [...document.querySelectorAll('#coin-list .coin-list-row')].find((el) => el.dataset.coin === 'LTC');
        row.click();
        return new Promise((resolve) => setTimeout(() => resolve({
            cashierOpen: document.getElementById('cashier-dialog')?.open === true,
            panelHidden: document.getElementById('balance-panel').hidden,
            amount: document.getElementById('balance-trigger-amount').textContent,
            label: document.getElementById('balance-trigger').getAttribute('aria-label'),
            pressed: row.getAttribute('aria-pressed'),
            selectedClass: row.classList.contains('is-selected')
        }), 100));
    });
    check(selected.cashierOpen === false, 'clicking a coin does not throw the reader into deposit');
    check(selected.panelHidden === true && selected.amount === '$0.00' && /Litecoin/.test(selected.label || ''),
        'the selected coin becomes the header balance', selected);
    check(selected.pressed === 'true' && selected.selectedClass, 'the selected row is marked as selected');
    await page.screenshot({ path: '_shots/wallet-selected-coin.png' });

    const depositFromCoin = await page.evaluate(() => {
        document.getElementById('header-wallet-btn').click();
        return new Promise((resolve) => setTimeout(() => resolve({
            cashierOpen: document.getElementById('cashier-dialog')?.open === true,
            currency: document.getElementById('cashier-deposit-currency')?.value
        }), 900));
    });
    check(depositFromCoin.cashierOpen === true && depositFromCoin.currency === 'LTC',
        'Wallet opens the cashier on the currency selected in the menu', depositFromCoin);
    await page.evaluate(() => document.getElementById('cashier-dialog')?.close());
    await page.evaluate(() => selectWalletCoin('USD'));
    await page.evaluate(() => { document.getElementById('balance-panel').hidden = false; });

    // Open wallet settings and check geometry + full coin names.
    await page.evaluate(() => document.getElementById('wallet-settings-open').click());
    await wait(1200);
    const dialog = await page.evaluate(() => {
        const el = document.getElementById('wallet-settings-dialog');
        const rect = el.getBoundingClientRect();
        const deposit = document.getElementById('wallet-default-deposit-coin');
        return {
            open: el.open,
            centerDx: Math.round(Math.abs((rect.left + rect.width / 2) - window.innerWidth / 2)),
            centerDy: Math.round(Math.abs((rect.top + rect.height / 2) - window.innerHeight / 2)),
            width: Math.round(rect.width),
            options: deposit.options.length,
            label: deposit.shadowRoot?.querySelector('.ds-trigger-label')?.textContent || '',
            sub: deposit.shadowRoot?.querySelector('.ds-trigger-sub')?.textContent || ''
        };
    });
    check(dialog.open === true, 'the wallet settings dialog opens');
    check(dialog.centerDx <= 2, 'the settings modal is horizontally centred', dialog);
    check(dialog.centerDy <= 2, 'the settings modal is vertically centred', dialog);
    check(dialog.width >= 540, 'the dialog is wide enough for full coin names', dialog.width);
    check(dialog.options >= 5, 'every offered coin is in the settings picker', dialog.options);
    check(dialog.label === 'Bitcoin' && dialog.sub === 'BTC', 'coin triggers lead with the full name and ticker', dialog);

    // Open the actual dropdown and pick a zero-balance coin through the control, not via `.value`.
    const picked = await page.evaluate(() => {
        const host = document.getElementById('wallet-default-deposit-coin');
        host.shadowRoot.querySelector('.ds-trigger').click();
        return new Promise((resolve) => setTimeout(() => {
            const rows = [...host.shadowRoot.querySelectorAll('.ds-option')];
            const avax = rows.find((row) => row.textContent.includes('Avalanche'));
            avax?.click();
            resolve({
                options: rows.length,
                avaxFound: Boolean(avax),
                value: host.value,
                label: host.shadowRoot.querySelector('.ds-trigger-label')?.textContent || '',
                network: document.getElementById('wallet-default-network').value
            });
        }, 120));
    });
    check(picked.avaxFound && picked.options >= 5, 'a zero-balance coin is selectable in the dropdown', picked);
    check(picked.value === 'AVAX' && picked.label === 'Avalanche' && picked.network === 'avalanche',
        'picking a zero-balance coin updates the trigger and network', picked);
    await page.screenshot({ path: '_shots/wallet-settings-desktop.png' });

    // Change every control and save.
    const beforeSave = await page.evaluate(() => {
        const set = (id, value) => { const el = document.getElementById(id); if (el) el.checked = value; };
        set('wallet-show-fiat', false);
        set('wallet-hide-zero', true);
        set('wallet-sounds', true);
        set('wallet-require-withdrawal-code', false);
        document.getElementById('wallet-auto-copy').checked = true;
        const withdraw = document.getElementById('wallet-default-withdraw-coin');
        withdraw.value = 'BCH';
        withdraw.dispatchEvent(new CustomEvent('change', { detail: { value: 'BCH' } }));
        document.getElementById('wallet-settings-save').click();
        return true;
    });
    await wait(250);
    const confirmed = await page.evaluate(() => {
        const info = document.querySelector('dialog.dialog-info[open]');
        if (!info) return false;
        info.querySelector('[data-action="ok"]')?.click();
        return true;
    });
    check(beforeSave && confirmed, 'turning off the withdrawal code asks for confirmation');
    await wait(900);
    const saved = await page.evaluate(() => ({
        status: document.getElementById('wallet-settings-status').textContent,
        open: document.getElementById('wallet-settings-dialog').open,
        deposit: document.getElementById('wallet-default-deposit-coin').value,
        network: document.getElementById('wallet-default-network').value,
        hideZero: document.getElementById('wallet-hide-zero').checked,
        sounds: document.getElementById('wallet-sounds').checked,
        showFiat: document.getElementById('wallet-show-fiat').checked,
        requireCode: document.getElementById('wallet-require-withdrawal-code').checked,
        autoCopy: document.getElementById('wallet-auto-copy').checked
    }));
    check(/^Saved/.test(saved.status), 'saving reports success', saved.status);
    check(saved.open === true, 'the dialog stays open after saving');
    const patch = patches[patches.length - 1] || {};
    check(patch.showFiatValues === false && patch.hideEmptyBalances === true && patch.sounds === true && patch.requireWithdrawalCode === false,
        'every preference switch is sent to the server', patch);
    check(patch.defaultDepositCoin === 'AVAX' && patch.defaultWithdrawCoin === 'BCH' && patch.defaultNetwork === 'avalanche' && patch.autoCopyAddress === true,
        'every coin default is sent to the server', patch);
    check(saved.deposit === 'AVAX' && saved.network === 'avalanche', 'the controls keep the saved coin and network', saved);

    // A failed save must not leave the controls claiming success.
    failNextPatch = true;
    await page.evaluate(() => {
        document.getElementById('wallet-sounds').checked = false;
        document.getElementById('wallet-settings-save').click();
    });
    await wait(900);
    const failed = await page.evaluate(() => ({
        status: document.getElementById('wallet-settings-status').textContent,
        sounds: document.getElementById('wallet-sounds').checked,
        error: document.getElementById('wallet-settings-status').classList.contains('is-error'),
        open: document.getElementById('wallet-settings-dialog').open
    }));
    check(/Could not save/.test(failed.status) && failed.error, 'a failed save reports the failure', failed);
    check(failed.sounds === true, 'a failed save restores the last stored switch', failed);
    check(failed.open === true, 'a failed save keeps the dialog open for another try');

    // The fairness page had a trigger and no dialog in its markup; app.js must supply one.
    await page.setViewport({ width: 390, height: 844 });
    await page.goto(BASE + '/fairness', { waitUntil: 'domcontentloaded' });
    await wait(1000);
    const fairness = await page.evaluate(() => {
        const trigger = document.getElementById('wallet-settings-open');
        const dialog = document.getElementById('wallet-settings-dialog');
        document.getElementById('balance-cluster').hidden = false;
        trigger?.click();
        return new Promise((resolve) => setTimeout(() => resolve({
            trigger: Boolean(trigger),
            dialog: Boolean(dialog),
            open: dialog?.open === true,
            hasDefaults: Boolean(document.getElementById('wallet-default-deposit-coin')),
            rect: dialog ? (() => { const r = dialog.getBoundingClientRect(); return { left: Math.round(r.left), right: Math.round(r.right), width: Math.round(r.width) }; })() : null,
            columns: dialog ? getComputedStyle(dialog.querySelector('.wallet-settings-grid')).gridTemplateColumns.split(' ').length : 0
        }), 800));
    });
    check(fairness.trigger && fairness.dialog && fairness.open, 'the fairness page gets a working wallet settings dialog', fairness);
    check(fairness.hasDefaults, 'the fairness dialog includes the coin defaults');
    check(fairness.rect && fairness.rect.left >= 0 && fairness.rect.right <= 390, 'the mobile dialog stays inside the viewport', fairness.rect);
    check(fairness.columns === 1, 'the coin defaults stack in one column on a phone', fairness.columns);
    await page.screenshot({ path: '_shots/wallet-settings-mobile.png' });

    // The home header has no balance panel; its entry is in the account menu and must reach the
    // same dialog rather than the dead markup it used to ship.
    await page.setViewport({ width: 390, height: 844 });
    await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    await wait(900);
    const home = await page.evaluate(() => {
        const trigger = document.getElementById('account-menu-wallet-settings');
        document.getElementById('balance-cluster').hidden = false;
        trigger?.click();
        return new Promise((resolve) => setTimeout(() => resolve({
            trigger: Boolean(trigger),
            open: document.getElementById('wallet-settings-dialog')?.open === true,
            hasDefaults: Boolean(document.getElementById('wallet-default-deposit-coin')),
            rect: (() => { const r = document.getElementById('wallet-settings-dialog')?.getBoundingClientRect(); return r ? { left: Math.round(r.left), right: Math.round(r.right) } : null; })()
        }), 600));
    });
    check(home.trigger && home.open, 'the home page opens wallet settings from the account menu', home);
    check(home.hasDefaults, 'the home dialog has the coin defaults');
    check(home.rect && home.rect.left >= 0 && home.rect.right <= 390, 'the home dialog fits a phone', home.rect);

    console.log('CONSOLE ERRORS:', errors.length ? JSON.stringify([...new Set(errors)].slice(0, 8)) : 'none');
    await browser.close();
    const failedChecks = results.filter((result) => !result.ok);
    console.log(failedChecks.length ? `${failedChecks.length} CHECK(S) FAILED` : `ALL ${results.length} WALLET CHECKS PASSED`);
    process.exit(failedChecks.length ? 1 : 0);
})().catch((error) => {
    console.error('WALLET SETTINGS CHECK FAILED', error);
    process.exit(1);
});
