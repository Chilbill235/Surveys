const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

/**
 * The account page's four sections, and which of them is on screen.
 *
 * It was one long column: the activity panel, the profile editor, the whole transaction list, and
 * seven settings cards. Every visit after the first meant scrolling past the entire list to reach
 * the thing, and back down to find the status message saying whether the change worked. The
 * profile card had been moved to the top of the page for that reason once and drifted back down.
 *
 * These are structural and behavioural assertions over the real source and the real markup. The
 * properties worth protecting are not "there is a tab strip" but the three that can fail quietly:
 * that the path and the visible panel agree, that every panel has a tab and every tab a panel,
 * and that the controls inside the Account tab are wired to something that exists rather than
 * looking live and doing nothing.
 */

const publicDirectory = path.join(__dirname, '..', 'public');
const appJs = fs.readFileSync(path.join(publicDirectory, 'app.js'), 'utf8');
const historyJs = fs.readFileSync(path.join(publicDirectory, 'history.js'), 'utf8');
const accountHtml = fs.readFileSync(path.join(publicDirectory, 'account.html'), 'utf8');

/** A `const` declaration of an array literal, by bracket matching from its name. */
function extractConst(name) {
    const start = appJs.indexOf(`const ${name} = [`);
    assert.notEqual(start, -1, `${name} is not declared in app.js`);
    const open = appJs.indexOf('[', start);
    let depth = 0;
    for (let i = open; i < appJs.length; i += 1) {
        if (appJs[i] === '[') depth += 1;
        else if (appJs[i] === ']') {
            depth -= 1;
            if (depth === 0) return appJs.slice(start, i + 1);
        }
    }
    throw new Error(`unbalanced brackets while extracting ${name}`);
}

/** A function declaration, by brace matching from its name. */
function extractFunction(name) {
    const start = appJs.indexOf(`function ${name}(`);
    assert.notEqual(start, -1, `${name} is not declared in app.js`);
    const open = appJs.indexOf('{', start);
    let depth = 0;
    for (let i = open; i < appJs.length; i += 1) {
        if (appJs[i] === '{') depth += 1;
        else if (appJs[i] === '}') {
            depth -= 1;
            if (depth === 0) return appJs.slice(start, i + 1);
        }
    }
    throw new Error(`unbalanced braces while extracting ${name}`);
}

/** A `const` object literal, by brace matching from its name. */
function extractObject(name) {
    const start = appJs.indexOf(`const ${name} = {`);
    assert.notEqual(start, -1, `${name} is not declared in app.js`);
    let depth = 0;
    for (let i = start + `const ${name} = `.length; i < appJs.length; i += 1) {
        if (appJs[i] === '{') depth += 1;
        else if (appJs[i] === '}') {
            depth -= 1;
            if (depth === 0) return appJs.slice(start, i + 1);
        }
    }
    throw new Error(`unbalanced braces while extracting ${name}`);
}

/** Runs the real `accountTabFromPath` against a path, in a context with no DOM. */
function tabFor(pathname, hash = '') {
    const sandbox = {
        window: { location: { pathname, hash } },
        ACCOUNT_TABS: undefined,
        result: undefined
    };
    vm.createContext(sandbox);
    vm.runInContext(
        `${extractConst('ACCOUNT_TABS')}\n${extractFunction('accountTabFromPath')}\nresult = accountTabFromPath();`,
        sandbox,
        { filename: 'app.js' }
    );
    return sandbox.result;
}

/** The tab names, in the order the strip renders them. */
function tabOrder() {
    const sandbox = {};
    vm.createContext(sandbox);
    vm.runInContext(`${extractConst('ACCOUNT_TABS')}\nresult = ACCOUNT_TABS.map((t) => t.name);`, sandbox);
    return sandbox.result;
}

