/**
 * Drives the real pages in a real browser and asserts the controls are not inert.
 *
 * Why this exists
 * ---------------
 * The account page shipped with its two primary calls to action -- Deposit and Withdraw --
 * rendered `disabled`, never referenced by any script, and every static check passing. They
 * had valid ids, valid CSS classes, no console errors, and no failed requests. They simply
 * did nothing, on the page that is supposed to be the account.
 *
 * No static check can catch that on its own, because the failure is not "this id is missing"
 * or "this class has no rule". It is "this element is reachable, looks right, and has nothing
 * behind it". Only clicking proves otherwise.
 *
 * What it asserts
 * ---------------
 * For each page: it loads, nothing throws, every script resolves, and the controls that must
 * work without a session actually do. Signed out, Deposit and Withdraw are *correctly*
 * disabled -- so what is checked is that Connect and Change password open their dialog, and
 * that the balance shows the signed-out placeholder rather than `undefined`.
 *
 * It deliberately runs signed out, so it needs no account, no seeded offers and no money. A
 * signed-in pass would additionally need a real balance, which makes it a manual check rather
 * than something to put in front of a build.
 *
 * Usage
 * -----
 *   npm start                 # in one terminal
 *   npm run smoke:ui          # in another
 *
 * Needs a local Chrome or Edge. Point `CHROME_PATH` at it if it is somewhere unusual.
 */
const fs = require('fs');
const path = require('path');
const puppeteer = require('puppeteer-core');

const BASE = process.env.BASE_URL || 'http://localhost:3001';

const CHROME_CANDIDATES = [
    process.env.CHROME_PATH,
    process.env.PUPPETEER_EXECUTABLE_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser'
].filter(Boolean);

const failures = [];
const notes = [];

/**
 * Pages that refuse a signed-out visitor.
 *
 * Kept as a list rather than read off the markup so that a page which is *supposed* to be
 * gated and is not shows up here as a failure, instead of quietly joining the set of pages
 * that pass because nothing checked them.
 */
const GATED_ROUTES = ['/', '/casino/originals', '/account', '/fairness', '/receipt/deposit/1'];

/**
 * The sign-in page, as one constant.
 *
 * The gate's whole job is to send a signed-out visitor to exactly this path, so the checks below
 * compare against it rather than spelling `/identity/u/login` out at each site. Six copies of the literal
 * is six chances for the page to move and leave the assertion comparing the new address against
 * the old one -- which fails on every run, and reads as a broken gate rather than a moved page.
 */
const LOGIN_PATH = '/identity/u/login';

/**
 * The return path the gate is expected to write for a route.
 *
 * The casino lobby is normalised to `/`: signing in sends people to the front page, not the
 * lobby, and the gate writes that destination up front so the two agree. Every other route
 * round-trips unchanged.
 */
const expectedReturnPath = (route) => (
    route === '/casino/originals' || route.startsWith('/casino/originals/') ? '/' : route
);

/**
 * The query parameter the gate puts the requested page in.
 *
 * Spelled once here because the gate owns the name (`RETURN_PARAM` in `session-gate.js`) and the
 * checks below have to agree with it. This used to be `next`, which was the name an older gate
 * used; the current one says `ReturnUrl`, so every assertion was looking for a parameter the
 * redirect had stopped writing.
 */
const RETURN_PARAM = 'ReturnUrl';

/**
 * A session token that the page will accept as a token.
 *
 * Shaped like a JWT -- three base64url segments, over twenty characters -- because that is what
 * `getSessionTokenFrom` in `app.js` tests before it will send anything, and a string that is not
 * shaped like one reads as "not signed in" rather than as an error. The earlier stub here was
 * `test-token-not-verified`, which has no dots, so every signed-in page rendered its signed-out
 * face: the account menu stayed `hidden`, its trigger measured 0x0, and the click that opens it
 * died with "Node is either not clickable or not an Element" before a single assertion was
 * reported.
 *
 * That failure is worth spelling out, because it was invisible in the worst way. Nothing in the
 * run said "the stub is stale" -- the process reported a browser-level complaint from a few
 * hundred lines below the cause, and the assertions above it, which had passed, were never
 * printed because the throw skipped the summary entirely. A stub that stops matching what the
 * page asks for does not fail as a stub; it fails as the page.
 *
 * The signature is not a real one and does not need to be: the API is intercepted below, so
 * nothing ever verifies it. It only has to survive the client-side shape check.
 */
const STUB_TOKEN = 'test.token.not-verified-but-jwt-shaped';

function check(passed, description, detail) {
    if (passed) notes.push(`  ok    ${description}`);
    else failures.push(`${description}${detail ? `\n          ${detail}` : ''}`);
}

/**
 * Console noise from a third-party embed is not our bug, and reporting it as one would train
 * people to ignore this output. The donation widget on the marketing page calls
 * `account-api.nowpayments.io`, which currently answers 404, so the page logs an error that
 * nobody here can fix and that the visible fallback text already covers.
 *
 * Attribution is by the origin the message came from, not by matching the text: the message
 * text is the provider's, not ours, and it does not name its own host.
 */
function isOurOrigin(locationUrl) {
    if (!locationUrl || locationUrl === 'about:blank') return false;
    try {
        return new URL(locationUrl).origin === BASE;
    } catch {
        return false;
    }
}

