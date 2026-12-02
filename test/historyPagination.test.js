const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

/**
 * The transactions list pages, and the page has to be cut on the server.
 *
 * The endpoint returns five rows at a time now, with the true total in `X-Total-Count`, and the
 * filter tabs ask the server for their own type. The reason is arithmetic rather than taste: a
 * window cut before a filter is applied counts the wrong rows, so the Deposits tab would show
 * three of twenty and "page 2" would skip or repeat depending on where the deposits happened
 * to fall. These are structural assertions over the real source, because the properties being
 * protected are about which query runs and what the response header says -- neither of which a
 * unit test of a helper would catch if the route stopped using it.
 */

const routes = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'routes', 'userRoutes.js'),
    'utf8'
);
const historyPage = fs.readFileSync(
    path.join(__dirname, '..', 'public', 'history.js'),
    'utf8'
);
const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
const accountHtml = fs.readFileSync(
    path.join(__dirname, '..', 'public', 'account.html'),
    'utf8'
);
const historyHtml = fs.readFileSync(
    path.join(__dirname, '..', 'public', 'history.html'),
    'utf8'
);

/** The body of the `/history` route handler, by brace matching from its declaration. */
function historyHandler() {
    const start = routes.indexOf("router.get('/history'");
    assert.notEqual(start, -1, 'the /history route is not registered');
    const bodyStart = routes.indexOf('{', start);
    let depth = 0;
    for (let i = bodyStart; i < routes.length; i += 1) {
        const character = routes[i];
        if (character === '{') depth += 1;
        else if (character === '}') {
            depth -= 1;
            if (depth === 0) return routes.slice(start, i + 1);
        }
    }
    throw new Error('unbalanced braces while extracting the /history handler');
}

/**
 * The body of a media query block, by brace matching from its opening condition.
 *
 * Not a regex with `[\s\S]*?` across it. That is how a prose mention of a selector inside a
 * comment gets matched instead of the rule, and how a search from one media block runs on into
 * the next one -- both of which happened while writing these assertions, and both of which pass
 * or fail for reasons that have nothing to do with the CSS. `nth` picks which of several blocks
 * with the same condition, in source order.
 */
/**
 * The body of a `@media` block, matched by the rule it contains rather than by its position.
 *
 * This took an `nth` index, and that was a trap: the phone block holding the history filter rules
 * was the fifth `@media (max-width: 720px)` in the file, so every new 720px block added anywhere
 * above it silently re-pointed the test at a different block. It did not fail as "block missing"
 * -- it failed as "the phone label size is not fluid with the width", a sentence about history
 * filters reporting a block that had nothing to do with them. A positional selector for source
 * code is the same mistake as `nth-child` for an element: correct today, wrong after any edit.
 *
 * `containing` is the first rule's selector as it appears in the block. Matched literally rather
 * than parsed, so the assertion below still describes what it means.
 */
function mediaBlock(source, condition, containing) {
    const open = `@media (${condition})`;
    let start = -1;
    while (true) {
        start = source.indexOf(open, start + 1);
        if (start === -1) {
            throw new Error(
                `no @media (${condition}) block containing ${containing} in the stylesheet`
            );
        }
        const body = braceBlockAt(source, source.indexOf('{', start));
        if (body.includes(containing)) return body;
    }
}

/** The first block at or after `open`, or `null` if the condition is not present at all. */
function mediaBlockContainingIfPresent(source, condition) {
    const open = `@media (${condition})`;
    const start = source.indexOf(open);
    if (start === -1) return '';
    return braceBlockAt(source, source.indexOf('{', start));
}

/** The balanced-brace body that starts at the `{` at or after `from`. */
function braceBlockAt(source, from) {
    let depth = 0;
    for (let i = from; i < source.length; i += 1) {
        if (source[i] === '{') depth += 1;
        else if (source[i] === '}') {
            depth -= 1;
            if (depth === 0) return source.slice(from + 1, i);
        }
    }
    throw new Error('unbalanced braces in a media block');
}

