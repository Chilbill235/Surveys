const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

/**
 * The account menu carries its own Offers link.
 *
 * This exists because the navigation was removed from the phone header to make room for the
 * clock, and the link it used to hold is the second route to the page the reader is on. Two
 * other routes survive -- the wordmark points at `/`, which *is* the offers page, and the
 * footer keeps both -- so nothing is strictly stranded. But "the logo goes there" is not a
 * discoverable substitute for a link with the destination written on it, and the account menu
 * is the one control on a phone that is always visible.
 *
 * The keyboard half is not asserted as markup. `initAccountMenu()` gathers its items with
 * `panel.querySelectorAll('.account-menu-item')` for both the Escape-to-close and the
 * first/last Tab wrap, so any element with that class is in the ring without being named
 * anywhere. What that means is that the class is load-bearing and the class is asserted --
 * an anchor with `role="menuitem"` but the wrong class would render correctly and be
 * unreachable by keyboard, which is the failure nothing else here would catch. That
 * `querySelectorAll` is itself asserted, because the day it stops being how the ring is built,
 * the class stops being what makes an item reachable and the markup check above would be
 * guarding the wrong thing.
 */

const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'account.html'), 'utf8');
const style = fs.readFileSync(path.join(__dirname, '..', 'public', 'style.css'), 'utf8');
const appJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');

/** The single `<a class="account-menu-item">` whose id is `id`. */
function menuItem(id) {
    const re = new RegExp(`<a\\b[^>]*\\bid="${id}"[^>]*>`, 'i');
    const match = re.exec(html);
    assert.ok(match, `no account menu link with id ${id}`);
    return match[0];
}

/**
 * The contents of the account menu panel, found by balancing `<div>` and `</div>`.
 *
 * A non-greedy match to the first `</div>` would stop inside the panel's own header block and
 * return the avatar, which is the whole difficulty with reading a panel out of markup by
 * pattern: the items are siblings of a nested subtree, not a flat run of text.
 *
 * Tags are consumed as whole tokens rather than by advancing one character at a time. Scanning
 * character by character and re-testing a five-character window at each position double-counts
 * wherever two tags sit close together, and it never balances -- which is what a panel read
 * this way has to be able to do, since a miscount returns the wrong subtree and every assertion
 * made against it passes against nothing.
 */
function panelContents() {
    const open = /<div\b[^>]*\bid="account-menu-panel"[^>]*>/i.exec(html);
    assert.ok(open, 'no account menu panel in account.html');
    const rest = html.slice(open.index + open[0].length);

    let depth = 1;
    for (const tag of rest.matchAll(/<\/?div\b[^>]*>/g)) {
        depth += tag[0][1] === '/' ? -1 : 1;
        if (depth === 0) return rest.slice(0, tag.index);
    }
    throw new Error('unbalanced <div> after account-menu-panel');
}

test('the account menu has an Offers link that goes to the offers page', () => {
    const tag = menuItem('account-menu-offers');
    assert.match(tag, /\bclass="[^"]*\baccount-menu-item\b/, 'the link is outside the keyboard ring');
    assert.match(tag, /\bhref="\/offers"/, 'the Offers link does not go to /offers');
    assert.match(tag, /\brole="menuitem"/, 'the link is missing its menu role');
});

