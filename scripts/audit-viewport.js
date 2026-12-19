/**
 * Viewport audit: loads key pages at the phone-to-desktop width matrix in a real browser and
 * reports horizontal overflow, console errors, and raw snake_case game slugs shown as text.
 *
 * Usage: node scripts/audit-viewport.js [baseUrl]
 * Needs a running server (BASE_URL / first argument) and a local Chrome or Edge.
 */

const fs = require('fs');
const path = require('path');
const puppeteer = require('puppeteer-core');

const BASE = process.argv[2] || process.env.BASE_URL || 'http://127.0.0.1:3001';
let WIDTHS = [320, 360, 375, 390, 414, 430, 768, 1280];
let PAGES = [
    { name: 'home', path: '/' },
    { name: 'originals', path: '/casino/originals' },
    { name: 'dice', path: '/casino/originals/dice' },
    { name: 'cross-road', path: '/casino/originals/cross_road' },
    { name: 'fairness', path: '/fairness' },
    { name: 'account', path: '/account', stripGate: 'public/account.html' },
    { name: 'terms', path: '/terms' }
];

if (process.argv.includes('--games')) {
    const { GAMES } = require('../src/services/runtimeConfig');
    // Game pages sit behind the session gate; serve index.html without that script so the
    // audit sees the real game shell instead of the sign-in screen.
    PAGES = GAMES.map((game) => ({
        name: game.slug,
        path: `/casino/originals/${game.slug}`,
        stripGate: 'public/index.html'
    }));
    WIDTHS = [390, 1280];
}

const CHROME_CANDIDATES = [
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'
];
const executablePath = CHROME_CANDIDATES.find((p) => p && fs.existsSync(p));
if (!executablePath) {
    console.log('No local Chrome or Edge found. Set CHROME_PATH.');
    process.exit(2);
}

const SLUG_WORDS_OK = new Set([
    'client_seed', 'server_seed', 'server_seed_hash', 'x_axis', 'y_axis'
]);

(async () => {
    const browser = await puppeteer.launch({ executablePath, headless: 'new', args: ['--no-sandbox'] });
    let overflowCount = 0;
    let consoleErrorCount = 0;
    const overflowRows = [];
    const slugHits = new Set();

    for (const pageDef of PAGES) {
        for (const width of WIDTHS) {
            const page = await browser.newPage();
            const errors = [];
            page.on('pageerror', (err) => errors.push(err.message));
            page.on('console', (msg) => { if (msg.type() === 'error') errors.push(msg.text()); });

            if (pageDef.stripGate) {
                const html = fs.readFileSync(path.join(process.cwd(), pageDef.stripGate), 'utf8')
                    .replace(/<script src="\/session-gate\.js"[^>]*><\/script>/g, '');
                await page.setRequestInterception(true);
                page.on('request', (request) => {
                    const url = request.url();
                    const pathname = url.split('?')[0].split('#')[0];
                    if (pathname.endsWith(pageDef.path)) {
                        request.respond({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
                    } else if (/\/api\/casino\/games(\?|$)/.test(url)) {
                        request.respond({ status: 200, contentType: 'application/json', body: '{"games":[]}' });
                    } else if (/\/api\/(user|account|casino)\//.test(url)) {
                        request.respond({ status: 200, contentType: 'application/json', body: '{}' });
                    } else {
                        request.continue();
                    }
                });
            }

            await page.setViewport({ width, height: 900 });
            try {
                await page.goto(BASE + pageDef.path, { waitUntil: 'networkidle2', timeout: 30000 });
            } catch (error) {
                console.log(`${pageDef.name} @ ${width}: load error ${error.message}`);
                await page.close();
                continue;
            }
                            await new Promise((resolve) => setTimeout(resolve, pageDef.stripGate ? 1500 : 400));

            const info = await page.evaluate(() => {
                const doc = document.documentElement;
                const vw = window.innerWidth;
                const overflow = doc.scrollWidth - vw;
                const offenders = [];
                if (overflow > 1) {
                    for (const el of document.querySelectorAll('body *')) {
                        const style = getComputedStyle(el);
                        if (style.display === 'none' || style.visibility === 'hidden') continue;
                        const rect = el.getBoundingClientRect();
                        if (rect.width === 0 || rect.height === 0) continue;
                        if (rect.right > vw + 1) {
                            // Only report elements that actually widen the document.
                            const text = (el.textContent || '').trim().slice(0, 30);
                            offenders.push(`${el.tagName.toLowerCase()}.${String(el.className || '').split(' ').slice(0, 2).join('.')} right=${Math.round(rect.right)} "${text}"`);
                            if (offenders.length >= 5) break;
                        }
                    }
                }
                const bodyText = document.body ? document.body.innerText : '';
                const slugs = [...new Set((bodyText.match(/\b[a-z]+(?:_[a-z0-9]+)+\b/g) || []))];
                return { overflow, scrollWidth: doc.scrollWidth, innerWidth: vw, offenders, slugs };
            });

            for (const slug of info.slugs) {
                if (!SLUG_WORDS_OK.has(slug)) slugHits.add(`${slug} (${pageDef.name} @${width})`);
            }
            if (info.overflow > 1) {
                overflowCount += 1;
                overflowRows.push(`${pageDef.name} @ ${width}: scrollWidth ${info.scrollWidth} > ${info.innerWidth} | ${info.offenders.join(' ; ')}`);
            }
            if (errors.length) {
                consoleErrorCount += errors.length;
                console.log(`${pageDef.name} @ ${width}: console errors: ${errors.slice(0, 2).join(' || ').slice(0, 160)}`);
            }
            await page.close();
        }
        console.log(`${pageDef.name}: checked ${WIDTHS.length} widths`);
    }

    await browser.close();
    console.log('\n=== RESULT ===');
    console.log(`Horizontal overflow cases: ${overflowCount}`);
    for (const row of overflowRows) console.log('  OVERFLOW ' + row);
    console.log(`Console errors: ${consoleErrorCount}`);
    if (slugHits.size) {
        console.log('Raw snake_case text seen:');
        for (const hit of [...slugHits].slice(0, 20)) console.log('  SLUG ' + hit);
    }
    process.exit(overflowCount > 0 ? 1 : 0);
})().catch((error) => {
    console.error(error);
    process.exit(1);
});