test('the path decides which section is on screen', () => {
    // The whole point of the tabs having addresses. A reader who is sent a link to their
    // transactions should land on their transactions, not on the top of a dashboard with the list
    // hidden underneath.
    assert.equal(tabFor('/account'), 'account');
    assert.equal(tabFor('/account/'), 'account');
    // `/account/profile` is not a section any more -- the profile is a dialog opened from a row on
    // the Account tab -- so the path falls through to Account, and `initAccountTabs` opens the
    // editor on arrival. A tab called "profile" that was hiding a form is what this stops being.
    assert.equal(tabFor('/account/profile'), 'account');
    assert.equal(tabFor('/account/affiliates'), 'affiliates');
    assert.equal(tabFor('/transactions'), 'transactions');
    assert.equal(tabFor('/transactions/'), 'transactions');

    // And the sub-paths, because a notification or a receipt email points at one of those rather
    // than at the bare list. A link that lands on the Account tab with the list hidden is a link
    // that appears to do nothing.
    assert.equal(tabFor('/transactions/deposits'), 'transactions');
    assert.equal(tabFor('/transactions/withdrawals'), 'transactions');
    assert.equal(tabFor('/transactions/rewards'), 'transactions');

    // Anything the table does not name is Account. The account page has to keep meaning what it
    // has always meant, and a path is not a claim about a section unless it is one of these.
    assert.equal(tabFor('/offers'), 'account');
    assert.equal(tabFor('/account/unknown'), 'account');
});

test('every tab in the strip has a panel, and every panel has a tab', () => {
    // Both directions, because a one-way check passes with a half-built feature. A tab with no
    // panel is a button that does nothing; a panel with no tab is a section nobody can reach.
    // `initAccountTabs` refuses to run if the counts differ, which is the right response -- a
    // half-activated strip hides a section with no indication why.
    const names = tabOrder();
    assert.deepEqual([...names], ['account', 'affiliates', 'transactions']);
    // Three tabs, and they happen to be alphabetical. The list above is the whole assertion: the
    // old "not sorted" check was a guard against a coincidence that three names do not break --
    // `account, affiliates, transactions` sorts to itself -- so it passed for a reason that had
    // nothing to do with the order being deliberate, and would have failed the moment a fourth
    // tab was added to make it meaningful again. The order is pinned by the list, not by a
    // property of it.
    // The profile is not in the strip because the profile is a form you open rather than a
    // section you go to.

    for (const name of names) {
        const tabs = (accountHtml.match(new RegExp(`data-account-tab="${name}"`, 'g')) || []).length;
        const panels = (accountHtml.match(new RegExp(`data-account-panel="${name}"`, 'g')) || []).length;
        assert.equal(tabs, 1, `the ${name} tab is missing or duplicated in the markup`);
        assert.equal(panels, 1, `the ${name} panel is missing or duplicated in the markup`);
    }
    assert.equal((accountHtml.match(/role="tablist"/g) || []).length >= 1, true, 'the strip is not a tablist');
    assert.equal((accountHtml.match(/role="tabpanel"/g) || []).length, names.length);
});

