/**
 * Real-mouse check of the wallet-settings and cashier pickers.
 *
 * The pickers are one custom element, and their list is shown in the top layer. That matters:
 * the wallet settings cards lift by 1px on hover with a `transform`, which makes the card a
 * containing block for fixed-position descendants. The list used to be `position: fixed`, so
 * it opened offset from its control, was clipped at the dialog edge, and the click that should
 * have chosen a coin landed on the dialog scrim and closed the whole dialog. A synthetic
 * `.click()` inside the shadow root passes through none of that, which is why this drives the
 * control with `page.mouse` at the coordinates a person would hit.
 *
 * Runs against a local server with the API stubbed, so it needs no account and moves no money.
 */
const fs = require('fs');
const puppeteer = require('puppeteer-core');

const BASE = process.env.BASE_URL || 'http://localhost:3001';
const CHROME_CANDIDATES = [
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'
];
const executablePath = CHROME_CANDIDATES.find((p) => p && fs.existsSync(p));
if (!executablePath) { console.log('no local Chrome or Edge found -- set CHROME_PATH'); process.exit(2); }

const TOKEN = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const coins = ['BTC', 'ETH', 'SOL', 'USDT', 'LTC', 'DOGE', 'AVAX'].map((code) => ({
    code, label: code, symbol: code, amount: '0', fiatAmount: null
}));
const assets = [
    { code: 'BTC', networks: [{ value: 'bitcoin', label: 'Bitcoin' }] },
    { code: 'ETH', networks: [{ value: 'ethereum', label: 'Ethereum (ERC-20)' }] },
    { code: 'SOL', networks: [{ value: 'solana', label: 'Solana' }] },
    { code: 'USDT', networks: [{ value: 'ethereum', label: 'Ethereum (ERC-20)' }, { value: 'tron', label: 'TRON (TRC-20)' }] },
    { code: 'LTC', networks: [{ value: 'litecoin', label: 'Litecoin' }] },
    { code: 'DOGE', networks: [{ value: 'dogecoin', label: 'Dogecoin' }] },
    { code: 'AVAX', networks: [{ value: 'avalanche', label: 'Avalanche' }] }
];
const depositOptions = { cryptoAvailable: true, callbacksReachable: true, cryptoCurrencies: coins.map((c) => c.code), minimums: {}, assets };
const settings = {
    showFiatValues: true, hideEmptyBalances: false, sounds: true, requireWithdrawalCode: true,
    defaultDepositCoin: 'BTC', defaultWithdrawCoin: 'ETH', defaultNetwork: 'bitcoin', autoCopyAddress: false
};

let failures = 0;
function check(ok, label, detail) {
    if (!ok) failures += 1;
    console.log(`${ok ? 'ok  ' : 'FAIL'}  ${label}${ok ? '' : '  ' + JSON.stringify(detail)}`);
}

async function state(page, id) {
    return page.evaluate((selectId) => {
        const host = document.getElementById(selectId);
        if (!host) return { missing: true };
        const pop = host.shadowRoot.querySelector('.ds-popover');
        const rect = pop.getBoundingClientRect();
        return {
            value: host.value,
            expanded: host.shadowRoot.querySelector('.ds-trigger').getAttribute('aria-expanded'),
            open: !pop.hidden,
            rect: pop.hidden ? null : { x: rect.x, y: rect.y, right: rect.right, bottom: rect.bottom },
            dialogOpen: document.getElementById('wallet-settings-dialog')?.open === true,
            cashierOpen: document.getElementById('cashier-dialog')?.open === true
        };
    }, id);
}

async function triggerPoint(page, id) {
    return page.evaluate((selectId) => {
        const r = document.getElementById(selectId).shadowRoot.querySelector('.ds-trigger').getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    }, id);
}

async function optionPoint(page, id, needle) {
    return page.evaluate((selectId, text) => {
        const host = document.getElementById(selectId);
        const row = [...host.shadowRoot.querySelectorAll('.ds-option')]
            .find((el) => el.textContent.toLowerCase().includes(text.toLowerCase()));
        if (!row) return null;
        // A row near the end of a scrollable list can sit partly under the list's footer, so
        // its geometric centre is not a point a person could actually press. Scroll it into
        // view first -- exactly what a reader does -- then measure where it landed.
        row.scrollIntoView({ block: 'nearest' });
        const r = row.getBoundingClientRect();
        const x = r.x + r.width / 2;
        const y = r.y + r.height / 2;
        const hit = document.elementFromPoint(x, y);
        const pop = host.shadowRoot.querySelector('.ds-popover');
        return {
            x, y,
            row: { top: Math.round(r.top), bottom: Math.round(r.bottom), height: Math.round(r.height) },
            hit: hit ? `${hit.tagName.toLowerCase()}#${hit.id || ''}.${String(hit.className).split(' ')[0] || ''}` : null,
            pop: (() => { const b = pop.getBoundingClientRect(); return { top: Math.round(b.top), bottom: Math.round(b.bottom), scroll: Math.round(pop.querySelector('.ds-listbox')?.scrollTop || 0) }; })(),
            label: row.textContent.trim()
        };
    }, id, needle);
}

