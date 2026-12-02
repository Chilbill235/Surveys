const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

/**
 * One wallet, two ends.
 *
 * The account menu had a "Deposit" and a "Withdraw" row for one destination, and once inside
 * there was no way to get from one form to the other without closing and reopening. Two rows of
 * a dropdown for one balance, and a wallet you had to leave to navigate.
 *
 * The fix is a single `Wallet` item and a strip inside both dialogs. The strip is here rather
 * than in a combined dialog because the two forms have genuinely separate lifetimes -- a pending
 * crypto deposit has to keep its address and its countdown alive while somebody checks their
 * balance -- and merging them to get one tab bar would have meant reconciling those.
 *
 * Two things here are load-bearing and neither is visible in a screenshot:
 *
 *   1. The strip is a pressed-button group, not a tablist. There is no tabpanel to point
 *      `aria-controls` at, and a `role="tab"` without one is a lie about the structure.
 *   2. Switching back to Deposit must not reset the deposit form. `openDeposits` resets on every
 *      open so a second deposit starts clean -- which, on the old navigation, was correct because
 *      reaching it meant coming back from somewhere else. Now that the wallet itself can do that,
 *      an unguarded reset wipes a live deposit address because the user tapped "Deposit" to come
 *      back to it.
 *
 * `public/app.js` is a browser script with no module boundary, so it cannot be required. The
 * function bodies are lifted out by brace matching and evaluated against stubs, which tests the
 * text that actually ships.
 */

const read = (name) => fs.readFileSync(path.join(__dirname, '..', 'public', name), 'utf8');
const appJs = read('app.js');
const accountHtml = read('account.html');
const indexHtml = read('index.html');
const homeHtml = read('home.html');
const styleCss = read('style.css');

/**
 * Extracts a named function declaration from the script by matching braces from its body.
 *
 * The body brace is found by coming out of the parameter list first, not by taking the first
 * `{` after the name. That distinction is not pedantry: `openDeposits` takes a destructured
 * default -- `{ keepLiveDeposit = false }` -- so the first brace after its name is the parameter,
 * and an extractor that starts there returns a truncated function that will not parse.
 */
function extractFunction(name) {
    const start = appJs.indexOf(`function ${name}(`);
    assert.notEqual(start, -1, `${name} is not in public/app.js`);

    let parens = 0;
    let bodyStart = -1;
    for (let i = appJs.indexOf('(', start); i < appJs.length; i += 1) {
        const character = appJs[i];
        if (character === '(') parens += 1;
        else if (character === ')') {
            parens -= 1;
            if (parens === 0) { bodyStart = appJs.indexOf('{', i); break; }
        }
    }
    assert.notEqual(bodyStart, -1, `no body brace for ${name}`);

    let depth = 0;
    for (let i = bodyStart; i < appJs.length; i += 1) {
        const character = appJs[i];
        if (character === '{') depth += 1;
        else if (character === '}') {
            depth -= 1;
            if (depth === 0) return appJs.slice(start, i + 1);
        }
    }
    throw new Error(`unbalanced braces while extracting ${name}`);
}

/** The markup between `id`'s `<dialog>` open tag and the matching close. */
function dialogContents(html, id) {
    const open = new RegExp(`<dialog\\b[^>]*\\bid="${id}"[^>]*>`, 'i').exec(html);
    assert.ok(open, `no dialog with id ${id}`);
    const rest = html.slice(open.index + open[0].length);
    let depth = 1;
    for (const tag of rest.matchAll(/<(\/?)dialog\b[^>]*>/g)) {
        depth += tag[1] ? -1 : 1;
        if (depth === 0) return rest.slice(0, tag.index);
    }
    throw new Error(`unbalanced <dialog> after ${id}`);
}

test('the account menu offers one way into the wallet, not two', () => {
    // The menu never had more than one money item after this pass began -- the original pair was
    // collapsed into one -- and now it has none. The Wallet button lives in the header beside the
    // balance, because a control you have to open a profile dropdown to find is not a control.
    for (const [name, html] of [['account.html', accountHtml], ['index.html', indexHtml], ['home.html', homeHtml]]) {
        assert.doesNotMatch(html, /id="account-menu-deposit"/, `${name} still has the old Deposit menu item`);
        assert.doesNotMatch(html, /id="account-menu-withdraw"/, `${name} still has the old Withdraw menu item`);
        assert.doesNotMatch(html, /id="account-menu-wallet"/, `${name} still has Wallet inside the profile dropdown`);
    }

    // "Add funds" was the label the deposit row carried. It is not a wording preference: the
    // pair of rows is what the user is meant to stop seeing, and one of them had a name that
    // matched neither the balance card's button nor the other row, so the menu described the
    // wallet in three different words.
    assert.doesNotMatch(appJs, /account-menu-deposit|account-menu-withdraw/, 'app.js still binds the old menu items');
});

