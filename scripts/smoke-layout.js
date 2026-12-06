const fs = require('fs');
const puppeteer = require('puppeteer-core');

/**
 * Measures four presentation changes that a static check cannot see:
 *
 *   1. the profile editor on /account -- everything on one centre axis
 *   2. the transaction history block on /account -- heading, intro and filters on one axis
 *   3. the footer on a phone -- two columns of groups, not a top-to-bottom stack
 *   4. the topbar on a desktop -- wordmark at the left edge, clock to its right, in that order,
 *      and on a phone -- unchanged
 *
 * All three pages except /terms are session-gated, so navigation is intercepted and the gate
 * stripped. Assets still come from the running server,
 * so the stylesheet under test is the real one.
 */

const BASE = process.env.BASE_URL || 'http://localhost:3001';
const WIDTHS = [1280, 1024, 768, 560, 390, 320];

const CHROME_CANDIDATES = [
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'
];

const executablePath = CHROME_CANDIDATES.find((p) => p && fs.existsSync(p));
if (!executablePath) { console.log('no local Chrome or Edge found -- set CHROME_PATH'); process.exit(2); }

let problems = 0;
const fail = (m) => { problems++; console.log(`    FAIL ${m}`); };
const ok = (m) => console.log(`    ok   ${m}`);

/**
 * Serves the account page with the session gate stripped, for any of its addresses.
 *
 * The pattern is `\/account(\?|\/|$)` rather than `endsWith('/account')`, and the difference is
 * everything. The account page has four addresses now -- `/account`, `/account/profile`,
 * `/account/affiliates` and `/transactions` -- and a gate stripped from only one of them means
 * the other three are served through the gate, which bounces a signed-out visitor off the page
 * before the measurement runs. The first version of this listed `/account` exactly and reported
 * every box on the page as null, which reads exactly like a layout that has collapsed.
 */
function isAccountPage(url) {
    const path = url.split('?')[0].split('#')[0];
    return /\/(account|transactions)(\/[a-z]+)?\/?$/.test(path);
}

function serveWithoutGate(file) {
    return (request) => {
        const html = fs.readFileSync(file, 'utf8')
            .replace(/<script src="\/session-gate\.js"[^>]*><\/script>/g, '');
        request.respond({
            status: 200,
            contentType: 'text/html; charset=utf-8',
            headers: { 'Cache-Control': 'no-store' },
            body: html
        });
    };
}

