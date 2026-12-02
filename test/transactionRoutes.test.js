const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

/**
 * The transaction lists have addresses of their own, and the list on screen is read from the path.
 *
 * `/transactions/deposits` and `/account#history` with the Deposits tab open are the same screen,
 * and the difference is why these exist. A fragment never reaches the server and is dropped by
 * anything that touches the path -- a mail client's link checker rewrites it, a chat client's
 * unfurl strips it, a bookmark of one gives a scroll position rather than a list -- so a link that
 * means "your deposits" has to be a path.
 *
 * The half of this that matters is behavioural, so it is tested behaviourally. `filterFromPath`
 * is pulled out of the real source and run against a stubbed `location`, rather than a regex
 * checking that the word `pathname` appears somewhere near the function: the property worth
 * protecting is that `/transactions/withdrawals` opens Withdrawals and that `/account` and a
 * misspelled list both open everything, and only running it says that.
 */

const publicDirectory = path.join(__dirname, '..', 'public');
const historyJs = fs.readFileSync(path.join(publicDirectory, 'history.js'), 'utf8');
const accountHtml = fs.readFileSync(path.join(publicDirectory, 'account.html'), 'utf8');
const routesSource = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'routes', 'userRoutes.js'),
    'utf8'
);
const routesSourceApp = fs.readFileSync(path.join(__dirname, '..', 'src', 'app.js'), 'utf8');

/**
 * The paths the server actually serves, read out of its own route table.
 *
 * Evaluated rather than pattern-matched. The table used to be sixteen literal strings and could
 * be read off with a regex; it is now built from a slug list, so the only way to know which paths
 * it produces is to run the expression. Regexing it would assert against the *shape* of the
 * declaration, which is exactly the thing that changed -- and a check that tracks the shape
 * instead of the behaviour fails open at precisely the moment it is needed.
 */
const serverPaths = (() => {
    const start = routesSourceApp.indexOf('const TRANSACTION_SLUGS =');
    assert.ok(start >= 0, 'the server transaction route table could not be found');
    // To the end of the `TRANSACTION_PATHS` array itself. Anchored on the `flatMap` calls and the
    // literal between them rather than on the next `];`, because `flatMap` takes a bracket pair
    // and slicing to whichever `];` came first would cut the expression in half.
    const arrayStart = routesSourceApp.indexOf('const TRANSACTION_PATHS = [', start);
    assert.ok(arrayStart > start, 'the server transaction path array is not declared');
    // Brace-balanced from the array's opening bracket.
    let depth = 0;
    let close = -1;
    for (let i = routesSourceApp.indexOf('[', arrayStart); i < routesSourceApp.length; i += 1) {
        const ch = routesSourceApp[i];
        if (ch === '[') depth += 1;
        else if (ch === ']') {
            depth -= 1;
            if (depth === 0) { close = i; break; }
        }
    }
    assert.ok(close > 0, 'the server transaction path array is not closed');
    const declaration = routesSourceApp.slice(start, close + 1);
    return new Set(vm.runInNewContext(`${declaration}; TRANSACTION_PATHS`, {
        Array, Object, String,
    }));
})();