test('both ends of the wallet are reachable from every dialog, on every page that has them', () => {
    for (const [name, html] of [['account.html', accountHtml], ['index.html', indexHtml]]) {
        for (const id of ['deposit-dialog', 'withdraw-dialog']) {
            const inner = dialogContents(html, id);
            const strip = /<div class="wallet-tabs"[^>]*>([\s\S]*?)<\/div>/.exec(inner);
            assert.ok(strip, `${name}: ${id} has no wallet strip, so the other end is unreachable from inside it`);

            const ends = [...strip[1].matchAll(/data-wallet-goto="(deposit|withdraw)"/g)].map((m) => m[1]);
            assert.deepEqual(ends, ['deposit', 'withdraw'], `${name}: ${id} does not offer both ends of the wallet`);
        }
    }
});

/**
 * The contents of `.account-tools`, found by balancing `<div>` tags.
 *
 * Not a regex to the first `</div>`: the balance cluster is now the first child of this row and
 * contains three nested divs, so a non-greedy match returns the pill's wrapper and asserts that
 * the Wallet button -- which is two divs further in -- is missing.
 */
function accountToolsContents(html) {
    const open = /<div class="account-tools">/.exec(html);
    assert.ok(open, 'no .account-tools row');
    const rest = html.slice(open.index + open[0].length);
    let depth = 1;
    for (const tag of rest.matchAll(/<(\/?)div\b[^>]*>/g)) {
        depth += tag[1] ? -1 : 1;
        if (depth === 0) return rest.slice(0, tag.index);
    }
    throw new Error('unbalanced <div> after account-tools');
}

test('the Wallet button is in the header, not behind the profile dropdown', () => {
    // Asserted on all three pages rather than one, because the cluster was added to the account
    // page first and the other two are the ones that would silently go without it. The home page
    // matters most: it has no balance card, so before this the menu's two rows were the only
    // money controls anywhere on the landing page.
    //
    // Home page should NOT have wallet button or balance cluster (only account menu for sign in/out).
    // Offers (index.html) and Account pages SHOULD have them when logged in.
    for (const [name, html] of [['account.html', accountHtml], ['index.html', indexHtml], ['home.html', homeHtml]]) {
        if (name === 'home.html') {
            assert.doesNotMatch(html, /id="header-wallet-btn"/, `${name} has no header Wallet button`);
            assert.doesNotMatch(html, /id="balance-cluster"/, `${name} has no balance cluster`);
        } else {
            assert.match(html, /id="header-wallet-btn"/, `${name} has header Wallet button`);
            assert.match(html, /id="balance-cluster"/, `${name} has balance cluster`);
        }

        // Inside `.account-tools`, so it lands in the header's right-hand grid cell rather than
        // being positioned by its own page furniture.
        const tools = accountToolsContents(html);
        if (name === 'home.html') {
            assert.doesNotMatch(tools, /id="header-wallet-btn"/, `${name}'s Wallet button is outside the header cluster`);
            assert.doesNotMatch(tools, /id="balance-cluster"/, `${name}'s balance cluster is outside the header cluster`);
        } else {
            assert.match(tools, /id="header-wallet-btn"/, `${name}'s Wallet button is outside the header cluster`);
            assert.match(tools, /id="balance-cluster"/, `${name}'s balance cluster is outside the header cluster`);
        }
    }

    // Wired, and landing on Deposit rather than Withdraw: a withdrawal needs funds to withdraw,
    // so opening on it greets a fresh account with a form it cannot use.
    assert.match(
        appJs,
        /getElementById\('header-wallet-btn'\)\?\.addEventListener\('click', \(\) => openWallet\('deposit'\)\)/,
        'the header Wallet button is not wired, or opens the wrong end first'
    );
});

