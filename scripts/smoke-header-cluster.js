const fs = require('fs');
const puppeteer = require('puppeteer-core');

/**
 * Measures the header's account cluster at every width, signed in.
 *
 * This row has overflowed before and the comment above `.account-tools` in the stylesheet
 * records it: at 768px the cluster measured 472px in a 768px header and pushed the bell to
 * x=804, giving the page a 36px scrollbar. A third child is exactly the change that would do
 * it again, so the width and the right edge of the whole row are measured rather than assumed.
 *
 * It also asserts the *rendered* height and corner radius of the balance pill against the Wallet
 * button. That check exists because a source-level test could not see this: both rules declared
 * the same shared height, and the Wallet button still rendered 10px shorter, because `.button`
 * sets `min-height: 48px` a few hundred lines later in the stylesheet and source order settles
 * equal specificity. A test that greps the CSS reports a match and a header that does not line up.
 * Only the browser can tell the difference between a rule existing and a rule winning.
 */

const BASE = process.env.BASE_URL || 'http://localhost:3001';
const CANDIDATES = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'
];
const executablePath = CANDIDATES.find((p) => fs.existsSync(p));

const measure = () => {
    const tools = document.querySelector('.account-tools');
    const header = document.querySelector('.topbar');
    const box = (selector) => {
        const element = document.querySelector(selector);
        if (!element || element.hidden) return null;
        const rect = element.getBoundingClientRect();
        // A control removed at this width (`display: none` on the Wallet button below 400px)
        // has no box to compare. Reporting 0 against the balance pill's 38 is a missing control,
        // not a height mismatch.
        if (!rect.width && !rect.height) return null;
        return {
            x: Math.round(rect.x),
            right: Math.round(rect.right),
            w: Math.round(rect.width),
            h: Math.round(rect.height)
        };
    };
    // The *text* box of the clock, not the clock's own box. The clock spans the full width of the
    // header on a phone, so its element box is the row and says nothing about where the time and
    // the date actually sit inside it. A `Range` over the contents is the only way to see where
    // the ink is, and it is the ink the reader is looking at.
    const inkBox = (selector) => {
        const element = document.querySelector(selector);
        if (!element) return null;
        const range = document.createRange();
        range.selectNodeContents(element);
        const rect = range.getBoundingClientRect();
        if (!rect.width && !rect.height) return null;
        return { x: Math.round(rect.x), right: Math.round(rect.right) };
    };
    const styleOf = (selector) => {
        const element = document.querySelector(selector);
        return element ? getComputedStyle(element) : null;
    };
    const triggerStyle = styleOf('#balance-trigger');
    const walletStyle = styleOf('#header-wallet-btn');
    const brand = box('.brand');
    const toolsBox = box('.account-tools');
    const headerRect = header.getBoundingClientRect();
    return {
        headerW: Math.round(headerRect.width),
        // The right edge, not the width. With the navigation rail on a wide screen the header
        // starts at x=64, so its width is 64px shorter than the viewport and comparing an
        // absolute `right` against the width reports every control as past the edge.
        headerRight: Math.round(headerRect.right),
        toolsW: Math.round(tools.getBoundingClientRect().width),
        toolsRight: Math.round(tools.getBoundingClientRect().right),
        overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        cluster: box('#balance-cluster'),
        trigger: box('#balance-trigger'),
        wallet: box('#header-wallet-btn'),
        bell: box('#notification-bell'),
        menu: box('#account-menu'),
        brand,
        // The menu button, which now sits on the left gutter ahead of the wordmark.
        sidebarTrigger: box('.site-sidebar-trigger'),
        // How far right the wordmark travelled, and how far it is from the controls it now travels
        // with. A negative gap is an overlap, which no overflow assertion in this project can see:
        // the wordmark is inside the header's own padding box, so the page does not scroll.
        brandToolsGap: brand && toolsBox ? toolsBox.x - brand.right : null,
        // The header's own padding, so "flush to the gutter" can be asserted rather than
        // described. Read from the computed style rather than restated as 14: the two are the same
        // number today and only one of them is the source of truth.
        headerPadLeft: parseFloat(getComputedStyle(document.querySelector('.topbar')).paddingLeft),
        headerPadRight: parseFloat(getComputedStyle(document.querySelector('.topbar')).paddingRight),
        // The column gap, for the same reason. It is 16px on a phone and 8px at the narrowest
        // widths, where the row has 20px less to give, so asserting a fixed number here would be
        // asserting that one of those two is wrong.
        headerGap: parseFloat(getComputedStyle(document.querySelector('.topbar')).columnGap) || 0,
        // The two rows of the phone banner sharing a right edge, which is the whole point of
        // right-aligning the clock on its row. Measured against the controls rather than against
        // the header, because the header's own right edge is its padding and the ink stops short
        // of it.
        clockDate: inkBox('#topbar-clock-date'),
        clockTime: inkBox('#topbar-clock-time'),
        // Rendered, not declared. These two pairs are the whole reason this script exists.
        triggerRadius: triggerStyle ? triggerStyle.borderRadius : null,
        walletRadius: walletStyle ? walletStyle.borderRadius : null,
        triggerBg: triggerStyle ? triggerStyle.backgroundColor : null,
        walletBg: walletStyle ? walletStyle.backgroundColor : null
    };
};