test('the markup ships one panel open, and it is the one the path asks for', () => {
    // Only one panel may start unhidden, and it has to be Account -- the tab the address `/account`
    // names. A page that starts with two panels open shows the reader both sections at once and
    // the strip is decoration; a page that starts with none open is blank until the script runs.
    //
    // Checked in the markup rather than after the script, because a panel that is open in the
    // HTML and closed in the script is a flash of the wrong section on every load, and that is
    // only visible in a browser at a slow connection.
    const open = [...accountHtml.matchAll(/<div class="account-panel[^"]*" id="(account-panel-[a-z]+)"(?![^>]*hidden)/g)]
        .map((match) => match[1]);
    assert.deepEqual(open, ['account-panel-account'], 'the page does not start with exactly the Account panel open');
});

test('a hash that used to be the only way to a section still works', () => {
    // `/account#profile-settings` is a bookmark and an address in the wild. The profile is a
    // dialog now rather than a panel, so the browser's own fragment handling cannot open it --
    // and the hash selecting a tab is not enough, because the tab is not where the editor is.
    // What the hash has to do is select Account *and* open the editor.
    const sandbox = {};
    vm.createContext(sandbox);
    vm.runInContext(`${extractObject('ACCOUNT_TAB_HASHES')}\nresult = ACCOUNT_TAB_HASHES;`, sandbox);
    assert.equal(sandbox.result['profile-settings'], 'account');
    assert.equal(sandbox.result.history, 'transactions');
    const init = extractFunction('initAccountTabs');
    // Profile-related hashes should open the profile dialog, non-profile hashes should not.
    assert.match(init, /requested === 'profile' \|\| requested\.startsWith\('profile-'\)/, 'profile-related hashes open the profile dialog');
    assert.doesNotMatch(init, /if \(requested\) openProfileDialog\(\)/, 'non-profile hashes do not open the profile dialog');
    // Read on arrival only, and not on `hashchange`: a reader who clicks `#history` on a page
    // already showing the history has not asked for anything.
    assert.doesNotMatch(
        extractFunction('initAccountTabs'),
        /addEventListener\('hashchange'/,
        'a hashchange listener would move a reader who is already where the hash points'
    );
});

test('the tab strip is keyboard operable, and the address follows it', () => {
    // `role="tablist"` promises two things: one tab in the page's tab order, and the arrow keys
    // moving between them. Four buttons all focusable is the pattern that looks right and strands a
    // keyboard user on the Account tab.
    const init = extractFunction('initAccountTabs');
    for (const key of ['ArrowRight', 'ArrowLeft', 'Home', 'End']) {
        assert.match(init, new RegExp(`'${key}'`), `the arrow key ${key} does not move between tabs`);
    }
    assert.match(init, /tab\.tabIndex = on \? 0 : -1/, 'the roving tabindex is not there');
    assert.match(init, /preventDefault\(\)/, 'the arrow keys scroll the page as well as moving');
    // Automatic activation: one gesture. Making the reader press a second key to see the tab they
    // just moved to is the manual-activation pattern for tabs that load something, and these
    // panels are already loaded.
    assert.match(init, /activate\(tabs\[next\]\.dataset\.accountTab, \{ focus: true \}\)/);
    // And the address moves with it, pushed rather than replaced, so Back returns to the tab the
    // reader came from.
    assert.match(init, /history\.pushState/);
    // Popstate, or Back leaves the path and the visible panel disagreeing.
    assert.match(init, /addEventListener\('popstate'/);
});

test('a tab change is a history entry, not a document load', () => {
    // Navigating to `/account/profile` to hide a section that was on screen a moment ago is a
    // full document download, a re-run of every script on the page, and a lost scroll position,
    // for the sake of four panels. The path is pushed instead.
    const click = /strip\.addEventListener\('click'[\s\S]*?\}\);/.exec(extractFunction('initAccountTabs'));
    assert.ok(click, 'the tab strip has no click handler');
    assert.doesNotMatch(click[0], /location\.(href|assign|replace)\(/,
        'choosing a tab reloads the document instead of pushing a path');
    // The hash rides along, so a `#history-deposit-88` from a notification is not dropped by a
    // tab change on the way past.
    assert.match(click[0], /target\.path \+ window\.location\.hash/);
});

test('the transaction list goes back to what the path says when its tab is opened', () => {
    // The path answers "which list is this" everywhere else -- on arrival, on Back, after a filter
    // click -- so it has to answer here too. Otherwise a reader who is on Withdrawals, visits
    // profile editor, and closes it finds their filter still applied under an address that says
    // All: the panel and the address disagreeing, which is the failure this exists to prevent.
    assert.match(historyJs, /addEventListener\('offerNetwork:accountTab', onAccountTabShown\)/,
        'the list does not hear about the tab strip');
    assert.match(
        extractFunctionFrom(historyJs, 'onAccountTabShown'),
        /if \(event\.detail !== 'transactions'\) return/,
        'the list reacts to a tab that is not its own'
    );
    assert.match(
        extractFunctionFrom(historyJs, 'onAccountTabShown'),
        /const next = filterFromPath\(\);/,
        'the list does not re-read the path'
    );
});

/** A function declaration from an arbitrary source file, by brace matching. */
function extractFunctionFrom(source, name) {
    const start = source.indexOf(`function ${name}(`);
    assert.notEqual(start, -1, `${name} is not declared in the file`);
    const open = source.indexOf('{', start);
    let depth = 0;
    for (let i = open; i < source.length; i += 1) {
        if (source[i] === '{') depth += 1;
        else if (source[i] === '}') {
            depth -= 1;
            if (depth === 0) return source.slice(start, i + 1);
        }
    }
    throw new Error(`unbalanced braces while extracting ${name}`);
}

test('every menu item that means a section now says so in its path', () => {
    // The account menu is on three pages, and each one carried its own spelling: `#profile-settings`
    // on the account page and `/account#profile-settings` on the other two. A fragment is dropped
    // by a link checker and stripped by an unfurl, so the two items that mean a section were the
    // two most likely to arrive as a bare address.
    // Profile points at `/account`, not `/account/profile`. Both are real paths rather than
    // fragments -- which is the property this test actually exists to protect -- and the bare one
    // is chosen because the account page opens on the account section already, so the menu item
    // and a shared link now land on the same panel instead of one of them being a shortcut to it.
    for (const page of ['account.html', 'index.html', 'home.html']) {
        const html = fs.readFileSync(path.join(publicDirectory, page), 'utf8');
        for (const [id, href] of [['account-menu-profile', '/account'], ['account-menu-history', '/account/transactions']]) {
            const item = new RegExp(`<a[^>]*id="${id}"[^>]*>`).exec(html);
            assert.ok(item, `${page} has no ${id} in the account menu`);
            assert.match(item[0], new RegExp(`href="${href}"`), `${page}: ${id} does not point at ${href}`);
            // The original defect, restated so it cannot come back through a different spelling:
            // no menu item may be a fragment. A fragment is dropped by a link checker and
            // stripped by an unfurl.
            assert.doesNotMatch(item[0], /href="#/, `${page}: ${id} points at a fragment`);
        }
    }
});

test('the account menu is in the same order on all three pages that carry it', () => {
    // Profile, Transactions, Offers, then Sign out below a rule.
    //
    // This is the drift the test above was written after: three pages, three hand-maintained
    // copies of one menu, and they had already disagreed about both the order and the hrefs. So
    // the order is now asserted across all of them at once rather than per page, which is the only
    // assertion that can catch one page being quietly left behind by a change to the others.
    // Ordered by position in the file rather than by slicing out the panel and reading the ids back.
    // Each id appears exactly once per page, so document order is the order of first occurrence --
    // which needs no assumptions about the nesting of the panel's own divs, and therefore cannot be
    // broken by an unrelated edit to the panel's internal structure.
    const expected = ['account-menu-profile', 'account-menu-history', 'account-menu-offers', 'account-menu-signout'];

    for (const page of ['account.html', 'index.html', 'home.html']) {
        const html = fs.readFileSync(path.join(publicDirectory, page), 'utf8');
        const positions = expected.map((id) => {
            const at = html.indexOf(`id="${id}"`);
            assert.notEqual(at, -1, `${page} has no ${id} at all`);
            return at;
        });
        // Strictly increasing, which is the whole assertion: each item appears before the next.
        for (let i = 1; i < positions.length; i += 1) {
            assert.ok(
                positions[i] > positions[i - 1],
                `${page}: ${expected[i]} comes before ${expected[i - 1]}, so the menu order differs there`
            );
        }
    }
});

test('the two sign-out controls are both wired, and they are not the same button', () => {
    // "Sign out" in the account menu only closes this browser tab, because the token lives in
    // sessionStorage. On a shared or borrowed device the previous user reopens the page and is
    // still signed in, and that is what someone is actually asking about when they go looking for
    // a sign-out button. So the section has two rows, and they have to do different things.
    assert.match(accountHtml, /id="account-signout-this-device-btn"/);
    assert.match(accountHtml, /id="account-revoke-sessions-btn"/);
    assert.match(
        appJs,
        /account-signout-this-device-btn'\)\?\.addEventListener\('click', \(\) => \{\s*signOut\(\{ leave: true \}\);/,
        'the this-device control does not end the session in this browser'
    );
    assert.match(
        appJs,
        /account-revoke-sessions-btn'\)\?\.addEventListener\('click', revokeAllSessions\)/,
        'the all-devices control is no longer the revoke endpoint'
    );
    // The one that reaches beyond this browser is tinted. A reader should be able to see which of
    // the two buttons is the consequential one before pressing it.
    const all = /<div class="account-setting-card is-warning-tinted">[\s\S]*?account-revoke-sessions-btn/.exec(accountHtml);
    assert.ok(all, 'the all-devices card is not the warning-tinted one');
});

test('the settings are grouped, and the two-factor card is not a switch', () => {
    // The grid was seven undifferentiated cards and the grouping was in the reader's head. With a
    // heading on each section, the card that revokes every session is no longer the fourth thing
    // in a list.
    for (const heading of ['settings-security', 'settings-sessions', 'settings-data']) {
        assert.match(accountHtml, new RegExp(`id="${heading}"`), `the ${heading} section is missing`);
    }
    assert.doesNotMatch(accountHtml, /id="settings-email"/,
        'the Email section is back: it held only the money-email switch, which is gone');

    // There is no TOTP enrolment, no challenge on sign-in, and no recovery codes, so a switch here
    // would be a control that turned on nothing. What the card has to be is an answer: a reader
    // looking for a second factor gets told there is not one, and pointed at the passkey, which
    // for this site is the stronger of the two -- bound to the origin, and so not phishable.
    //
    // Brace-matched out of the markup rather than cut at the next `</div></div>`, because a
    // non-greedy cut that short is the only way this assertion passes on the *next* card -- some
    // other card's switch would satisfy a "there is no checkbox here" test about a different
    // element, which is the failure mode a bounded regex has and a matching one does not.
    const card = extractElementById(accountHtml, 'two-factor-card');
    assert.ok(card, 'the two-factor card is missing');
    assert.doesNotMatch(card, /type="checkbox"|role="switch"/,
        'the two-factor card offers a control that would do nothing');
    assert.doesNotMatch(card, />\s*(Enable|Turn on|Activate)\b/,
        'the two-factor card offers a button that sounds like it would do something');
    assert.match(card, /id="two-factor-goto-passkey"/, 'the two-factor card does not point at the passkey');
    assert.match(
        appJs,
        /two-factor-goto-passkey'\)\?\.addEventListener\('click', focusPasskeyCard\)/,
        'the two-factor button is not wired'
    );
    // And on a browser with no WebAuthn the passkey card above is hidden, so the button has to say
    // so rather than scroll to a section that is not there.
    assert.match(
        extractFunction('focusPasskeyCard'),
        /card\.hidden/,
        'the two-factor button scrolls to a card that may be hidden'
    );
});

/** The markup of the element with this id, by tag matching from its opening tag. */
function extractElementById(html, id) {
    const start = html.indexOf(`id="${id}"`);
    if (start === -1) return null;
    const open = html.lastIndexOf('<', start);
    const tag = /\/?([a-zA-Z][a-zA-Z0-9-]*)/.exec(html.slice(open))[1];
    let depth = 0;
    for (let i = open; i < html.length; i += 1) {
        const next = html.indexOf('<', i);
        if (next === -1) break;
        const chunk = html.slice(next, next + 40);
        const match = /^<(\/?)([a-zA-Z][a-zA-Z0-9-]*)\b([^>]*)>/.exec(chunk);
        if (!match) { i = next; continue; }
        const [, closing, name, attrs] = match;
        if (name !== tag) { i = next; continue; }
        if (attrs.trimEnd().endsWith('/')) { i = next; continue; }
        if (closing) {
            depth -= 1;
            if (depth === 0) return html.slice(open, next + match[0].length);
        } else {
            depth += 1;
        }
        i = next;
    }
    return null;
}