test('the strip is a pressed-button group, not a tablist it has no panels for', () => {
    // The structural claim in the markup comment. `role="tab"` obliges `aria-controls` pointing
    // at a `role="tabpanel"`; there is no tabpanel, because the two ends are two modals. Using
    // the tab role here would announce a panel that does not exist and lose the pressed state
    // that actually describes what is on screen.
    const strip = /<div class="wallet-tabs"[^>]*>/.exec(accountHtml);
    assert.match(strip[0], /role="group"/, 'the wallet strip claims to be a tablist');
    assert.match(strip[0], /aria-label="Wallet action"/, 'the wallet strip has no accessible name');

    const pressed = [...accountHtml.matchAll(/<button[^>]*class="wallet-tab[^"]*"[^>]*>/g)].map((m) => m[0]);
    // Three ends on each of the three dialogs: Deposit, Withdraw and Tip. Tip is a third modal of
    // its own, so the count follows the dialogs rather than being pinned to a number -- and the
    // strip stays `role="group"` rather than becoming a tablist, because there are still no
    // tabpanels: these are modals, and the pressed state is what actually describes the screen.
    assert.equal(pressed.length, 9, 'expected three ends on each of the three dialogs');
    for (const tag of pressed) {
        assert.match(tag, /aria-pressed="(true|false)"/, 'a wallet tab does not carry its pressed state');
    }
});

test('each dialog marks its own end as the pressed one', () => {
    for (const [name, html] of [['account.html', accountHtml], ['index.html', indexHtml]]) {
        for (const [id, pressed] of [
            ['deposit-dialog', 'deposit'],
            ['withdraw-dialog', 'withdraw'],
            ['tip-dialog', 'tip']
        ]) {
            const inner = dialogContents(html, id);
            const tab = new RegExp(`<button[^>]*data-wallet-goto="${pressed}"[^>]*>`).exec(inner);
            assert.ok(tab, `${name}: ${id} has no ${pressed} tab`);
            assert.match(tab[0], /class="wallet-tab is-active"/, `${name}: ${id} does not press its own end`);
            assert.match(tab[0], /aria-pressed="true"/, `${name}: ${id} marks the wrong end as pressed`);
        }
    }
});

test('switching back to a deposit in progress does not wipe the address', () => {
    // Executed, not pattern-matched. The defect would be a form that opens correctly and is
    // empty, which no assertion about the presence of `keepLiveDeposit` would notice.
    const resetCalls = [];
    const opened = [];

    const livePanel = () => ({ hidden: false, childElementCount: 3 });
    const emptyPanel = () => ({ hidden: false, childElementCount: 0 });

    function run({ panel, keepLiveDeposit }) {
        resetCalls.length = 0;
        opened.length = 0;
        const dialog = { showModal() { opened.push('modal'); }, open: false };
        const context = {
            getSessionToken: () => 'token',
            document: {
                getElementById(id) {
                    if (id === 'deposit-dialog') return dialog;
                    if (id === 'deposit-instructions') return panel;
                    return null;
                },
                location: { assign() { opened.push('assign'); } }
            },
            resetDepositForAnother: () => resetCalls.push('reset'),
            // `openDeposits` chains the auto-render onto the options load, so the stub has to be
            // thenable and the callback has to exist. A bare `{}` here fails with "cannot read
            // property 'then' of undefined", which reads as a bug in the panel rather than as an
            // unstubbed dependency.
            loadDepositOptions: () => Promise.resolve(),
            showExistingAddressIfAny: () => {},
            loadDepositHistory() {},
            hasLiveDepositPanel: () => !panel.hidden && panel.childElementCount > 0,
            window: { history: { replaceState() {} } }
        };
        vm.createContext(context);
        vm.runInContext(
            `${extractFunction('hasLiveDepositPanel')}\n${extractFunction('openDeposits')}`,
            context
        );
        context.openDeposits({ keepLiveDeposit });
        return { resets: resetCalls.length, opened: opened.slice() };
    }

    // The live case: a deposit address is on screen, the user came back from Withdraw.
    const live = run({ panel: livePanel(), keepLiveDeposit: true });
    assert.equal(live.resets, 0, 'switching back to Deposit wiped a live deposit');
    assert.deepEqual(live.opened, ['modal'], 'the dialog did not open');

    // The ordinary case: no address on screen, so the reset that a second deposit needs still runs.
    const stale = run({ panel: emptyPanel(), keepLiveDeposit: true });
    assert.equal(stale.resets, 1, 'the reset was skipped with nothing live to preserve');

    // And a caller cannot lie about it: `hasLiveDepositPanel` is re-read inside, so asking to keep
    // a live deposit that does not exist does not skip the reset and leave a stale one behind.
    const lie = run({ panel: emptyPanel(), keepLiveDeposit: false });
    assert.equal(lie.resets, 1, 'the reset was skipped for a caller that did not ask to keep it');
});

test('the strip does not forward clicks to a dialog that is already open', () => {
    // Two modals cannot be open at once, so the switch is a close followed by an open. Doing that
    // for the end you are already on is not a no-op -- it throws away the state the dialog was
    // holding, which for Deposit is the live address. So the handler has to work out which end is
    // open and stop, and that early return is the whole test.
    assert.match(
        appJs,
        /if \(open === target\) return;/,
        'pressing the end you are already on still closes and reopens the dialog'
    );
});

test('the wallet strip is sized for a finger like every other control in the dialogs', () => {
    // A new interactive element has to be added to the `pointer: coarse` block explicitly. That
    // block is at the end of the file on purpose, because anything that overrides a size there
    // has to come after the base rule -- and the comment above it says so.
    assert.match(styleCss, /\.wallet-tab \{ min-height: 44px;/, 'the wallet strip has no base height');
    assert.match(
        styleCss,
        /\.wallet-tab \{ min-height: 48px; \}/,
        'the wallet strip is not lifted to 48px on a touch device'
    );
});

test('the balance appears once, in the header, and the account page leads with activity', () => {
    // The account page used to open with a card holding the balance, the test-only balance, the
    // freshness line and two big money buttons -- all of which the header now also has. That left
    // the balance twice on one screen, the buttons three times, and a `--step-5` figure pushing
    // the profile editor and every transaction below the fold on the page whose job is
    // transactions.
    //
    // Asserted as absences because that is the actual requirement: a card that comes back is a
    // silent regression, not a loud one, since nothing about it is broken.
    assert.doesNotMatch(accountHtml, /account-balance-card/, 'the account page has a balance card again');
    assert.doesNotMatch(accountHtml, /id="account-deposit-btn"/, 'the account page has its own Deposit button again');
    assert.doesNotMatch(accountHtml, /id="account-withdraw-btn"/, 'the account page has its own Withdraw button again');
    // Matched on `getElementById`, not on the bare id. Both ids survive as prose in the comments
    // explaining why the card went, and a bare-string match asserts against those -- which is
    // how a test ends up failing on its own explanation of itself.
    assert.doesNotMatch(
        appJs,
        /getElementById\('account-balance-main'\)/,
        'app.js looks the deleted card figure up again'
    );
    assert.doesNotMatch(
        appJs,
        /getElementById\('account-demo-balance'\)/,
        'app.js looks the deleted test-only figure up again'
    );
    assert.doesNotMatch(
        appJs,
        /getElementById\('account-deposit-btn'\)|getElementById\('account-withdraw-btn'\)/,
        'app.js binds the deleted card buttons again'
    );

    // The top of the page is now the live activity list.
    assert.match(accountHtml, /id="activity-list"/, 'the account page has no live activity list');

    // And the balance-change flash moved rather than being dropped with the card: it is the only
    // non-audio signal that the number changed unasked, and a balance that updates silently is
    // indistinguishable from one that is stuck.
    const flash = extractFunction('noteBalanceChange');
    assert.match(flash, /balance-trigger-amount/, 'the balance flash no longer targets anything on screen');
    assert.match(flash, /balance-panel-cash/, 'the balance flash does not cover the open panel');

    // The freshness line moved with it, keeping its id so `paintBalanceFreshness` is untouched.
    assert.doesNotMatch(accountHtml, /id="account-balance-main"/, 'the freshness line was left in the deleted card');
    assert.match(accountHtml, /id="account-freshness"/, 'the freshness line is gone entirely');
});

test('the live activity list is fed by the live payload, not by its own request', () => {
    // A second fetch would be the same two lists over the wire again, several times a minute,
    // forever. The payload already arrives for the balance and the dialogs.
    const handler = extractFunction('applyLiveUpdate');
    assert.match(handler, /renderLiveActivity\(deposits, withdrawals\)/, 'the live payload does not paint the activity list');

    // A few rows, not all of them: the complete record is the history section directly below, and
    // a list that grew to forty rows would be a second history with its own pagination problem.
    // Three rather than five, because the panel sits above the fold on the account page and every
    // row it does not show is a row of transactions pushed below it.
    assert.match(
        extractFunction('renderLiveActivity'),
        /rows\.slice\(0, LIVE_ACTIVITY_ROWS\)/,
        'the activity list is not capped'
    );
    assert.match(appJs, /const LIVE_ACTIVITY_ROWS = \d+;/, 'the row cap is gone');
});

test('a coin the account has never touched shows 0.00, not a dash', () => {
    // This reverses the previous contract, and the reason is worth stating because the previous
    // reasoning was not wrong about the ledger -- only about what belongs on the screen.
    //
    // `null` meant "this account has never transacted in this coin", which is true and is not zero.
    // But the coin list grew to thirteen rows, so a new account and an account whose only deposit
    // was by card both rendered thirteen dashes -- which is the same thing a failed request looks
    // like. The dash was carrying a distinction no reader could act on and creating a fault nobody
    // could rule out.
    //
    // `0.00000000` is also true, reads as a balance, and is still distinguishable from a real
    // holding because it is not the same string. The distinction moved to a place that can carry
    // it: `fiatAmount` is `null` when there is no rate to price the coin at.
    const render = extractFunction('renderCoinList');
    assert.doesNotMatch(
        render,
        /coin\.amount == null/,
        'a coin with no flow is being rendered as a dash again'
    );

    // And the client must not have quietly invented a second way to say "no position".
    const formatter = extractFunction('formatCoinAmount');
    assert.match(
        formatter,
        /if \(amount === 0\) return \(0\)\.toLocaleString/,
        'a zero balance is no longer rendered with its decimals'
    );
    assert.match(
        formatter,
        /!Number\.isFinite\(amount\)\) return '--'/,
        'formatCoinAmount no longer refuses a value that is not a number'
    );

    // The server must not invent a figure either: no row for that asset means `0.00000000`, and
    // the coin rows are the server's deposit catalogue rather than the payout one.
    const route = fs.readFileSync(path.join(__dirname, '..', 'src', 'routes', 'userRoutes.js'), 'utf8');
    const balanceRoute = /router\.get\('\/balance'[\s\S]*?\n\}\);/.exec(route);
    assert.ok(balanceRoute, 'the /balance route moved');
    assert.match(
        balanceRoute[0],
        /amount: row \? String\(row\.amount\) : '0\.00000000'/,
        'a coin with no holdings row is not reported as a zero balance'
    );
    // `fiatAmount` is the only null left, and it is null for the one reason a null is right: the
    // server has no rate for a coin that has never moved.
    assert.match(
        balanceRoute[0],
        /fiatAmount: row \? Number\(row\.fiat_amount\) : null/,
        'the fiat figure is being invented for a coin that never moved'
    );
});