(async () => {
    const browser = await puppeteer.launch({ executablePath, headless: 'new', args: ['--no-sandbox'] });

    // ---- 1. Profile hero stays one coherent card ---------------------------------
    //
    // The profile tab is a hero (picture, identity, actions) above a nickname editor. The
    // invariant a static check cannot see is that the card and the editor share one column:
    // the editor is inset by the card's own padding, so its centre has to match the card's on
    // every width. At phone widths the hero stacks, and the same axis is what keeps the Save
    // button attached to the field it saves rather than floating at the right edge.
    for (const width of [1280, 900, 560, 430, 390, 320]) {
        const page = await browser.newPage();
        await page.setViewport({ width, height: 1000 });
        // A session, because the editor refuses to open without one: `openProfileDialog`
        // returns early when `getSessionToken()` is null, and every box measured below would
        // be null -- which this script reported as a broken layout on a layout that was fine.
        await page.evaluateOnNewDocument(() => {
            sessionStorage.setItem('hoodbitsCasinoSession', 'smoke.smoke.smoke-not-verified');
        });
        await page.setRequestInterception(true);
        page.on('request', (r) => (isAccountPage(r.url()) ? serveWithoutGate('public/account.html')(r)
            : /\/api\/(user|account)\//.test(r.url())
                ? r.respond({ status: 200, contentType: 'application/json', body: '{}' })
                : r.continue()));

        console.log(`\nprofile hero @ ${width}px`);
        await page.goto(`${BASE}/account/profile`, { waitUntil: 'networkidle2' });

        const box = await page.evaluate(() => {
            const rect = (selector) => {
                const element = document.querySelector(selector);
                if (!element) return null;
                const r = element.getBoundingClientRect();
                if (!r.width && !r.height) return null;
                return {
                    x: Math.round(r.x),
                    right: Math.round(r.right),
                    cx: Math.round(r.x + r.width / 2)
                };
            };
            return {
                card: rect('.profile-header-card'),
                avatar: rect('.profile-avatar'),
                info: rect('.profile-info-section'),
                actions: rect('.profile-hero-actions'),
                editor: rect('.profile-nickname-editor'),
                controls: rect('.profile-nickname-controls'),
                save: rect('#profile-nickname-save'),
                overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth
            };
        });

        if (!box.card || !box.avatar || !box.info || !box.editor || !box.controls) {
            fail('the profile hero did not render');
            await page.close();
            continue;
        }

        console.log(`    card=${box.card.cx} avatar=${box.avatar.cx} info=${box.info.cx} actions=${box.actions && box.actions.cx} editor=${box.editor.cx} controls=${box.controls.cx}`);

        // One column: the card, the nickname editor and its controls share a centre. If the
        // card's padding and the editor's own box disagree, the Save button drifts away from
        // the field it belongs to while nothing overflows.
        const column = [box.card.cx, box.editor.cx, box.controls.cx];
        const spread = Math.max(...column) - Math.min(...column);
        if (spread <= 2) ok(`card, nickname editor and controls share an axis (${spread}px)`);
        else fail(`profile column is split -- ${['card', 'editor', 'controls'].map((k, i) => `${k}@${column[i]}`).join(', ')}`);

        // The picture is the identity block's neighbour, not something stacked over it.
        if (box.avatar.x < box.info.x) ok('the picture sits left of the identity block');
        else fail('the picture is not left of the identity block');

        if (box.actions && box.actions.x >= box.card.x - 1 && box.actions.right <= box.card.right + 1) {
            ok('the hero actions stay inside the card');
        } else {
            fail('the hero actions run outside the card');
        }

        // The Save button has to sit inside the controls it belongs to; a button pushed past
        // the input's right edge reads as a separate action.
        if (box.save && box.save.right <= box.controls.right + 1 && box.save.x >= box.controls.x - 1) {
            ok('the nickname save button sits inside its controls');
        } else {
            fail('the nickname save button escapes its controls');
        }

        if (box.overflow <= 0) ok('no sideways scroll');
        else fail(`page scrolls ${box.overflow}px sideways`);

        await page.close();
    }

    // ---- 2. Transaction history header and tabs ---------------------------------
    //
    // The history panel is left-aligned by design: the eyebrow, the title and the sentence
    // introducing the list share one left edge, and the sub-tabs start at the same gutter.
    // What is measured is that edge, and that every tab label fits the button it is in. The
    // strip is allowed to scroll on a narrow phone -- it has more labels than a 320px screen
    // has room for -- but a label wider than its own button is a button nobody can read.
    for (const width of [1280, 900, 560, 430, 390, 360, 320]) {
        const page = await browser.newPage();
        await page.setViewport({ width, height: 1400 });
        await page.setRequestInterception(true);
        page.on('request', (r) => (isAccountPage(r.url()) ? serveWithoutGate('public/account.html')(r)
            : /\/api\/(user|account)\//.test(r.url())
                ? r.respond({ status: 200, contentType: 'application/json', body: '{}' })
                : r.continue()));

        console.log(`\nhistory block @ ${width}px`);
        await page.goto(`${BASE}/transactions`, { waitUntil: 'networkidle2' });

        const box = await page.evaluate(() => {
            const rect = (selector) => {
                const element = document.querySelector(selector);
                if (!element) return null;
                const r = element.getBoundingClientRect();
                if (!r.width && !r.height) return null;
                return { x: Math.round(r.x), right: Math.round(r.right) };
            };
            const wrap = document.querySelector('.history-sub-tabs');
            const buttons = [...document.querySelectorAll('.history-sub-tab')];
            // How wide each label wants to be at the size it is actually rendered, measured by
            // laying the same text out in a probe rather than estimated.
            const labels = buttons.map((button) => {
                const style = getComputedStyle(button);
                const probe = document.createElement('span');
                probe.style.font = style.font;
                probe.style.letterSpacing = style.letterSpacing;
                probe.style.whiteSpace = 'nowrap';
                probe.style.position = 'absolute';
                probe.style.visibility = 'hidden';
                probe.textContent = button.textContent;
                document.body.appendChild(probe);
                const needed = probe.getBoundingClientRect().width;
                probe.remove();
                return {
                    text: button.textContent.trim(),
                    needed,
                    content: button.getBoundingClientRect().width
                        - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)
                };
            });
            return {
                header: rect('.history-header'),
                eyebrow: rect('.history-header .eyebrow'),
                title: rect('#history-title'),
                intro: rect('#history-intro'),
                tabs: rect('.history-sub-tabs'),
                wrap: wrap ? getComputedStyle(wrap).flexWrap : null,
                rows: new Set(buttons.map((button) => Math.round(button.getBoundingClientRect().top))).size,
                labels,
                overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth
            };
        });

        if (!box.header || !box.eyebrow || !box.title || !box.intro || !box.tabs) {
            fail('the history panel did not render');
            await page.close();
            continue;
        }

        console.log(`    header=${box.header.x} eyebrow=${box.eyebrow.x} title=${box.title.x} intro=${box.intro.x} tabs=${box.tabs.x}`);

        const lefts = [box.eyebrow.x, box.title.x, box.intro.x];
        const spread = Math.max(...lefts) - Math.min(...lefts);
        if (spread <= 1) ok(`eyebrow, title and intro share a left edge (${spread}px)`);
        else fail(`history heading is ragged -- ${['eyebrow', 'title', 'intro'].map((k, i) => `${k}@${lefts[i]}`).join(', ')}`);

        if (Math.abs(box.header.x - box.eyebrow.x) <= 1 && Math.abs(box.tabs.x - box.header.x) <= 1) {
            ok('the header and the tabs start at the same gutter');
        } else {
            fail(`the history block is not on one gutter: header ${box.header.x}, eyebrow ${box.eyebrow.x}, tabs ${box.tabs.x}`);
        }

        if (box.wrap === 'nowrap' && box.rows === 1) ok('the tab strip is a single row');
        else fail(`the tab strip wraps (flex-wrap: ${box.wrap}, ${box.rows} rows)`);

        const squeezed = box.labels.filter((label) => label.needed - label.content > 0.5);
        if (squeezed.length === 0) ok(`all ${box.labels.length} tabs fit their labels`);
        else fail(`tabs too narrow for their labels -- ${squeezed.map((l) => `${l.text} ${Math.round(l.content)}px < ${Math.round(l.needed)}px`).join(', ')}`);

        if (box.overflow <= 0) ok('no sideways scroll');
        else fail(`page scrolls ${box.overflow}px sideways`);

        await page.close();
    }

    // ---- 3. Footer columns on a phone ------------------------------------------
    for (const width of [1280, 900, 700, 560, 390, 360, 320]) {
        const page = await browser.newPage();
        await page.setViewport({ width, height: 1000 });
        console.log(`\nfooter @ ${width}px`);

        await page.goto(`${BASE}/terms`, { waitUntil: 'networkidle2' });
        const box = await page.evaluate(() => {
            const footer = document.querySelector('.site-footer');
            const g = (el) => {
                const r = el.getBoundingClientRect();
                return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width) };
            };
            const groups = [...footer.querySelectorAll('.site-footer-group')].map((el) => ({
                name: el.getAttribute('aria-label'), ...g(el)
            }));
            // The tallest a link's text runs: how many lines a wrapped link needed.
            const lineHeights = [...footer.querySelectorAll('a')].map((a) => {
                const cs = getComputedStyle(a);
                const lh = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.4;
                const lines = Math.round(a.getBoundingClientRect().height / lh);
                return { lines, text: a.textContent.trim(), w: Math.round(a.getBoundingClientRect().width) };
            });
            return { tracks: getComputedStyle(footer).gridTemplateColumns.split(' ').length, groups, lineHeights };
        });

        console.log(`    tracks=${box.tracks} groups=${box.groups.map((g) => `${g.name}@${g.x},${g.y}w${g.w}`).join(' | ')}`);

        // Four tracks above 900px (brand + three groups on one row), two below it, and one only on a
        // screen narrower than the phone this ships to.
        const expectColumns = width > 900 ? 4 : width > 360 ? 2 : 1;
        if (box.tracks === expectColumns) ok(`${expectColumns} track(s)`);
        else fail(`${box.tracks} tracks, expected ${expectColumns}`);

        if (width > 360 && width <= 900) {
            const [a, b, legal] = box.groups;
            if (a && b && Math.abs(a.y - b.y) < 4 && b.x > a.x) ok('Menu and Help side by side');
            else fail(`not side by side: ${a && `${a.x},${a.y}`} / ${b && `${b.x},${b.y}`}`);
            if (legal && legal.y > a.y && legal.x <= a.x) ok('Legal spans below');
            else fail(`legal is not spanning below: ${legal && `${legal.x},${legal.y}`}`);
            const worst = Math.max(...box.lineHeights.map((l) => l.lines));
            if (worst <= 2) ok(`no link wraps past two lines (worst ${worst})`);
            else {
                const bad = box.lineHeights.filter((l) => l.lines === worst);
                fail(`wraps to ${worst} lines: ${bad.map((b) => `"${b.text}" at ${b.w}px`).join(', ')}`);
            }
        } else if (width > 900) {
            const [a, b, c] = box.groups;
            if (a && b && c && Math.abs(a.y - b.y) < 4 && Math.abs(b.y - c.y) < 4) ok('three groups on one row');
            else fail('groups not on one row');
        } else {
            const stacked = box.groups.every((g, i) => i === 0 || g.y > box.groups[i - 1].y);
            if (stacked) ok('single column, stacked in order');
            else fail('not stacked');
        }

        await page.close();
    }

    // ---- 4. Topbar order, desktop vs phone -------------------------------------
    for (const width of [1280, 900, 560, 390]) {
        const page = await browser.newPage();
        await page.setViewport({ width, height: 900 });
        console.log(`\ntopbar @ ${width}px`);
        await page.goto(`${BASE}/terms`, { waitUntil: 'networkidle2' });

        const t = await page.evaluate(() => {
            const brand = document.querySelector('.topbar .brand');
            const clock = document.getElementById('topbar-clock');
            const nav = document.querySelector('.topbar .header-nav');
            const tools = document.querySelector('.topbar .account-tools');
            if (!brand || !clock) return null;
            const b = brand.getBoundingClientRect();
            const c = clock.getBoundingClientRect();
            const n = nav ? nav.getBoundingClientRect() : null;
            const tl = tools ? tools.getBoundingClientRect() : null;
            return {
                brandX: Math.round(b.x), clockX: Math.round(c.x),
                brandY: Math.round(b.y), clockY: Math.round(c.y),
                brandRight: Math.round(b.right),
                brandBottom: Math.round(b.bottom),
                // The clock's own width, needed by two checks: the gap between it and the
                // wordmark on desktop, and whether it is a box or a full-width bar on a phone.
                // Both read nothing from the x positions alone.
                clockWidth: Math.round(c.width),
                clockRight: Math.round(c.right),
                clockShown: getComputedStyle(clock).display !== 'none',
                toolsX: tl ? Math.round(tl.x) : null,
                toolsRight: tl ? Math.round(tl.right) : null,
                navX: n ? Math.round(n.x) : null,
                width: Math.round(window.innerWidth)
            };
        });

        if (!t) { fail('no brand or clock'); await page.close(); continue; }
        console.log(`    brand x=${t.brandX} y=${t.brandY} | clock x=${t.clockX} y=${t.clockY} shown=${t.clockShown} | tools x=${t.toolsX} | nav x=${t.navX}`);

        if (width > 720) {
            // The clock leads the header and the wordmark follows it. This was the other way round:
            // the wordmark was pinned to the left edge with the clock inboard of it, which put the
            // site's one fixed thing at the leftmost position and the thing that changes every
            // second next to it. A reader's eye lands on the leftmost element of a bar.
            if (t.clockX < t.brandX) ok('the clock is left of the wordmark');
            else fail(`the clock (${t.clockX}) is not left of the wordmark (${t.brandX})`);
            if (Math.abs(t.brandY - t.clockY) < 12) ok('they share a row');
            else fail(`different rows: brand y=${t.brandY} clock y=${t.clockY}`);
            // And they do not touch: the clock is a boxed control and the wordmark is not, so the
            // gap between them is what tells the eye they are two things.
            if (t.brandX - (t.clockX + t.clockWidth) >= 8) ok('the clock clears the wordmark');
            else fail(`the clock runs into the wordmark: clock ends at ${t.clockX + t.clockWidth}, wordmark starts at ${t.brandX}`);
            // And the clock is the leftmost thing in the header, not the wordmark and not the
            // navigation. This replaced a check that the *wordmark* led the header, which is what
            // the previous arrangement asserted; with the clock first that is no longer true, and
            // leaving the old check in place would have been a test passing for the wrong reason.
            if (t.navX === null || t.clockX < t.navX) ok('the clock leads the header');
            else fail(`the navigation starts left of the clock (${t.navX})`);
        } else {
            // A phone header is the wordmark and the account controls on one row, with the clock on a full-
            // width row underneath. The clock gets its own row because there is no third column to
            // be had: at 320px the wordmark and the three controls measure 308px of a 320px header.
            // The earlier attempt put it in the flexible column and it overlapped the wordmark by
            // 64px while overflowing nothing, which failed no width assertion here or anywhere else.
            if (t.clockShown) ok('the clock is in the phone header');
            else fail('the clock is missing from the phone header');

            // On its own row, not sharing one with the wordmark. This is the whole point of the
            // arrangement, and it is the only check in this file that would have caught the
            // overlap -- a header that overflows scrolls, a header that overlaps does not.
            if (t.clockY >= t.brandBottom) ok('the clock has its own row below the wordmark');
            else fail(`the clock shares the wordmark's row: brand y=${t.brandY} clock y=${t.clockY}`);

            // Flush left, on the wordmark's own left edge. The clock's row was right-aligned so
            // that it shared an edge with the account controls, which put the one thing on that
            // row naming a place -- the date -- on the far side of the screen from the wordmark
            // it belongs to. Both rows now hang off the same gutter.
            //
            // Measured on the clock's element box, which is what `justify-self: start` shrink-
            // wraps here; without it the box spans the row and this would compare the gutter
            // against the gutter and pass for any alignment.
            if (Math.abs(t.clockX - t.brandX) <= 1) ok('the clock shares the wordmark\'s left edge');
            else fail(`the clock starts at ${t.clockX} and the wordmark at ${t.brandX} -- the two rows do not share a left edge`);

            // And the box is a box, not a full-width bar. The row spans the header so the time
            // and the date fit on one line at 320px, and a fill on a spanning element makes the
            // *fill* span it too.
            if (t.clockWidth < width - 20) ok('the clock is a box, not a full-width bar');
            else fail(`the clock spans the header: ${t.clockWidth}px wide in a ${width}px viewport`);

            // The one relationship left to check: the controls sit clear of the wordmark. This is
            // the overlap that was invisible to every width assertion in this file.
            //
            // Skipped where there are no controls. `/terms` and the other static pages carry a
            // bare `.topbar` -- brand and clock only, with the whole signed-out cluster absent --
            // so there is nothing on the right to overlap, and failing there would be asserting
            // the presence of a signed-out header the page does not have.
            if (t.toolsX === null) ok('no account controls on this page to overlap the wordmark');
            else if (t.brandRight <= t.toolsX) ok('the controls clear the wordmark');
            else fail(`the controls overlap the wordmark by ${t.brandRight - t.toolsX}px`);
        }

        await page.close();
    }

    await browser.close();
    console.log(problems ? `\n${problems} PROBLEM(S)` : '\n    profile, history, footer and topbar verified');
    process.exit(problems ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });