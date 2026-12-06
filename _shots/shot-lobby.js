const puppeteer = require('puppeteer-core');
const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
(async () => {
    const browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args: ['--no-sandbox'] });
    const page = await browser.newPage();
    await page.setViewport({ width: 1440, height: 1000 });
    await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'no-preference' }]);
    await page.setRequestInterception(true);
    page.on('request', (request) => {
        if (!request.url().includes('/api/')) return request.continue();
        request.respond({ status: 200, contentType: 'application/json', body: '{}' });
    });
    await page.goto('http://localhost:3001/', { waitUntil: 'domcontentloaded' });
    await page.evaluate(() => sessionStorage.setItem('hoodbitsCasinoSession', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl'));
    await page.goto('http://localhost:3001/casino/originals', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.casino-tile', { timeout: 15000 });
    const card = await page.$('[data-game="blackjack"] .casino-tile');
    if (!card) throw new Error('blackjack lobby card missing');
    await card.scrollIntoView({ block: 'center', inline: 'center' });
    await new Promise(r => setTimeout(r, 700));
    await page.screenshot({ path: '_shots/lobby-blackjack.png' });
    console.log(await page.evaluate(() => ({
        count: document.querySelectorAll('.casino-tile').length,
        blackjack: Boolean(document.querySelector('[data-game="blackjack"]')),
        href: document.querySelector('[data-game="blackjack"] .casino-tile')?.getAttribute('href')
    })));
    await browser.close();
})();
