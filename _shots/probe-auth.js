const puppeteer = require('puppeteer-core');
const BASE = 'http://127.0.0.1:3101';
(async () => {
    const browser = await puppeteer.launch({ headless: 'new', executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe', args: ['--no-sandbox'] });
    const page = await browser.newPage();
    page.on('console', (m) => console.log('CONSOLE', m.type(), m.text()));
    page.on('response', (r) => { if (r.url().includes('/api/')) console.log('RESP', r.status(), r.url()); });
    await page.setRequestInterception(true);
    page.on('request', (request) => {
        const url = request.url();
        if (!url.includes('/api/')) return request.continue();
        const json = (body) => request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
        if (url.includes('/user/balance')) return json({ balance: '52.40', demoBalance: '0' });
        if (url.includes('/user/level')) return json({ level: 3, xp: 720, progressPercent: 44, xpToNextLevel: 900, progressXp: 720, progressMax: 1600, lifetimeXp: 1420, levelsInTier: 5, levelInTier: 3, tier: 'Coin Flipper', tierColor: '#e8e8e8' });
        if (url.includes('/user/profile')) return json({ displayName: 'Green_Hood63', email: 'green@example.com', avatarData: null, username: 'Green_Hood63' });
        if (url.includes('/user/me')) return json({ id: 1, username: 'Green_Hood63', displayName: 'Green_Hood63', email: 'green@example.com', level: 3, xp: 720 });
        return json({});
    });
    await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
    await page.evaluate(() => sessionStorage.setItem('hoodbitsCasinoSession', 'a'.repeat(64)));
    await page.goto(`${BASE}/casino/originals/auto_roulette`, { waitUntil: 'domcontentloaded' });
    await new Promise(r => setTimeout(r, 2500));
    console.log('URL', page.url());
    console.log('STATE', await page.evaluate(() => ({
        dialog: document.getElementById('account-dialog')?.open || false,
        token: sessionStorage.getItem('hoodbitsCasinoSession'),
        accountMenuHidden: document.getElementById('account-menu')?.hidden,
        balanceHidden: document.getElementById('balance-cluster')?.hidden,
        balance: document.getElementById('balance-trigger-amount')?.textContent,
        connect: document.getElementById('account-button')?.textContent
    })));
    await browser.close();
})().catch(e => { console.error(e); process.exit(1); });
