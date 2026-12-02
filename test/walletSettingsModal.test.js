const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

/**
 * The wallet settings moved out of the balance panel and into a dialog.
 *
 * This is a presentation change with one structural consequence that is easy to lose: the form was
 * duplicated verbatim across four pages, and all four had to move together. Three pages with a
 * settings button and one with an inline form is a page whose settings cannot be reached, and no
 * single-page test would notice -- which is the whole reason the assertion below is over the set.
 *
 * The other thing worth pinning is that the settings button is a dialog trigger and not a filter.
 * Styled like a list row it would be read as another coin; and if it were a `<div>` with a click
 * handler it would be unreachable by keyboard, which is the failure mode that survives a
 * screenshot review.
 */

const ROOT = path.join(__dirname, '..', 'public');
const appJs = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');
const styleCss = fs.readFileSync(path.join(ROOT, 'style.css'), 'utf8');

/** The pages that carry the wallet panel. All four, or the settings are unreachable somewhere. */
const PAGES = ['index.html', 'account.html', 'history.html'];
// Home page intentionally excluded - wallet/balance removed per user request

const readPage = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');

test('every page carries the settings dialog and its trigger', () => {
    for (const file of PAGES) {
        const html = readPage(file);
        assert.match(
            html,
            /id="wallet-settings-dialog"/,
            `${file} has no wallet settings dialog`
        );
        assert.match(
            html,
            /id="wallet-settings-open"/,
            `${file} has no wallet settings trigger`
        );
        // The form itself, which the dialog holds. If this id disappears the whole panel is dead
        // and `initWalletSettings` returns early -- silently, because it is written to.
        assert.match(html, /id="wallet-settings"/, `${file} has no wallet settings form`);

        // A `<dialog>` with no accessible name is announced as "dialog" and nothing else. The
        // heading inside is what `aria-labelledby` points at, so the two must travel together.
        assert.match(
            html,
            /aria-labelledby="wallet-settings-title"/,
            `${file}: the settings dialog has no accessible name`
        );
        assert.match(
            html,
            /id="wallet-settings-title"/,
            `${file}: aria-labelledby points at an id that does not exist`
        );
    }
});

test('no page still has the settings form inline', () => {
    // The regression this guards is a partial migration: one page left with the old markup would
    // keep its settings working and its coin list pushed down, and nothing else would report it.
    for (const file of PAGES) {
        const html = readPage(file);
        assert.doesNotMatch(
            html,
            /<form class="wallet-settings" id="wallet-settings">/,
            `${file} still has the inline settings form`
        );
        // The coin list must not be followed by the settings block it used to be.
        assert.doesNotMatch(
            html,
            /<\/dl>\s*<form class="wallet-settings"/,
            `${file} still renders the settings form inside the coin list`
        );
    }
});

test('the trigger is a button that names the dialog it controls', () => {
    for (const file of PAGES) {
        const html = readPage(file);
        const trigger = /<button[^>]*id="wallet-settings-open"[\s\S]*?>/.exec(html);
        assert.ok(trigger, `${file}: the settings trigger is not a button`);

        // `aria-haspopup="dialog"` is what tells a screen reader the button opens a dialog rather
        // than navigating or expanding something inline. `aria-controls` is the other half and is
        // what makes the relationship followable.
        assert.match(trigger[0], /aria-haspopup="dialog"/, `${file}: the trigger does not declare a dialog`);
        assert.match(
            trigger[0],
            /aria-controls="wallet-settings-dialog"/,
            `${file}: the trigger does not name the dialog it opens`
        );
        // `type="button"` matters more than usual here: it sits inside no form today, and the
        // default is `submit`. A future page that wraps this panel in a form would silently turn
        // the settings button into a submit.
        assert.match(trigger[0], /type="button"/, `${file}: the trigger is not type=button`);
    }
});

