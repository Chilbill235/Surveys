const fs = require('fs');
const puppeteer = require('puppeteer-core');
const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const BASE = 'http://localhost:3001';
const TOKEN = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl';

(async () => {
    const browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args: ['--no-sandbox'] });
    const page = await browser.newPage();
    await page.setViewport({ width: 1440, height: 1000 });
    await page.evaluateOnNewDocument((token) => sessionStorage.setItem('hoodbitsCasinoSession', token), TOKEN);
    let active = null;
    let phase = 'deal';
    await page.setRequestInterception(true);
    page.on('request', (request) => {
        const url = request.url();
        const json = (body) => request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
        if (url.includes('/api/user/balance')) return json({ balance: '100.00', coins: [{ symbol: 'BTC', label: 'Bitcoin', amount: '0.001', fiatAmount: '50' }] });
        if (url.includes('/api/user/casino/blackjack/hand')) return json({ hand: null });
        if (url.includes('/api/user/casino/blackjack/deal')) {
            active = {
                handId: 7, status: 'player', bet: 10, balance: 90, playBalance: 90,
                currency: 'USD', player: ['10♠', '9♥'], dealer: ['K♣'], dealerHidden: true,
                playerTotal: 19, dealerTotal: 10, activeIndex: 0,
                hands: [{ cards: ['10♠', '9♥'], bet: 10, total: 19, soft: false, doubled: false, done: false, active: true, blackjack: false }],
                canDouble: true, canHit: true, canStand: true, canSplit: false, actions: []
            };
            return json(active);
        }
        if (url.includes('/api/user/casino/blackjack/action')) {
            const body = JSON.parse(request.postData() || '{}');
            if (body.action === 'hit') {
                active = { ...active, hands: [{ ...active.hands[0], cards: ['10♠', '9♥', '2♦'], total: 21, done: true, active: true }], canHit: false, canDouble: false, canSplit: false, playerTotal: 21 };
                return json(active);
            }
            return json({
                handId: 7, status: 'settled', bet: 20, balance: 118, playBalance: 118, currency: 'USD',
                hands: [{ cards: ['10♠', '9♥', '2♦'], bet: 20, total: 21, doubled: true, outcome: 'win', payout: 39.6, multiplier: 1.98, win: true }],
                dealer: ['K♣', '7♦'], dealerTotal: 17, playerTotal: 21, outcome: 'win', win: true,
                push: false, natural: false, multiplier: 1.98, payout: 39.6, net: 19.6,
                actions: ['double'], betNumber: 99, coinPayout: 0,
                verification: { serverSeed: 'a', serverSeedHash: 'b', clientSeed: 'c', nonce: 'd', betNumber: 99 }
            });
        }
        if (url.includes('/api/')) return json({});
        request.continue();
    });
    await page.goto(BASE + '/casino/originals/blackjack', { waitUntil: 'networkidle2' });
    await page.waitForSelector('.bj-table');
    await new Promise((r) => setTimeout(r, 500));
    await page.screenshot({ path: '_shots/bj-idle.png' });
    await page.click('#bj-deal');
    await new Promise((r) => setTimeout(r, 900));
    await page.screenshot({ path: '_shots/bj-active.png' });
    await page.click('#bj-double');
    await new Promise((r) => setTimeout(r, 700));
    await page.screenshot({ path: '_shots/bj-settled.png' });
    console.log(await page.evaluate(() => ({
        cards: document.querySelectorAll('.bj-card').length,
        hands: document.querySelectorAll('.bj-hand').length,
        message: document.querySelector('#bj-message')?.textContent,
        stats: document.querySelector('#bj-session')?.textContent
    })));
    await browser.close();
})();
