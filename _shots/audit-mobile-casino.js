const puppeteer = require('puppeteer-core');

const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const BASE = 'http://localhost:3101';
const ROUTES = [
    ['/', 'home'],
    ['/casino/originals', 'lobby'],
    ['/casino/originals/dice', 'dice'],
    ['/casino/originals/plinko', 'plinko'],
    ['/casino/originals/roulette', 'roulette'],
    ['/casino/originals/keno', 'keno'],
    ['/casino/originals/crash', 'crash'],
    ['/casino/originals/slots', 'slots'],
    ['/casino/originals/wheel', 'wheel'],
    ['/casino/originals/sic_bo', 'sicbo'],
    ['/casino/originals/baccarat', 'baccarat'],
    ['/casino/originals/dragon_tiger', 'dragontiger'],
    ['/casino/originals/rps', 'rps'],
    ['/casino/originals/coinflip', 'coinflip'],
    ['/casino/originals/limbo', 'limbo'],
    ['/casino/originals/auto_roulette', 'autoroulette']
];

const MEASURE = () => {
    const width = window.innerWidth;
    const overflowing = [...document.querySelectorAll('body *')]
        .filter((el) => {
            const style = getComputedStyle(el);
            if (style.display === 'none' || style.visibility === 'hidden' || style.position === 'fixed') return false;
            const rect = el.getBoundingClientRect();
            return rect.width > 0 && (rect.right > width + 1 || rect.left < -1);
        })
        .slice(0, 10)
        .map((el) => ({
            tag: el.tagName.toLowerCase(),
            cls: (el.className && typeof el.className === 'string' ? el.className : '').split(' ').slice(0, 2).join('.'),
            id: el.id,
            right: Math.round(el.getBoundingClientRect().right),
            left: Math.round(el.getBoundingClientRect().left),
            w: Math.round(el.getBoundingClientRect().width)
        }));
    const smallTargets = [...document.querySelectorAll('button, a[href], input, [role="button"]')]
        .filter((el) => {
            const rect = el.getBoundingClientRect();
            const style = getComputedStyle(el);
            return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden'
                && (rect.width < 34 || rect.height < 34);
        })
        .slice(0, 8)
        .map((el) => ({
            tag: el.tagName.toLowerCase(),
            cls: (el.className && typeof el.className === 'string' ? el.className : '').split(' ').slice(0, 2).join('.'),
            w: Math.round(el.getBoundingClientRect().width),
            h: Math.round(el.getBoundingClientRect().height)
        }));
    const stage = document.querySelector('.casino-stage, .casino-visual, .casino-board, .casino-keno-board, .ar-arena');
    const play = document.querySelector('.casino-play-btn, .casino-play, #ar-place-bet, .casino-primary');
    const bet = document.querySelector('.casino-bet-input, #ar-amount');
    return {
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: width,
        bodyScrollWidth: document.body.scrollWidth,
        docHeight: Math.round(document.documentElement.scrollHeight),
        overflowing,
        smallTargets,
        stage: stage ? {
            cls: (stage.className || '').split(' ')[0],
            w: Math.round(stage.getBoundingClientRect().width),
            h: Math.round(stage.getBoundingClientRect().height)
        } : null,
        play: play ? {
            w: Math.round(play.getBoundingClientRect().width),
            h: Math.round(play.getBoundingClientRect().height),
            top: Math.round(play.getBoundingClientRect().top)
        } : null,
        bet: bet ? { w: Math.round(bet.getBoundingClientRect().width), h: Math.round(bet.getBoundingClientRect().height) } : null
    };
};

(async () => {
    const browser = await puppeteer.launch({
        executablePath: CHROME,
        headless: 'new',
        args: ['--no-sandbox', '--disable-dev-shm-usage']
    });
    const page = await browser.newPage();
    await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 1 });
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });
    await page.evaluateOnNewDocument(() => {
        try { sessionStorage.setItem('hoodbitsCasinoSession', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl'); } catch { /* ignore */ }
    });
    await page.setRequestInterception(true);
    page.on('request', (request) => {
        const url = request.url();
        if (url.includes('/api/')) {
            return request.respond({ status: 200, contentType: 'application/json', body: '{}' });
        }
        if (request.resourceType() === 'document' && url.startsWith(BASE + '/casino/originals')) {
            const html = require('fs').readFileSync('public/index.html', 'utf8')
                .replace(/<script src="\/session-gate\.js"[^>]*><\/script>/g, '');
            return request.respond({ status: 200, contentType: 'text/html', headers: { 'Cache-Control': 'no-store' }, body: html });
        }
        request.continue();
    });

    for (const [route, name] of ROUTES) {
        await page.goto(BASE + route, { waitUntil: 'domcontentloaded' });
        await new Promise((resolve) => setTimeout(resolve, 900));
        const result = await page.evaluate(MEASURE);
        console.log(`\n=== ${name} ${route} ===`);
        console.log(JSON.stringify(result, null, 1));
        if (['home', 'lobby', 'dice', 'plinko', 'roulette', 'keno', 'autoroulette'].includes(name)) {
            await page.screenshot({ path: `_shots/mobile-before-${name}.png`, fullPage: true });
        }
    }
    console.log('\nERRORS', errors.length ? JSON.stringify([...new Set(errors)].slice(0, 10)) : 'none');
    await browser.close();
})().catch((error) => {
    console.error('AUDIT FAILED', error);
    process.exit(1);
});
