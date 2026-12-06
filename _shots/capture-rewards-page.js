const fs = require('fs');
const puppeteer = require('puppeteer-core');
const levels = require('../src/services/levels');

const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const BASE = 'http://localhost:3101';
const TOKEN = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl';
const now = Date.now();
const tiers = levels.getVipTiers();
const level = {
    level: 3,
    maxLevel: 100,
    totalWagered: 213,
    progressXp: 213,
    progressMax: 317,
    progressPercent: 67.08,
    nextLevelWagered: 278,
    tier: 'Rookie',
    tierConfig: { name: 'Rookie', color: '#9ca3af' },
    rewardsShare: 10,
    dailyReload: 1.23,
    levelReward: 3,
    isMaxLevel: false
};
const items = [
    { type: 'daily_reload', label: 'Daily Reload', pending: 0.01, claimable: false, nextClaimAt: new Date(now + 9 * 3600e3 + 43 * 60e3).toISOString() },
    { type: 'level_rewards', label: 'Level Rewards', pending: 3.00, claimable: true, nextClaimAt: null },
    { type: 'instant_rakeback', label: 'Instant Rakeback', pending: 0.42, claimable: true, nextClaimAt: null },
    { type: 'daily_rakeback', label: 'Daily Rakeback', pending: 0.37, claimable: true, nextClaimAt: null },
    { type: 'weekly_rakeback', label: 'Weekly Rakeback', pending: 0.22, claimable: false, nextClaimAt: new Date(now + 23 * 3600e3 + 13 * 60e3).toISOString() },
    { type: 'monthly_rakeback', label: 'Monthly Rakeback', pending: 0.22, claimable: false, nextClaimAt: new Date(now + 23 * 86400e3 + 23 * 3600e3 + 14 * 60e3).toISOString() }
];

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
        if (url === BASE + '/account' || url === BASE + '/account/rewards') {
            const html = fs.readFileSync('public/account.html', 'utf8')
                .replace(/<script src="\/session-gate\.js"[^>]*><\/script>/g, '');
            return request.respond({ status: 200, contentType: 'text/html', headers: { 'Cache-Control': 'no-store' }, body: html });
        }
        if (url.includes('/api/user/rewards') && request.method() === 'GET') {
            return request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ items, level, tiers, maxLevel: 100, maxWagered: 10000000 }) });
        }
        if (url.includes('/api/user/balance')) {
            return request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ balance: '86415.99', demoBalance: '0.00', coins: [] }) });
        }
        if (url.includes('/api/user/level')) {
            return request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(level) });
        }
        if (url.includes('/api/')) {
            return request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ items: [], data: [], balance: '86415.99', demoBalance: '0.00' }) });
        }
        return request.continue();
    });

    await page.goto(BASE + '/account/rewards', { waitUntil: 'networkidle2' });
    await page.waitForFunction(() => document.querySelectorAll('.rw-reward-card').length === 6, { timeout: 15000 });
    await page.waitForFunction(() => document.querySelectorAll('.rw-tier').length === 10, { timeout: 15000 });
    const summary = await page.evaluate(() => ({
        level: document.getElementById('rw-level-title')?.textContent,
        wagered: document.getElementById('rw-wagered')?.textContent,
        percent: document.getElementById('rw-percent')?.textContent,
        cards: [...document.querySelectorAll('.rw-reward-card')].map((card) => ({
            title: card.querySelector('h3')?.textContent,
            amount: card.querySelector('.rw-amount')?.textContent,
            action: card.querySelector('.rw-card-action')?.textContent.trim()
        })),
        detail: document.getElementById('rw-tier-detail')?.innerText,
        overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth
    }));
    console.log(JSON.stringify(summary, null, 2));
    console.log('errors', errors);

    const panel = await page.$('#account-rewards');
    if (panel) await panel.screenshot({ path: '_shots/rewards-desktop.png' });
    await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 1 });
    await new Promise((resolve) => setTimeout(resolve, 300));
    const mobileOverflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    console.log('mobile overflow', mobileOverflow);
    if (panel) await panel.screenshot({ path: '_shots/rewards-mobile.png' });
    await browser.close();
})().catch((error) => { console.error(error); process.exit(1); });