async function pickWithMouse(page, id, needle, label) {
    const before = await state(page, id);
    const trigger = await triggerPoint(page, id);
    await page.mouse.click(trigger.x, trigger.y);
    await wait(220);
    const opened = await state(page, id);
    check(opened.open && opened.expanded === 'true', `${label}: the list opens on a real click`, opened);

    // The list has to be on screen, not merely unhidden. This is the offset/clipped failure.
    const vw = await page.evaluate(() => window.innerWidth);
    const vh = await page.evaluate(() => window.innerHeight);
    check(Boolean(opened.rect) && opened.rect.x >= 0 && opened.rect.y >= 0
        && opened.rect.right <= vw + 1 && opened.rect.bottom <= vh + 1,
        `${label}: the list is inside the viewport`, opened.rect);

    const option = await optionPoint(page, id, needle);
    if (!option) { check(false, `${label}: option "${needle}" exists`, null); return; }
    console.log(`      row ${option.label} @ ${Math.round(option.x)},${Math.round(option.y)} hit=${option.hit} pop=${JSON.stringify(option.pop)} rowBox=${JSON.stringify(option.row)}`);
    await page.mouse.click(option.x, option.y);
    await wait(250);
    const selected = await state(page, id);
    check(selected.value !== before.value || selected.value === needle.toUpperCase() || selected.value === needle.toLowerCase(),
        `${label}: picking a row changes the value`, { before: before.value, after: selected.value });
    check(selected.open === false, `${label}: the list closes after picking`, selected);
    check(selected.dialogOpen || selected.cashierOpen, `${label}: the dialog stays open`, selected);
}

(async () => {
    const browser = await puppeteer.launch({ executablePath, headless: 'new', args: ['--no-sandbox'] });
    for (const viewport of [{ width: 1280, height: 1000, name: 'desktop' }, { width: 390, height: 844, name: 'phone' }]) {
        const page = await browser.newPage();
        await page.setViewport({ width: viewport.width, height: viewport.height });
        const errors = [];
        page.on('pageerror', (e) => errors.push(e.message));
        page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text().split('\n')[0]); });
        await page.evaluateOnNewDocument((token) => {
            try { sessionStorage.setItem('hoodbitsCasinoSession', token); } catch { /* ignore */ }
        }, TOKEN);

        await page.setRequestInterception(true);
        page.on('request', (request) => {
            const url = request.url();
            const json = (body) => request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
            if (url.split('?')[0] === BASE + '/account') {
                const html = fs.readFileSync('public/account.html', 'utf8')
                    .replace(/<script src="\/session-gate\.js"[^>]*><\/script>/g, '');
                return request.respond({ status: 200, contentType: 'text/html; charset=utf-8', headers: { 'Cache-Control': 'no-store' }, body: html });
            }
            // The cashier is behind the identity gate now: an unverified account gets the KYC
            // prompt instead of the dialog, so the stub has to answer as a verified one or this
            // script measures a dialog that was never meant to open.
            if (url.includes('/api/user/kyc')) return json({ status: 'verified' });
            if (url.includes('/api/user/wallet-settings')) return json(settings);
            if (url.includes('/api/user/balance')) return json({ balance: '500.00', demoBalance: '0.00', coins });
            if (url.includes('/api/user/payment-options')) return json(depositOptions);
            if (url.includes('/api/user/withdrawal-options')) return json({ assets, minimumUsd: 1, maximumUsd: 10000 });
            if (url.includes('/api/')) return json({});
            request.continue();
        });

        await page.goto(BASE + '/account', { waitUntil: 'domcontentloaded' });
        await wait(1400);
        await page.evaluate(() => document.getElementById('wallet-settings-open').click());
        await wait(1200);

        console.log(`\n--- wallet settings @ ${viewport.name} ---`);
        await pickWithMouse(page, 'wallet-default-deposit-coin', 'Solana', 'deposit coin');
        await pickWithMouse(page, 'wallet-default-withdraw-coin', 'Tether', 'withdraw coin');
        await pickWithMouse(page, 'wallet-default-network', 'Solana', 'network');
        const after = await page.evaluate(() => ({
            deposit: document.getElementById('wallet-default-deposit-coin').value,
            network: document.getElementById('wallet-default-network').value,
            dialogOpen: document.getElementById('wallet-settings-dialog').open
        }));
        check(after.network === 'solana', 'the network follows the deposit coin', after);
        check(after.dialogOpen, 'the settings dialog is still open after three picks', after);

        console.log(`\n--- cashier @ ${viewport.name} ---`);
        await page.evaluate(() => document.getElementById('wallet-settings-dialog').close());
        await page.evaluate(() => document.getElementById('header-wallet-btn').click());
        await wait(1000);
        if (await page.evaluate(() => document.getElementById('cashier-dialog')?.open === true)) {
            await pickWithMouse(page, 'cashier-deposit-currency', 'Ethereum', 'cashier deposit coin');
        } else {
            check(false, 'cashier opens from the header', null);
        }

        check(errors.length === 0, `${viewport.name}: no console errors`, [...new Set(errors)].slice(0, 5));
        await page.close();
    }

    await browser.close();
    console.log(failures ? `\n${failures} DROPDOWN CHECK(S) FAILED` : '\nALL DROPDOWN CHECKS PASSED');
    process.exit(failures ? 1 : 0);
})().catch((error) => { console.error(error); process.exit(1); });