test('a coin holding is formatted as a coin, not as the display currency', () => {
    // The display-currency setting governs how *fiat* is labelled. It has nothing to say about
    // how many coins are held. Running a coin amount through `formatInDisplayCurrency` reinterprets
    // 0.2255 as $0.2255 -- a dollar figure for an amount that was never in dollars, and one that
    // would also move whenever the user changed a fiat preference.
    const render = extractFunction('renderCoinList');
    assert.match(
        render,
        /formatCoinAmount\(coin\.amount\)/,
        'the coin amount is not going through the coin formatter'
    );
    assert.doesNotMatch(
        render,
        /formatInDisplayCurrency\(coin\.amount/,
        'a coin holding is being rendered in the display currency'
    );

    // And `formatInDisplayCurrency` has to stay out of the coin path entirely -- it is the fiat
    // formatter, and it is the only thing that knows about the display-currency preference.
    const formatter = extractFunction('formatCoinAmount');
    assert.doesNotMatch(
        formatter,
        /formatInDisplayCurrency/,
        'the coin formatter delegates to the fiat formatter'
    );
});

test('the header balance figures are painted from the one balance writer', () => {
    // Three places used to write the same number in three different places, which is the
    // arrangement where the header quotes a figure the page has already moved on from.
    //
    // Asserted as "these ids appear nowhere outside one function" rather than as a count of
    // `getElementById` calls, because the painter loops over the pair -- so a literal lookup for
    // each id finds nothing at all, and a count of zero is not evidence of a bug either way.
    const ids = ['balance-trigger-amount', 'balance-panel-cash'];
    const painter = extractFunction('paintBalanceCluster');
    for (const id of ids) {
        assert.match(painter, new RegExp(`'${id}'`), `paintBalanceCluster no longer writes ${id}`);

        // Every other mention of the id in the file must be inside the painter's own text.
        const outside = [...appJs.matchAll(new RegExp(`'${id}'`, 'g'))]
            .filter((match) => !painter.includes(appJs.slice(match.index, match.index + `'${id}'`.length)));
        assert.equal(outside.length, 0, `${id} is also written from outside paintBalanceCluster`);
    }

    // And the painter is reached from the balance writer, so a live update repaints the header
    // with the same call a fetch does.
    assert.match(
        extractFunction('applyBalance'),
        /paintBalanceCluster\(balance, demoBalance\)/,
        'applyBalance does not paint the header cluster'
    );
});