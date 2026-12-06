require('dotenv').config();
const fs = require('fs');
const puppeteer = require('puppeteer-core');
const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const BASE = 'http://localhost:3101';
const TOKEN = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl';
const OWNER = TOKEN.split('.')[2].slice(-24);
const failures = [];
function check(ok, label, extra) {
    console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${extra === undefined ? '' : ' -> ' + JSON.stringify(extra)}`);
    if (!ok) failures.push(label);
}

(async () => {
    const browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args: ['--no-sandbox'] });
    const page = await browser.newPage();
    await page.setViewport({ width: 1440, height: 1000 });
    await page.evaluateOnNewDocument((token) => {
        sessionStorage.setItem('hoodbitsCasinoSession', token);
        localStorage.setItem('hoodbits:wallet-settings', JSON.stringify({
            defaultDepositCoin: '', defaultWithdrawCoin: '', defaultNetwork: '',
            autoCopyAddress: false, hideEmptyBalances: false, showFiatValues: true,
            sounds: false, requireWithdrawalCode: true
        }));
    }, TOKEN);

    let btcFiat = 50;
    const playBodies = [];
    await page.setRequestInterception(true);
    page.on('request', (request) => {
        const url = request.url();
        if (url === BASE + '/api/user/balance') {
            return request.respond({
                status: 200,
                contentType: 'application/json',
                body: JSON.stringify({
                    balance: '20.00',
                    coins: [
                        { symbol: 'BTC', label: 'Bitcoin', amount: '0.00100000', fiatAmount: String(btcFiat), available: true },
                        { symbol: 'ETH', label: 'Ethereum', amount: '0', fiatAmount: '0', available: true }
                    ]
                })
            });
        }
        if (url === BASE + '/api/user/casino/play') {
            playBodies.push(JSON.parse(request.postData() || '{}'));
            btcFiat = 58.9;
            return request.respond({
                status: 200,
                contentType: 'application/json',
                body: JSON.stringify({
                    game: 'dice', bet: 1, payout: 1.98, net: 0.98, win: true, push: false,
                    multiplier: 1.98, balance: 20, playBalance: 58.9, currency: 'BTC',
                    currencyBalance: '0.00020000', currencyFiatBalance: '58.90', coinPayout: '0.00019800',
                    capped: false, maxWin: 10000,
                    result: { win: true, roll: 37.57, target: 50, multiplier: 1.98, payout: 1.98 },
                    verification: {
                        serverSeed: 'abc', serverSeedHash: 'def', clientSeed: 'ghi',
                        nonce: 'jkl', betNumber: '123', commitId: null
                    }
                })
            });
        }
        if (url.includes('/api/')) {
            return request.respond({ status: 200, contentType: 'application/json', body: '{}' });
        }
        request.continue();
    });

    await page.goto(BASE + '/casino/originals/dice', { waitUntil: 'networkidle2' });
    await page.waitForSelector('#coin-list .coin-list-row');
    await page.waitForFunction(() => window.getWalletCurrency?.() === 'USD');
    const initial = await page.evaluate(() => ({
        currency: window.getWalletCurrency(),
        amount: document.getElementById('balance-trigger-amount')?.textContent,
        note: document.querySelector('.casino-currency-note')?.textContent
    }));
    check(initial.currency === 'USD', 'a fresh visit starts on USD', initial);
    check(/\$20\.00/.test(initial.amount || ''), 'the USD cash balance is the header figure', initial.amount);
    check(/Staking USD cash/.test(initial.note || ''), 'the bet panel says it is staking USD cash', initial.note);

    await page.click('#balance-trigger');
    await page.waitForFunction(() => document.querySelector('#coin-list .coin-list-row[data-coin="BTC"]'));
    await page.evaluate(() => document.querySelector('#coin-list .coin-list-row[data-coin="BTC"]').click());
    await page.waitForFunction(() => window.getWalletCurrency?.() === 'BTC');
    const selected = await page.evaluate(() => ({
        currency: window.getWalletCurrency(),
        amount: document.getElementById('balance-trigger-amount')?.textContent,
        note: document.querySelector('.casino-currency-note')?.textContent,
        saved: JSON.parse(localStorage.getItem('hoodbits:wallet-currency') || 'null'),
        cashierOpen: Boolean(document.getElementById('cashier-dialog')?.open),
        playDisabled: document.querySelector('.casino-play')?.disabled
    }));
    check(selected.currency === 'BTC', 'the game reads the selected BTC currency', selected.currency);
    check(/\$50\.00/.test(selected.amount || ''), 'the header switches to the BTC fiat value', selected.amount);
    check(/Staking BTC/.test(selected.note || ''), 'the bet panel says it is staking BTC', selected.note);
    check(selected.saved?.currency === 'BTC' && selected.saved?.owner === OWNER, 'the selection is saved against this session', selected.saved);
    check(selected.playDisabled === false, 'BTC with a positive fiat value can play', selected.playDisabled);
    check(selected.cashierOpen === false, 'picking a currency does not open the cashier', selected.cashierOpen);

    await page.evaluate(() => {
        const input = document.querySelector('.casino-bet-input');
        input.value = '1';
        input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await page.click('.casino-play');
    await page.waitForSelector('.casino-result-coin');
    await new Promise((resolve) => setTimeout(resolve, 400));
    const afterPlay = await page.evaluate(() => ({
        coinResult: document.querySelector('.casino-result-coin')?.textContent,
        note: document.querySelector('.casino-currency-note')?.textContent,
        amount: document.getElementById('balance-trigger-amount')?.textContent
    }));
    check(playBodies.length === 1 && playBodies[0].currency === 'BTC', 'the play request carries the selected currency', playBodies[0]);
    check(/Paid 0\.000198 BTC/.test(afterPlay.coinResult || ''), 'the win is paid out in BTC', afterPlay.coinResult);
    check(/58\.90/.test(afterPlay.note || ''), 'the bet panel refreshes to the coin payout value', afterPlay.note);
    check(/58\.90/.test(afterPlay.amount || ''), 'the header refreshes to the coin payout value', afterPlay.amount);

    await page.reload({ waitUntil: 'networkidle2' });
    await page.waitForSelector('.casino-play');
    await page.waitForFunction(() => window.getWalletCurrency?.() === 'BTC');
    const reloaded = await page.evaluate(() => ({
        currency: window.getWalletCurrency(),
        amount: document.getElementById('balance-trigger-amount')?.textContent,
        note: document.querySelector('.casino-currency-note')?.textContent
    }));
    check(reloaded.currency === 'BTC', 'a reload keeps the BTC selection', reloaded);
    check(/58\.90/.test(reloaded.amount || ''), 'the reloaded header still shows the BTC balance', reloaded.amount);

    await page.goto(BASE + '/casino/originals/coinflip', { waitUntil: 'networkidle2' });
    await page.waitForSelector('.casino-play');
    await page.waitForFunction(() => window.getWalletCurrency?.() === 'BTC');
    const otherGame = await page.evaluate(() => ({
        currency: window.getWalletCurrency(),
        note: document.querySelector('.casino-currency-note')?.textContent
    }));
    check(otherGame.currency === 'BTC', 'moving to another game keeps the BTC selection', otherGame);
    check(/Staking BTC/.test(otherGame.note || ''), 'the next game names BTC on its bet panel', otherGame.note);

    await page.click('#balance-trigger');
    await page.waitForFunction(() => document.querySelector('#coin-list .coin-list-row[data-coin="ETH"]'));
    await page.evaluate(() => document.querySelector('#coin-list .coin-list-row[data-coin="ETH"]').click());
    await page.waitForFunction(() => window.getWalletCurrency?.() === 'ETH');
    const empty = await page.evaluate(() => ({
        currency: window.getWalletCurrency(),
        playDisabled: document.querySelector('.casino-play')?.disabled,
        playTitle: document.querySelector('.casino-play')?.title,
        note: document.querySelector('.casino-currency-note')?.textContent,
        empty: document.querySelector('.casino-currency-note')?.classList.contains('is-empty'),
        cashierOpen: Boolean(document.getElementById('cashier-dialog')?.open)
    }));
    check(empty.currency === 'ETH', 'the zero-balance ETH selection is allowed', empty.currency);
    check(empty.playDisabled === true, 'a selected coin with no money disables Play', empty);
    check(/No ETH available/.test(empty.playTitle || ''), 'the disabled Play explains why', empty.playTitle);
    check(empty.empty === true, 'the bet panel marks the empty ledger', empty.note);
    check(empty.cashierOpen === false, 'selecting zero ETH still does not open deposit', empty.cashierOpen);

    await browser.close();
    console.log(failures.length ? `FAILURES: ${failures.length}` : 'ALL CURRENCY CHECKS PASSED');
    process.exit(failures.length ? 1 : 0);
})().catch((error) => {
    console.error('CURRENCY CHECK FAILED', error);
    process.exit(1);
});