test('the settings button is reachable by opening a real modal', () => {
    const init = /function initWalletSettings\([\s\S]*?\n\}/.exec(appJs);
    assert.ok(init, 'initWalletSettings is missing');

    // `showModal`, not a class toggle. Two behaviours come free with it and would each have to be
    // reimplemented otherwise: the rest of the page goes inert, and Escape closes the dialog.
    // A div on top of the page leaves a signed-in user able to click the header behind it and not
    // notice they had.
    assert.match(init[0], /dialog\.showModal\(\)/, 'the settings dialog is not opened as a modal');

    // Repainted on open. The controls must show what is saved, and they were painted once at load
    // when they were inline -- so without this they would be right by accident and wrong after
    // any change made in another tab.
    assert.match(
        init[0],
        /paintWalletSettings\(\)/,
        'the settings are not repainted when the dialog opens'
    );

    // And there is a way out that is not Escape, for a user who does not know that.
    assert.match(init[0], /wallet-settings-close/, 'the dialog has no close button');
    assert.match(init[0], /dialog\?\.close\(\)/, 'the close button does not close the dialog');

    // Clicking the backdrop closes it. `event.target === dialog` is the standard test for "the
    // scrim, not the content" -- a click inside the panel never has the dialog as its target.
    assert.match(
        init[0],
        /event\.target === dialog/,
        'the dialog does not close on a backdrop click'
    );
});

test('the settings button is styled apart from the coin list it sits under', () => {
    // A *filled* accent, not a tint. The tint version used `--indigo-050`, which in the dark
    // scheme is very nearly the panel's own background: the button measured 2.3:1 against itself
    // and 2.5:1 against the panel behind it, which is a control nobody can see. A tinted fill only
    // works when the surrounding surface is a different colour, and here it is not.
    assert.match(
        styleCss,
        /\.balance-panel-settings\s*\{[^}]*background:\s*var\(--indigo-600\)/,
        'the settings button is not filled with the wallet accent'
    );
    assert.match(
        styleCss,
        /\.balance-panel-settings\s*\{[^}]*margin-top:/,
        'the settings button is not separated from the list above it'
    );
    // Light ink on the accent. `--indigo-600` is deliberately one of the tokens the dark scheme
    // does *not* override, so this pair holds in both colour schemes without a second rule.
    assert.match(
        styleCss,
        /\.balance-panel-settings\s*\{[^}]*color:\s*#fff/,
        'the settings button label is not the light ink the accent needs'
    );
    assert.doesNotMatch(
        styleCss,
        /\.balance-panel-settings\s*\{[^}]*background:\s*var\(--indigo-050\)/,
        'the settings button is back to a tint that vanishes in the dark scheme'
    );

    // The gear is decorative. The label beside it already names the button, so announcing the
    // glyph would read as "gear, Wallet settings". Checked in the markup, not the stylesheet --
    // `aria-hidden` is an attribute and has no CSS spelling.
    for (const file of PAGES) {
        const icon = /<span class="balance-panel-settings-icon"[^>]*>/.exec(readPage(file));
        assert.ok(icon, `${file}: the settings glyph is missing`);
        assert.match(
            icon[0],
            /aria-hidden="true"/,
            `${file}: the gear glyph is announced as well as the label`
        );
    }
});

test('the settings button meets the same touch-target floor as everything else', () => {
    // It sits at the foot of the coin list, which on a phone is below the fold. A thumb reaching
    // it is already at the bottom of the screen, so the 40px it is given on a pointer is not
    // enough on touch.
    const coarse = /@media \(pointer: coarse\)\s*\{[\s\S]*?\n\}/.exec(styleCss);
    assert.ok(coarse, 'the pointer:coarse block is missing');
    assert.match(
        coarse[0],
        /\.balance-panel-settings\s*\{[^}]*min-height:\s*48px/,
        'the settings button is not lifted to 48px on touch'
    );
});

