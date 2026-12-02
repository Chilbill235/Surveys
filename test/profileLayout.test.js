const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

/**
 * The profile editor, which is a dialog on a compact row rather than a card on the page.
 *
 * This exists because of one rule: a control sits next to the thing it changes. The picture
 * controls used to live in the far column of the card, a full card-width from the picture they
 * replace, so the reader had to hold "choose" and "this face" in their head across the gutter --
 * which is not a strong claim about a profile card, it is just the sort of thing that happens
 * when a form is assembled from two columns of unrelated settings.
 *
 * The editor moved twice after that: off the top of the page onto its own tab, then off the tab
 * into `#profile-dialog` with a 72px row on the Account tab that opens it. The rule below is the
 * same one and the card it describes is the same card; what the assertion reaches for changed,
 * because the picture the card edits is no longer the picture the page shows.
 */

const account = fs.readFileSync(path.join(__dirname, '..', 'public', 'account.html'), 'utf8');
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'style.css'), 'utf8');
const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');

/** The editor's markup, so an assertion can be about this block and not the whole page. */
function profileCard() {
    const start = account.indexOf('<div class="account-profile"');
    assert.notEqual(start, -1, 'the profile editor is gone');
    // To its matching close, by counting divs from the opening tag.
    let depth = 0;
    for (let i = start; i < account.length; i += 1) {
        if (account.startsWith('<div', i)) depth += 1;
        else if (account.startsWith('</div>', i)) {
            depth -= 1;
            if (depth === 0) return account.slice(start, i + 6);
        }
    }
    throw new Error('unbalanced divs in the profile editor');
}

test('the profile is a row on the account tab and a dialog, not a tab or a card', () => {
    // The arrangement, asserted rather than left to memory. Each of these was a page that looked
    // wrong for a reason that was not visible in any one of its parts:
    //  - as a card at the top, it cost 200px on every visit to check a balance;
    //  - as a tab, it cost a quarter of the strip for something done once and never again;
    //  - as a dialog with no row, it was invisible -- a menu item that went to a page that looked
    //    the same as before.
    assert.match(account, /<dialog[^>]*id="profile-dialog"/, 'the editor is not a dialog');
    assert.match(account, /id="profile-edit-open"[^>]*>\s*Edit Profile/, 'nothing opens the editor');
    assert.doesNotMatch(account, /id="account-tab-profile"/, 'the profile is a tab again');
    assert.doesNotMatch(account, /id="account-panel-profile"/, 'the profile panel is back');
    assert.match(account, /class="account-identity"/, 'the compact row is gone');
    // And the row carries the same picture the dialog edits, so the page is not lying while the
    // dialog is open. `renderProfileEditor` writes every element with this attribute, which is
    // what keeps the two from drifting.
    assert.match(account, /id="profile-avatar-preview"[^>]*data-profile-avatar-preview/);
    assert.match(account, /id="profile-avatar-preview-dialog"[^>]*data-profile-avatar-preview/);
    assert.match(
        app,
        /querySelectorAll\('\[data-profile-avatar-preview\]'\)/,
        'only one of the two pictures is repainted, so the row shows a stale face'
    );
    // Both close routes: the button, and Escape, which `showModal` provides and a `hidden` div
    // does not. The header's own close control is the one that matters on a phone, where there is
    // no backdrop to click and no Escape key.
    assert.match(account, /id="profile-dialog-close"/);
    assert.match(app, /dialog\.showModal\(\)/, 'the dialog is not opened as a modal');
});

