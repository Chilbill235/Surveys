const puppeteer = require('puppeteer-core');

const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const BASE = 'http://localhost:3101';
const TOKEN = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl';

const prizes = [
    { rank: 1, amount: 150 }, { rank: 2, amount: 100 }, { rank: 3, amount: 75 },
    { rank: 4, amount: 50 }, { rank: 5, amount: 40 }, { rank: 6, amount: 30 },
    { rank: 7, amount: 22.5 }, { rank: 8, amount: 15 }, { rank: 9, amount: 10 },
    { rank: 10, amount: 7.5 }
];
const end = new Date(Date.now() + 2 * 86400000 + 5 * 3600000).toISOString();
const entries = [
    { rank: 1, userId: 1, name: 'Nova', level: 12, points: 4820, wagered: 4820, bets: 120, prize: 150 },
    { rank: 2, userId: 2, name: 'Rook', level: 9, points: 3110, wagered: 3110, bets: 80, prize: 100 },
    { rank: 3, userId: 3, name: 'You', level: 5, points: 250, wagered: 250, bets: 6, prize: 75 }
];
const leaderboard = {
    period: {
        key: '2026-11-30', start: '2026-11-30T00:00:00.000Z', end,
        prizePool: 500, pointsPerDollar: 1, prizes, players: 42, endsInMs: 2 * 86400000
    },
    entries,
    me: { rank: 3, userId: 3, name: 'You', level: 5, points: 250, wagered: 250, bets: 6, prize: 75 },
    lastSettled: {
        periodKey: '2026-11-23', prizePool: 500, totalPoints: 9000, winners: 2,
        settledAt: '2026-11-30T00:00:05.000Z',
        entries: [
            { rank: 1, points: 6000, prize: 150, name: 'Nova', level: 12 },
            { rank: 2, points: 3000, prize: 100, name: 'Rook', level: 9 }
        ]
    }
};
const rewards = {
    items: [
        { type: 'instant_rakeback', label: 'Instant Rakeback', pending: 0.42, claimable: true, remainingMs: 0 },
        { type: 'weekly_rakeback', label: 'Weekly Rakeback', pending: 1.1, claimable: false, remainingMs: 3600000 }
    ]
};

function isLeaderboard(url) {
    return url.includes('/api/leaderboard') || url.includes('/api/user/leaderboard');
}

