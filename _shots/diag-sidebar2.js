const puppeteer = require('puppeteer-core');
(async () => {
  const browser = await puppeteer.launch({ executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe', headless: 'new', args: ['--no-sandbox'] });
  const page = await browser.newPage();
  await page.setViewport({ width: 1440, height: 1000 });
  await page.evaluateOnNewDocument(() => { try { sessionStorage.setItem('hoodbitsCasinoSession', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl'); } catch {} });
  await page.setRequestInterception(true);
  page.on('request', r => {
    const u = r.url();
    if (u.includes('/api/')) return r.respond({ status: 200, contentType: 'application/json', body: '{}' });
    r.continue();
  });
  page.on('pageerror', e => console.log('PAGEERROR', e.message));
  await page.goto('http://localhost:3101/', { waitUntil: 'domcontentloaded' });
  await new Promise(r => setTimeout(r, 1600));
  console.log('before', await page.evaluate(() => {
    const o = document.getElementById('site-sidebar-overlay');
    return { hidden: o.hidden, triggers: document.querySelectorAll('.site-sidebar-trigger').length, expanded: document.body.classList.contains('site-sidebar-expanded') };
  }));
  await page.evaluate(() => document.querySelector('.site-sidebar-trigger').click());
  for (const ms of [0, 50, 250, 600]) {
    await new Promise(r => setTimeout(r, ms));
    console.log(ms, await page.evaluate(() => {
      const o = document.getElementById('site-sidebar-overlay');
      return { open: o.classList.contains('is-open'), hidden: o.hidden, cls: o.className, body: document.body.className };
    }));
  }
  await browser.close();
})();
