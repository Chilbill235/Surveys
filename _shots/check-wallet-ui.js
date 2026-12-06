const fs = require('fs');
const puppeteer = require('puppeteer-core');

const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const BASE = 'http://localhost:3101';
const TOKEN = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl';

const coins = [
    { code: 'BTC', label: 'Bitcoin', symbol: 'BTC', amount: '0.02150000', fiatAmount: 1418.42 },
    { code: 'ETH', label: 'Ethereum', symbol: 'ETH', amount: '0.45000000', fiatAmount: 1520.13 },
    { code: 'SOL', label: 'Solana', symbol: 'SOL', amount: '12.50000000', fiatAmount: 2210.00 },
    { code: 'USDT', label: 'Tether', symbol: 'USDT', amount: '540.25000000', fiatAmount: 540.25 },
    { code: 'LTC', label: 'Litecoin', symbol: 'LTC', amount: '0.00000000', fiatAmount: null },
    { code: 'DOGE', label: 'Dogecoin', symbol: 'DOGE', amount: '0.00000000', fiatAmount: null },
    // Zero balance and absent from the old client-side list. If it appears, the menu is being
    // painted from the balance endpoint's catalogue rather than from hardcoded tickers.
    { code: 'AVAX', label: 'Avalanche', symbol: 'AVAX', amount: '0.00000000', fiatAmount: null }
];
const depositOptions = {
    cryptoAvailable: true,
    callbacksReachable: true,
    cryptoCurrencies: ['BTC', 'ETH', 'SOL', 'USDT', 'LTC', 'DOGE', 'AVAX'],
    minimums: {},
    assets: [
        { code: 'BTC', networks: [{ value: 'bitcoin', label: 'Bitcoin' }] },
        { code: 'ETH', networks: [{ value: 'ethereum', label: 'Ethereum (ERC-20)' }] },
        { code: 'SOL', networks: [{ value: 'solana', label: 'Solana' }] },
        { code: 'USDT', networks: [{ value: 'ethereum', label: 'Ethereum (ERC-20)' }, { value: 'tron', label: 'TRON (TRC-20)' }] },
        { code: 'LTC', networks: [{ value: 'litecoin', label: 'Litecoin' }] },
        { code: 'DOGE', networks: [{ value: 'dogecoin', label: 'Dogecoin' }] },
        { code: 'AVAX', networks: [{ value: 'avalanche', label: 'Avalanche' }] }
    ]
};
const settings = {
    showFiatValues: true,
    hideEmptyBalances: false,
    sounds: true,
    requireWithdrawalCode: true,
    defaultDepositCoin: 'BTC',
    defaultWithdrawCoin: 'ETH',
    defaultNetwork: 'bitcoin',
    autoCopyAddress: true
};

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

    const savedBodies = [];
    await page.setRequestInterception(true);
    page.on('request', (request) => {
        const url = request.url();
        if (url === BASE + '/account') {
            const html = fs.readFileSync('public/account.html', 'utf8')
                .replace(/<script src="\/session-gate\.js"[^>]*><\/script>/g, '');
            return request.respond({ status: 200, contentType: 'text/html', headers: { 'Cache-Control': 'no-store' }, body: html });
        }
        if (url.includes('/api/user/wallet-settings') && request.method() === 'PATCH') {
            try { savedBodies.push(JSON.parse(request.postData() || '{}')); } catch { /* ignore */ }
            return request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ ...settings, ...savedBodies[savedBodies.length - 1] }) });
        }
        if (url.includes('/api/user/wallet-settings')) {
            return request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(settings) });
        }
        if (url.includes('/api/user/balance')) {
            return request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ balance: '86415.99', demoBalance: '0.00', coins }) });
        }
        if (url.includes('/api/user/payment-options')) {
            return request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(depositOptions) });
        }
        if (url.includes('/api/user/deposits')) {
            return request.respond({ status: 200, contentType: 'application/json', body: '[]' });
        }
        if (url.includes('/api/user/withdrawal-options')) {
            return request.respond({
                status: 200,
                contentType: 'application/json',
                body: JSON.stringify({
                    assets: [
                        { code: 'ETH', networks: [{ value: 'ethereum', label: 'Ethereum (ERC-20)' }] },
                        { code: 'BTC', networks: [{ value: 'bitcoin', label: 'Bitcoin' }] }
                    ],
                    minimumUsd: 1,
                    maximumUsd: 10000
                })
            });
        }
        if (url.includes('/api/')) {
            return request.respond({ status: 200, contentType: 'application/json', body: '{}' });
        }
        request.continue();
    });

    const results = [];
    const check = (ok, label, extra) => results.push({ ok, label, extra });

    await page.goto(BASE + '/account', { waitUntil: 'domcontentloaded' });
    await new Promise((resolve) => setTimeout(resolve, 1800));

    const panel = await page.evaluate((sampleCoins) => {
        document.getElementById('balance-cluster').hidden = false;
        const panelEl = document.getElementById('balance-panel');
        panelEl.hidden = false;
        if (typeof renderCoinList === 'function') renderCoinList(sampleCoins);
        return new Promise((resolve) => setTimeout(() => {
            const settingsBtn = document.getElementById('wallet-settings-open');
            const panelBox = panelEl.getBoundingClientRect();
            const buttonBox = settingsBtn.getBoundingClientRect();
            const footerStyle = getComputedStyle(settingsBtn);
            resolve({
                rows: document.querySelectorAll('#coin-list .coin-list-row').length,
                tickers: [...document.querySelectorAll('#coin-list .coin-list-ticker')].map((el) => el.textContent),
                icons: document.querySelectorAll('#coin-list .coin-list-row .coin-list-icon').length,
                usdIcon: document.querySelector('#coin-list .coin-list-row[data-coin="USD"] .wallet-usd-icon')?.textContent,
                firstTicker: document.querySelector('#coin-list .coin-list-row .coin-list-ticker')?.textContent,
                borderTop: getComputedStyle(panelEl).borderTopColor,
                buttonBackground: footerStyle.backgroundColor,
                buttonText: settingsBtn.textContent.trim(),
                buttonAlign: footerStyle.textAlign,
                buttonInside: buttonBox.bottom <= panelBox.bottom + 1 && buttonBox.top >= panelBox.top,
                panelRadius: getComputedStyle(panelEl).borderTopLeftRadius,
                walletLabel: document.getElementById('header-wallet-btn')?.innerText.trim(),
                walletIcon: Boolean(document.querySelector('#header-wallet-btn svg'))
            });
        }, 400));
    }, coins);
    check(panel.rows === coins.length + 1, 'the menu lists USD and every accepted currency', String(panel.rows));
    check(panel.firstTicker === 'USD' && panel.tickers.includes('BTC') && panel.tickers.includes('USDT') && panel.tickers.includes('AVAX'),
        'currency rows come from the balance catalogue with USD first', panel.tickers.join(','));
    check(panel.icons === panel.rows && panel.usdIcon === '$', 'every currency row carries its own icon', JSON.stringify({ icons: panel.icons, rows: panel.rows, usd: panel.usdIcon }));
    check(panel.borderTop === 'rgb(32, 42, 36)', 'the menu uses the dark wallet surface', panel.borderTop);
    check(panel.buttonText === 'Wallet settings' && panel.buttonAlign === 'center' && /rgba?\(0, 0, 0, 0\)|transparent/.test(panel.buttonBackground || ''),
        'Wallet settings is the centred footer action', JSON.stringify({ text: panel.buttonText, align: panel.buttonAlign, bg: panel.buttonBackground }));
    check(panel.buttonInside, 'the settings button is inside the panel, not clipped');
    check(panel.panelRadius === '14px', 'the menu has the reference rounded corners', panel.panelRadius);
    check(panel.walletLabel === 'Wallet' && panel.walletIcon, 'the header action reads Wallet and carries the wallet icon', JSON.stringify(panel.walletLabel));

    // A zero-balance currency is still selectable in the header. Looking at AVAX must not launch
    // the cashier, and the pill must take on that currency's own balance.
    const zero = await page.evaluate(() => {
        document.querySelector('#coin-list .coin-list-row[data-coin="AVAX"]')?.click();
        return new Promise((resolve) => setTimeout(() => resolve({
            panelHidden: document.getElementById('balance-panel').hidden,
            amount: document.getElementById('balance-trigger-amount').textContent,
            label: document.getElementById('balance-trigger').getAttribute('aria-label'),
            icon: Boolean(document.querySelector('#balance-trigger-mark img'))
        }), 120));
    });
    check(zero.panelHidden === true && zero.amount === '$0.00' && /Avalanche/.test(zero.label || ''),
        'a zero-balance coin switches the header without opening the cashier', JSON.stringify(zero));
    check(zero.icon === true, 'the header pill takes the selected coin icon', JSON.stringify(zero));
    await page.evaluate(() => selectWalletCoin('USD'));

    await page.evaluate(() => document.getElementById('wallet-settings-open').click());
    await new Promise((resolve) => setTimeout(resolve, 1500));

    const initial = await page.evaluate(() => ({
        open: document.getElementById('wallet-settings-dialog').open,
        deposit: document.getElementById('wallet-default-deposit-coin').value,
        withdraw: document.getElementById('wallet-default-withdraw-coin').value,
        network: document.getElementById('wallet-default-network').value,
        autoCopy: document.getElementById('wallet-auto-copy').checked,
        hideZero: document.getElementById('wallet-hide-zero').checked,
        sounds: document.getElementById('wallet-sounds').checked,
        coinOptions: document.getElementById('wallet-default-deposit-coin').options.length,
        networkOptions: document.getElementById('wallet-default-network').options.length,
        dialogBorderTop: getComputedStyle(document.getElementById('wallet-settings-dialog')).borderTopColor
    }));
    check(initial.open === true, 'the wallet settings dialog opens');
    check(initial.deposit === 'BTC' && initial.withdraw === 'ETH', 'the saved coin defaults are selected', JSON.stringify({ deposit: initial.deposit, withdraw: initial.withdraw }));
    check(initial.network === 'bitcoin' && initial.networkOptions === 1, 'the network follows the saved deposit coin', JSON.stringify({ network: initial.network, options: initial.networkOptions }));
    check(initial.autoCopy === true, 'auto-copy shows the saved preference');
    check(initial.hideZero === false && initial.sounds === true, 'the other saved switches are painted');
    check(initial.coinOptions >= 6, 'every offered coin is in the picker', String(initial.coinOptions));
    check(initial.dialogBorderTop === 'rgb(32, 42, 36)', 'the dialog shares the menu surface border', initial.dialogBorderTop);

    const changed = await page.evaluate(() => {
        const coin = document.getElementById('wallet-default-deposit-coin');
        coin.value = 'SOL';
        coin.dispatchEvent(new CustomEvent('change', { detail: { value: 'SOL' } }));
        document.getElementById('wallet-auto-copy').checked = false;
        document.getElementById('wallet-settings-save').click();
        return new Promise((resolve) => setTimeout(() => resolve({
            network: document.getElementById('wallet-default-network').value,
            status: document.getElementById('wallet-settings-status').textContent,
            stillOpen: document.getElementById('wallet-settings-dialog').open
        }), 900));
    });
    check(changed.network === 'solana', 'changing the deposit coin repaints its networks', changed.network);
    check(/^Saved/.test(changed.status || ''), 'saving reports the result in place', changed.status);
    check(changed.stillOpen === true, 'saving keeps the dialog open on the saved state');

    const body = savedBodies[savedBodies.length - 1] || {};
    check(body.defaultDepositCoin === 'SOL' && body.defaultNetwork === 'solana' && body.autoCopyAddress === false,
        'the save sends the new defaults to the server', body);

    // The defaults are only worth saving if the cashier opens on them.
    await page.evaluate(() => {
        document.getElementById('wallet-settings-dialog')?.close();
        return openCashier('deposit');
    });
    await new Promise((resolve) => setTimeout(resolve, 1800));
    const deposit = await page.evaluate(() => ({
        coin: document.getElementById('cashier-deposit-currency')?.value,
        network: document.getElementById('cashier-deposit-network')?.value
    }));
    check(deposit.coin === 'SOL', 'the deposit cashier opens on the saved coin', deposit.coin);
    check(deposit.network === 'solana', 'the deposit cashier opens on that coin\'s saved network', deposit.network);

    await page.evaluate(() => openCashier('withdraw'));
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const withdraw = await page.evaluate(() => ({
        coin: document.getElementById('cashier-withdraw-currency')?.value,
        network: document.getElementById('cashier-withdraw-network')?.value
    }));
    check(withdraw.coin === 'ETH', 'the withdrawal cashier opens on the saved coin', withdraw.coin);
    check(withdraw.network === 'ethereum', 'the withdrawal cashier opens on a valid network', withdraw.network);

    // The other half of the selection rule: once AVAX is selected, the green Wallet action must
    // open the deposit form already on AVAX, without a separate Deposit button in every row.
    const contextual = await page.evaluate(() => {
        document.getElementById('cashier-dialog')?.close();
        selectWalletCoin('AVAX');
        document.getElementById('header-wallet-btn').click();
        return new Promise((resolve) => setTimeout(() => resolve({
            currency: document.getElementById('cashier-deposit-currency')?.value,
            open: document.getElementById('cashier-dialog')?.open
        }), 1500));
    });
    check(contextual.open === true && contextual.currency === 'AVAX',
        'Wallet opens the cashier on the currency selected in the menu', JSON.stringify(contextual));

    console.log('');
    for (const result of results) console.log(`${result.ok ? 'PASS' : 'FAIL'} ${result.label}${result.ok ? '' : ' -> ' + JSON.stringify(result.extra)}`);
    console.log('CONSOLE ERRORS:', errors.length ? JSON.stringify(errors.slice(0, 6)) : 'none');
    await browser.close();
    process.exit(results.every((result) => result.ok) ? 0 : 1);
})().catch((error) => {
    console.error('WALLET UI CHECK FAILED', error);
    process.exit(1);
});