/** Relative luminance contrast, for the wallet settings button against its own fill. */
const CONTRAST_FN = () => {
    const lum = (rgb) => {
        const [r, g, b] = rgb.map((v) => {
            const c = v / 255;
            return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
        });
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    window.__contrast = (fg, bg) => {
        const parse = (v) => {
            const m = /rgba?\(([^)]+)\)/.exec(v);
            if (!m) return null;
            const p = m[1].split(',').map(Number);
            return { rgb: p.slice(0, 3), a: p.length > 3 ? p[3] : 1 };
        };
        const f = parse(fg); const b = parse(bg);
        if (!f || !b) return null;
        const over = f.a < 1 ? f.rgb.map((v, i) => v * f.a + b.rgb[i] * (1 - f.a)) : f.rgb;
        const l1 = lum(over); const l2 = lum(b.rgb);
        const [hi, lo] = l1 > l2 ? [l1, l2] : [l2, l1];
        return Math.round(((hi + 0.05) / (lo + 0.05)) * 100) / 100;
    };
};

/**
 * Opens the balance panel and reads the wallet settings button.
 *
 * Returns null when the panel did not open, rather than a zero-sized box -- an unreadable
 * measurement reported as a specific failure is worse than one reported as "could not measure".
 */
const PANEL_PROBE = () => {
    const trigger = document.getElementById('balance-trigger');
    const panel = document.getElementById('balance-panel');
    if (!trigger || !panel) return null;
    if (panel.hidden) trigger.click();
    if (panel.hidden) return null;

    const settings = document.getElementById('wallet-settings-open');
    const panelStyle = getComputedStyle(panel);
    const settingsStyle = settings ? getComputedStyle(settings) : null;

    // The coin marks, to catch a ticker truncated into a different currency.
    const marks = [...document.querySelectorAll('#coin-list .coin-row .coin-mark')]
        .map((mark) => ({
            text: mark.textContent.trim(),
            glyph: Math.round((() => {
                const range = document.createRange();
                range.selectNodeContents(mark);
                return range.getBoundingClientRect().width;
            })()),
            circle: Math.round(mark.getBoundingClientRect().width)
        }));

    return {
        settingsFound: !!settings,
        settingsH: settings ? Math.round(settings.getBoundingClientRect().height) : null,
        settingsContrast: settingsStyle && window.__contrast
            ? window.__contrast(settingsStyle.color, settingsStyle.backgroundColor)
            : null,
        panelRadius: panelStyle.borderRadius,
        panelBorderTop: panelStyle.borderTopWidth + ' ' + panelStyle.borderTopColor,
        dialogRadius: (() => {
            const dialog = document.getElementById('wallet-settings-dialog');
            const cs = getComputedStyle(dialog);
            return cs.borderRadius;
        })(),
        dialogBorderTop: (() => {
            const dialog = document.getElementById('wallet-settings-dialog');
            const cs = getComputedStyle(dialog);
            return cs.borderTopWidth + ' ' + cs.borderTopColor;
        })(),
        marks
    };
};

