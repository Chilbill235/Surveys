const puppeteer = require('puppeteer-core');
(async () => {
  const browser = await puppeteer.launch({ executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe', headless: 'new', args: ['--no-sandbox'] });
  const page = await browser.newPage();
  await page.setViewport({ width: 1440, height: 1000 });
  page.on('pageerror', e => console.log('PAGEERROR', e.message));
  await page.goto('http://localhost:3101/', { waitUntil: 'domcontentloaded' });
  await new Promise(r => setTimeout(r, 1500));
  console.log(await page.evaluate(() => ({
    triggers: document.querySelectorAll('.site-sidebar-trigger').length,
    overlays: document.querySelectorAll('#site-sidebar-overlay').length,
    scripts: [...document.scripts].map(s => s.src).filter(s => s.includes('sidebar')),
    classes: document.body.className
  })));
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
