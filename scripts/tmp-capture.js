const puppeteer = require('puppeteer-core');
const TOKEN = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const coins = [
  { code: 'BTC', label: 'BTC', symbol: 'BTC', amount: '0.25', fiatAmount: '250.00' },
  { code: 'ETH', label: 'ETH', symbol: 'ETH', amount: '1.5', fiatAmount: '250.00' }
];

(async () => {
  const browser = await puppeteer.launch({ executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe', headless: 'new', args: ['--no-sandbox'] });
  for (const [route, tag] of [['/', 'home'], ['/casino/originals', 'lobby'], ['/account', 'account']]) {
    for (const [w, h, name] of [[1386, 700, 'desktop'], [390, 844, 'phone']]) {
      const page = await browser.newPage();
      await page.setViewport({ width: w, height: h });
      await page.evaluateOnNewDocument((t) => { try { sessionStorage.setItem('hoodbitsCasinoSession', t); } catch {} }, TOKEN);
      await page.setRequestInterception(true);
      page.on('request', (r) => {
        const u = r.url(); const j = (b) => r.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(b) });
        if (u.includes('/api/casino/games') || u.includes('/api/casino/live-bets') || u.includes('/api/leaderboard')) return r.continue();
        if (u.includes('/api/user/level')) return j({ level: 5, progressPercent: 67.07, maxLevel: 100, tier: 'Gold', xp: 670, progressXp: 670, progressMax: 1000, xpToNextLevel: 330, levelsInTier: 10, levelInTier: 5 });
        if (u.includes('/api/user/profile')) return j({ id: 5, username: 'Green_Hood63', displayName: 'Green_Hood63' });
        if (u.includes('/api/user/balance')) return j({ balance: '500.00', demoBalance: '0', coins });
        if (u.includes('/api/user/wallet-settings')) return j({ showFiatValues: true, defaultDepositCoin: 'BTC', defaultWithdrawCoin: 'ETH', defaultNetwork: 'bitcoin' });
        if (u.includes('/api/user/payment-options')) return j({ cryptoAvailable: true, callbacksReachable: true, cryptoCurrencies: ['BTC', 'ETH'], minimums: {}, assets: [] });
        if (u.includes('/api/user/tips')) return j({ rows: [{ direction: 'sent', counterparty: 'PocketRocket', amount: '10', createdAt: new Date().toISOString() }] });
        if (u.includes('/api/')) return j({});
        r.continue();
      });
      await page.goto('http://localhost:3001' + route, { waitUntil: 'domcontentloaded' });
      await wait(1500);
      await page.screenshot({ path: `_shots/ui-${tag}-${name}.png`, clip: { x: 0, y: 0, width: w, height: Math.min(h, 340) } });
      if (route === '/account' && name === 'desktop') {
        await page.evaluate(() => document.getElementById('header-wallet-btn').click());
        await wait(800);
        await page.screenshot({ path: '_shots/ui-cashier-deposit.png' });
        await page.evaluate(() => document.getElementById('cashier-tab-tip').click());
        await wait(500);
        await page.screenshot({ path: '_shots/ui-cashier-tip.png' });
      }
      await page.close();
    }
  }
  await browser.close();
})();
