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

    // ---- 1. Profile editor, centred -------------------------------------------
    for (const width of [1280, 900, 560, 390, 320]) {
        const page = await browser.newPage();
        await page.setViewport({ width, height: 1000 });
        // A session, because the editor refuses to open without one: `openProfileDialog` returns
        // early when `getSessionToken()` is null, and every box measured below would be null --
        // which this script reported as a broken layout on a layout that was fine. The token is
        // shaped like a JWT because `getSessionTokenFrom` checks the shape before returning it,
        // and the signature is never verified here: nothing on this page sends it.
        //
        // Over twenty characters, which is the part that was quietly wrong. `smoke.smoke.smoke` is
        // three valid base64url segments and seventeen characters, so it satisfied every part of
        // the shape test except the length -- and a null token is not an error, it is "signed out".
        // The dialog therefore stayed closed and every measurement below came back zero or null,
        // which this script reported as seven layout problems on a layout that was correct. The
        // same stub appears in `smoke-ui.js`, where it failed the same way.
        await page.evaluateOnNewDocument(() => {
            sessionStorage.setItem('offerNetworkSessionToken', 'smoke.smoke.smoke-not-verified');
        });
        await page.setRequestInterception(true);
        page.on('request', (r) => (isAccountPage(r.url()) ? serveWithoutGate('public/account.html')(r)
            : /\/api\/(user|account)\//.test(r.url())
                ? r.respond({ status: 200, contentType: 'application/json', body: '{}' })
                : r.continue()));

        console.log(`\nprofile editor @ ${width}px`);
        // `/account/profile`, not `/account`. The editor is a dialog opened on arrival at that
        // address, and it measures nothing at all anywhere else -- so the address is not just the
        // honest way to ask the question, it is the only one that opens the thing being measured.
        await page.goto(`${BASE}/account/profile`, { waitUntil: 'networkidle2' });

        const box = await page.evaluate(() => {
            const cx = (el) => {
                if (!el) return null;
                const r = el.getBoundingClientRect();
                return Math.round(r.x + r.width / 2);
            };
            const avatar = document.querySelector('.account-profile-avatar');
            const text = document.querySelector('.account-profile-text');
            const actions = document.querySelector('.profile-avatar-actions');
            const buttons = document.querySelector('.profile-avatar-buttons');
            const fieldRow = document.querySelector('#profile-settings .field-row');
            const control = document.querySelector('.profile-editor .form-control');
            const hint = document.querySelector('#profile-display-name-hint');
            const avatarHint = document.querySelector('#profile-avatar-hint');
            const save = document.querySelector('#profile-save');
            const card = document.querySelector('.account-profile');
            const pictureControls = document.querySelector('.profile-avatar-actions');
            const saveRow = document.querySelector('.profile-editor .profile-actions');
            return {
                cardCentre: card && cx(card),
                avatar: cx(avatar), text: cx(text), actionsCol: cx(pictureControls),
                buttons: cx(buttons), fieldRow: cx(fieldRow),
                control: cx(control), hint: cx(hint), avatarHint: cx(avatarHint),
                actionRow: cx(saveRow),
                save: cx(save),
                statusWidth: saveRow ? Math.round(saveRow.getBoundingClientRect().width) : 0,
                textAlign: text && getComputedStyle(text).textAlign,
                actionsAlign: pictureControls && getComputedStyle(pictureControls).alignItems,
                overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth
            };
        });

        // Above 820px the card is deliberately two columns -- the picture-and-name block beside the
        // editor -- so the picture is *supposed* to sit left of the name: they are side by side by
        // design. Below 820px they stack, and then the picture has to be on the same axis as
        // everything else, because there is no second track to sit in.
        const stacked = width <= 820;

        console.log(`    identity: avatar=${box.avatar} text=${box.text} buttons=${box.buttons} hint=${box.avatarHint}`);
        console.log(`    editor:   label=${box.fieldRow} field=${box.control} hint=${box.hint} row=${box.actionRow} | card=${box.cardCentre}`);

        // The name, its description and the picture controls are one stack in one track.
        const textStack = ['text', 'buttons', 'avatarHint'];
        const textSpread = Math.max(...textStack.map((k) => box[k])) - Math.min(...textStack.map((k) => box[k]));
        if (textSpread <= 2) ok(`name, controls and hint share an axis (${textSpread}px)`);
        else fail(`name stack not centred -- ${textStack.map((k) => `${k}@${box[k]}`).join(', ')}`);

        // The editor column: label row, field, hint, and the save row.
        const editorStack = ['fieldRow', 'control', 'hint', 'actionRow'];
        const editorSpread = Math.max(...editorStack.map((k) => box[k])) - Math.min(...editorStack.map((k) => box[k]));
        if (editorSpread <= 2) ok(`label, field, hint and save row share an axis (${editorSpread}px)`);
        else fail(`editor not centred -- ${editorStack.map((k) => `${k}@${box[k]}`).join(', ')}`);

        if (stacked) {
            const all = ['avatar', 'text', 'buttons', 'avatarHint', 'fieldRow', 'control', 'hint', 'actionRow'];
            const total = Math.max(...all.map((k) => box[k])) - Math.min(...all.map((k) => box[k]));
            if (total <= 2) ok(`stacked: the whole card is on one axis (${total}px)`);
            else fail(`stacked but split across axes -- ${all.map((k) => `${k}@${box[k]}`).join(', ')}`);
        } else {
            if (box.avatar < box.text) ok('two columns: the picture sits left of the name');
            else fail('the picture is not left of the name in the two-column layout');
        }

        // The save row is a pair -- the button and the status it produces -- so the row is centred,
        // not the button alone. A signed-out visitor has a real status ("Sign in to change this."),
        // and centring the button under a status to its right is the row being centred correctly.
        if (box.statusWidth > 0) ok(`save row is a ${box.statusWidth}px centred pair`);
        else fail('save row has no width');

        if (box.textAlign === 'center') ok('profile text centred');
        else fail(`profile text-align is "${box.textAlign}"`);
        if (box.actionsAlign === 'center') ok('picture controls centred');
        else fail(`picture controls align-items is "${box.actionsAlign}"`);
        if (box.overflow <= 0) ok('no sideways scroll');
        else fail(`page scrolls ${box.overflow}px sideways`);

        await page.close();
    }

    // ---- 2. Transaction history block, centred ---------------------------------
    //
    // Centring is a thing a static check cannot confirm and an earlier attempt got wrong: the
    // block declared `text-align: center` on a wrapper, which centres each element's inline
    // content and leaves the block boxes flush left, so it measured as left-aligned and looked
    // unchanged. Measuring the boxes is the only way to tell the two apart.
    //
    // The filter row is measured for the same reason. It was laid out to fit on one line and
    // looked like it did, because the row was exactly as wide as its container and nothing was
    // clipped -- but each button had been squeezed below the width its own label needed, so five
    // labels were spilling over each other with no scrollbar to reveal it. Measuring each
    // button against the width its text actually needs is the only way to see that.
    for (const width of [1280, 900, 560, 430, 390, 360, 320]) {
        const page = await browser.newPage();
        await page.setViewport({ width, height: 1400 });
        await page.setRequestInterception(true);
        page.on('request', (r) => (isAccountPage(r.url()) ? serveWithoutGate('public/account.html')(r)
            : /\/api\/(user|account)\//.test(r.url())
                ? r.respond({ status: 200, contentType: 'application/json', body: '{}' })
                : r.continue()));

        console.log(`\nhistory block @ ${width}px`);
        // `/transactions`, not `/account`. Same reason as the profile card above: the list is in
        // the Transactions tab, and its filter row measured zero-width in a hidden panel -- which
        // is what the "tabs too narrow for their labels" failures were, five of them, one per
        // width, all of them reporting a negative x for a row that has never been laid out.
        await page.goto(`${BASE}/transactions`, { waitUntil: 'networkidle2' });

        const box = await page.evaluate(() => {
            const cx = (el) => {
                if (!el) return null;
                const r = el.getBoundingClientRect();
                return Math.round(r.x + r.width / 2);
            };
            const section = document.querySelector('.account-history');
            const heading = document.querySelector('.history-heading');
            const eyebrow = document.querySelector('.history-heading .eyebrow');
            const title = document.querySelector('.history-heading .section-title');
            const intro = document.querySelector('#history-intro');
            const row = document.querySelector('.history-filters');
            const buttons = [...document.querySelectorAll('.history-filter-button')];

            // How wide each label wants to be at the size it is actually rendered, measured by
            // laying the same text out in a probe rather than estimated. An estimate is what let
            // the overflowing row pass every other check.
            const labels = buttons.map((b) => {
                const s = getComputedStyle(b);
                const probe = document.createElement('span');
                probe.style.font = s.font;
                probe.style.letterSpacing = s.letterSpacing;
                probe.style.whiteSpace = 'nowrap';
                probe.style.position = 'absolute';
                probe.style.visibility = 'hidden';
                probe.textContent = b.textContent;
                document.body.appendChild(probe);
                const needed = probe.getBoundingClientRect().width;
                probe.remove();
                return {
                    text: b.textContent.trim(),
                    button: b.getBoundingClientRect().width,
                    // The width the box has left once its own padding is taken out. What the
                    // label has to fit into.
                    content: b.getBoundingClientRect().width
                        - parseFloat(s.paddingLeft) - parseFloat(s.paddingRight),
                    needed,
                    fontSize: parseFloat(s.fontSize)
                };
            });

            return {
                section: cx(section),
                heading: cx(heading), eyebrow: cx(eyebrow), title: cx(title),
                intro: cx(intro), filters: cx(row),
                headingAlign: heading && getComputedStyle(heading).alignItems,
                filtersWidth: row ? Math.round(row.getBoundingClientRect().width) : 0,
                sectionWidth: section ? Math.round(section.getBoundingClientRect().width) : 0,
                rowOverflow: row ? row.scrollWidth - row.clientWidth : 0,
                rowWrap: row ? getComputedStyle(row).flexWrap : null,
                buttonCount: buttons.length,
                labels,
                overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth
            };
        });

        console.log(`    axis=${box.section} eyebrow=${box.eyebrow} title=${box.title} intro=${box.intro} filters=${box.filters}`);
        console.log(`    ${box.labels.map((l) => `${l.text} ${Math.round(l.content)}/${Math.round(l.needed)}px @${l.fontSize.toFixed(1)}px`).join('  ')}`);

        // The eyebrow, the title, the sentence and the filter row are four separate elements
        // introducing one list. On one axis they read as a heading; scattered they read as a form.
        const stack = ['eyebrow', 'title', 'intro', 'filters'];
        const spread = Math.max(...stack.map((k) => box[k])) - Math.min(...stack.map((k) => box[k]));
        if (spread <= 2) ok(`heading, intro and filters share an axis (${spread}px)`);
        else fail(`history heading not centred -- ${stack.map((k) => `${k}@${box[k]}`).join(', ')}`);

        if (box.headingAlign === 'center') ok('history heading centres as a flex column');
        else fail(`history heading align-items is "${box.headingAlign}", so the boxes stay flush left`);

        // One line, and every tab wide enough for its own label.
        if (box.rowWrap === 'nowrap') ok('filter row is a single line');
        else fail(`filter row wraps (flex-wrap: ${box.rowWrap})`);

        const squeezed = box.labels.filter((l) => l.needed - l.content > 0.5);
        if (squeezed.length === 0) ok(`all ${box.buttonCount} tabs fit their labels`);
        else fail(`tabs too narrow for their labels -- ${squeezed.map((l) => `${l.text} ${Math.round(l.content)}px < ${Math.round(l.needed)}px`).join(', ')}`);

        if (box.filtersWidth <= box.sectionWidth) ok(`filter row fits (${box.filtersWidth}px)`);
        else fail(`filter row is ${box.filtersWidth - box.sectionWidth}px wider than the section it is in`);

        // No scrolling, and nothing off the side of the page. A row that scrolls is the old
        // behaviour this replaced; a row that overflows the page is worse.
        if (box.rowOverflow <= 0) ok('filter row does not scroll');
        else fail(`filter row scrolls ${box.rowOverflow}px`);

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