const fs = require('fs');
const puppeteer = require('puppeteer-core');

const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const BASE = 'http://localhost:3101';
const TOKEN = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl';

const PROBE = () => {
    const rail = document.querySelector('.site-sidebar-rail');
    const overlay = document.getElementById('site-sidebar-overlay');
    const sidebar = document.getElementById('site-sidebar');
    const trigger = document.querySelector('.site-sidebar-trigger');
    if (!rail || !overlay || !sidebar || !trigger) return null;
    const railStyle = getComputedStyle(rail);
    const sidebarStyle = getComputedStyle(sidebar);
    const bodyStyle = getComputedStyle(document.body);
    const brand = document.querySelector('.brand');
    return {
        bodyClass: document.body.className,
        paddingLeft: parseFloat(bodyStyle.paddingLeft),
        railWidth: Math.round(rail.getBoundingClientRect().width),
        railZ: railStyle.zIndex,
        railBackground: railStyle.backgroundColor,
        overlayHidden: overlay.hidden,
        overlayOpen: overlay.classList.contains('is-open'),
        sidebarWidth: Math.round(sidebar.getBoundingClientRect().width),
        sidebarTransform: sidebarStyle.transform,
        sidebarBackground: sidebarStyle.backgroundImage,
        sidebarRadius: sidebarStyle.borderRightLeftRadius || sidebarStyle.borderRadius,
        triggerInRailHead: Boolean(rail.querySelector('.site-sidebar-rail-head .site-sidebar-trigger')),
        triggerLabel: trigger.getAttribute('aria-label'),
        brandLeft: brand ? Math.round(brand.getBoundingClientRect().left) : null,
        mainTop: Math.round((document.querySelector('main') || document.body).getBoundingClientRect().top)
    };
};

async function setup(browser) {
    const page = await browser.newPage();
    await page.setViewport({ width: 1440, height: 1000 });
    await page.evaluateOnNewDocument((token) => {
        try { sessionStorage.setItem('hoodbitsCasinoSession', token); } catch { /* ignore */ }
    }, TOKEN);
    await page.setRequestInterception(true);
    page.on('request', (request) => {
        const url = request.url();
        if (url === BASE + '/account') {
            const html = fs.readFileSync('public/account.html', 'utf8')
                .replace(/<script src="\/session-gate\.js"[^>]*><\/script>/g, '');
            return request.respond({ status: 200, contentType: 'text/html', headers: { 'Cache-Control': 'no-store' }, body: html });
        }
        if (url.includes('/api/')) {
            return request.respond({ status: 200, contentType: 'application/json', body: '{}' });
        }
        request.continue();
    });
    return page;
}

(async () => {
    const browser = await puppeteer.launch({
        executablePath: CHROME,
        headless: 'new',
        args: ['--no-sandbox', '--disable-dev-shm-usage']
    });
    const results = [];
    const check = (ok, label, extra) => results.push({ ok, label, extra });

    const home = await setup(browser);
    await home.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    await new Promise((resolve) => setTimeout(resolve, 1600));
    const homeState = await home.evaluate(PROBE);

    check(Boolean(homeState), 'the home page builds a sidebar');
    check(/site-sidebar-enabled/.test(homeState.bodyClass), 'the home page enables the shared sidebar', homeState.bodyClass);
    check(!/site-sidebar-expanded/.test(homeState.bodyClass), 'the home sidebar does not force itself expanded', homeState.bodyClass);
    check(homeState.overlayHidden === true && homeState.overlayOpen === false, 'the home drawer starts closed', JSON.stringify({ hidden: homeState.overlayHidden, open: homeState.overlayOpen }));
    check(homeState.paddingLeft === 64, 'the home page reserves only the rail, not the panel', homeState.paddingLeft);
    check(homeState.railWidth === 64, 'the home rail is 64px wide', homeState.railWidth);
    check(homeState.triggerInRailHead, 'the home menu button lives in the rail head');
    check(homeState.triggerLabel === 'Expand navigation', 'the home menu button is closed-state', homeState.triggerLabel);

    const account = await setup(browser);
    await account.goto(BASE + '/account', { waitUntil: 'domcontentloaded' });
    await new Promise((resolve) => setTimeout(resolve, 1600));
    const accountState = await account.evaluate(PROBE);
    check(Boolean(accountState), 'the account page builds a sidebar');

    const keys = ['paddingLeft', 'railWidth', 'railBackground', 'overlayHidden', 'overlayOpen', 'sidebarWidth', 'sidebarTransform', 'sidebarBackground', 'triggerInRailHead', 'triggerLabel'];
    for (const key of keys) {
        check(homeState[key] === accountState[key], `home and account agree on ${key}`, JSON.stringify({ home: homeState[key], account: accountState[key] }));
    }
    check(homeState.brandLeft === accountState.brandLeft, 'the content starts at the same x on both pages', JSON.stringify({ home: homeState.brandLeft, account: accountState.brandLeft }));

    // Open the drawer on each and compare the open state too.
    for (const [name, page, state] of [['home', home, homeState], ['account', account, accountState]]) {
        // A background tab has its requestAnimationFrame paused, and the drawer adds its open
        // class on the next frame. Bring the page forward so the click is measured the way a
        // reader would see it.
        await page.bringToFront();
        await page.evaluate(() => document.querySelector('.site-sidebar-trigger').click());
        await new Promise((resolve) => setTimeout(resolve, 500));
        const open = await page.evaluate(() => {
            const overlay = document.getElementById('site-sidebar-overlay');
            const sidebar = document.getElementById('site-sidebar');
            const backdrop = overlay.querySelector('.site-sidebar-backdrop');
            return {
                open: overlay.classList.contains('is-open'),
                hidden: overlay.hidden,
                cls: overlay.className,
                body: document.body.className,
                backdropOpacity: getComputedStyle(backdrop).opacity,
                transform: getComputedStyle(sidebar).transform,
                closeVisible: getComputedStyle(overlay.querySelector('.site-sidebar-close')).display !== 'none',
                transition: getComputedStyle(sidebar).transitionDuration
            };
        });
        check(open.open === true && open.hidden === false, `the ${name} drawer opens`, JSON.stringify(open));
        check(open.backdropOpacity === '1', `the ${name} drawer dims the page behind it`, open.backdropOpacity);
        check(open.transform === 'none' || /matrix\(1, 0, 0, 1, 0, 0\)/.test(open.transform), `the ${name} panel slides into place`, open.transform);
        check(open.closeVisible === true, `the ${name} drawer has a close control`);
        check(!/^0s/.test(open.transition || ''), `the ${name} drawer animates`, open.transition);
        if (name === 'home') await page.screenshot({ path: '_shots/home-sidebar-open.png' });
        else await page.screenshot({ path: '_shots/account-sidebar-open.png' });
    }

    await home.evaluate(() => document.querySelector('.site-sidebar-close').click());
    await new Promise((resolve) => setTimeout(resolve, 450));
    await home.screenshot({ path: '_shots/home-sidebar-closed.png' });

    // Phone parity: the rail is hidden and the button moves into the header on both pages.
    const mobile = {};
    for (const [name, path] of [['home', '/'], ['account', '/account']]) {
        const page = await setup(browser);
        await page.setViewport({ width: 390, height: 844 });
        await page.goto(BASE + path, { waitUntil: 'domcontentloaded' });
        await new Promise((resolve) => setTimeout(resolve, 1200));
        mobile[name] = await page.evaluate(() => {
            const rail = document.querySelector('.site-sidebar-rail');
            const trigger = document.querySelector('.site-sidebar-trigger');
            const overlay = document.getElementById('site-sidebar-overlay');
            return {
                railDisplay: getComputedStyle(rail).display,
                triggerInHeader: Boolean(trigger.closest('.topbar')),
                triggerLabel: trigger.getAttribute('aria-label'),
                overlayHidden: overlay.hidden,
                paddingLeft: parseFloat(getComputedStyle(document.body).paddingLeft)
            };
        });
        await page.close();
    }
    for (const key of ['railDisplay', 'triggerInHeader', 'triggerLabel', 'overlayHidden', 'paddingLeft']) {
        check(mobile.home[key] === mobile.account[key], `home and account agree on the phone layout (${key})`, JSON.stringify({ home: mobile.home[key], account: mobile.account[key] }));
    }
    check(mobile.home.overlayHidden === true && mobile.home.triggerInHeader === true, 'the phone drawer starts closed behind a header button', JSON.stringify(mobile.home));

    // Motion, with the operating system asking for it.
    const motion = await setup(browser);
    await motion.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'no-preference' }]);
    await motion.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    await new Promise((resolve) => setTimeout(resolve, 700));
    const motionState = await motion.evaluate(() => {
        const lobby = document.querySelector('.casino-lobby');
        const sidebar = document.getElementById('site-sidebar');
        const tile = document.querySelector('.casino-tile');
        return {
            lobbyAnimation: getComputedStyle(lobby).animationName,
            lobbyDuration: getComputedStyle(lobby).animationDuration,
            sidebarDuration: getComputedStyle(sidebar).transitionDuration,
            tileAnimation: tile ? getComputedStyle(tile).animationName : null,
            bandAnimation: getComputedStyle(document.querySelector('.casino-lobby > *')).animationName,
            smoothScroll: getComputedStyle(document.documentElement).scrollBehavior,
            viewTransition: typeof document.startViewTransition === 'function'
        };
    });
    check(/hb-enter/.test(motionState.lobbyAnimation || ''), 'the lobby uses the shared entrance animation', motionState.lobbyAnimation);
    check(!/^0s/.test(motionState.lobbyDuration || '0s'), 'the entrance has a real duration', motionState.lobbyDuration);
    check(/0\.36s/.test(motionState.sidebarDuration || ''), 'the drawer uses the shared glide', motionState.sidebarDuration);
    check(/hb-enter/.test(motionState.bandAnimation || ''), 'the lobby bands follow one another in', motionState.bandAnimation);
    check(motionState.smoothScroll === 'smooth', 'scrolling is smooth where motion is allowed', motionState.smoothScroll);

    const calm = await setup(browser);
    await calm.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }]);
    await calm.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    await new Promise((resolve) => setTimeout(resolve, 500));
    const calmState = await calm.evaluate(() => ({
        lobbyDuration: getComputedStyle(document.querySelector('.casino-lobby')).animationDuration,
        sidebarDuration: getComputedStyle(document.getElementById('site-sidebar')).transitionDuration,
        scroll: getComputedStyle(document.documentElement).scrollBehavior
    }));
    check(parseFloat(calmState.lobbyDuration) < 0.01, 'reduced motion turns the entrance off', calmState.lobbyDuration);
    check(parseFloat(calmState.sidebarDuration) < 0.01, 'reduced motion turns the drawer transition off', calmState.sidebarDuration);
    check(calmState.scroll === 'auto', 'reduced motion turns smooth scrolling off', calmState.scroll);

    for (const result of results) console.log(`${result.ok ? 'PASS' : 'FAIL'} ${result.label}${result.ok ? '' : ' -> ' + JSON.stringify(result.extra)}`);
    await browser.close();
    process.exit(results.every((result) => result.ok) ? 0 : 1);
})().catch((error) => {
    console.error('SIDEBAR CHECK FAILED', error);
    process.exit(1);
});