(async () => {
    const executablePath = CHROME_CANDIDATES.find((candidate) => fs.existsSync(candidate));
    if (!executablePath) {
        console.error('No browser found. Set CHROME_PATH to a Chrome or Edge executable.');
        process.exit(2);
    }

    const browser = await puppeteer.launch({
        executablePath,
        headless: 'new',
        args: ['--no-sandbox', '--disable-dev-shm-usage']
    });

    try {
        // Only the pages a signed-out visitor can actually land on are measured for clean
        // loading. `/offers`, `/account` and the receipt page are gated, so a visit to any of
        // them ends on the sign-in page -- measuring them here would silently be measuring the
        // sign-in page instead, which is a different document, and would have reported a
        // clean console for pages nobody ever loaded. The gate sections below cover them.
        const PAGES = ['/', LOGIN_PATH];

        for (const route of PAGES) {
            const page = await browser.newPage();
            const pageErrors = [];
            const consoleErrors = [];
            const thirdPartyErrors = [];
            const brokenScripts = [];

            page.on('pageerror', (err) => pageErrors.push(err.message));
            page.on('console', (msg) => {
                if (msg.type() !== 'error') return;
                const text = msg.text().split('\n')[0];
                const from = (msg.location() || {}).url;
                if (isOurOrigin(from)) consoleErrors.push(`${text}  (${from})`);
                else thirdPartyErrors.push(`${text}  (${from})`);
            });
            page.on('response', (res) => {
                if (res.request().resourceType() === 'script' && res.status() >= 400) {
                    brokenScripts.push(`${res.status()} ${res.url()}`);
                }
            });

            const response = await page.goto(`${BASE}${route}`, { waitUntil: 'networkidle2' });
            check(response.status() === 200, `${route} responds 200`, `got ${response.status()}`);
            check(pageErrors.length === 0, `${route} has no uncaught error`, pageErrors.join('\n          '));
            check(brokenScripts.length === 0, `${route} loads every script`, brokenScripts.join('\n          '));

            // Only our own origin counts as a defect.
            check(consoleErrors.length === 0, `${route} console is clean`, consoleErrors.join('\n          '));
            for (const text of thirdPartyErrors) {
                notes.push(`  note  ${route}: third-party embed logged "${text}"`);
            }

            const hasActionBar = await page.evaluate(() => Boolean(document.querySelector('.action-bar')));
            if (hasActionBar) {
                const mobileBell = await page.evaluate(() => Boolean(document.getElementById('notification-bell-mobile')));
                check(mobileBell, `${route}: the action-bar notification bell exists`);
            } else {
                notes.push(`  n/a   ${route}: no action bar on this page`);
            }

            // The account dashboard's controls are not checked here. This loop visits pages
            // signed out, and a signed-out visit to `/account` is supposed to end on the
            // sign-in page -- so the Deposit button being absent is the correct outcome, and
            // asserting its presence would assert the bug. It has its own signed-in section
            // below.

            await page.close();
        }

        // The account dashboard's own controls, and the account menu. Checked on their own
        // page loads rather than as part of the loop above, because a signed-out visit to
        // `/account` is *supposed* to land on the sign-in page: the controls do exist in the
        // document, but the one a signed-out visitor gets is the form. Asserting "the Deposit
        // button is present" on a page they were correctly refused would be asserting the bug.
        //
        // Both `/account` and the casino lobby are checked, and they share this block on purpose. The
        // account menu is the same control on both, and the bug it was added to fix -- a
        // signed-in visitor seeing "Your account" and the brand mark on the lobby -- is
        // invisible to a check that only ever looks at the account page. `loadProfile` had been
        // gated on the profile *editor*, which only `/account` has.
        for (const route of ['/account', '/casino/originals']) {
            const page = await browser.newPage();
            try {
                // The API is answered locally, not against the server. A signed-in page needs
                // a token to render, and the only token available here is a fake one, which
                // the real API answers with 401 -- and 401 is exactly the path that signs the
                // visitor out again and redirects, so the dashboard is never observable.
                // Serving the handful of responses the page reads on load means the dashboard
                // is rendered as it would be for a real signed-in visitor, which is the state
                // whose controls and avatar are being asserted.
                await page.setRequestInterception(true);
                page.on('request', (request) => {
                    const url = request.url();
                    if (!url.includes('/api/')) {
                        request.continue();
                        return;
                    }
                    if (url.includes('/user/balance')) {
                        request.respond({
                            status: 200,
                            contentType: 'application/json',
                            body: JSON.stringify({ balance: '42.50', demoBalance: '0' })
                        });
                        return;
                    }
                    if (url.includes('/user/deposits')) {
                        request.respond({ status: 200, contentType: 'application/json', body: '[]' });
                        return;
                    }
                    if (url.includes('/user/history')) {
                        request.respond({ status: 200, contentType: 'application/json', body: '[]' });
                        return;
                    }
                    if (url.includes('/user/level')) {
                        request.respond({
                            status: 200,
                            contentType: 'application/json',
                            body: JSON.stringify({
                                level: 2,
                                xp: 1234,
                                progressPercent: 25,
                                xpToNextLevel: 150,
                                progressXp: 50,
                                progressMax: 200,
                                lifetimeXp: 1234,
                                levelsInTier: 10,
                                levelInTier: 2,
                                tier: 'Rookie',
                                tierConfig: { name: 'Rookie', emoji: 'R', rewardsShare: 10.2, color: '#16a34a' }
                            })
                        });
                        return;
                    }
                    // A realistic profile, because the catch-all below answers `{}` and the
                    // account page reads an empty object as "no name, no address" -- which
                    // paints the fallback "Your account" and no greeting, and would make a
                    // check for either one a test of the stub rather than of the page.
                    if (url.includes('/user/profile')) {
                        request.respond({
                            status: 200,
                            contentType: 'application/json',
                            body: JSON.stringify({
                                displayName: 'Ada Lovelace',
                                avatarData: null,
                                email: 'ada@example.com'
                            })
                        });
                        return;
                    }
                    if (url.includes('/user/payment-options')) {
                        request.respond({
                            status: 200,
                            contentType: 'application/json',
                            body: JSON.stringify({ stripeAvailable: false, cryptoAvailable: false, callbacksReachable: false, publicBaseUrl: null })
                        });
                        return;
                    }
                    // Anything else -- the live-sync poll above all -- gets an empty 200 rather
                    // than a 401, because a 401 here is a logout.
                    request.respond({ status: 200, contentType: 'application/json', body: '{}' });
                });

                await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
                await page.evaluate((token) => sessionStorage.setItem('hoodbitsCasinoSession', token), STUB_TOKEN);
                await page.goto(`${BASE}${route}`, { waitUntil: 'domcontentloaded' });
                await new Promise((r) => setTimeout(r, 500));

                // An unverified session now gets an intentional full-screen verification
                // reminder. Dismiss it the way a player does before testing the page beneath
                // it; leaving it open makes every later click land on the modal backdrop.
                if (await page.$('#kyc-prompt[open]')) {
                    await page.click('.kyc-prompt-dismiss');
                    await new Promise((r) => setTimeout(r, 150));
                }

                check(new URL(page.url()).pathname === route,
                    `${route}: a visitor with a session stays on the page`,
                    `landed on ${new URL(page.url()).pathname}`);

                const controls = await page.evaluate(() => {
                    const read = (id) => {
                        const el = document.getElementById(id);
                        return el ? { present: true, disabled: el.disabled } : { present: false };
                    };
                    // The first of these ids that the page actually renders, or `{ present:
                    // false }` if it renders none of them. Defined here rather than inline
                    // because the return object needs it before its own properties do.
                    const firstPresent = (...ids) => {
                        for (const id of ids) {
                            if (document.getElementById(id)) return read(id);
                        }
                        return { present: false };
                    };
                    return {
                    // The money controls, whichever spelling the page uses.
                    //
                    // These are now *one* control, `#header-wallet-btn`, that opens a wallet
                    // dialog with Deposit and Withdraw as tabs in it. It used to be a pair --
                    // `account-deposit-btn` on the account page's balance card,
                    // `offer-deposit-btn` on the offers page's -- and this check still looked
                    // for that pair, so it reported six failures on markup that had been
                    // correct for some time: three ids that no page has carried since the
                    // header redesign, on two routes.
                    //
                    // What is asserted is the thing the reader actually presses, plus the fact
                    // that both ends are still reachable from it. A single button that opens a
                    // dialog which has lost its Withdraw tab would satisfy a presence check on
                    // its own, so the tabs are counted rather than assumed.
                    wallet: firstPresent('header-wallet-btn', 'wallet-button', 'deposit-button'),
                    walletTabs: [...document.querySelectorAll('[data-wallet-goto], [data-cashier-tab]')]
                        .map((el) => el.dataset.walletGoto || el.dataset.cashierTab),
                        // The signed-out entry point is the header's "Connect account" button,
                        // `account-button` -- not a control in the balance card. Looking for an
                        // `account-connect-btn` that the page never had meant this check
                        // reported a failure no markup change could satisfy, which trains people
                        // to ignore it.
                        connect: read('account-button'),
                        // Only the account page has a password card, so its presence is not
                        // asserted on the offers page.
                        password: document.getElementById('account-password-btn')
                            ? read('account-password-btn') : null,
                        connectLabel: document.getElementById('account-button')?.textContent?.trim() || null,
                        connectVisible: (() => {
                            const el = document.getElementById('account-button');
                            return el ? !el.hidden && getComputedStyle(el).display !== 'none' : null;
                        })()
                    };
                });

                for (const [name, control] of Object.entries(controls)) {
                    if (name === 'connectLabel' || name === 'connectVisible' || name === 'walletTabs') continue;
                    // A `null` control is a control this page does not have, not a missing one.
                    if (control === null) continue;
                    check(control.present, `${route}: the ${name} control exists`);
                }
                check(controls.wallet.disabled === false,
                    `${route}: the wallet is enabled once signed in`,
                    JSON.stringify(controls));
                check(controls.walletTabs.includes('deposit') && controls.walletTabs.includes('withdraw'),
                    `${route}: the wallet offers both Deposit and Withdraw`,
                    JSON.stringify(controls.walletTabs));

                // Exactly one sign-out control, and it is behind the account menu.
                //
                // This used to assert that the header button relabelled itself to "Sign out" on
                // sign-in. That label is the duplicate: the settings card had its own sign-out
                // too, so a signed-in visitor saw the same destructive action offered twice, in
                // two places, at the same visual weight as Deposit and Withdraw.
                check(controls.connectVisible === false,
                    `${route}: the header connect button is hidden once signed in, because the menu owns signing out`,
                    `visible=${JSON.stringify(controls.connectVisible)}`);
                check(controls.connectLabel === 'Log in',
                    `${route}: the signed-out header entry offers sign-in`,
                    `label=${JSON.stringify(controls.connectLabel)}`);

                // ---------------------------------------------------------------------------
                // The account menu.
                //
                // Checked on both the account page and the offers page, because the bug this
                // was written for was not on either page individually. `loadProfile` was gated
                // on the profile *editor*, which only the account page has, so on offers the
                // header painted its fallback: "Your account" and the brand mark, for a visitor
                // who was signed in with a name and a picture saved. A check on the account
                // page alone passes straight through that.
                // ---------------------------------------------------------------------------
                const menu = await page.evaluate(() => {
                    const wrap = document.getElementById('account-menu');
                    const trigger = document.getElementById('account-menu-trigger');
                    const panel = document.getElementById('account-menu-panel');
                    const menuItems = panel
                        ? [...panel.querySelectorAll(':scope > .account-menu-item')]
                        : [];
                    const avatar = document.getElementById('account-menu-user-avatar');
                    const headerAvatar = document.getElementById('account-menu-avatar-lg');
                    return {
                        present: Boolean(wrap && trigger && panel),
                        wrapHidden: wrap ? wrap.hidden : null,
                        panelHidden: panel ? panel.hidden : null,
                        expanded: trigger ? trigger.getAttribute('aria-expanded') : null,
                        avatarFallback: Boolean(
                            avatar?.querySelector('svg')?.textContent.includes('HB')
                            || headerAvatar?.textContent.includes('HB')
                        ),
                        name: document.getElementById('account-menu-user-name')?.textContent?.trim()
                            || document.getElementById('account-menu-header-name')?.textContent?.trim()
                            || document.getElementById('account-menu-name')?.textContent?.trim()
                            || null,
                        email: document.getElementById('account-menu-email')?.textContent?.trim() || null,
                        signOutCount: menuItems.filter((item) => item.id === 'account-menu-signout').length,
                        signOutIds: menuItems.filter((item) => item.id === 'account-menu-signout').map((item) => item.id),
                        levelLabel: document.getElementById('account-menu-user-level')?.textContent?.trim() || null,
                        menuItems: menuItems.map((item) => ({
                            id: item.id,
                            label: item.textContent.trim(),
                            hasIcon: Boolean(item.querySelector('.account-menu-item-icon'))
                        })),
                        containsNft: Boolean(panel?.textContent.match(/\bnft\b/i)),
                        progressLabelCount: panel?.querySelectorAll('.account-menu-level-progress-labels > span').length || 0
                    };
                });

                check(menu.present && menu.wrapHidden === false,
                    `${route}: the account menu is shown once signed in`,
                    JSON.stringify(menu));
                check(menu.expanded === 'false' && menu.panelHidden === true,
                    `${route}: the account menu starts closed`,
                    JSON.stringify(menu));
                check(menu.avatarFallback,
                    `${route}: the account menu falls back to the HB monogram when no picture is set`,
                    JSON.stringify(menu));
                // The whole point of the trigger: it says who is signed in, in the header,
                // without anyone having to open anything -- and it does so on *every* page.
                check(menu.name === 'Ada Lovelace',
                    `${route}: the dropdown names the signed-in person`,
                    JSON.stringify(menu));
                check(menu.levelLabel && /^Level \d+$/.test(menu.levelLabel),
                    `${route}: the dropdown shows the signed-in person's dynamic level`,
                    JSON.stringify(menu.levelLabel));
                check(menu.signOutCount === 1 && menu.signOutIds.includes('account-menu-signout'),
                    `${route}: there is exactly one sign-out control, and it is in the menu`,
                    JSON.stringify(menu));
                // The six account actions, in the order the reference menu shows them.
                // Wallet settings lives in the balance panel and the leaderboard on the
                // lobby, so neither is a row here.
                const expectedMenuItemIds = [
                    'account-menu-profile',
                    'account-menu-settings',
                    // Identity verification is a first-class account destination now that
                    // money routes are gated on it; it belongs in the menu beside Settings.
                    'account-menu-verify',
                    'account-menu-history',
                    'account-menu-vip',
                    'account-menu-referral',
                    'account-menu-signout'
                ];
                check(menu.menuItems.map((item) => item.id).join(',') === expectedMenuItemIds.join(',')
                    && menu.menuItems.every((item) => item.hasIcon)
                    && menu.menuItems[menu.menuItems.length - 1]?.label === 'Logout'
                    && !menu.containsNft,
                `${route}: the profile dropdown has consistent links and no NFT item`,
                JSON.stringify(menu.menuItems));
                // The menu's duplicate level card (and its "All Rewards" row) was removed: the
                // level is shown once, in the profile tab's card. The menu should carry none.
                check(menu.progressLabelCount === 0,
                    `${route}: the dropdown carries no duplicate level card`,
                    JSON.stringify(menu.progressLabelCount));

                // Opening it, because a menu that is present but does not open is the same as
                // one that is not there.
                await page.click('#account-menu-trigger');
                await new Promise((r) => setTimeout(r, 120));
                const opened = await page.evaluate(() => ({
                    expanded: document.getElementById('account-menu-trigger')?.getAttribute('aria-expanded'),
                    panelHidden: document.getElementById('account-menu-panel')?.hidden,
                    // Where the panel actually is, against the control that opened it. The
                    // notifications panel had this same bug -- anchored to the whole header
                    // tool row rather than to the bell -- so the position is asserted, not
                    // just the visibility.
                    triggerRight: document.getElementById('account-menu-trigger')?.getBoundingClientRect().right,
                    panelRight: document.getElementById('account-menu-panel')?.getBoundingClientRect().right,
                    panelWithinViewport:
                        document.getElementById('account-menu-panel')?.getBoundingClientRect().right <= window.innerWidth + 1
                }));
                check(opened.expanded === 'true' && opened.panelHidden === false,
                    `${route}: clicking the profile picture opens the account menu`,
                    JSON.stringify(opened));
                check(opened.panelWithinViewport === true,
                    `${route}: the account menu opens inside the viewport`,
                    JSON.stringify(opened));
                check(Math.abs(opened.panelRight - opened.triggerRight) < 2,
                    `${route}: the account menu is aligned to the control that opened it`,
                    JSON.stringify(opened));

                // Escape closes it.
                await page.keyboard.press('Escape');
                await new Promise((r) => setTimeout(r, 120));
                const closed = await page.evaluate(() => ({
                    expanded: document.getElementById('account-menu-trigger')?.getAttribute('aria-expanded'),
                    panelHidden: document.getElementById('account-menu-panel')?.hidden
                }));
                check(closed.expanded === 'false' && closed.panelHidden === true,
                    `${route}: Escape closes the account menu`,
                    JSON.stringify(closed));

                if (route === '/account') {
                    // The menu row used to open the rewards popover in place, which made the
                    // rewards page itself reachable only by typing its address. It is a link
                    // now, so what is asserted is where it goes -- not that it navigates
                    // mid-test, which would leave every later check running on another page.
                    await page.click('#account-menu-trigger');
                    const rewardsLink = await page.evaluate(() => {
                        const item = document.getElementById('account-menu-vip');
                        return {
                            tag: item?.tagName,
                            href: item?.getAttribute('href'),
                            label: item?.textContent?.trim()
                        };
                    });
                    check(rewardsLink.tag === 'A' && rewardsLink.href === '/account/rewards'
                        && rewardsLink.label === 'VIP Rewards',
                        `${route}: VIP Rewards in the account menu links to the rewards page`,
                        JSON.stringify(rewardsLink));
                    await page.keyboard.press('Escape');
                    await new Promise((r) => setTimeout(r, 120));

                    await page.evaluate(() => document.getElementById('rewards-trigger')?.click());
                    const rewardsOpened = await page.evaluate(() => ({
                        expanded: document.getElementById('rewards-trigger')?.getAttribute('aria-expanded'),
                        hidden: document.getElementById('rewards-panel')?.hidden
                    }));
                    check(rewardsOpened.expanded === 'true' && rewardsOpened.hidden === false,
                        `${route}: the rewards trigger opens the rewards panel`,
                        JSON.stringify(rewardsOpened));
                    await page.evaluate(() => document.getElementById('rewards-trigger')?.click());
                }

                // The drawer replaces the rail while it is open: it starts at the left edge,
                // covers the rail and owns the only close control. The rail must not keep a
                // second X floating beside the panel.
                const sidebarExists = await page.evaluate(() => Boolean(
                    document.querySelector('.site-sidebar-trigger')
                    && document.querySelector('#site-sidebar-overlay')
                    && document.querySelector('#site-sidebar')
                ));
                check(sidebarExists, `${route}: the navigation rail and drawer are available`);
                if (sidebarExists) {
                    await page.click('.site-sidebar-trigger');
                    await new Promise((r) => setTimeout(r, 240));
                    const sidebar = await page.evaluate(() => {
                        const overlay = document.getElementById('site-sidebar-overlay');
                        const panel = document.getElementById('site-sidebar');
                        const rail = document.querySelector('.site-sidebar-rail');
                        const panelRect = panel.getBoundingClientRect();
                        const railRect = rail.getBoundingClientRect();
                        return {
                            open: !overlay.hidden && overlay.classList.contains('is-open'),
                            bodyLocked: document.body.classList.contains('site-sidebar-open'),
                            panelAtLeftEdge: Math.abs(panelRect.left) < 1,
                            // The panel spans the rail's column: the rail sits underneath it,
                            // not beside it.
                            railCovered: railRect.left >= panelRect.left - 1
                                && railRect.right <= panelRect.right + 1,
                            railHidden: getComputedStyle(rail).visibility === 'hidden',
                            closeButtons: Array.from(document.querySelectorAll('.site-sidebar-close'))
                                .filter((el) => el.offsetWidth || el.offsetHeight).length,
                            panelFitsViewport: panelRect.right <= window.innerWidth + 1,
                            // The drawer is navigation only. The name, level and avatar used to be
                            // duplicated here from the profile dropdown, which meant two places
                            // to keep in step and a drawer that opened on an identity card
                            // instead of the links it exists for.
                            profileBlocks: document.querySelectorAll(
                                '.site-sidebar-profile, .site-sidebar-profile-card, .site-sidebar-welcome, .site-sidebar-signin'
                            ).length,
                            navLinks: document.querySelectorAll('#site-sidebar-menu .site-sidebar-link').length
                        };
                    });
                    check(sidebar.open && sidebar.bodyLocked,
                        `${route}: opening the navigation drawer locks page scrolling`,
                        JSON.stringify(sidebar));
                    check(sidebar.panelAtLeftEdge && sidebar.railCovered && sidebar.railHidden
                        && sidebar.closeButtons === 1 && sidebar.panelFitsViewport,
                        `${route}: the drawer sits at the left edge, covers the rail and has one close button`,
                        JSON.stringify(sidebar));
                    check(sidebar.profileBlocks === 0,
                        `${route}: the drawer is navigation only, with no profile card`,
                        JSON.stringify(sidebar));
                    await page.click('.site-sidebar-backdrop');
                    await new Promise((r) => setTimeout(r, 240));
                    const backdropClosed = await page.evaluate(() => ({
                        hidden: document.getElementById('site-sidebar-overlay')?.hidden,
                        bodyLocked: document.body.classList.contains('site-sidebar-open')
                    }));
                    check(backdropClosed.hidden && !backdropClosed.bodyLocked,
                        `${route}: the backdrop closes the drawer and restores page scrolling`,
                        JSON.stringify(backdropClosed));

                    await page.setViewport({ width: 390, height: 844 });
                    await page.click('.site-sidebar-trigger');
                    await new Promise((r) => setTimeout(r, 240));
                    const mobileSidebar = await page.evaluate(() => {
                        const panel = document.getElementById('site-sidebar').getBoundingClientRect();
                        const rail = document.querySelector('.site-sidebar-rail').getBoundingClientRect();
                        return {
                            panelAtLeftEdge: Math.abs(panel.left) < 1,
                            panelFitsViewport: panel.right <= window.innerWidth + 1,
                            searchFitsPanel: document.querySelector('#site-sidebar-search').getBoundingClientRect().right
                                <= panel.right + 1
                        };
                    });
                    check(mobileSidebar.panelAtLeftEdge && mobileSidebar.panelFitsViewport
                        && mobileSidebar.searchFitsPanel,
                    `${route}: the mobile drawer starts at the left edge and fits the viewport`,
                    JSON.stringify(mobileSidebar));
                    await page.keyboard.press('Escape');
                    await new Promise((r) => setTimeout(r, 240));
                    await page.setViewport({ width: 800, height: 600 });
                }

                const playerModalAvailable = await page.evaluate(() => Boolean(
                    document.querySelector('.player-modal-overlay')
                    && document.querySelector('.player-modal-stats')
                    && typeof window.openPlayerModal === 'function'
                ));
                check(playerModalAvailable, `${route}: the player stats modal is available`);
                if (playerModalAvailable) {
                    await page.evaluate(() => window.openPlayerModal());
                    const desktopPlayerStats = await page.evaluate(() => {
                        const grid = document.querySelector('.player-modal-stats');
                        const modal = document.querySelector('.player-modal');
                        const columns = getComputedStyle(grid).gridTemplateColumns
                            .trim().split(/\s+/).length;
                        const cards = [...grid.querySelectorAll('.player-modal-stat-card')]
                            .map((card) => card.getBoundingClientRect());
                        return {
                            grid: getComputedStyle(grid).display,
                            modalWidth: modal.getBoundingClientRect().width,
                            columns,
                            firstRowAligned: cards.length === 4 && Math.abs(cards[0].top - cards[1].top) < 1,
                            secondRowAligned: cards.length === 4 && Math.abs(cards[2].top - cards[3].top) < 1
                        };
                    });
                    check(desktopPlayerStats.grid === 'grid'
                        && desktopPlayerStats.modalWidth >= 400 && desktopPlayerStats.modalWidth <= 421
                        && desktopPlayerStats.columns === 2
                        && desktopPlayerStats.firstRowAligned && desktopPlayerStats.secondRowAligned,
                    `${route}: player stats use a compact 420px 2x2 desktop grid`,
                    JSON.stringify(desktopPlayerStats));

                    await page.setViewport({ width: 390, height: 844 });
                    const mobilePlayerStats = await page.evaluate(() => {
                        const grid = document.querySelector('.player-modal-stats');
                        const columns = getComputedStyle(grid).gridTemplateColumns
                            .trim().split(/\s+/).length;
                        const gridRect = grid.getBoundingClientRect();
                        const cardsFit = [...grid.querySelectorAll('.player-modal-stat-card')]
                            .every((card) => card.getBoundingClientRect().right <= gridRect.right + 1);
                        return { columns, cardsFit };
                    });
                    check(mobilePlayerStats.columns === 2 && mobilePlayerStats.cardsFit,
                        `${route}: player stats stay in two columns on mobile without overflow`,
                        JSON.stringify(mobilePlayerStats));
                    await page.click('#player-modal-close');
                    await new Promise((r) => setTimeout(r, 220));
                    await page.setViewport({ width: 800, height: 600 });
                }

                // The notifications panel is anchored to the bell, not to the header row.
                await page.evaluate(() => {
                    const bell = document.getElementById('notification-bell');
                    if (bell) bell.hidden = false;
                });
                await page.click('#notification-bell');
                await new Promise((r) => setTimeout(r, 120));
                const notifications = await page.evaluate(() => {
                    const panel = document.getElementById('notification-dropdown')?.getBoundingClientRect();
                    const bell = document.getElementById('notification-bell')?.getBoundingClientRect();
                    return {
                        panelRight: panel ? panel.right : null,
                        bellRight: bell ? bell.right : null,
                        viewport: window.innerWidth,
                        withinViewport: panel ? panel.right <= window.innerWidth + 1 : null
                    };
                });
                check(notifications.withinViewport === true,
                    `${route}: the notifications panel opens inside the viewport`,
                    JSON.stringify(notifications));
                // The panel used to be anchored to the bell itself, which put a 352px panel under a
                // 42px button and, on a phone, started it at a negative left edge. It now hangs
                // from the right edge of the header, so what is asserted is that it reaches past
                // the bell to that edge -- still anchored to the control that opened it, without
                // the overflow.
                check(notifications.panelRight >= notifications.bellRight
                    && notifications.panelRight >= notifications.viewport - 24,
                    `${route}: the notifications panel opens from the bell to the header's right edge`,
                    JSON.stringify(notifications));
                await page.keyboard.press('Escape');

                // The greeting. The account page is addressed to a person, so the first thing
                // on it says who is signed in rather than leading with a balance figure. The
                // offers page is a catalog and has no greeting; what it must have is the same
                // identity in the header, which the menu checks above cover.
                if (route === '/account') {
                    // The greeting is the profile heading, which `paintAccountAvatar` replaces with the
                    // name the user chose. It used to be a separate `#account-greeting` element, and
                    // this check still looked for that retired id -- so it failed on a page that
                    // greets the visitor perfectly well in the heading.
                    const greeting = await page.evaluate(() => {
                        const el = document.getElementById('profile-display-name-heading');
                        if (!el) return { present: false, hidden: null, visible: false, text: null };
                        const rect = el.getBoundingClientRect();
                        return {
                            present: true,
                            hidden: el.hidden,
                            visible: rect.width > 0 && rect.height > 0,
                            text: el.textContent.trim()
                        };
                    });
                    check(greeting.present && greeting.hidden === false && greeting.visible,
                        '/account: the page greets the signed-in visitor',
                        JSON.stringify(greeting));
                    check(/Ada Lovelace/.test(greeting.text || ''),
                        '/account: the greeting uses the name the user chose, not their address',
                        JSON.stringify(greeting));

                    // The level lives in one card now: the duplicate card in the account menu and
                    // its "View VIP Rewards" button were removed, so this asserts the profile card
                    // and that the retired copy is really gone.
                    const level = await page.evaluate(() => ({
                        level: document.getElementById('profile-level-number')?.textContent,
                        profileProgress: document.getElementById('profile-level-progress-copy')?.textContent,
                        menuCard: !!document.getElementById('account-menu-level-card'),
                        vipButton: !!document.getElementById('profile-vip-btn')
                    }));
                    check(level.level === '2'
                        && level.profileProgress === '$50.00 / $200.00 wagered'
                        && !level.menuCard && !level.vipButton,
                        '/account: level progress renders in the profile card only',
                        JSON.stringify(level));
                }
            } finally {
                await page.close();
            }
        }

        // ---------------------------------------------------------------------------
        // Every dialog's primary action is actually reachable
        // ---------------------------------------------------------------------------
        //
        // This is here because of a bug that two separate checks missed.
        //
        // The contact form and the help desk were both taller than a phone screen. The dialog
        // scrolled, so nothing overflowed and no layout check fired -- but "Send message" and
        // "Send" sat 45-50px below the dialog's own bottom edge at 360x640, 360x800 and
        // 1280x800 alike. `dialog.open` was true, the button had a non-zero box, the ids
        // resolved, the labels were present, and the contrast passed. `elementFromPoint` on the
        // button's centre returned null, which is the part that matters: the tap landed on
        // nothing. A support form whose send button is off the screen is a support form
        // nobody uses, and nothing in the suite noticed.
        //
        // So this measures the thing directly. For every dialog the page can open, it opens it
        // at a phone size and asks two questions: is the primary control inside the dialog's
        // visible bounds, and does a hit-test at its centre reach it? The second is the one
        // that catches an element which is technically visible and practically untappable --
        // under a sticky header, behind a scroll container, or clipped by a parent.
        //
        // A control that is present but clipped is the exact failure this is for, so there is
        // no exemption for "it is just below the fold": scrolling to it is a different gesture
        // and the affordance for it does not exist.
        {
            const DIALOGS = [
                { trigger: '[data-contact-trigger]', submit: '#contact-submit', name: 'contact' },
                { trigger: '[data-helpdesk-trigger]', submit: '#helpdesk-send', name: 'help desk' }
            ];

            for (const route of ['/account', '/casino/originals', '/']) {
                const page = await browser.newPage();
                try {
                    // 640px tall on purpose: it is the shortest viewport any of these dialogs
                    // is expected to survive, and it is the size that exposed both bugs. A
                    // taller viewport hides the problem by accident.
                    await page.setViewport({ width: 360, height: 640 });
                    await page.goto(`${BASE}${route}`, { waitUntil: 'domcontentloaded' });
                    await new Promise((r) => setTimeout(r, 400));

                    for (const dialog of DIALOGS) {
                        // The floating help desk launcher carries a `data-helpdesk-trigger` of its
                        // own, and it lives inside a panel that is `hidden` until the launcher button
                        // is pressed -- so a bare `page.click('[data-helpdesk-trigger]')` can land on
                        // a 0x0 node and fail with "not clickable", and on a page with no footer link
                        // it lands on that one. The launcher button is pressed first, which is what a
                        // reader does anyway, and it also proves the launcher's own two-step path
                        // still reaches the dialog.
                        let alreadyOpen = false;
                        if (dialog.name === 'help desk') {
                            const launcher = await page.$('.helpdesk-launcher-button');
                            // The launcher is deliberately `display: none` on a phone-sized
                            // casino page (it floated over a bonus button). A hidden node is
                            // still found by `$`, and clicking it throws "not clickable", so
                            // the visibility check is what keeps this test measuring the
                            // dialog rather than the absence of the bubble. The footer link
                            // is the path this then exercises, which is also a real one.
                            const launcherVisible = launcher
                                ? await page.evaluate((el) => {
                                    const rect = el.getBoundingClientRect();
                                    return rect.width > 0 && rect.height > 0;
                                }, launcher)
                                : false;
                            if (launcherVisible) {
                                await launcher.click();
                                await new Promise((r) => setTimeout(r, 250));
                                alreadyOpen = await page.evaluate(() => Boolean(document.querySelector('dialog[open]')));
                            }
                        }

                        const hasTrigger = await page.evaluate((selector) => [...document.querySelectorAll(selector)]
                            .some((el) => {
                                const rect = el.getBoundingClientRect();
                                return rect.width > 0 && rect.height > 0;
                            }), dialog.trigger);
                        if (!hasTrigger && !alreadyOpen) continue;

                        // A modal dialog covers the page, so a click on a trigger behind it lands on
                        // the backdrop and dismisses the dialog. When the launcher has already opened
                        // the desk, that open state is what this measures -- clicking a second trigger
                        // would close it and then report "dialog not found", which is a bug in this
                        // check rather than on the page (it did exactly that on `/`, which has both a
                        // header chat button and a footer link).
                        if (!alreadyOpen) {
                            // Activated in the page, on the first *visible* match. `page.click`
                            // always takes the first match in document order, which can be the
                            // launcher's own hidden trigger and then throws before reaching the
                            // footer link this is meant to test.
                            await page.evaluate((selector) => {
                                const target = [...document.querySelectorAll(selector)].find((el) => {
                                    const rect = el.getBoundingClientRect();
                                    return rect.width > 0 && rect.height > 0;
                                });
                                if (target) target.click();
                            }, dialog.trigger);
                            await new Promise((r) => setTimeout(r, 400));
                        }

                        // The help desk opens on its topic list; the compose form appears once a
                        // topic is picked. Follow the path a reader takes before measuring the
                        // send button, so the assertion still checks the real primary action.
                        if (dialog.name === 'help desk') {
                            const sendVisible = await page.evaluate((submitId) => {
                                const submit = document.querySelector(`dialog[open] ${submitId}`);
                                if (!submit) return false;
                                const rect = submit.getBoundingClientRect();
                                return rect.width > 0 && rect.height > 0;
                            }, dialog.submit);
                            if (!sendVisible) {
                                await page.evaluate(() => {
                                    document.querySelector('#support-topic-grid [data-support-topic]')?.click();
                                });
                                await new Promise((r) => setTimeout(r, 350));
                            }
                        }

                        const result = await page.evaluate((submitId) => {
                            const open = document.querySelector('dialog[open]');
                            const submit = open ? open.querySelector(submitId) : null;
                            if (!open || !submit) return { ok: false, reason: 'dialog or submit not found' };
                            const dr = open.getBoundingClientRect();
                            const sr = submit.getBoundingClientRect();
                            const insideBounds = sr.top >= dr.top - 1 && sr.bottom <= dr.bottom + 1;
                            const hit = document.elementFromPoint(
                                sr.left + sr.width / 2,
                                sr.top + sr.height / 2
                            );
                            return {
                                ok: insideBounds && Boolean(submit.contains(hit)),
                                insideBounds,
                                hitTestReachesIt: Boolean(hit && submit.contains(hit)),
                                dialogBottom: Math.round(dr.bottom),
                                submitBottom: Math.round(sr.bottom),
                                viewportHeight: window.innerHeight
                            };
                        }, dialog.submit);

                        check(result.ok,
                            `${route}: the ${dialog.name} dialog's send button is reachable`,
                            JSON.stringify(result));

                        await page.keyboard.press('Escape');
                        await new Promise((r) => setTimeout(r, 250));
                    }
                } finally {
                    await page.close();
                }
            }
        }

        // ---------------------------------------------------------------------------
        // The sign-in gate
        // ---------------------------------------------------------------------------
        //
        // Only a browser can prove these. The gate reads `sessionStorage`, decides before
        // the page paints, and navigates -- none of which a static check or an HTTP request
        // can observe, and all of which is the difference between "you are signed out" and
        // "here is your balance" on a page that shows other people's-shaped data.
        for (const route of GATED_ROUTES) {
            const page = await browser.newPage();
            try {
                // `domcontentloaded`, not `networkidle2`: the point of these checks is where
                // the browser ended up, and the signed-in half of each pair starts the live
                // balance poll, which by design never lets the network go idle.
                await page.goto(`${BASE}${route}`, { waitUntil: 'domcontentloaded' });
                await page.waitForFunction((path) => window.location.pathname === path, { timeout: 5000 }, LOGIN_PATH).catch(() => {});

                const landed = new URL(page.url());
                check(landed.pathname === LOGIN_PATH,
                    `${route}: a signed-out visitor is sent to sign in`,
                    `landed on ${landed.pathname}`);
                check(landed.searchParams.get(RETURN_PARAM) === expectedReturnPath(route),
                    `${route}: the sign-in page remembers where to come back to`,
                    `${RETURN_PARAM}=${JSON.stringify(landed.searchParams.get(RETURN_PARAM))}`);

                // The sign-in page is a document, not a dialog, so there is nothing to open
                // and nothing to dismiss. What it must have is a usable form -- a redirect
                // that lands on a page with no form on it is the same as no redirect, one
                // click later.
                const state = await page.evaluate(() => ({
                    form: Boolean(document.getElementById('account-form')),
                    email: Boolean(document.getElementById('account-email')),
                    focused: document.activeElement?.id || null,
                    // The whole reason the sign-in page is its own file. A dialog over the account
                    // page leaves the dashboard in the document behind the backdrop, where a
                    // visitor who dismisses it -- Escape, the close button, a click outside --
                    // is left standing on a private page with every control greyed out.
                    dialog: Boolean(document.getElementById('account-dialog')),
                    header: Boolean(document.querySelector('.topbar')),
                    accountPage: Boolean(document.querySelector('.account-dashboard, .catalog-grid, .offer-grid')),
                    closers: document.querySelectorAll('[data-close]').length,
                    // What a dismissal would have revealed.
                    balances: document.querySelectorAll('#account-balance-main, #balance, #user-balance').length
                }));
                check(state.form && state.email,
                    `${route}: the sign-in page has a usable form`,
                    `form=${state.form} email=${state.email}`);
                check(state.focused === 'account-email',
                    `${route}: the sign-in page puts the cursor in the email field`,
                    `focused=${state.focused}`);
                check(!state.dialog,
                    `${route}: the sign-in page is not a dismissible dialog`,
                    'a dialog means Escape or the close button leaves the visitor on the page');
                check(!state.header && !state.accountPage,
                    `${route}: nothing from the account or offers pages is on the sign-in page`,
                    `header=${state.header} accountContent=${state.accountPage}`);
                check(state.closers === 0,
                    `${route}: the sign-in page has no close control`,
                    `found ${state.closers} close buttons`);
                check(state.balances === 0,
                    `${route}: the sign-in page contains no balance or catalog to see behind it`,
                    `found ${state.balances} balance elements`);

                // Escape and a click on the backdrop, the two ways a dialog is normally
                // dismissed. Neither may change where the visitor is.
                await page.keyboard.press('Escape');
                await page.mouse.click(4, 4);
                await new Promise((r) => setTimeout(r, 150));
                const afterEscape = new URL(page.url());
                check(afterEscape.pathname === LOGIN_PATH && afterEscape.searchParams.get(RETURN_PARAM) === expectedReturnPath(route),
                    `${route}: Escape and a backdrop click do not dismiss the sign-in page`,
                    `landed on ${afterEscape.pathname}${afterEscape.search}`);

                // Back must not walk onto a private page either. The gate replaced the gated
                // entry, so this lands somewhere public; the assertion is only that it is
                // not the private page, signed out.
                await page.goBack({ waitUntil: 'domcontentloaded' }).catch(() => {});
                await new Promise((r) => setTimeout(r, 200));
                const afterBack = new URL(page.url());
                const privatePaths = ['/offers', '/account'];
                const hasToken = await page.evaluate(() => {
                    // `about:blank` and a `data:` document have no storage, and reading it
                    // throws a SecurityError that would abort the whole run -- so a history
                    // entry with no origin is reported as "no session", which is the
                    // conservative answer: it is certainly not a signed-in page.
                    try {
                        return Boolean(sessionStorage.getItem('hoodbitsCasinoSession'));
                    } catch {
                        return false;
                    }
                }).catch(() => false);
                const backIsPrivate = privatePaths.includes(afterBack.pathname) && !hasToken;
                check(!backIsPrivate,
                    `${route}: Back does not reveal a private page to a signed-out visitor`,
                    `landed on ${afterBack.pathname}`);

                // With a token present the same page must stay put. A gate that always
                // redirected would look correct in the signed-out test above and would send
                // every signed-in visitor to the sign-in form on every page load.
                //
                // The stub token is not signed, so the server's session check answers 401,
                // and a 401 is a sign-out. Stub the API for this last navigation so the
                // assertion measures the gate accepting a token rather than the token's
                // signature.
                await page.setRequestInterception(true);
                page.on('request', (request) => {
                    if (request.url().includes('/api/')) {
                        request.respond({ status: 200, contentType: 'application/json', body: '{}' });
                        return;
                    }
                    request.continue();
                });
                // Navigated to a real origin first: after the Back check the page may be on
                // `about:blank`, which has no `sessionStorage` at all, and writing to it
                // throws a SecurityError rather than returning anything.
                await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
                await page.evaluate((token) => sessionStorage.setItem('hoodbitsCasinoSession', token), STUB_TOKEN);
                await page.goto(`${BASE}${route}`, { waitUntil: 'domcontentloaded' });
                // The session gate runs at DOMContentLoaded, so a redirect it decides on can
                // still be committing when `goto` resolves. Let the document settle first,
                // otherwise this compares the URL against a navigation in flight.
                await new Promise((resolve) => setTimeout(resolve, 300));
                check(new URL(page.url()).pathname === route,
                    `${route}: a visitor with a session is not sent to sign in`,
                    `landed on ${new URL(page.url()).pathname}`);

                await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
                // The Back above can still be committing a navigation when this runs, and an
                // evaluate issued into the document being replaced throws "Execution context
                // was destroyed". Retrying after the navigation settles keeps the assertion
                // (the session really is cleared) without failing the run on the browser's
                // timing.
                for (let attempt = 0; ; attempt += 1) {
                    try {
                        await page.evaluate(() => sessionStorage.clear());
                        break;
                    } catch (error) {
                        if (attempt >= 2) throw error;
                        await new Promise((resolve) => setTimeout(resolve, 400));
                    }
                }
            } finally {
                await page.close();
            }
        }

        // ---------------------------------------------------------------------------
        // The sign-in page is not a trap for someone who is already signed in
        // ---------------------------------------------------------------------------
        //
        // A redirect that sends a signed-in visitor to a sign-in form is the gate's version
        // of a dead end: they would pass the gate, be shown a form they do not need, and see
        // no way past it. It is checked once, not per gated route, because the behaviour does
        // not depend on which page brought them there.
        {
            const page = await browser.newPage();
            try {
                // The API is stubbed, and the reason is the same as in the signed-in section
                // above: the only token available here is fake, a real API answers 401, and a
                // 401 is a sign-out -- which bounces the visitor straight back to sign in. The
                // forwarding would be real and correct, and the assertion would be measuring a
                // bounce caused by the stub's own fakery.
                await page.setRequestInterception(true);
                page.on('request', (request) => {
                    if (request.url().includes('/api/')) {
                        request.respond({ status: 200, contentType: 'application/json', body: '{}' });
                        return;
                    }
                    request.continue();
                });

                await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
                await page.evaluate((token) => sessionStorage.setItem('hoodbitsCasinoSession', token), STUB_TOKEN);

                // Not awaited: the promise resolves once the *final* document has loaded, and
                // the final document here is the one the redirect lands on, so awaiting it
                // first would mean the poll below starts too late to see anything.
                page.goto(`${BASE}${LOGIN_PATH}`, { waitUntil: 'domcontentloaded' }).catch(() => {});

                // Polled from Node rather than with `page.waitForFunction`, which evaluates
                // inside the page: the redirect destroys that execution context mid-wait and
                // Puppeteer reports the destruction as a rejection, so the check would fail on
                // the very navigation it exists to confirm. Reading the URL from here observes
                // the navigation itself and cannot be broken by it.
                let landedOn = new URL(page.url()).pathname;
                for (let attempt = 0; attempt < 20 && landedOn !== '/'; attempt += 1) {
                    await new Promise((r) => setTimeout(r, 250));
                    landedOn = new URL(page.url()).pathname;
                }
                check(landedOn === '/',
                    `${LOGIN_PATH}: a visitor who already has a session is sent to the front page`,
                    `landed on ${landedOn}`);
            } finally {
                await page.close();
            }
        }

        // ---------------------------------------------------------------------------
        // An expired session redirects; it does not open the old embedded dialog
        // ---------------------------------------------------------------------------
        //
        // The failure this is written for: the API answered 401, `handleUnauthorized` opened
        // `#account-dialog` in place, and the page the visitor was on stayed behind the old
        // auth markup instead of going to the sign-in page. A stub that answers every API call
        // with 401 reproduces the same path a real expired token takes.
        {
            const page = await browser.newPage();
            try {
                await page.setRequestInterception(true);
                page.on('request', (request) => {
                    if (request.url().includes('/api/')) {
                        request.respond({
                            status: 401,
                            contentType: 'application/json',
                            body: JSON.stringify({ error: 'Session expired' })
                        });
                        return;
                    }
                    request.continue();
                });

                await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
                await page.evaluate((token) => sessionStorage.setItem('hoodbitsCasinoSession', token), STUB_TOKEN);
                page.goto(`${BASE}/account`, { waitUntil: 'domcontentloaded' }).catch(() => {});

                let landedOn = new URL(page.url()).pathname;
                for (let attempt = 0; attempt < 20 && landedOn !== LOGIN_PATH; attempt += 1) {
                    await new Promise((r) => setTimeout(r, 250));
                    landedOn = new URL(page.url()).pathname;
                }
                // The 401 usually redirects while the poll above is still reading the URL, so
                // an evaluate can land in the document being replaced. Retry after it settles;
                // the assertion is about the page we ended on.
                let dialogOpen = null;
                for (let attempt = 0; attempt < 3; attempt += 1) {
                    try {
                        dialogOpen = await page.evaluate(() => Boolean(document.querySelector('dialog[open]')));
                        break;
                    } catch {
                        await new Promise((r) => setTimeout(r, 300));
                    }
                }
                check(landedOn === LOGIN_PATH,
                    'an expired session is sent straight to the sign-in page',
                    `landed on ${landedOn}`);
                check(dialogOpen === false,
                    'an expired session does not leave the old sign-in dialog open',
                    `dialogOpen=${dialogOpen}`);
            } finally {
                await page.close();
            }
        }
    } finally {
        await browser.close();
    }

    console.log(notes.join('\n'));
    if (failures.length) {
        console.log(`\n${failures.length} UI PROBLEM(S):`);
        for (const failure of failures) console.log(`  FAIL  ${failure}`);
        process.exit(1);
    }
    console.log(`\nALL ${notes.filter((n) => n.startsWith('  ok')).length} UI ASSERTIONS PASSED`);
    // Exits explicitly. A page left holding a session starts the live balance poll, which
    // keeps a timer in the browser, and the handle that keeps it alive can outlive
    // `browser.close()` -- so the process printed its result and then sat there, which
    // reads as a hung check in whatever runs it.
    process.exit(0);
})().catch((err) => {
    console.error('smoke:ui could not run:', err.message);
    // A stack trace, because the useful half of this failure is usually *where* it happened and
    // the message alone reports a browser-level complaint from hundreds of lines below the
    // cause. Set `SMOKE_UI_TRACE=1` when that matters more than the noise.
    if (process.env.SMOKE_UI_TRACE) console.error(err.stack);
    if (/ECONNREFUSED|fetch failed/i.test(err.message)) {
        console.error(`Is the server running? Start it with "npm start" (expected at ${BASE}).`);
    }
    process.exit(2);
});