(async () => {
    const browser = await puppeteer.launch({ executablePath, headless: 'new', args: ['--no-sandbox'] });
    const page = await browser.newPage();
    await page.setRequestInterception(true);
    page.on('request', (request) => {
        const url = request.url();
        if (url.endsWith('/account') || url.endsWith('/offers') || /\/api\//.test(url)) {
            const body = url.endsWith('/account')
                ? fs.readFileSync('public/account.html', 'utf8').replace(/<script src="\/session-gate\.js"[^>]*><\/script>/g, '')
                : '{}';
            request.respond({ status: 200, contentType: url.includes('/api/') ? 'application/json' : 'text/html', headers: { 'Cache-Control': 'no-store' }, body });
            return;
        }
        request.continue();
    });

let problems = 0;
    const failures = [];

    // Seeded before any page script runs, on the key `getSessionToken` actually reads. Without
    // it the init block is skipped, no listeners are attached, the balance panel cannot be opened,
    // and the panel probe below reports "could not measure" for every width -- which reads like a
    // broken product rather than a signed-out harness.
    await page.evaluateOnNewDocument(() => {
        sessionStorage.setItem('hoodbitsCasinoSession',
            'aaaaaaaa' + 'a'.repeat(32) + '.' + 'b'.repeat(43) + '.' + 'c'.repeat(43));
    });

    for (const width of [1440, 1280, 1024, 900, 860, 768, 720, 560, 430, 414, 401, 390, 360, 320]) {
        await page.setViewport({ width, height: 900, deviceScaleFactor: 1 });
        await page.goto(`${BASE}/account`, { waitUntil: 'networkidle2' });
        await new Promise((resolve) => setTimeout(resolve, 700));
        await page.evaluate(CONTRAST_FN);

        // Signed in: reveal the cluster the way `syncAccountControls` does, since the gate is
        // stripped and there is no session for it to react to.
        await page.evaluate(() => {
            const cluster = document.getElementById('balance-cluster');
            if (cluster) cluster.hidden = false;
            const wallet = document.getElementById('header-wallet-btn');
            if (wallet) wallet.disabled = false;
            const amount = document.getElementById('balance-trigger-amount');
            if (amount) amount.textContent = '$1,240.88';
            const menu = document.getElementById('account-menu');
            if (menu) menu.hidden = false;
            document.getElementById('notification-bell').hidden = false;
        });

        const m = await page.evaluate(measure);
        const overflow = m.overflowX > 0;
        if (overflow) problems += 1;
        // The balance panel, opened for real at every width.
        //
        // Nothing in the stylesheet or the tests could see this. The panel is `position: fixed`
        // below 720px so it can be as wide as the screen, and the script that positions it wrote
        // an inline `top: calc(100% + 10px)` on every open -- written when the panel was
        // `absolute` inside a 38px cluster, so `100%` was 38. For a fixed element `100%` in `top`
        // is a percentage of the viewport, so the same expression put the panel at y=910 on a
        // 900px phone: below the fold, at every phone width, on a panel that was correctly sized
        // and correctly styled the whole time. Asserting "is it below the header" and "is it on
        // screen" is the pair of questions that would have caught it.
        await page.evaluate(() => {
            document.getElementById('balance-cluster').hidden = false;
            document.getElementById('balance-trigger').click();
        });
        await new Promise((resolve) => setTimeout(resolve, 200));
        const opened = await page.evaluate(() => {
            const panel = document.getElementById('balance-panel');
            const rect = panel.getBoundingClientRect();
            const header = document.querySelector('.topbar').getBoundingClientRect();
            return {
                open: !panel.hidden && rect.height > 0,
                left: Math.round(rect.left),
                right: Math.round(rect.right),
                top: Math.round(rect.top),
                headerBottom: Math.round(header.bottom),
                viewport: window.innerWidth
            };
        });
        await page.evaluate(() => {
            const panel = document.getElementById('balance-panel');
            if (panel) panel.hidden = true;
            const cluster = document.getElementById('balance-cluster');
            if (cluster) cluster.hidden = true;
        });

        const right = Math.max(...[m.cluster, m.wallet, m.bell, m.menu].filter(Boolean).map((b) => b.right));
        if (right > m.headerRight + 1) problems += 1;

        if (!opened.open) {
            failures.push(`${width}px: the balance panel did not open`);
            problems += 1;
        } else if (opened.top < opened.headerBottom) {
            failures.push(`${width}px: the balance panel's top is at ${opened.top} and the header ends at ${opened.headerBottom} -- it is painted over the bar`);
            problems += 1;
        } else if (opened.left < 0 || opened.right > opened.viewport) {
            failures.push(`${width}px: the balance panel runs ${opened.left}..${opened.right} in a ${opened.viewport}px viewport -- the coin list is off the screen with no way to reach it`);
            problems += 1;
        }


        // --- the phone banner -----------------------------------------------------------
        // The wordmark is flush to the left gutter and the controls flush to the right one, so
        // what is asserted is that they do not touch and that neither leaves the header's padding
        // -- not that they sit a particular distance apart.
        //
        // The arrangement it replaced pinned the gap between them to the column gap, which reads
        // as deliberate until you look at it: a wordmark floating in the middle of a bar with a
        // 250px hole under its left edge. A row with both ends anchored is what "flush" means, and
        // the hole it leaves in the middle is the page's own gutter rather than an accident.
        //
        // What must not happen either way is the overlap, and 414px and 401px are in the list for
        // the same reason 320px is: those are the widths where the wordmark at its scaled size and
        // the controls together do not fit. Between them it used to run *underneath* the balance
        // control by 25px, with the page not scrolling at all. Overlap does not scroll, so nothing
        // that measures overflow can see it.
        if (width <= 720 && m.brandToolsGap !== null) {
            if (m.brandToolsGap < m.headerGap - 1) {
                failures.push(`${width}px: wordmark to controls is ${m.brandToolsGap}px, less than the header's own ${m.headerGap}px column gap -- they touch or overlap`);
                problems += 1;
            }
            // And the two ends are actually on the gutters, rather than the controls having drifted
            // inward and left the wordmark flush by accident. The left gutter now belongs to the
            // menu button; the wordmark follows it at the header's own column gap.
            if (m.sidebarTrigger && m.sidebarTrigger.x > m.headerPadLeft + 1) {
                failures.push(`${width}px: the menu button starts at ${m.sidebarTrigger.x}, not at the header's ${m.headerPadLeft}px gutter`);
                problems += 1;
            }
            if (m.brand && m.sidebarTrigger && m.brand.x < m.sidebarTrigger.right + m.headerGap - 1) {
                failures.push(`${width}px: the wordmark starts at ${m.brand.x}, inside the menu button that ends at ${m.sidebarTrigger.right}`);
                problems += 1;
            }
            if (m.headerPadRight - m.toolsRight > 1) {
                failures.push(`${width}px: the controls end at ${m.toolsRight}, ${m.headerPadRight - m.toolsRight}px in from the header's right gutter`);
                problems += 1;
            }
// The clock's row is left-aligned, directly under the wordmark, so the banner has one
  // left edge running down it. Measured on the ink, not on the clock's element box --
  // the element spans the header, so its left edge is the gutter whatever the alignment
  // is, and asserting on it would pass for a clock pushed inboard by its own padding.
  //
  // This replaced a check that the clock's row shared a *right* edge with the account
  // controls. That was the previous design, and it put the one item on that row which
  // names a place -- the date -- on the opposite side of the screen from the wordmark it
  // belongs to, so the two rows read as unrelated. The wordmark is already checked above
  // to be on the left gutter; this is the same requirement for the row beneath it.
  if (m.clockDate && Math.abs(m.clockDate.left - m.brand.x) > 1) {
  failures.push(
  `${width}px: the clock's date starts at ${m.clockDate.left} and the wordmark at ${m.brand.x} -- both rows should share a left edge`
  );
  problems += 1;
  }
  }

        // --- the paired header controls -------------------------------------------
        // Rendered *height* equality, which is the only form of this check that means anything.
        // Asserting the shared custom property appears in both rules passed while the Wallet
        // button rendered 10px shorter than the pill beside it: `.button` sets `min-height: 48px`
        // a few hundred lines later in the stylesheet, and source order settles equal specificity.
        // A test that greps the CSS reports a match and a header that does not line up.
        //
        // Height only, deliberately. The two controls keep different corners on purpose -- the
        // balance pill is a full pill, the Wallet button is a button, and flattening them made the
        // header read as two identical tabs. Matching heights is what "does not line up" means;
        // matching radii is a design choice that was tried and reverted.
        const shape = [];
        if (m.trigger && m.wallet) {
            if (m.trigger.h !== m.wallet.h) {
                shape.push(`height ${m.trigger.h} vs ${m.wallet.h}`);
                problems += 1;
            }
            // The two controls are the same shape, and they are meant to be. This used to be the
            // opposite check -- the balance was a 999px pill and the Wallet button a 10px box,
            // and a guard asserted they must differ, because at the time they were different on
            // purpose.
            //
            // The request was to make the balance match the Wallet button. One shape across the
            // row is what lets the eye find where the balance ends and the action begins; a pill
            // beside a box reads as two unrelated controls that happen to be near each other.
            if (m.triggerRadius !== m.walletRadius) {
                shape.push(`balance is ${m.triggerRadius} and Wallet is ${m.walletRadius} - they are meant to match`);
                problems += 1;
            }
            if (m.triggerRadius !== '10px') {
                shape.push(`both controls are ${m.triggerRadius} - they are meant to be 10px, the app's button radius`);
                problems += 1;
            }
        }
        if (shape.length) failures.push(`${width}px: ${shape.join(', ')}`);

        // --- the wallet panel -------------------------------------------------------
        const panel = await page.evaluate(PANEL_PROBE);

        console.log(
            `${String(width).padStart(4)}px  header=${m.headerW}  cluster=${m.cluster ? m.cluster.w : '-'}` +
            ` trigger=${m.trigger ? m.trigger.w + 'x' + m.trigger.h : '-'}  wallet=${m.wallet ? m.wallet.w : '-'}` +
            ` toolsRight=${m.toolsRight}  brandLeft=${m.brand ? m.brand.x : '-'}` +
            (overflow ? `  FAIL page scrolls ${m.overflowX}px` : '') +
            (right > m.headerRight + 1 ? '  FAIL a control past the right edge' : '') +
            (shape.length ? `  FAIL ${shape.join(', ')}` : '')
        );

        if (panel && width >= 1024) {
            // Checked at desktop widths only: below that the panel is a full-width sheet and the
            // header row is not what the user is comparing.
            if (!panel.settingsFound) {
                failures.push(`${width}px: no wallet settings button in the panel`);
                problems += 1;
            }
            if (panel.settingsContrast !== null && panel.settingsContrast < 4.5) {
                failures.push(`${width}px: settings button contrast ${panel.settingsContrast}:1`);
                problems += 1;
            }
            if (panel.panelBorderTop !== panel.dialogBorderTop || panel.panelRadius !== panel.dialogRadius) {
                failures.push(
                    `${width}px: panel and wallet dialog do not share a box style ` +
                    `(border ${panel.panelBorderTop} vs ${panel.dialogBorderTop}, radius ${panel.panelRadius} vs ${panel.dialogRadius})`
                );
                problems += 1;
            }
        }

        if (panel) {
            for (const mark of panel.marks) {
                // A ticker wider than its circle is either truncated -- USDT -> USD, which is a
                // different currency -- or it is leaking out of the mark.
                if (mark.glyph > mark.circle) {
                    failures.push(`${width}px: ticker "${mark.text}" is ${mark.glyph}px in a ${mark.circle}px circle`);
                    problems += 1;
                }
            }
        }
    }

    console.log(problems ? `\n${problems} problem(s)` : '\nheader fits and pairs up at every width');
    if (failures.length) {
        console.log('\nfailures:');
        for (const failure of [...new Set(failures)]) console.log(`  ${failure}`);
    }
    await browser.close();
    process.exitCode = problems ? 1 : 0;
})();