(async () => {
    const browser = await puppeteer.launch({
        executablePath: CHROME,
        headless: 'new',
        args: ['--no-sandbox', '--disable-dev-shm-usage']
    });
    const page = await browser.newPage();
    await page.setViewport({ width: 1440, height: 1000 });
    const errors = [];
    page.on('console', (msg) => { if (msg.type() === 'error') errors.push(msg.text()); });
    page.on('pageerror', (err) => errors.push('pageerror: ' + err.message));

    await page.evaluateOnNewDocument((token) => {
        try { sessionStorage.setItem('hoodbitsCasinoSession', token); } catch { /* ignore */ }
    }, TOKEN);

    await page.setRequestInterception(true);
    page.on('request', (req) => {
        const url = req.url();
        if (isLeaderboard(url)) {
            return req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(leaderboard) });
        }
        if (url.includes('/api/user/rewards')) {
            return req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(rewards) });
        }
        if (url.includes('/api/casino/games')) {
            return req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ games: [] }) });
        }
        if (url.includes('/api/casino/live-bets')) {
            return req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ bets: [] }) });
        }
        if (url.includes('/api/')) {
            return req.respond({ status: 200, contentType: 'application/json', body: '{}' });
        }
        req.continue();
    });

    const results = [];
    const check = (ok, label, extra) => results.push({ ok, label, extra });

    // ---------------------------------------------------------- /leaderboard
    await page.goto(BASE + '/leaderboard', { waitUntil: 'domcontentloaded' });
    await new Promise((r) => setTimeout(r, 1000));
    const board = await page.evaluate(() => ({
        title: document.getElementById('lb-title')?.textContent,
        pool: document.getElementById('lb-pool')?.textContent,
        ends: document.getElementById('lb-ends')?.textContent,
        rank: document.getElementById('lb-rank')?.textContent,
        prizeChips: document.querySelectorAll('#lb-prizes .lb-prize').length,
        rows: document.querySelectorAll('#lb-rows .lb-row').length,
        firstRow: document.querySelector('#lb-rows .lb-row')?.textContent.replace(/\s+/g, ' ').trim(),
        meRow: document.querySelector('#lb-rows .lb-row.is-me')?.textContent.replace(/\s+/g, ' ').trim(),
        lastHidden: document.getElementById('lb-last')?.hidden,
        lastRows: document.querySelectorAll('#lb-last .lb-last-row').length,
        rewardsTrigger: Boolean(document.getElementById('rewards-trigger')),
        gap: document.getElementById('lb-next')?.textContent,
        pageClass: document.querySelector('#casino-root > div')?.className
    }));
    check(board.title === '$500 Weekly Race', 'leaderboard title shows the configured pool', board.title);
    check(board.pool === '$500', 'leaderboard pool is $500', board.pool);
    check(/^\d+d \d+h$/.test(board.ends || ''), 'leaderboard ends-in is a real countdown', board.ends);
    check(board.rank === '#3', 'leaderboard shows the reader rank', board.rank);
    check(board.prizeChips === 10, 'leaderboard renders all ten prizes', String(board.prizeChips));
    check(board.rows === 3, 'leaderboard renders the ranked entries', String(board.rows));
    check(/Nova/.test(board.firstRow || ''), 'leaderboard first row is the top player', board.firstRow);
    check(Boolean(board.meRow), 'leaderboard marks the reader row', board.meRow);
    check(board.lastHidden === false && board.lastRows === 2, 'leaderboard shows last week payouts', JSON.stringify({ hidden: board.lastHidden, rows: board.lastRows }));
    check(board.rewardsTrigger === true, 'leaderboard has the rewards popover', String(board.rewardsTrigger));
    check(/more points to pass #2/.test(board.gap || ''), 'leaderboard says how far the reader is from the next place', board.gap);

    // ------------------------------------------------------ /account/rewards
    await page.goto(BASE + '/account/rewards', { waitUntil: 'domcontentloaded' });
    await new Promise((r) => setTimeout(r, 1200));
    const account = await page.evaluate(() => {
        const active = document.querySelector('.account-tab.is-active');
        const panel = document.getElementById('account-panel-rewards');
        return {
            urlPath: window.location.pathname,
            activeTab: active?.dataset.accountTab,
            panelVisible: panel ? !panel.hidden : null,
            cards: document.querySelectorAll('#account-rewards-grid .account-reward-card').length,
            claimReady: document.querySelectorAll('#account-rewards-grid .account-reward-claim-btn.is-ready').length,
            raceTitle: document.getElementById('account-race-title')?.textContent,
            raceEnds: document.getElementById('account-race-ends')?.textContent,
            raceRank: document.getElementById('account-race-rank')?.textContent,
            racePoints: document.getElementById('account-race-points')?.textContent,
            racePool: document.getElementById('account-race-pool')?.textContent,
            rewardsAllHref: document.getElementById('rewards-all-btn')?.getAttribute('href'),
            rewardsAllText: document.getElementById('rewards-all-btn')?.textContent
        };
    });
    check(account.activeTab === 'rewards', '/account/rewards opens the Rewards tab', account.activeTab);
    check(account.panelVisible === true, '/account/rewards renders the rewards panel', String(account.panelVisible));
    check(account.cards === 2, '/account/rewards renders the reward cards', String(account.cards));
    check(account.claimReady === 1, '/account/rewards marks the claimable reward', String(account.claimReady));
    check(account.raceTitle === '$500 Weekly Race', 'rewards race summary shows the pool', account.raceTitle);
    check(/^\d+d \d+h$/.test(account.raceEnds || ''), 'rewards race summary counts down', account.raceEnds);
    check(account.raceRank === '#3' && account.racePoints === '250', 'rewards race summary shows the reader place', JSON.stringify({ rank: account.raceRank, points: account.racePoints }));
    check(account.rewardsAllHref === '/account/rewards' && account.rewardsAllText === 'All Rewards', 'rewards popover footer says All Rewards and lands on the page', JSON.stringify({ href: account.rewardsAllHref, text: account.rewardsAllText }));

    // ------------------------------------------------------------------- /
    await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    await new Promise((r) => setTimeout(r, 1200));
    const home = await page.evaluate(() => ({
        href: document.getElementById('home-weekly-race')?.getAttribute('href'),
        prize: document.getElementById('home-race-prize')?.textContent,
        ends: document.getElementById('home-race-ends')?.textContent,
        rank: document.getElementById('home-race-rank')?.textContent,
        rewardsLink: document.querySelector('.casino-promo-rewards')?.getAttribute('href'),
        footer: document.querySelector('.site-footer a[href="/leaderboard"]')?.getAttribute('href')
    }));
    check(home.href === '/leaderboard', 'home race card links to /leaderboard', home.href);
    check(home.prize === '$500 Weekly Race', 'home race card shows the real pool', home.prize);
    check(/^Ends in \d+d \d+h$/.test(home.ends || ''), 'home race card counts down for real', home.ends);
    check(home.rank === 'You #3', 'home race card shows the real rank', home.rank);
    check(home.rewardsLink === '/account/rewards', 'home rewards card links to /account/rewards', home.rewardsLink);
    check(home.footer === '/leaderboard', 'footer has a leaderboard link', home.footer);

    // ------------------------------------------------- /casino/originals lobby
    await page.goto(BASE + '/casino/originals', { waitUntil: 'domcontentloaded' });
    await new Promise((r) => setTimeout(r, 1200));
    const lobby = await page.evaluate(() => ({
        strip: document.querySelector('.casino-race')?.getAttribute('href'),
        title: document.getElementById('lobby-race-title')?.textContent,
        ends: document.getElementById('lobby-race-ends')?.textContent,
        rank: document.getElementById('lobby-race-rank')?.textContent,
        drawer: document.querySelector('.site-sidebar-links a[href="/leaderboard"]')?.textContent.trim(),
        rail: document.querySelector('.site-sidebar-rail-link[href="/leaderboard"]')?.getAttribute('aria-label')
    }));
    check(lobby.strip === '/leaderboard', 'lobby race strip links to /leaderboard', lobby.strip);
    check(lobby.title === '$500 Weekly Race', 'lobby race strip shows the pool', lobby.title);
    check(/^\d+d \d+h$/.test(lobby.ends || ''), 'lobby race strip counts down', lobby.ends);
    check(lobby.rank === '#3', 'lobby race strip shows the reader place', lobby.rank);
    check(Boolean(lobby.drawer), 'sidebar drawer has a weekly race link', lobby.drawer);
    check(lobby.rail === 'Weekly race', 'sidebar rail has a weekly race link', lobby.rail);

    // ------------------------------------------- a game page: race + table limits
    await page.goto(BASE + '/casino/originals/dice', { waitUntil: 'domcontentloaded' });
    await new Promise((r) => setTimeout(r, 1000));
    const dice = await page.evaluate(() => ({
        strip: document.querySelector('.casino-game-page .casino-race')?.getAttribute('href'),
        stripTitle: document.getElementById('lobby-race-title')?.textContent,
        limits: document.querySelector('.casino-bet-limits')?.textContent,
        max: document.querySelector('.casino-bet-input')?.getAttribute('max'),
        min: document.querySelector('.casino-bet-input')?.getAttribute('min'),
        maxChip: (() => {
            const chip = Array.from(document.querySelectorAll('.casino-chip')).find((b) => b.textContent === 'Max');
            if (!chip) return null;
            chip.click();
            return document.querySelector('.casino-bet-input')?.value;
        })()
    }));
    check(dice.strip === '/leaderboard', 'a game page shows the race strip', dice.strip);
    check(dice.stripTitle === '$500 Weekly Race', 'the game page race strip shows the pool', dice.stripTitle);
    check(/Max bet \$5,000/.test(dice.limits || '') && /Max win \$10,000/.test(dice.limits || ''), 'the bet panel states the 5,000/10,000 limits', dice.limits);
    check(dice.max === '5000' && dice.min === '0.1', 'the bet input carries the server limits', JSON.stringify({ min: dice.min, max: dice.max }));
    check(Number(dice.maxChip) <= 5000, 'the Max chip never fills in more than 5,000', dice.maxChip);

    await page.goto(BASE + '/casino/originals/auto_roulette', { waitUntil: 'domcontentloaded' });
    await new Promise((r) => setTimeout(r, 1000));
    const ar = await page.evaluate(() => ({
        max: document.getElementById('ar-amount')?.getAttribute('max'),
        limits: document.querySelector('.ar-bet-limits')?.textContent,
        raceHref: document.querySelector('.ar-race-btn')?.getAttribute('href')
    }));
    check(ar.max === '5000', 'auto roulette caps the bet at 5,000', ar.max);
    check(/Max bet \$5,000/.test(ar.limits || '') && /Max win \$10,000/.test(ar.limits || ''), 'auto roulette states the table limits', ar.limits);
    check(ar.raceHref === '/leaderboard', 'auto roulette links to the weekly race', ar.raceHref);

    // ---------------------------------------------------------- account menu
    await page.goto(BASE + '/account', { waitUntil: 'domcontentloaded' });
    await new Promise((r) => setTimeout(r, 1000));
    await page.evaluate(() => document.getElementById('account-menu-trigger')?.click());
    const menu = await page.evaluate(() => {
        const item = document.getElementById('account-menu-leaderboard');
        return { href: item?.getAttribute('href'), label: item?.textContent?.trim() };
    });
    check(menu.href === '/leaderboard' && menu.label === 'Leaderboard', 'account menu links to the leaderboard', JSON.stringify(menu));

    for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'} ${r.label}${r.ok ? '' : ' -> ' + r.extra}`);
    console.log('CONSOLE ERRORS:', errors.length ? JSON.stringify(errors.slice(0, 10), null, 1) : 'none');
    await browser.close();
    process.exit(results.every((r) => r.ok) ? 0 : 1);
})().catch((error) => {
    console.error('SCRIPT FAILED', error);
    process.exit(1);
});
