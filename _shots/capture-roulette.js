/* Visual + behaviour capture for the Auto Roulette table and home lobby.
   Runs against a local server with API responses stubbed, so the table renders
   signed-in without touching the database. */
const puppeteer = require('puppeteer-core');

const BASE = process.env.BASE || 'http://127.0.0.1:3101';
const OUT = __dirname;

const recent = [
    { id: 100, number: 36 }, { id: 99, number: 8 }, { id: 98, number: 27 },
    { id: 97, number: 12 }, { id: 96, number: 5 }, { id: 95, number: 10 }
];
const stats = {
    red: { players: 0, wagered: 0 },
    green: { players: 0, wagered: 0 },
    black: { players: 0, wagered: 0 }
};

let table = {
    roundId: 201,
    phase: 'betting',
    closesInMs: 6810,
    endsInMs: 14810,
    resultNumber: null,
    serverSeedHash: 'c2da34db18f4cdac25d4b9d9d8a2f8e5c2da34db18f4cdac',
    serverSeed: null,
    balance: '52.40',
    recent,
    betStats: stats
};

(async () => {
    const browser = await puppeteer.launch({
        headless: 'new',
        executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe',
        args: ['--no-sandbox', '--disable-dev-shm-usage']
    });
    const page = await browser.newPage();
    await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1 });
    await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'no-preference' }]);
    await page.setRequestInterception(true);
    page.on('request', (request) => {
        const url = request.url();
        if (!url.includes('/api/')) return request.continue();
        const json = (body) => request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
        if (url.includes('/user/balance')) return json({ balance: '52.40', demoBalance: '0' });
        if (url.includes('/user/level')) return json({
            level: 3, xp: 720, progressPercent: 44, xpToNextLevel: 900, progressXp: 720,
            progressMax: 1600, lifetimeXp: 1420, levelsInTier: 5, levelInTier: 3,
            tier: 'Coin Flipper', tierColor: '#e8e8e8'
        });
        if (url.includes('/user/profile')) return json({ displayName: 'Green_Hood63', email: 'green@example.com', avatarData: null });
        if (url.includes('/user/casino/auto-roulette')) return json(table);
        if (url.includes('/api/casino/games')) return json({ games: [
            { slug: 'dice', name: 'Dice' }, { slug: 'coinflip', name: 'Coinflip' },
            { slug: 'limbo', name: 'Limbo' }, { slug: 'crash', name: 'Crash' },
            { slug: 'plinko', name: 'Plinko' }, { slug: 'slots', name: 'Slots' },
            { slug: 'roulette', name: 'Roulette' }, { slug: 'wheel', name: 'Wheel' },
            { slug: 'rps', name: 'Rock Paper Scissors' }
        ] });
        if (url.includes('/casino/live-bets')) return json({ bets: [] });
        return json({});
    });

    await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
    await page.evaluate(() => sessionStorage.setItem('hoodbitsCasinoSession', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl'));
    await page.goto(`${BASE}/casino/originals/auto_roulette`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#ar-reel-track .ar-tile', { timeout: 15000 });
    await new Promise(r => setTimeout(r, 900));
    await page.screenshot({ path: `${OUT}/ar-betting.png` });

    const read = () => page.evaluate(() => {
        const track = document.getElementById('ar-reel-track');
        const bar = document.getElementById('ar-glowing-bar');
        const pointer = document.getElementById('ar-center-pointer');
        const status = document.getElementById('ar-status-label');
        const countdown = document.getElementById('ar-countdown');
        const winner = document.querySelector('.ar-tile.is-winner');
        return {
            transform: track ? track.style.transform : null,
            barHidden: bar ? bar.hidden : null,
            pointerHidden: pointer ? pointer.hidden : null,
            status: status ? status.textContent : null,
            countdown: countdown ? countdown.textContent : null,
            countdownHidden: countdown ? countdown.hidden : null,
            winner: winner ? winner.dataset.number : null,
            countdownColor: countdown ? getComputedStyle(countdown).color : null,
            countdownFontSize: countdown ? getComputedStyle(countdown).fontSize : null
        };
    });
    console.log('BETTING', JSON.stringify(await read()));

    // The clock's only two betting states: white with time, red in the last five.
    table = { ...table, closesInMs: 3900 };
    await new Promise(r => setTimeout(r, 1400));
    console.log('URGENT', JSON.stringify(await read()));
    await page.screenshot({ path: `${OUT}/ar-urgent.png` });
    table = { ...table, closesInMs: 6810 };

    // The wheel starts spinning.
    table = { ...table, phase: 'spinning', closesInMs: 0, endsInMs: 7200, resultNumber: 8, serverSeed: 'f'.repeat(64) };
    await new Promise(r => setTimeout(r, 2500));
    await page.screenshot({ path: `${OUT}/ar-spinning.png` });
    console.log('SPINNING', JSON.stringify(await read()));

    await new Promise(r => setTimeout(r, 5200));
    await page.screenshot({ path: `${OUT}/ar-landed.png` });
    const landed = await read();
    console.log('LANDED', JSON.stringify(landed));

    // Next round opens: the strip must not jump back to zero and the guide must stay off.
    table = { ...table, roundId: 202, phase: 'betting', closesInMs: 12000, endsInMs: 20000, resultNumber: null, recent: [{ id: 201, number: 8 }, ...recent] };
    await new Promise(r => setTimeout(r, 1600));
    const next = await read();
    console.log('NEXT_ROUND', JSON.stringify(next));
    await page.screenshot({ path: `${OUT}/ar-next-round.png` });

    // Home lobby.
    await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
    await new Promise(r => setTimeout(r, 1600));
    await page.screenshot({ path: `${OUT}/home-new.png`, fullPage: false });
    const home = await page.evaluate(() => ({
        promo: document.querySelector('.casino-promo-fairness strong')?.textContent,
        cards: Array.from(document.querySelectorAll('#casino-preview-grid .casino-tile-name')).map(n => n.textContent),
        gift: Boolean(document.querySelector('.header-gift'))
    }));
    console.log('HOME', JSON.stringify(home));

    await browser.close();
})().catch((error) => { console.error(error); process.exit(1); });