test('every item in the account menu is reachable by keyboard', () => {
    // The menu is driven entirely by the class, so a menu that grows an item without it -- or
    // an item that is reachable visually but not in the Tab ring -- is a real defect. Counting
    // the links and buttons with the class and asserting they are all inside the panel is
    // weaker than asserting each has a role, but it is the part that fails when the class is
    // dropped from one of them.
    const inner = panelContents();

    const items = inner.match(/\bclass="[^"]*\baccount-menu-item\b[^"]*"/g) || [];

    // The exact set, by id, not a count. A bare count is a number that goes stale the moment the
    // menu changes and nobody updates it -- which is how it survived two changes in a row: the
    // Deposit/Withdraw pair collapsing into one Wallet item, and then Wallet moving out to the
    // header beside the balance. Each time the count went down, the assertion still said six, and
    // the test failed on the change while telling nobody what had changed. Naming the items makes
    // a menu edit a deliberate act, and this test is where an item that lost its class gets
    // noticed.
    // Reordered deliberately: Profile, Transactions, Offers, then Sign out. The menu is ordered by
    // how often each item is used rather than alphabetically, and Sign out stays last under a
    // rule because it is the only destructive action in a list of navigation.
    const expected = [
        'account-menu-profile',
        'account-menu-history',
        'account-menu-offers',
        'account-menu-signout'
    ];
    // Anchors and buttons separately so the items come out in document order rather than in
    // whichever pattern matched first. `panelContents` only contains the panel, so nothing else
    // in the page can contribute an id here.
    const ids = [
        ...[...inner.matchAll(/<a\b[^>]*\bid="(account-menu-[a-z-]+)"/g)].map((m) => m[1]),
        ...[...inner.matchAll(/<button\b[^>]*\bid="(account-menu-[a-z-]+)"/g)].map((m) => m[1])
    ].sort((a, b) => inner.indexOf(a) - inner.indexOf(b));

    assert.deepEqual(ids, expected, 'the account menu items changed -- update this list on purpose');

    // Every one of them declares a menu role, so assistive technology announces the menu as a
    // list of commands rather than as a pile of links.
    const withRole = inner.match(/\bclass="[^"]*\baccount-menu-item\b[^"]*"[^>]*\brole="menuitem"/g) || [];
    assert.equal(
        withRole.length,
        items.length,
        'an account menu item is missing role="menuitem"'
    );
});

test('the account menu trigger is the avatar alone', () => {
    // It used to read "ijustnutted / wakaflockaky@gmail.com" beside the avatar, which was 229px of
    // the header's 512px at 1280px -- and the widest thing in the row by a wide margin, sitting
    // next to a balance pill, a Wallet button and a bell. Hidden below 860px only, which also
    // meant the header changed shape between a desktop and a phone for no reason.
    assert.match(
        style,
        /\.account-menu-identity \{ display: none; \}/,
        'the name and address are back in the header trigger'
    );

    // The trigger is a circle now. With the identity gone, the pill's asymmetric padding and its
    // 260px cap existed only to wrap two lines of text, and a pill around a single avatar leaves
    // a stub of background on either side that reads as a second, empty control.
    assert.match(
        style,
        /\.account-menu-trigger \{[\s\S]*?border-radius: 50%;/,
        'the trigger is not a circle around its avatar'
    );
    assert.match(
        style,
        /\.account-menu-trigger \{[\s\S]*?max-width: 60px;/,
        'the trigger still reserves room for the identity it no longer shows'
    );

    // The caret is hidden by scoping, not deleted. The header's balance pill uses the same class
    // and does need a caret -- it is the only thing saying "this opens a panel" -- so a global
    // `display: none` would have removed it from there too.
    assert.match(
        style,
        /\.account-menu-trigger \.account-menu-caret \{ display: none; \}/,
        'the caret is either still showing or was removed for the balance pill as well'
    );

    // And the information is not lost: the panel's own header carries the name and the address.
    // This is the assertion that would fail if someone had deleted the markup rather than
    // hiding it.
    const panel = /<div class="account-menu-panel"[\s\S]*?\n\s*<\/div>/.exec(html);
    assert.ok(panel, 'no account menu panel in the page');
    assert.match(
        panel[0],
        /account-menu-name|account-menu-email/,
        'the name and address are not reachable anywhere -- neither in the trigger nor the panel'
    );
});

test('the keyboard ring is class-driven, so the Offers link needs no script change', () => {
    assert.match(
        appJs,
        /panel\.querySelectorAll\('\.account-menu-item'\)/,
        'the account menu no longer finds its items by class'
    );
});

test('the Offers link navigates rather than being handled like the in-page links', () => {
    // The two in-page items are given a handler that closes the menu on a zero-delay timeout,
    // because hiding the panel cancels an in-page anchor jump. The Offers link is a real
    // navigation, so it deliberately has no such handler: the document unloads and there is no
    // panel left over the destination. Adding one would be harmless but wrong in intent, and
    // what matters is the reverse -- that no handler calls `preventDefault` on it, which would
    // render a link that looks live and does nothing.
    assert.doesNotMatch(
        appJs,
        /account-menu-offers/,
        'the Offers link has a handler; it should navigate natively'
    );
    // The outside-click close must not treat the panel's own links as outside it, or the menu
    // closes under the pointer on the way to the destination.
    assert.match(
        appJs,
        /!event\.target\.closest\('#account-menu'\)/,
        'the outside-click close no longer exempts the menu itself'
    );
});
