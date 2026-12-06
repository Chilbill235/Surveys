const fs = require('fs');
const puppeteer = require('puppeteer-core');

const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const BASE = 'http://localhost:3101';
const TOKEN = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl';
const now = new Date().toISOString();
const settings = {
    preferences: {
        privacyShowBets: true,
        privacyShowStats: true,
        notifyDeposits: true,
        notifyWins: true,
        notifySystem: true,
        notifyChat: true
    },
    twoFactor: { enabled: false, available: true },
    linkedAccounts: [
        { provider: 'google', label: 'wak***@gmail.com', providerLabel: 'Google', connected: true, connectedAt: now }
    ],
    blockedUsers: [],
    oauthProviders: { google: true, x: true }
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
    const oauthStarts = [];

    await page.setRequestInterception(true);
    page.on('request', (request) => {
        const url = request.url();
        if (url === BASE + '/account' || url === BASE + '/account/settings') {
            const html = fs.readFileSync('public/account.html', 'utf8')
                .replace(/<script src="\/session-gate\.js"[^>]*><\/script>/g, '');
            return request.respond({ status: 200, contentType: 'text/html', headers: { 'Cache-Control': 'no-store' }, body: html });
        }
        if (url.includes('/account-settings/oauth/') && url.includes('/start')) {
            oauthStarts.push({ url, body: request.postData() });
            return request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ url: '#' }) });
        }
        if (url.includes('/api/user/account-settings')) {
            return request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(settings) });
        }
        if (url.includes('/api/user/balance')) {
            return request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ balance: '86415.99', demoBalance: '0.00', coins: [] }) });
        }
        if (url.includes('/api/')) {
            return request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ items: [], data: [], balance: '86415.99', demoBalance: '0.00' }) });
        }
        return request.continue();
    });

    await page.goto(BASE + '/account/settings', { waitUntil: 'networkidle2' });
    await page.waitForFunction(() => document.querySelectorAll('.st-card').length === 4, { timeout: 15000 });
    const summary = await page.evaluate(() => ({
        cards: [...document.querySelectorAll('.st-card')].map((card) => card.querySelector('h2')?.textContent),
        toggles: [...document.querySelectorAll('[data-setting-toggle]')].map((input) => ({ key: input.dataset.settingToggle, checked: input.checked, visible: Boolean(input.offsetParent) })),
        links: [...document.querySelectorAll('.linked-account-row')].map((row) => row.innerText.replace(/\s+/g, ' ').trim()),
        oauthModes: [...document.querySelectorAll('[data-oauth], [data-link]')].map((button) => ({ provider: button.dataset.oauth || button.dataset.link, oauth: Boolean(button.dataset.oauth) })),
        blocked: document.getElementById('blocked-users-list')?.innerText.trim(),
        twoFactor: document.getElementById('totp-row-state')?.textContent,
        overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth
    }));
    console.log(JSON.stringify(summary, null, 2));
    console.log('errors', errors);
    await page.click('[data-oauth="x"]');
    await page.waitForFunction(() => document.getElementById('link-confirm-dialog')?.open === true, { timeout: 3000 });
    console.log('confirm shown before oauth', oauthStarts.length === 0);
    await page.click('#link-confirm-continue');
    await page.waitForFunction(() => document.getElementById('link-confirm-dialog')?.open === false, { timeout: 3000 });
    await new Promise((resolve) => setTimeout(resolve, 250));
    console.log('oauth starts', oauthStarts);

    const panel = await page.$('#account-panel-settings');
    if (panel) await panel.screenshot({ path: '_shots/settings-desktop.png' });
    await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 1 });
    await new Promise((resolve) => setTimeout(resolve, 300));
    console.log('mobile overflow', await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth));
    if (panel) await panel.screenshot({ path: '_shots/settings-mobile.png' });

    await page.setViewport({ width: 1440, height: 1000, deviceScaleFactor: 1 });
    await page.evaluate(() => document.getElementById('totp-primary')?.click());
    await page.waitForSelector('#totp-dialog[open]', { timeout: 5000 });
    console.log('2fa dialog open', await page.evaluate(() => document.getElementById('totp-dialog')?.open));
    console.log('dialogs open', await page.evaluate(() => document.querySelectorAll('dialog[open]').length));
    await page.screenshot({ path: '_shots/settings-2fa-dialog.png' });
    await browser.close();
})().catch((error) => { console.error(error); process.exit(1); });