test('the balance control and the Wallet button share one shape', () => {
    // They were both nominally 38px and rendered as 38px and 48px with different radii. The cause
    // was not the values but the selector: `.button` declares `min-height: 48px` and
    // `border-radius: var(--r-md)` about 250 lines *later* in the stylesheet than the Wallet
    // button's own class rule, and two rules of equal specificity are settled by source order. So
    // the class-based version lost silently and the header was misaligned in a way no rule
    // described and no source-level assertion could see.
    //
    // The id is the fix, and that is what is asserted here -- not the numbers, which were correct
    // in the broken version too.
    assert.match(
        styleCss,
        /--header-control-height:\s*38px/,
        'the shared header control height is gone'
    );
    // Height is shared. The corner radius deliberately is not: the balance control is a full pill
    // showing a state, the Wallet button is a button performing an action, and giving them the
    // same radius made the header read as a row of identical tabs. Both keep their own shape and
    // only line up vertically.
    assert.match(
        styleCss,
        /#header-wallet-btn\s*\{[^}]*min-height:\s*var\(--header-control-height\)/,
        'the Wallet button does not take its height from the shared property'
    );
    assert.match(
        styleCss,
        /\.balance-trigger\s*\{[^}]*min-height:\s*var\(--header-control-height\)/,
        'the balance control does not use the shared height'
    );
    // Named here rather than inherited from `.button`, so this rule states its own shape instead
    // of picking up whatever `.button` is later given.
    assert.match(
        styleCss,
        /#header-wallet-btn\s*\{[^}]*border-radius:\s*var\(--r-md\)/,
        'the Wallet button does not state its own corner radius'
    );
    // Both controls now use the Wallet button's corner radius, so the row is one shape. This is the
    // reverse of the rule above: it used to be `--r-pill`, with the Wallet button square, and the
    // request was to make the balance match the Wallet -- a 999px radius on one control in a row
    // of square ones reads as a different kind of thing, and the balance is not a different kind
    // of thing from "Wallet" beside it.
    assert.match(
        styleCss,
        /\.balance-trigger\s*\{[^}]*border-radius:\s*var\(--header-control-radius\)/,
        'the balance control does not use the shared radius'
    );
    assert.match(
        styleCss,
        /--header-control-radius:\s*var\(--r-md\)/,
        'the shared radius is not the Wallet button radius'
    );

    // No literal height in the base rule, which would silently override the shared one. The
    // pointer:coarse override is excluded deliberately: lifting both to 48px on touch is the
    // point of that block.
    const baseRule = /#header-wallet-btn\s*\{[^}]*\}/.exec(styleCss);
    assert.ok(baseRule, 'the Wallet button has no base rule');
    assert.doesNotMatch(baseRule[0], /min-height:\s*\d/, 'the Wallet button has a literal height');

    // The two overrides that resize it for a phone and for touch must outrank the base rule, or
    // the button stays at the pointer size on a phone -- which is the mismatch this file found
    // the first time, in the other direction.
    assert.match(
        styleCss,
        /@media \(max-width:[^)]*\)\s*\{[\s\S]*?#header-wallet-btn\s*\{[^}]*padding:/,
        'the phone padding override cannot reach the Wallet button'
    );
    assert.match(
        styleCss,
        /@media \(pointer:\s*coarse\)\s*\{[\s\S]*?#header-wallet-btn\s*\{[^}]*min-height:\s*48px/,
        'the touch override cannot reach the Wallet button, so it stays pointer-sized on a phone'
    );

    // And no class rule anywhere still sets its height, which is what would quietly win.
    assert.doesNotMatch(
        styleCss,
        /\.header-wallet\s*\{[^}]*min-height/,
        'a class rule still sets the Wallet button height and will outrank nothing correctly'
    );
});

test('the Wallet button is the wallet colour, and not another lime action', () => {
    // `.button-accent` is a lime gradient, used for Withdraw and the contact submit. The header's
    // Wallet button used that class, so the two controls a user most confuses -- "move money" and
    // "open my wallet" -- carried the same colour and the same apparent weight.
    assert.match(
        styleCss,
        /#header-wallet-btn\s*\{[^}]*background:\s*var\(--indigo-600\)/,
        'the Wallet button is not in the wallet colour'
    );
    // `box-shadow: none` cancels the accent gradient's hard offset shadow. That shadow is what
    // makes `.button-accent` read as a raised lime key; left in place under an indigo fill it
    // reads as a rendering mistake.
    assert.match(
        styleCss,
        /#header-wallet-btn\s*\{[^}]*box-shadow:\s*none/,
        'the lime accent shadow is still under the indigo fill'
    );
});

test('no setting relabels a dollar figure as another currency', () => {
    // There was a nine-currency picker here and a `formatInDisplayCurrency` behind it. There is
    // no exchange rate anywhere in this application -- no rate column, no rate table, no rate
    // endpoint -- so the only thing that function could do was reprint `6.92` with a naira sign on
    // it, and the confirmation under Save announced "Figures are shown in NGN" as though a
    // conversion had happened.
    //
    // This is pinned because it is the kind of thing that comes back as a "small improvement".
    // Someone reads the picker, thinks a rate could be added later, and lands exactly here.
    assert.doesNotMatch(appJs, /formatInDisplayCurrency/, 'a currency relabelling formatter is back');
    assert.doesNotMatch(appJs, /WALLET_DISPLAY_CURRENCIES/, 'the currency table is back');
    // Member access rather than the bare name, because the comments explaining why it was removed
    // have to name it. A property read is the only thing that can actually make it come back.
    assert.doesNotMatch(appJs, /\.displayCurrency\b/, 'the display currency preference is back in code');

    for (const file of PAGES) {
        assert.doesNotMatch(readPage(file), /wallet-display-currency/, `${file} still offers a currency picker`);
    }

    // The wording that said it out loud, which is the version anyone would copy from.
    assert.doesNotMatch(appJs, /Figures are shown/, 'the confirmation still claims a conversion happened');
});

test('"hide empty balances" hides everything the account holds nothing of', () => {
    // The switch used to keep the `--` rows while removing the `0` ones, on the reasoning that a
    // coin never transacted in is not the same statement as a coin worth nothing. That is true of
    // the *row* and false of the *setting*: the sentence under the switch says "Only show coins you
    // hold something of", and a `--` row is a coin held nothing of.
    //
    // That contradiction is what made this read as broken rather than as wrong. The switch was on,
    // the panel was visibly unchanged, and nothing on screen explained why.
    assert.match(
        appJs,
        /coins\.filter\(\(coin\) => Number\(coin\.amount\) > 0\)/,
        'the filter no longer removes the dash rows, only the zero ones'
    );
    // `Number(null)` is 0, which is what lets one comparison cover both spellings of nothing. If
    // this ever becomes `coin.amount != null &&`, the dash rows are back and so is the confusion.
    assert.doesNotMatch(
        appJs,
        /coin\.amount == null \|\| Number\(coin\.amount\)/,
        'the dash rows are being exempted from the filter again'
    );

    // And the empty state has to say which setting is responsible, or a user who hid everything
    // is left staring at a panel that appears to be broken.
    assert.match(appJs, /Turn off "hide empty balances"/, 'the empty state does not name the setting');
});

test('the settings rows share one edge, and Save is not crammed into one of them', () => {
    // The two rows used to put their controls in different columns -- the checkbox before its own
    // sentence, the currency select after a bare "Display in" -- so one row's text started at the
    // panel's left edge and the other started 30px in. With no shared vertical line the dialog
    // reads as two unrelated controls stacked on each other, which is what "crowded" was.
    assert.match(
        styleCss,
        /\.wallet-setting\s*\{[^}]*grid-template-columns:\s*minmax\(0, 1fr\) auto/,
        'the settings rows no longer put the control in one consistent column'
    );

    // Save is on its own row. Crammed beside a control it forced that row to be 40px tall so the
    // button would fit, and the setting beside it sat with a third of its own height unused.
    assert.match(styleCss, /\.dialog-actions\s*\{[^}]*border-top/, 'the Save row is not separated');
    for (const file of PAGES) {
        assert.match(readPage(file), /class="dialog-actions"/, `${file} has no Save row`);
        assert.match(readPage(file), /type="submit"[^>]*>\s*Save settings/, `${file} has no Save button`);
    }
    // Exactly one, and it is not inside the settings list. The list block is taken whole rather
    // than searched for a distance, because a distance check also reaches across the status line
    // and reads the button as being inside the row when it is two siblings below it.
    const list = /<div class="wallet-setting-list">([\s\S]*?)<\/div>/.exec(readPage('account.html'));
    assert.ok(list, 'the settings list block is missing');
    assert.doesNotMatch(list[1], /<button/, 'a button is inside the settings list');
    assert.match(list[1], /id="wallet-hide-zero"/, 'the settings list holds no control at all');
});

test('the confirmation says what actually changed', () => {
    // It named a currency the figures were not in. A save confirmation is the one line a user
    // reads in full and believes, so it has to be about something that happened -- and with two
    // switches it has to cover both, because a person who flips one and presses Save cannot
    // otherwise tell whether Save took their switch or the one they set yesterday.
    // `\s` rather than a literal space, because the sources are CRLF and a pattern written with
    // single spaces silently stops matching anything that spans a line break.
    assert.match(appJs, /Saved\. Showing \$\{parts\.join\('\s*,\s*with\s+'\)\}\./);
    assert.match(appJs, /only coins you hold something of/);
    assert.match(appJs, /every coin this account deals in/);
    assert.match(appJs, /each coin beside its USD value/);
    assert.match(appJs, /coin amounts only/);
});

test('the fiat switch shows a number the server can actually stand behind', () => {
    // This replaced a nine-currency picker, and the reason it went is the reason it is worth
    // pinning. There is no exchange rate anywhere in this application -- no rate column, no rate
    // table, no rate endpoint -- so the picker could only reprint `6.92` with a naira sign on it
    // and announce the conversion as though it had happened. A control that relabels money is
    // worse than no control, because someone acting on a converted balance they were told was
    // converted draws a conclusion the app cannot support.
    //
    // The switch that replaced it is between two figures the app genuinely holds: the coin count,
    // and the same movement priced at the rate the provider actually applied.
    assert.doesNotMatch(appJs, /formatInDisplayCurrency/, 'a currency relabelling formatter is back');
    assert.doesNotMatch(appJs, /WALLET_DISPLAY_CURRENCIES/, 'the currency table is back');
    assert.doesNotMatch(appJs, /\.displayCurrency\b/, 'the display currency preference is back in code');
    assert.doesNotMatch(appJs, /Figures are shown/, 'the confirmation still claims a conversion happened');

    // The fiat cell is hidden when there is no figure, rather than showing a `$0.00`. A coin that
    // has never moved has no rate to price it at, and saying it is worth nothing is a statement
    // rather than an absence of one.
    const render = appJs.slice(appJs.indexOf('function renderCoinList'));
    assert.match(
        render,
        /fiat\.hidden = !showFiatValues \|\| coin\.fiatAmount == null/,
        'the fiat cell is shown even when the server has no price for the coin'
    );

    // And it has to be a real preference, not a decoration: present in the defaults, in what is
    // read, in what is painted, and in what the change handler writes.
    for (const [what, pattern] of [
        ['the defaults', /WALLET_SETTINGS_DEFAULT = \{[^}]*showFiatValues/],
        ['what is read', /showFiatValues: typeof stored\.showFiatValues === 'boolean'/],
        ['what is painted', /wallet-show-fiat'\);[\s\S]{0,80}?showFiat\.checked = settings\.showFiatValues/],
        ['what is written', /settings\.showFiatValues = showFiat\.checked/]
    ]) {
        assert.match(appJs, pattern, `showFiatValues is missing from ${what}`);
    }

    // Every page that can open the dialog has to carry the switch, or the checkbox is a dead
    // control on that page -- which is the failure the dialog's four-page duplication exists to
    // catch.
    for (const file of PAGES) {
        assert.match(readPage(file), /id="wallet-show-fiat"/, `${file} has no USD value switch`);
    }
});