test('the history page is cut on the server, and reports the true total', () => {
    const body = historyHandler();

    // The window and the count have to be applied to the same set, or the total describes rows
    // the caller will never be shown. The window function is what makes them one round trip and
    // therefore one moment.
    assert.match(body, /COUNT\(\*\) OVER \(\) AS total_count/, 'the total is not counted with the page');
    assert.match(body, /LIMIT \$2 OFFSET \$3/, 'the page is not windowed in SQL');
    assert.match(body, /res\.set\('X-Total-Count'/, 'the total is not reported to the client');

    // Bound, never interpolated. Both parameters are attacker-controlled, and the range check
    // in `positiveIntFromQuery` is what stops a negative or absurd value reaching the database.
    assert.doesNotMatch(body, /LIMIT \$\{req\.query/, 'a query parameter is interpolated into SQL');
    assert.doesNotMatch(body, /OFFSET \$\{req\.query/, 'a query parameter is interpolated into SQL');
});

test('an empty page past the end still reports the real total', () => {
    // A window function cannot supply a count on a page with no rows, because there are no rows
    // to carry it. Substituting the offset instead -- the tempting one-liner -- invents a
    // screenful of pages that do not exist for anyone who reaches a stale deep page.
    const body = historyHandler();
    assert.match(
        body,
        /result\.rows\.length === 0 && offset > 0[\s\S]*SELECT COUNT\(\*\)::INT AS total/,
        'an empty page falls back to a total that is not counted'
    );
    assert.doesNotMatch(
        body,
        /X-Total-Count'.*\? offset :/s,
        'the total is still being inferred from the offset'
    );
});

test('the type filter is applied in the query, not to an already-cut page', () => {
    const body = historyHandler();

    // Filtering after the window is the bug this replaces. The predicate has to sit in the
    // WHERE clause so the count and the rows describe the same set.
    //
    // `ANY($4)` rather than `= $4`, because a filter is a list of ledger types and "Offers" is
    // two of them. The array cast matters as much as the operator: without `$4::TEXT[]` Postgres
    // cannot tell an empty array from `NULL`, so "no filter" and "a filter that matches nothing"
    // would be the same query.
    assert.match(
        body,
        /AND \(\$4::TEXT\[\] IS NULL OR transaction_type = ANY\(\$4\)\)/,
        'the type filter is not part of the query that counts and pages'
    );

    // A closed vocabulary, and an unknown type refused rather than treated as no filter --
    // silently returning everything would hide a client bug behind a list that looks right.
    assert.match(body, /Unknown history type/, 'an unknown type is not refused');
    assert.match(routes, /HISTORY_FILTER_TYPES = new Set\(/, 'the accepted types are not a fixed list');

    // A filter is a list of ledger types, not one of them. `Offers` is two -- what completing an
    // offer earned, and what was taken back -- and "Credit Grants" is a second name for one the
    // ledger spells differently. Asserted because the single-type form is what this replaced, and
    // it silently cannot express either of those.
    assert.match(routes, /HISTORY_FILTERS = \{/, 'the filters are not declared as type lists');
    assert.match(body, /transaction_type = ANY\(\$4\)/,
        'a filter covering more than one ledger type is not expressed as ANY()');
    assert.match(routes, /offers: \['conversion', 'chargeback'\]/,
        'the Offers filter does not cover both directions an offer moves the balance');

    // The `all` tab has to reach the unfiltered path, not a filter that happens to match
    // everything today.
    assert.match(routes, /all: null,/, 'the all tab does not take the unfiltered path');
});

test('the page size is the reader\'s choice, and pages on the server', () => {
    // Offered sizes, and the only ones accepted. A stored value that is not one of these has to
    // fall back rather than reach the endpoint, or the offset arithmetic and the server's own
    // limit cap disagree and the page invents rows that do not exist.
    assert.match(historyPage, /const PAGE_SIZES = \[15, 30, 45, 60, 75, 90, 100\];/,
        'the offered page sizes are not 15 through 100 in steps of fifteen');
    assert.match(historyPage, /PAGE_SIZES\.includes\(asked\) \? asked : DEFAULT_PAGE_SIZE/,
        'an unknown stored page size is not validated against the offered list');
    assert.match(historyPage, /let historyPageSize = DEFAULT_PAGE_SIZE;/,
        'the page size has no default to fall back to');

    // Restored before the first fetch, so the list is not requested at one size and immediately
    // refetched at another.
    assert.match(historyPage, /historyPageSize = readStoredPageSize\(\)/,
        'the stored page size is not restored before the first request');

    // The offset is derived from the page number, so the two cannot disagree.
    assert.match(
        historyPage,
        /offset: String\(\(historyPage - 1\) \* historyPageSize\)/,
        'the offset is not derived from the page number'
    );
    assert.match(historyPage, /limit: String\(historyPageSize\)/, 'the page size is not sent to the server');

    // The control has to exist on both pages that render this list, with the same options, or the
    // size is set on one page and silently absent on the other.
    for (const [name, html] of [['account.html', accountHtml], ['history.html', historyHtml]]) {
        assert.match(html, /id="history-page-size"/, `there is no page-size control in ${name}`);
        for (const size of [15, 30, 45, 60, 75, 90, 100]) {
            assert.match(html, new RegExp(`<option value="${size}">${size}</option>`),
                `${size} is not offered in ${name}`);
        }
    }

    // The filter is a server-side query parameter, not a client-side `Array.filter` over a
    // page that has already been cut.
    assert.match(historyPage, /params\.set\('type', historyFilter\)/, 'the filter is not sent to the server');
    assert.doesNotMatch(
        historyPage,
        /historyCache\.filter\(\(item\) => item\.transaction_type/,
        'the filter is still applied in the browser after the page was cut'
    );

    // The click has to *set* the filter, not merely re-request with whatever is in it. When the
    // filtering moved to the server the handler kept its reload and lost the assignment, so
    // every tab sent no `type` and rendered the same unfiltered list under a different heading --
    // Deposits showing withdrawals, with a total that matched neither. Asserting that the
    // parameter is read is not enough; this is the write that feeds it.
    assert.match(
        historyPage,
        /historyFilter = button\.dataset\.filter/,
        'clicking a filter control does not change the filter that is sent'
    );

    // The total is read from the header, because deriving it from the rows returned makes the
    // last page look like the only one.
    assert.match(historyPage, /X-Total-Count/, 'the page count is not read from the response header');
});

test('the pagination controls exist, and only appear when there is somewhere to go', () => {
    // Both pages that render this list, not one. `history.js` is shared between the account page
    // and the standalone history page and it drives the controls by id, so a page missing them
    // does not throw and does not warn -- `renderHistoryPagination` finds nothing and returns,
    // and the list is silently capped at the first page of five rows with no way to reach
    // anything older. That is exactly what the standalone page did, and nothing caught it: the
    // assertions below used to read `account.html` only, which is the page that had them.
    for (const [name, html] of [['account.html', accountHtml], ['history.html', historyHtml]]) {
        assert.match(html, /id="history-pagination"/, `there are no pagination controls in ${name}`);
        assert.match(html, /id="history-page-prev"/, `there is no previous control in ${name}`);
        assert.match(html, /id="history-page-next"/, `there is no next control in ${name}`);

        // A single-page history must not show "Page 1 of 1" -- a control that cannot do anything,
        // and one that invites the reasonable question of what Next would do.
        assert.match(
            historyPage,
            /if \(historyTotal <= historyPageSize\) \{\s*nav\.hidden = true;/,
            `the controls are shown when the whole history fits on one page, on ${name}`
        );

        // The status is a live region, so a screen reader is told where in the list it is now
        // rather than only that something changed.
        assert.match(
            html,
            /id="history-page-status"[^>]*aria-live="polite"/,
            `the page status is not announced on ${name}`
        );
    }
});

test('a notification link that names a row is answered on both pages', () => {
    // Same reason as above. `renderHistoryTargetMissing` returns quietly when the notice is
    // absent, so a page without it swallows the one message that distinguishes "this link found
    // nothing" from "this link is broken" -- and the walk it describes burns up to a dozen
    // requests paging through the list looking for a row that is not on it.
    for (const [name, html] of [['account.html', accountHtml], ['history.html', historyHtml]]) {
        assert.match(
            html,
            /id="history-target-missing"/,
            `a linked row that cannot be found is silent on ${name}`
        );
    }
});

test('the receipt link is a labelled control, not a bare word in the row', () => {
    // The row already carries an icon, a title, a timestamp and a signed amount. "View receipt"
    // as plain link text reads as one more line of the row's copy rather than as the one control
    // that reaches the detail of a specific transaction.
    const builder = /function buildReceiptLink\([\s\S]*?\n\}/.exec(historyPage);
    assert.ok(builder, 'buildReceiptLink is gone -- no history row offers its receipt');

    // The accessible name names what it opens. A reader scanning a mixed list of deposits and
    // withdrawals reads "View receipt" on every row and learns nothing about which is which.
    assert.match(
        builder[0],
        /setAttribute\('aria-label', `View \$\{noun\} receipt`\)/,
        'the receipt link does not say which record it opens'
    );
    // And the arrow that makes it look like a control is decoration, not part of the name.
    assert.match(builder[0], /aria-hidden="true"/, 'the receipt link arrow is announced as text');
});

test('the history heading is actually centred, on both pages that render it', () => {
    // Two ways this has been declared and measured as not done, which is why it is asserted
    // rather than assumed.
    //
    // `text-align: center` on a wrapper centres each block's inline content and leaves the
    // boxes themselves flush left. `margin-inline: auto` on an `inline-flex` element is ignored
    // entirely, because auto margins only resolve against a block-level box -- that one put the
    // filter row 341px out on a 640px axis. Both read as correct in the source and as unchanged
    // on the page.
    //
    // So the assertions are about the mechanism rather than the intent: a flex column, and a
    // block-level box with a definite width for the auto margins to distribute.
    const style = fs.readFileSync(path.join(__dirname, '..', 'public', 'style.css'), 'utf8');
    const heading = /\.history-heading \{[\s\S]*?\n\}/.exec(style);
    assert.ok(heading, '.history-heading has no rule at all');
    assert.match(
        heading[0],
        /display: flex;[\s\S]*?flex-direction: column;[\s\S]*?align-items: center;/,
        'the heading is not a centred flex column, so its blocks stay flush left'
    );

    const filters = /\.history-filters \{[\s\S]*?\n\}/.exec(style);
    assert.ok(filters, '.history-filters has no rule at all');
    assert.match(
        filters[0],
        /width: fit-content;/,
        'the filter row has no definite width, so auto margins have nothing to distribute'
    );
    assert.doesNotMatch(
        filters[0],
        /display: inline-flex;/,
        'auto margins do not centre an inline-flex box; the row will sit flush left'
    );
    // And capped, so a five-tab row on a 320px screen scrolls inside its own box rather than
    // pushing the page sideways.
    assert.match(filters[0], /max-width: 100%;/, 'the filter row cannot shrink to its container');

    // Both pages use the block, so both are covered by the one rule.
    for (const [name, html] of [['account.html', accountHtml], ['history.html', historyHtml]]) {
        assert.match(html, /class="history-heading"/, `${name} has no centred heading block`);
    }

    // The measurement that catches all of this at runtime rather than in review.
    assert.match(
        fs.readFileSync(path.join(__dirname, '..', 'scripts', 'smoke-layout.js'), 'utf8'),
        /history heading not centred/,
        'nothing measures whether the history block is really centred'
    );
});

test('the five filter tabs are sized to fit on one line, and are never squeezed', () => {
    // Two separate failures here, and the second is the one that looks fine.
    //
    // The first was dead CSS: a `@media (max-width: 620px)` block set the phone padding and font
    // for these controls, and a later block redeclared the same properties at equal specificity.
    // Media queries add no specificity, so source order decided and the mobile rules had never
    // applied to anything. Removed rather than left in place to be edited in that belief.
    const style = fs.readFileSync(path.join(__dirname, '..', 'public', 'style.css'), 'utf8');
    // Scoped to the 620px block itself. A search across the whole file would run on into the
    // 720px block further down, which is where the phone sizing for these tabs now lives and is
    // supposed to be -- so the assertion has to stop at the end of the block it is about.
    const narrow620 = mediaBlockContainingIfPresent(style, 'max-width: 620px');
    assert.doesNotMatch(
        narrow620,
        /\.history-filter-button|\.history-filters/,
        'the 620px block still styles the filter tabs, and a later rule at equal specificity wins over it'
    );
    assert.match(
        style,
        /are styled once, in the History page section[\s\S]*?at equal specificity/,
        'the removed duplicate is not recorded, so it will be added back'
    );

    // The second is the one that measured as fine. A flex item shrinks by default, so five tabs
    // in a 312px row were each compressed to about 50px while "Withdrawals" still needed 75 --
    // and because the labels are `nowrap` they overflowed their buttons instead of fitting or
    // scrolling. The row looked presentable, nothing was clipped, and every tab was partly
    // unreadable. `flex: 0 0 auto` makes each button exactly as wide as its own label, which
    // turns "do they fit" into a question about type size and padding.
    const button = /\.history-filter-button \{[\s\S]*?\n\}/.exec(style);
    assert.ok(button, '.history-filter-button has no rule at all');
    assert.match(button[0], /flex: 0 0 auto;/, 'the tabs can be squeezed below their own labels');

    // One line. The default would wrap to two rows of half-width labels on a phone, which reads
    // worse than one row of five small ones and doubles the height above the list.
    const row = /\.history-filters \{[\s\S]*?\n\}/.exec(style);
    assert.ok(row, '.history-filters has no rule at all');
    assert.match(row[0], /flex-wrap: nowrap;/, 'the tab row can wrap to two lines');

    // The phone sizing has to live in a media query that comes *after* these rules, or it is the
    // dead CSS above all over again. Brace-matched, because a regex from `@media (max-width:
    // 720px)` to the first `.history-filter-button` matches a comment that merely names the
    // selector, and there are six 720px blocks in this file.
    const phone = mediaBlock(style, 'max-width: 720px', '.history-filter-button');
    assert.match(phone, /\.history-filter-button \{[^}]*font-size: clamp\(/s, 'the phone label size is not fluid with the width');
    // Floored, because a filter nobody can read is worse than one that has to be scrolled to.
    assert.match(
        phone,
        /clamp\(0\.6875rem/,
        'the phone label size has no readable floor'
    );
    // And the horizontal padding has to be fluid too. It is charged five times over, which makes
    // it the number that decides whether the row fits at 320px, and a fixed value either fits
    // everywhere or nowhere.
    assert.match(
        phone,
        /padding: 8px clamp\(/,
        'the phone tab padding is fixed rather than scaled to the width'
    );

    // And the measurement that proves the five actually fit, rather than the arithmetic above.
    const smoke = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'smoke-layout.js'), 'utf8');
    assert.match(smoke, /tabs too narrow for their labels/, 'nothing measures whether the tabs fit their labels');
    assert.match(smoke, /filter row scrolls/, 'nothing measures whether the row has to be scrolled');
    // Including at 320px, which is the width that decides the padding coefficient.
    assert.match(smoke, /\[1280, 900, 560, 430, 390, 360, 320\]/, '320px is not among the widths measured');
});

test('a late response cannot repaint the tab the user is not on', () => {
    // The live refresh and a filter click race: the user switches to Deposits, the in-flight
    // All request lands afterwards, and the tab they just chose is overwritten. The monotonic
    // request id is what prevents that, and the drop has to happen before any state is written.
    assert.match(historyPage, /historyRequestId/, 'requests are not numbered');
    assert.match(
        historyPage,
        /if \(requestId !== historyRequestId\) return;/,
        'a stale response is not discarded'
    );
    assert.match(
        historyPage,
        /if \(document\.hidden\) return;/,
        'a hidden tab still refetches'
    );
});

test('the real-time refresh reuses the live-sync poll rather than adding a timer', () => {
    // A timer on the history page would poll the same server on a second, independent schedule
    // and refetch the whole list every few seconds even when nothing changed. `/api/user/updates`
    // already polls, already answers 304 when still, and already carries the rows that moved.
    assert.match(
        app,
        /new CustomEvent\('offerNetwork:historyChanged'/,
        'the live update does not tell the history page anything'
    );
    assert.match(
        historyPage,
        /window\.addEventListener\('offerNetwork:historyChanged'/,
        'the history page does not listen for it'
    );
    assert.doesNotMatch(historyPage, /setInterval/, 'the history page polls on its own schedule');
});

test('the CSV export asks for the whole history, not one page', () => {
    // Five rows a page is right for a list and wrong for a file. An export that quietly covered
    // one page is indistinguishable from an account with five transactions.
    assert.match(
        app,
        /requestJson\('\/api\/user\/history\?limit=500'/,
        'the export does not ask for more than one page'
    );
    // The confirmation states the number of rows written, so a truncated file says so.
    assert.match(app, /Downloaded \$\{count\} transaction/, 'the export does not report its row count');
});

test('an in-page fragment is dropped once it points at something off screen', () => {
    // Every in-page link here leaves a fragment behind -- `#history` from the account menu,
    // `#history-deposit-88` from a notification -- and nothing removed it. The url then recorded
    // where the reader had been rather than where they were, and a reload put them back at the
    // top of a list they had already scrolled past.
    //
    // Asserted on the three conditions that have to be there, because each covers a case the
    // others miss. Viewport alone gets it wrong for a row scrolled to the middle of the screen:
    // fully visible, and nothing the reader is looking at. Focus alone never fires for a mouse
    // user. A filter alone never fires for someone who scrolled away without changing anything.
    const historyJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'history.js'), 'utf8');

    assert.match(
        historyJs,
        /IntersectionObserver/,
        'the fragment is not cleared when the destination scrolls out of view'
    );
    assert.match(
        historyJs,
        /document\.activeElement\?\.id === hash/,
        'the fragment is not cleared when focus leaves the row it named'
    );
    // A destination filtered out of the list is gone from the DOM, so it can neither intersect
    // nor take focus -- and the fragment would otherwise survive until the next scroll.
    assert.match(
        historyJs,
        /const target = document\.getElementById\(hash\)/,
        'the cleanup does not look up the destination at all'
    );
    assert.match(
        historyJs,
        /if \(!target\) \{\s*\n\s*clearFragment\(\);/,
        'a destination that no longer exists leaves its fragment behind'
    );

    // `replaceState`, never `assign`: a fragment the reader did not ask to remove must not
    // become an entry in the Back button's history, or Back undoes a cleanup.
    assert.match(
        historyJs,
        /function clearFragment\(\)[\s\S]*?replaceState/,
        'clearing the fragment does not use replaceState'
    );
    assert.doesNotMatch(
        historyJs,
        /function clearFragment\(\)[\s\S]{0,200}location\.(assign|hash\s*=)/,
        'clearing the fragment navigates rather than replacing the entry'
    );

    // Only the two fragments this page writes. Clearing somebody else's breaks their own
    // tracking -- `#profile-settings` and `#add-funds` belong to other scripts.
    assert.match(
        historyJs,
        /hash !== 'history' && !\/\^history-\(deposit\|withdrawal\)/,
        'the cleanup does not limit itself to the fragments this page writes'
    );
    assert.doesNotMatch(
        historyJs,
        /function clearFragment\(\)[\s\S]{0,400}profile-settings/,
        'the cleanup is reaching fragments it does not own'
    );
});