/** The slugs the server's table is built from. */
function serverSlugs() {
    const declared = /const TRANSACTION_SLUGS = \[([\s\S]*?)\]/.exec(routesSourceApp);
    assert.ok(declared, 'the server route table is not declared');
    return [...declared[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
}

/** The declaration of a `const` object literal, by brace matching from its name. */
function extractConst(name) {
    const start = historyJs.indexOf(`const ${name} =`);
    assert.notEqual(start, -1, `${name} is not declared in history.js`);
    const open = historyJs.indexOf('{', start);
    let depth = 0;
    for (let i = open; i < historyJs.length; i += 1) {
        if (historyJs[i] === '{') depth += 1;
        else if (historyJs[i] === '}') {
            depth -= 1;
            if (depth === 0) return historyJs.slice(start, i + 1);
        }
    }
    throw new Error(`unbalanced braces while extracting ${name}`);
}

/** A function declaration, by brace matching from its name. */
function extractFunction(name) {
    const start = historyJs.indexOf(`function ${name}(`);
    assert.notEqual(start, -1, `${name} is not declared in history.js`);
    const open = historyJs.indexOf('{', start);
    let depth = 0;
    for (let i = open; i < historyJs.length; i += 1) {
        if (historyJs[i] === '{') depth += 1;
        else if (historyJs[i] === '}') {
            depth -= 1;
            if (depth === 0) return historyJs.slice(start, i + 1);
        }
    }
    throw new Error(`unbalanced braces while extracting ${name}`);
}

/**
 * Runs the real `filterFromPath` against a given path, in a context with no DOM.
 *
 * One `vm` context, not two. `runInNewContext` builds a *new* context out of the sandbox each
 * time it is called, so a `const` declared in one call is gone in the next -- and `const` is
 * exactly how the path table is declared. The answer therefore comes back through a property on
 * the sandbox rather than through the value of the last expression, which cannot be read out of a
 * context that has already been discarded.
 *
 * The reverse table is derived at run time here too, rather than only being read from the source,
 * because it is the *relationship* that is being tested. A lookup written against the forward
 * table compiles, runs, and answers `all` for every path -- which is what this test caught: a
 * single wrong subscript in the right direction, and no error anywhere.
 */
function filterFor(pathname) {
    const source = [
        extractConst('TRANSACTION_PATHS'),
        extractConst('SLUG_TO_FILTER'),
        extractFunction('filterFromPath'),
        'result = filterFromPath();'
    ].join('\n');
    const sandbox = { window: { location: { pathname } }, result: undefined };
    vm.createContext(sandbox);
    vm.runInContext(source, sandbox, { filename: 'history.js' });
    return sandbox.result;
}

/** The path table, read out of the real declaration. */
function pathTable() {
    const sandbox = {};
    vm.createContext(sandbox);
    vm.runInContext(`${extractConst('TRANSACTION_PATHS')}\nresult = TRANSACTION_PATHS;`, sandbox);
    return sandbox.result;
}

/**
 * Runs the real `writeFilterToPath` and reports what it pushed, if anything.
 *
 * Behavioural for the same reason `filterFor` is, and for a case only running it catches. The
 * function has to decide whether the address it is on is one it is allowed to rewrite, and it has
 * to make that decision for the address the reader is on *after* a click as well as the one they
 * arrived at. A guard written for the arrival -- `/transactions` exactly -- passes every structural
 * check there is, because the handler does call the function, and silently stops updating the URL
 * from the second tab onwards. A browser probe found that; this keeps it found.
 */
function pathAfterTabChoice(pathname, hash, filter) {
    const source = [
        extractConst('TRANSACTION_PATHS'),
        extractFunction('writeFilterToPath'),
        'writeFilterToPath();'
    ].join('\n');
    const pushed = [];
    const sandbox = {
        window: {
            location: { pathname, hash },
            history: { pushState: (state, title, url) => pushed.push(url) }
        },
        historyFilter: filter,
        pushed
    };
    vm.createContext(sandbox);
    vm.runInContext(source, sandbox, { filename: 'history.js' });
    return pushed[0] === undefined ? null : pushed[0];
}

/** The `data-filter` values on the filter row, read out of the served markup. */
function filterRowValues() {
    // Every `data-filter` in the row, which now spans two elements: the tabs are direct children
    // of `.history-filters` and the menu items live inside a `<details>` nested within it.
    //
    // The obvious version of this -- cut the block at the first `</div>` -- collects the two tabs
    // and none of the menu, because the menu's panel is the first `</div>` inside it. A check that
    // reads two of seven filters and passes is worse than no check: it looks like the menu is
    // covered. Balanced from the menu's own id instead, so the block is the tabs plus the whole
    // `<details>`.
    const menuStart = accountHtml.indexOf('<details class="history-menu"');
    assert.ok(menuStart >= 0, 'the account page has no Others menu');
    const menuEnd = accountHtml.indexOf('</details>', menuStart);
    assert.ok(menuEnd > menuStart, 'the Others menu is not closed');
    const rowStart = accountHtml.indexOf('class="history-filters"');
    const head = accountHtml.slice(rowStart, menuStart);
    const both = head + accountHtml.slice(menuStart, menuEnd);
    return [...both.matchAll(/data-filter="([^"]+)"/g)].map((match) => match[1]);
}

test('each transaction URL opens the list it names', () => {
    // The whole point of the addresses. A reader who is sent "your withdrawals" must land on
    // withdrawals.
    //
    // The slug and the filter are now the same word. They used not to be -- the filter was
    // `withdrawal`, the ledger's singular, and the path said `withdrawals` -- and keeping two
    // vocabularies is what let a filter and its address disagree without anything noticing.
    assert.equal(filterFor('/transactions'), 'all');
    assert.equal(filterFor('/transactions/'), 'all');
    assert.equal(filterFor('/transactions/credit-grants'), 'credit_grants');
    assert.equal(filterFor('/transactions/deposits'), 'deposits');
    assert.equal(filterFor('/transactions/withdrawals'), 'withdrawals');
    assert.equal(filterFor('/transactions/rewards'), 'rewards');
    assert.equal(filterFor('/transactions/offers'), 'offers');
    assert.equal(filterFor('/transactions/refunds'), 'refunds');

    // Both families of path, and this is the reason the pattern is `(?:account\/)?` rather than the
    // old anchored one. `/account/transactions` is what the page writes and what the menu links to,
    // because the tab strip's other entries are `/account` and `/account/affiliates` and a fourth
    // entry pointing somewhere else reads as a different page. `/transactions` is what every
    // notification and receipt from before the rename points at, and those links are in inboxes.
    assert.equal(filterFor('/account/transactions'), 'all');
    assert.equal(filterFor('/account/transactions/'), 'all');
    assert.equal(filterFor('/account/transactions/credit-grants'), 'credit_grants');
    assert.equal(filterFor('/account/transactions/deposits'), 'deposits');
    assert.equal(filterFor('/account/transactions/withdrawals'), 'withdrawals');
    assert.equal(filterFor('/account/transactions/rewards'), 'rewards');
    assert.equal(filterFor('/account/transactions/offers'), 'offers');
    assert.equal(filterFor('/account/transactions/refunds'), 'refunds');
});

test('a path that is not a transaction path opens everything', () => {
    // The account page has to keep working at its own address, so `/account` cannot be a claim
    // about a list -- and a segment that is not in the table is a mistyped link, which has to read
    // as the whole list rather than as an empty one. The server 404s an unknown segment, so this
    // is the case where a future path is added to the routes but not to the table.
    assert.equal(filterFor('/account'), 'all');
    assert.equal(filterFor('/account/'), 'all');
    assert.equal(filterFor('/offers'), 'all');
    assert.equal(filterFor('/transactions/not-a-list'), 'all');
    assert.equal(filterFor('/transactions/DEPOSITS'), 'all');
    assert.equal(filterFor('/transactions/deposits/extra'), 'all');
});

test('every filter on screen has an address, and every address has a filter', () => {
    // Both directions, because a one-way check passes with a half-feature. An item added to the
    // markup and not to the table would be reachable by clicking and not by link, which is what
    // gets reported as a broken link and is not one.
    //
    // Two tabs and five menu items. The split is the whole point of this row: five flat tabs did
    // not fit below the width at which the row wraps, and three of them were rare enough to be
    // spending the row's width on the two things a reader comes back for.
    const slugs = Object.values(pathTable());
    const values = filterRowValues();

    assert.deepEqual(
        [...values].sort(),
        ['all', 'credit_grants', 'deposits', 'offers', 'refunds', 'rewards', 'withdrawals']
    );
    // `all` is the absence of a segment rather than a segment of its own: `/transactions` is the
    // whole list, and a second URL for it would mean two addresses for one screen and a canonical
    // question with no answer.
    assert.equal(Object.keys(pathTable()).includes('all'), false);
    assert.equal(new Set(slugs).size, slugs.length, 'two filters share a path');

    // Every filter the page renders has to be one the endpoint accepts. The two vocabularies are
    // separate lists in two files, and this is what stops a filter being added to the markup and
    // not to `HISTORY_FILTERS` -- which is a 400 on a list the reader asked for by clicking.
    const accepted = new Set(
        [...(/HISTORY_FILTERS = \{([\s\S]*?)\n\};/.exec(routesSource) || ['', ''])[1]
            .matchAll(/^\s{4}([a-z_]+):/gm)].map((match) => match[1])
    );
    for (const value of values) {
        assert.ok(accepted.has(value), `${value} is on screen but not accepted by the endpoint`);
    }
});

test('every address the client writes is one the server serves', () => {
    // The 404 this replaces.
    //
    // The route list was sixteen literal strings -- two per slug per family -- and adding "Credit
    // Grants" added two of them and missed two. `/account/transactions/credit-grants` 404'd. It
    // is the worst shape this bug can take, because the link in the account menu and the address
    // a filter click pushes come from the same client table, so both of those worked: the failure
    // only appeared for a reader who pasted the address, bookmarked it, or followed it from a
    // mail client. Nothing in the client could see it.
    //
    // So the server's paths are derived from its own slug table and checked against the client's,
    // in both directions. A slug added to one and not the other now fails here instead of 404ing
    // for whoever typed it.
    const serverSlugsList = serverSlugs();

    const clientSlugs = Object.values(pathTable());

    assert.deepEqual(
        [...clientSlugs].sort(),
        [...serverSlugsList].sort(),
        'the client and the server name different transaction lists'
    );

    // And every one of those paths is actually served, both families and with the trailing slash.
    for (const base of ['/transactions', '/account/transactions']) {
        for (const slug of clientSlugs) {
            for (const path of [`${base}/${slug}`, `${base}/${slug}/`]) {
                assert.ok(serverPaths.has(path), `the server does not serve ${path}`);
            }
        }
        assert.ok(serverPaths.has(base), `the server does not serve ${base}`);
        assert.ok(serverPaths.has(`${base}/`), `the server does not serve ${base}/`);
    }
});

test('a slug with a hyphen survives the path pattern, rather than reading as no path at all', () => {
    // `credit-grants` is the only hyphenated slug, and a pattern written as `([a-z]+)` stops at
    // the hyphen. The whole regex then fails to match, `filterFromPath` returns `all`, and the
    // reader lands on the whole list under a URL that says they asked for credit grants. There
    // was nothing to catch it, because "segment not recognised" and "no segment at all" produce
    // the same fall-through to everything.
    assert.match(historyJs, /\(\[a-z-\]\+\)/,
        'the path pattern cannot match a hyphenated slug');
    assert.equal(filterFor('/account/transactions/credit-grants'), 'credit_grants',
        'a hyphenated slug does not open the list it names');
});

test('choosing a tab changes the address, and the address changes the tab', () => {
    // Two halves of one loop, and either alone is a bug. A tab that repaints without moving the
    // address gives a reader no way to link to or go back to the list they are looking at; an
    // address that changes without repainting leaves the two disagreeing, which is worse --
    // `/transactions/deposits` showing everything is a wrong answer rather than a missing one.
    assert.match(historyJs, /writeFilterToPath\(\);/, 'a tab click does not write the path');
    assert.match(
        historyJs,
        /addEventListener\('popstate'/,
        'nothing listens for Back, so the address and the list can disagree'
    );
    assert.match(historyJs, /history\.pushState\(/, 'choosing a tab does not add a history entry');

    // `pushState` rather than a real navigation, and the reason is worth keeping in the file
    // rather than only here: the rows for the tab are already on their way, so reloading the
    // document to change one word in the path would throw away the page.
    const click = /filters\?\.addEventListener\('click'[\s\S]*?\n {4}\}\);/.exec(historyJs);
    assert.ok(click, 'the filter row has no click handler');
    assert.doesNotMatch(click[0], /location\.(href|assign|replace)\(/,
        'a tab click navigates the document instead of pushing a path');

    // The menu closes on a choice. It is a destination, not a settings panel, and leaving it
    // hanging open over the rows it just filtered would cover the list on a phone.
    assert.match(click[0], /closeOthersMenu\(\)/,
        'choosing from the Others menu leaves it open over the list');

    // Every control that names a filter is handled by one delegated listener on the row, rather
    // than bound per button. Six buttons and two containers is where a filter that repaints but
    // does not reload comes from.
    assert.match(historyJs, /event\.target\.closest\('\[data-filter\]'\)/,
        'the filter controls are not handled by one delegated listener');
});

test('every tab in the row can rewrite the address, not just the first one', () => {
    // The address the reader is on after a click is not the one they arrived on, and a guard that
    // only recognises the arrival leaves the URL frozen from the second tab onwards -- the list
    // changes, the address does not, and Back stops working. This is the whole loop as data.
    assert.equal(pathAfterTabChoice('/transactions', '', 'withdrawals'), '/transactions/withdrawals');
    assert.equal(
        pathAfterTabChoice('/transactions/withdrawals', '', 'rewards'),
        '/transactions/rewards',
        'the second tab click does not reach the address'
    );
    assert.equal(
        pathAfterTabChoice('/transactions/rewards', '', 'deposits'),
        '/transactions/deposits',
        'the third tab click does not reach the address'
    );
    // Back to the whole list, which is the absence of a segment rather than a segment of its own.
    assert.equal(pathAfterTabChoice('/transactions/refunds', '', 'all'), '/transactions');

    // The fragment the reader arrived with is carried across rather than dropped, so fragment
    // tracking still has something to clear and Back returns to where they were.
    assert.equal(
        pathAfterTabChoice('/transactions', '#history', 'deposits'),
        '/transactions/deposits#history',
        'the fragment is lost when the path is rewritten'
    );

    // A hash to a specific row survives too: a notification link to a deposit, then a tab change,
    // then Back.
    assert.equal(
        pathAfterTabChoice('/transactions/deposits', '#history-deposit-88', 'all'),
        '/transactions#history-deposit-88'
    );

    // And the account page's own address is left alone, because `/account#history` is a real link
    // the account page ships and rewriting it would replace a working address with a different one
    // the reader did not ask for.
    assert.equal(pathAfterTabChoice('/account', '#history', 'deposit'), null);
    assert.equal(pathAfterTabChoice('/offers', '', 'deposit'), null);
});

test('every link that means "transactions" now says so in its path', () => {
    // The account menu is on three pages, and each one carried its own spelling: `#history` on the
    // account page and `/account#history` on the other two. A fragment is dropped by a link
    // checker and stripped by an unfurl, so the menu item that means "transactions" was the one
    // link most likely to arrive as a bare address.
    for (const page of ['account.html', 'index.html', 'home.html']) {
        const html = fs.readFileSync(path.join(publicDirectory, page), 'utf8');
        const item = /<a[^>]*id="account-menu-history"[^>]*>/.exec(html);
        assert.ok(item, `${page} has no Transactions item in the account menu`);
        assert.match(
            item[0],
            /href="\/account\/transactions"/,
            `${page} still points its Transactions link at a fragment`
        );
    }

    // And the way past the activity preview is the same request, so it gets the same address
    // rather than a fragment that happens to work. This is the single "See all transactions"
    // link under the list; the duplicate that used to sit in the header above it is gone, so a
    // page with one of them and not the other is a regression this assertion now catches.
    assert.match(
        accountHtml,
        /class="link-button activity-more-link" id="activity-more-link" href="\/account\/transactions"/,
        'the activity preview\'s way past the cap must point at the transaction list'
    );
    assert.doesNotMatch(
        accountHtml,
        /account-activity-all/,
        'the duplicate "All transactions" link above the list should be gone'
    );
});