test('the dialog is full-screen on a phone and a centred box on a desktop', () => {
    // Not a preference for "full screen on mobile". At 320px a 460px dialog clamps to
    // `100% - 32px`, so the form gets 16px of margin down each side on a screen with no room for
    // the page behind it anyway: a card floating over a page nobody can reach.
    assert.match(
        css,
        /\.dialog-profile \{ max-width: 460px; \}/,
        'the editor is not capped at the same width as the other dialogs'
    );
    assert.match(
        css,
        /@media \(max-width: 560px\) \{[\s\S]*?\.dialog-profile \{[\s\S]*?width: 100%;[\s\S]*?max-width: none;[\s\S]*?height: 100dvh;/,
        'the editor does not take the whole screen on a phone'
    );
    // The rise rather than the shared scale: on a 320px screen a dialog that scales up from the
    // centre reads as a zoom, and the field the reader came to type in ends up somewhere they
    // have to look for.
    assert.match(css, /\.dialog-profile\[open\] \{ animation: sheet-in/, 'the phone motion is the shared scale');
});

test('the picture controls are beside the picture, not across the card', () => {
    const card = profileCard();
    // Order in the markup is the order a screen reader and a keyboard tab run through it, so
    // "beside" has to mean adjacent in the source and not merely nearby on screen. The picture
    // this asserts on is the one inside the editor -- the row's picture is not what these controls
    // change, it is a report of it.
    const avatar = card.indexOf('id="profile-avatar-preview-dialog"');
    const actions = card.indexOf('class="profile-avatar-actions"');
    const nameField = card.indexOf('id="profile-display-name"');
    assert.ok(avatar > -1, 'the picture preview is gone');
    assert.ok(actions > -1, 'the picture controls are gone');
    assert.ok(nameField > -1, 'the display name field is gone');

    assert.ok(
        actions > avatar && nameField > actions,
        'the picture controls are no longer between the picture and the name'
    );

    // And they are in the same grid column as the picture, so they sit under the name rather
    // than under the far edge of the card. Without the explicit row/column pair they fall back
    // to source order into column one, which puts the button under the avatar instead.
    assert.match(
        css,
        /\.account-profile-avatar \{[\s\S]*?grid-column: 1;/,
        'the avatar is not pinned to its own column'
    );
    assert.match(
        css,
        /\.profile-avatar-actions \{ grid-column: 2;/,
        'the picture controls are not in the same column as the picture'
    );
});

test('the card stacks in an order that still reads on a phone', () => {
    // Picture, then who you are, then what to change. If the controls come back above the
    // description on a narrow screen the block reads as a form with no subject attached to it.
    assert.match(
        css,
        /@media \(max-width: 820px\) \{[\s\S]*?\.profile-avatar-actions \{ grid-column: 1 \/ -1; grid-row: 3; \}/,
        'the mobile stacking order was lost'
    );
    // And the card's own two columns collapse, or the phone gets a two-column card.
    assert.match(
        css,
        /@media \(max-width: 820px\) \{[\s\S]*?\.account-profile \{ grid-template-columns: minmax\(0, 1fr\);/,
        'the profile card does not collapse on a narrow screen'
    );
});

test('the avatar size is declared in both places it can disagree', () => {
    // The element carries `width`/`height` attributes and the stylesheet carries a size. If
    // only one changes, the image reserves a different box than it paints into and the card
    // shifts when the picture loads -- which is the one thing in this dialog above the field.
    const card = profileCard();
    const attribute = /<img[^>]*id="profile-avatar-preview-dialog"[^>]*width="(\d+)"/.exec(card);
    assert.ok(attribute, 'the preview lost its width attribute');
    const rule = /\.profile-avatar-preview \{[\s\S]*?width: (\d+)px;[\s\S]*?height: (\d+)px;/.exec(css);
    assert.ok(rule, 'the preview lost its size rule');
    assert.equal(
        Number(attribute[1]),
        Number(rule[1]),
        `the element reserves ${attribute[1]}px but the stylesheet paints ${rule[1]}px`
    );
    assert.equal(Number(rule[1]), Number(rule[2]), 'the preview is not square');
});

test('the name counter counts characters, not code units', () => {
    // The one genuinely load-bearing thing in the counter. `maxlength` on a text input is
    // measured in UTF-16 code units, so an emoji is two -- and a counter reading `value.length`
    // alongside it tells a user they have 60 characters available and then stops them at 30,
    // with nothing on screen explaining the discrepancy.
    const counter = /function renderProfileEditor\(\) \{([\s\S]*?)\n\}/.exec(app);
    assert.ok(counter, 'renderProfileEditor is gone');
    assert.match(
        counter[1],
        /getElementById\('profile-name-count'\)/,
        'the counter is never painted'
    );
    assert.match(
        counter[1],
        /\[\.\.\.\(nameInput\.value \|\| ''\)\]\.length/,
        'the counter counts UTF-16 code units, so it under-reports emoji'
    );
    // It reads the limit off the field rather than restating it, because a hardcoded 60 next to
    // a `maxlength` of 60 is two numbers that will eventually differ.
    assert.match(
        counter[1],
        /nameInput\.getAttribute\('maxlength'\)/,
        'the counter hardcodes the limit instead of reading it'
    );
});

test('the counter is not a live region', () => {
    // It is updated on every keystroke. As a live region that is a screen reader talking over
    // the person who is typing, on every character, to say a number the field's limit already
    // conveys. Decorative, therefore hidden from the tree.
    assert.match(account, /id="profile-name-count"[^>]*aria-hidden="true"/, 'the counter is announced');
});

test('the counter warns before the limit, not at it', () => {
    // At the limit it is too late: the input has already refused the characters past the end.
    // The user needs to be told while there is still room to shorten something.
    const counter = /function renderProfileEditor\(\) \{([\s\S]*?)\n\}/.exec(app);
    assert.match(
        counter[1],
        /is-warning/,
        'the counter never warns'
    );
    const threshold = /used >= limit - (\d+)/.exec(counter[1]);
    assert.ok(threshold, 'the warning threshold is not expressed against the limit');
    assert.ok(Number(threshold[1]) > 0, 'the counter warns only once the limit is already reached');
    // And the rule it toggles exists, or the class does nothing visible.
    assert.match(css, /\.field-count\.is-warning \{/, 'the warning state has no style');
});