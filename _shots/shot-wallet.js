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
    { code: 'DOGE', label: 'Dogecoin', symbol: 'DOGE', amount: '0.00000000', fiatAmount: null }
];

const depositOptions = {
    cryptoAvailable: true,
    callbacksReachable: true,
    cryptoCurrencies: ['BTC', 'ETH', 'SOL', 'USDT', 'LTC', 'DOGE'],
    minimums: {},
    assets: [
        { code: 'BTC', networks: [{ value: 'bitcoin', label: 'Bitcoin' }] },
        { code: 'ETH', networks: [{ value: 'ethereum', label: 'Ethereum (ERC-20)' }] },
        { code: 'SOL', networks: [{ value: 'solana', label: 'Solana' }] },
        { code: 'USDT', networks: [{ value: 'ethereum', label: 'Ethereum (ERC-20)' }, { value: 'tron', label: 'TRON (TRC-20)' }] },
        { code: 'LTC', networks: [{ value: 'litecoin', label: 'Litecoin' }] },
        { code: 'DOGE', networks: [{ value: 'dogecoin', label: 'Dogecoin' }] }
    ]
};

const settings = {
    showFiatValues: true,
    hideEmptyBalances: false,
    sounds: false,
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
    await page.setViewport({ width: 1440, height: 1000, deviceScaleFactor: 1 });
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });

    await page.evaluateOnNewDocument((token) => {
        try { sessionStorage.setItem('hoodbitsCasinoSession', token); } catch { /* ignore */ }
    }, TOKEN);

    await page.setRequestInterception(true);
    page.on('request', (request) => {
        const url = request.url();
        if (url === BASE + '/account') {
            const html = fs.readFileSync('public/account.html', 'utf8')
                .replace(/<script src="\/session-gate\.js"[^>]*><\/script>/g, '');
            return request.respond({ status: 200, contentType: 'text/html', headers: { 'Cache-Control': 'no-store' }, body: html });
        }
        if (url.includes('/api/user/balance')) {
            return request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ balance: '86415.99', demoBalance: '0.00', coins }) });
        }
        if (url.includes('/api/user/wallet-settings')) {
            return request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(settings) });
        }
        if (url.includes('/api/deposit-options') || url.includes('/api/user/deposit-options')) {
            return request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(depositOptions) });
        }
        if (url.includes('/api/user/deposits')) {
            return request.respond({ status: 200, contentType: 'application/json', body: '[]' });
        }
        if (url.includes('/api/')) {
            return request.respond({ status: 200, contentType: 'application/json', body: '{}' });
        }
        request.continue();
    });

    await page.goto(BASE + '/account', { waitUntil: 'domcontentloaded' });
    await new Promise((resolve) => setTimeout(resolve, 1800));

    await page.evaluate((sampleCoins) => {
        const cluster = document.getElementById('balance-cluster');
        if (cluster) cluster.hidden = false;
        const panel = document.getElementById('balance-panel');
        if (panel) panel.hidden = false;
        const cash = document.getElementById('balance-panel-cash');
        if (cash) cash.textContent = '$86,415.99';
        const trigger = document.getElementById('balance-trigger-amount');
        if (trigger) trigger.textContent = '$86,415.99';
        if (typeof window.renderCoinList === 'function') window.renderCoinList(sampleCoins);
        else if (typeof renderCoinList === 'function') renderCoinList(sampleCoins);
    }, coins);
    await new Promise((resolve) => setTimeout(resolve, 600));

    const panel = await page.$('#balance-panel');
    await panel.screenshot({ path: '_shots/wallet-panel.png' });

    await page.evaluate(() => {
        document.getElementById('wallet-settings-open')?.click();
    });
    await new Promise((resolve) => setTimeout(resolve, 1500));

    const dialogState = await page.evaluate(() => ({
        open: document.getElementById('wallet-settings-dialog')?.open,
        deposit: document.getElementById('wallet-default-deposit-coin')?.value,
        withdraw: document.getElementById('wallet-default-withdraw-coin')?.value,
        network: document.getElementById('wallet-default-network')?.value,
        autoCopy: document.getElementById('wallet-auto-copy')?.checked,
        coinOptions: document.getElementById('wallet-default-deposit-coin')?.options?.length,
        networkOptions: document.getElementById('wallet-default-network')?.options?.length,
        status: document.getElementById('wallet-settings-status')?.textContent
    }));
    console.log('DIALOG', JSON.stringify(dialogState, null, 1));

    const dialog = await page.$('#wallet-settings-dialog');
    await dialog.screenshot({ path: '_shots/wallet-dialog.png' });

    console.log('ERRORS', errors.length ? JSON.stringify(errors.slice(0, 6), null, 1) : 'none');
    await browser.close();
})().catch((error) => {
    console.error('SHOT FAILED', error);
    process.exit(1);
});
