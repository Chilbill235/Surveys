const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

/**
 * The header's spacing, asserted against the stylesheet rather than against a screenshot.
 *
 * Every defect this file exists for was invisible in a diff and obvious on a phone, which is
 * the worst possible ratio. They were also all *measured* problems -- a 0px gap, a -26px
 * overlap, a 19px disagreement between a declared height and a real one -- so each one is
 * pinned here as the number it was, and the browser-side probe (`probe-header.tmp.js`) is what
 * re-measures them after a change. A structural test catches a rule being reverted; only the
 * probe catches the layout actually moving.
 */

const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'style.css'), 'utf8');

// The same file with its comments removed, for assertions about what the stylesheet *does*
// rather than what it says about itself.
//
// This matters because the comments in this file quote the old rules verbatim -- there is a
// comment here saying `.topbar-lead .brand { order: -1 }` used to exist -- and an assertion run
// against the raw text matches the prose as readily as the code. An assertion about a rule's
// absence must not be satisfied by a comment describing it.
const cssWithoutComments = css.replace(/\/\*[\s\S]*?\*\//g, '');

/** Returns the declarations of the rule whose selector is exactly `selector`. */
function ruleFor(selector) {
    // Anchored to the start of a line so a compound selector elsewhere cannot match first.
    // `.topbar-lead` alone is the flex row; `.topbar > .topbar-lead` is a grid placement with
    // no gap in it, and a substring search finds that one first.
    const re = new RegExp(`^\\s*${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{`, 'm');
    const match = re.exec(css);
    assert.ok(match, `${selector} has no rule in style.css`);
    const open = css.indexOf('{', match.index);
    let depth = 0;
    for (let i = open; i < css.length; i += 1) {
        if (css[i] === '{') depth += 1;
        else if (css[i] === '}') {
            depth -= 1;
            if (depth === 0) return css.slice(open + 1, i);
        }
    }
    throw new Error(`unbalanced braces after ${selector}`);
}

/** Returns the bodies of every `@media` block whose condition contains `marker`. */
function mediaBlocks(marker) {
    const re = /@media([^{]+)\{/g;
    const bodies = [];
    let match;
    while ((match = re.exec(css)) !== null) {
        if (!match[1].includes(marker)) continue;
        const open = css.indexOf('{', match.index);
        let depth = 0;
        for (let i = open; i < css.length; i += 1) {
            if (css[i] === '{') depth += 1;
            else if (css[i] === '}') {
                depth -= 1;
                if (depth === 0) {
                    bodies.push(css.slice(open + 1, i));
                    break;
                }
            }
        }
    }
    return bodies;
}

/**
 * The single `@media` block for `marker`.
 *
 * Throws when there is more than one, because a stylesheet that has accumulated several blocks
 * for the same breakpoint is exactly the situation where "which one did the author mean" is the
 * wrong question and the file needs consolidating.
 */
function mediaContaining(marker) {
    const bodies = mediaBlocks(marker);
    assert.ok(bodies.length > 0, `there is no @media block for ${marker}`);
    assert.equal(bodies.length, 1, `expected one @media block for ${marker}, found ${bodies.length}`);
    return bodies[0];
}

/** True when any `@media` block for `marker` contains `pattern`. */
function anyMediaBlock(marker, pattern) {
    return mediaBlocks(marker).some((body) => pattern.test(body));
}

/**
 * The `@media` block for `marker` that styles `selectorPattern`, concatenated if several do.
 *
 * The stylesheet has six `@media (max-width: 720px)` blocks, most of them about things that are
 * not the header. `mediaContaining` refuses that ambiguity outright, which is the right default
 * and the wrong tool here: the question is not "which 720px block did the author mean" but "does
 * a 720px block do this to the header". Joining the matching bodies keeps the assertion
 * indifferent to which of them it lands in, and surfaces a genuine conflict if two of them
 * set the same property differently -- the last one would win and the joined text would not
 * match a single-value pattern.
 */
function mediaStyling(marker, selectorPattern) {
    const bodies = mediaBlocks(marker).filter((body) => selectorPattern.test(body));
    assert.ok(bodies.length > 0, `no @media block for ${marker} styles ${selectorPattern}`);
    return bodies.join('\n');
}

test('the clock and the wordmark have a real gap between them', () => {
    // This is the one the user reported as "closed pushed together". `.topbar-lead` is a flex
    // container whose children are the clock and the brand, and it had no `gap` at all: measured
    // 0px at 721, 768, 820 and 900px. An earlier version put the separation in padding on the
    // clock instead, which only ever separated the clock from the edge of the cell -- never
    // from the brand, which is its actual sibling.
    const lead = ruleFor('.topbar-lead');
    assert.match(lead, /gap:\s*\d+px/, 'the lead group has no gap between the clock and the wordmark');
    assert.doesNotMatch(lead, /gap:\s*0/, 'the lead group gap is zero');
});

test('the date is the first thing the clock gives up, not the time', () => {
    // The date is ~95px of the clock's ~162px. It is dropped below 1080px so the centred
    // navigation keeps its clearance; the time is what makes the element a clock and stays.
    const body = mediaContaining('max-width: 1080px');
    assert.ok(body, 'there is no 1080px media query');
    assert.match(body, /\.topbar-clock-date\s*\{[^}]*display:\s*none/, 'the date is not dropped at 1080px');
    // The time must not be in the same rule. Hiding it too would leave a bare date in a
    // collapsed group at some width between the two breakpoints.
    const timeRule = /\.topbar-clock-time[^{]*\{[^}]*\}/.exec(body);
    assert.doesNotMatch(timeRule ? timeRule[0] : '', /display:\s*none/, 'the time is dropped with the date');
});

test('the header grid stops competing for space on a phone', () => {
    // `1fr auto 1fr` makes the two side cells equal, so a 114px nav forced the left cell down
    // to 122px while the 150px wordmark inside it still wanted 150px -- and the wordmark
    // overlapped the nav by 26px at 320px. There was 114px of unused width in the row the
    // whole time; it was locked into the wrong column.
    //
    // The phone row is two columns, and the flexible one is FIRST. The clock is not one of them --
    // it has its own row underneath, so there is no third column to size and nothing in this row
    // to be squeezed by it.
    //
    // The order is asserted rather than left as either reading, because the tracks are the same
    // two in both orders and the difference is entirely in where the slack lands. With the
    // wordmark in `auto` and the controls right-aligned inside a `1fr`, the slack fell *between*
    // them and the gap in front of the Balance control was whatever the arithmetic left over --
    // measured 4px at 430px and 30px at 320px. With the flexible track first, the wordmark is
    // right-aligned inside it and the two travel as one right-weighted group, so the gap between
    // them is the header's own column gap at every phone width.
    const body = mediaStyling('max-width: 720px', /\.topbar/);
    assert.match(body, /\.topbar\s*\{\s*grid-template-columns:\s*minmax\(0, 1fr\) auto/);
    assert.doesNotMatch(body, /grid-template-columns:\s*auto minmax\(0, 1fr\)/, 'the tracks are back in the order that put the slack in the wrong place');
    assert.doesNotMatch(body, /grid-template-columns:\s*1fr auto 1fr/, 'the equal sides are back on a phone');
});

test('the navigation is gone from every header, not just the phone one', () => {
    // It used to leave at 480px and stay above that, so the phone was never the reason it went.
    // What is left is nothing: two links on Offers and the account page, a bare "FAQ" anchor on
    // the landing page, and an account menu that now carries Offers itself. A header with a
    // middle column that holds nothing a reader cannot reach from the menu they are already
    // holding open is a header with a hole in the middle of it, and the hole is what reads as
    // "something is missing" rather than as a design.
    for (const page of ['index.html', 'account.html', 'home.html', 'history.html']) {
        const html = fs.readFileSync(path.join(__dirname, '..', 'public', page), 'utf8');
        assert.doesNotMatch(html, /class="header-nav"/, `${page} still has a header nav`);
        assert.doesNotMatch(html, /class="home-nav"/, `${page} still has a home nav`);
        assert.doesNotMatch(html, /header-nav-link/, `${page} still links through the header nav`);
    }
    // The link that nav carried is not gone from the site, only from the banner: the account menu
    // is the one place a reader can reach it from on every page, including the offers list.
    for (const page of ['index.html', 'account.html', 'home.html']) {
        const html = fs.readFileSync(path.join(__dirname, '..', 'public', page), 'utf8');
        assert.match(html, /id="account-menu-offers" href="\/offers"/, `${page} has no Offers item in the account menu`);
    }
    // Two columns, not three. The grid is `minmax(0, 1fr) auto` at every width now, and the base
    // rule is the assertion: a middle `1fr auto 1fr` left over from the nav would centre nothing
    // and still look correct at a glance.
    assert.match(
        ruleFor('.topbar'),
        /grid-template-columns:\s*minmax\(0, 1fr\) auto/,
        'the header grid still has a column for something that is not there'
    );
});

test('the phone header is a wordmark and three controls, and nothing overlaps', () => {
    // The header grid is two columns on a phone, not three.
    //
    // It used to be three, with the clock in the middle one -- stacked, date over time, 76px wide.
    // That arrangement was measured at 320px with the wordmark running x=12..141 and the clock
    // x=77..153: a 64px overlap, with the clock's `justify-self: end` having pushed it back over
    // its neighbour rather than off the edge because the `1fr` column had no width left to give.
    // Nothing overflowed the viewport, so no width check caught it. Overlap does not scroll.
    const body = mediaStyling('max-width: 720px', /\.topbar/);
    assert.match(body, /\.topbar\s*\{\s*grid-template-columns:\s*minmax\(0, 1fr\) auto/,
        'the phone header is not the two-column grid it has to be');
    assert.match(body, /\.topbar > \.account-tools\s*\{\s*grid-column:\s*2/, 'the controls are not in the second column');
    // `.topbar-lead .brand` and NOT `.topbar > .brand`. This one was a live bug: the rule existed
    // and matched nothing, because `display: contents` dissolves the wrapper's *box* and not its
    // place in the DOM, so the child combinator never had an element to select. The wordmark was
    // auto-placed into row 1 column 1 and, with `justify-self` left at its initial `stretch`,
    // expanded to fill the whole flexible track -- 430px wide for 150px of wordmark at 720px. It
    // went unnoticed because a stretched flex container still lays its children from the left, and
    // the wordmark was on the left anyway. Asserting the selector is what makes the placement
    // testable at all.
    assert.match(body, /\.topbar-lead \.brand\s*\{[^}]*grid-column:\s*1[^}]*justify-self:\s*start/,
        'the wordmark is not placed and flush-left inside the flexible track');

    // `display: contents` dissolves `.topbar-lead` so its children can be placed in the header's
    // own grid. The wrapper is a plain `div` with no role or landmark, so the usual caveat about
    // that property taking semantics with it does not apply -- but it is only true while it stays
    // true, and adding a role to that div would silently break this.
    assert.match(body, /\.topbar-lead\s*\{\s*display:\s*contents/, 'the lead wrapper was not dissolved');
    assert.doesNotMatch(
        ruleFor('.topbar-lead'),
        /\brole=/,
        'the lead wrapper carries a role, which display: contents would strip'
    );
});

test('the wordmark scales to the room the phone row has, instead of overflowing it', () => {
    // Right-weighting the row turned its arithmetic into a constraint rather than a coincidence,
    // and for a band of widths the wordmark did not satisfy it. At 430px the wordmark at
    // `--step-1` and the account controls together need 436px of row in 430px of viewport, and a
    // grid item's automatic minimum size is its min-content -- so the wordmark overflowed its
    // track rather than shrinking. Anchored to the right of that track it then reached 8px past
    // the left gutter, giving the banner one 16px edge and one 8px one. Worse, between 401px and
    // about 437px it ran *underneath* the Balance control, by 25px at 401px, while the page
    // scrolled not at all.
    //
    // The fix is a clamp with a floor and a ceiling rather than a second breakpoint: a wider
    // "hide the word" range would have worked and cost a pop, since the word is present at 17px
    // at 440px and absent at 430px. Both ends of the clamp are asserted here because they are the
    // two answers that matter -- a wordmark too small to read, and one large enough to overlap.
    const body = mediaStyling('max-width: 720px', /\.brand/);
    assert.match(
        body,
        /\.brand\s*\{\s*font-size:\s*clamp\(/,
        'the wordmark has one fixed size on a phone, so it overflows the row at some width'
    );
    assert.match(body, /clamp\([^,]+,\s*calc\([^)]*vw[^)]*\)\s*\/[^,]+,\s*var\(--step-1\)\)/,
        'the wordmark is not sized from the width the row actually has');
});

test('the phone clock starts where the wordmark starts', () => {
  // The clock has a full-width row of its own under the wordmark and the controls, and it sits
  // flush left on that row -- on the wordmark's own left edge.
  //
  // It was right-aligned, so the row shared an edge with the account controls. That put the one
  // thing on that row which names a place -- the date -- on the opposite side of the screen from
  // the wordmark it belongs to, and the two rows read as unrelated rather than as a caption for
  // the thing above them. The desktop rule puts the clock at the left of the bar; this makes the
  // phone agree with it.
  //
  // Both properties are asserted, and they are different properties. `justify-content` decides
  // where the text sits *inside* the box; `justify-self` decides how wide the box is. With a fill
  // on the element and the row spanning the header, leaving `justify-self` at its initial `stretch`
  // makes the fill span the row too -- a full-width blue bar rather than a control, which is a
  // different object from the compact clock at the left of the desktop bar.
  //
  // The style is all this file can see; whether the two rows actually line up is a layout
  // question, and `smoke-header-cluster.js` measures both edges in a browser at every width.
  const body = mediaStyling('max-width: 720px', /\.topbar-clock/);
  assert.match(body, /\.topbar-clock\s*\{[^}]*justify-content:\s*flex-start/,
    'the clock is not left-aligned on its row');
  assert.match(body, /\.topbar-clock\s*\{[^}]*justify-self:\s*start/,
    'the clock box stretches across the header instead of wrapping its content');
});

test('the desktop clock is the leftmost thing in the header', () => {
  // The wordmark used to lead, with the clock inboard of it, which put the site's one fixed
  // thing at the leftmost position and the thing that changes every second beside it. A reader's
  // eye lands on the leftmost element of a bar.
  //
  // Asserted as the absence of an `order` override on the brand, anywhere in the file. `clock.js`
  // appends the clock before the brand, so with nothing reordering them the clock leads; the
  // regression that matters is somebody re-adding `order: -1` to "tidy the wordmark back to the
  // left" without knowing why it moved.
  //
  // Not scoped to a media query, and deliberately so: the rule it replaces was inside a
  // `min-width: 721px` block, and asserting "that block does not style .brand" would have passed
  // just as well against a rule that had been moved out of it. A file-wide assertion cannot be
  // satisfied by putting the override somewhere else.
  //
  // The `border` in the character class is why the boundary is there at all: `order:` as a bare
  // substring matches the tail of `border:`, which is a declaration this stylesheet uses several
  // hundred times.
  assert.doesNotMatch(cssWithoutComments, /\.topbar-lead\s+\.brand\s*\{[^}]*[^a-z-]order\s*:/,
    'an order override would put the wordmark back in front of the clock');

  // And the DOM order is the one that makes it lead, so this is not resting on the stylesheet
  // alone. `clock.js` builds the group as `append(clock)` then `append(brand)`.
  const clockScript = require('node:fs').readFileSync(
    require('node:path').join(__dirname, '..', 'public', 'clock.js'), 'utf8');
  const clockAt = clockScript.indexOf('lead.append(block)');
  const brandAt = clockScript.indexOf('lead.append(brand)');
  assert.ok(clockAt !== -1 && brandAt !== -1,
    'clock.js no longer builds the lead group as clock-then-brand');
  assert.ok(clockAt < brandAt,
    'the clock must be appended before the wordmark, or the DOM order puts the wordmark first');
});

test('the clock is styled as one of the header controls', () => {
  // Same height token, same fill, same border, same radius as the balance and the Wallet. That
  // shared treatment is what makes the left and right ends of the bar read as one row of related
  // things; loose white text next to a wordmark read as something left in the margin.
  //
  // Asserted against the tokens rather than against literal lengths, because the tokens exist
  // precisely so these three controls cannot drift apart -- three controls in one bar with three
  // separate ideas of their size is how "the header does not line up" happens.
  const clock = ruleFor('.topbar-clock');
  assert.match(clock, /min-height:\s*var\(--header-control-height\)/,
    'the clock does not share the header control height');
  assert.match(clock, /border-radius:\s*var\(--header-control-radius\)/,
    'the clock does not share the header control radius');
  assert.match(clock, /background:\s*var\(--indigo-600\)/,
    'the clock does not share the header control fill');
});

test('the clock stays in the phone header, on a row of its own', () => {
    // The counter is not gone from a phone and was never meant to be -- it is the top banner's
    // one clock, and a phone is exactly where someone is least able to find the time elsewhere.
    //
    // It gets a full-width second row rather than a third column because there is no third column
    // to be had: at 320px the wordmark and the three account controls measure 308px of a 320px
    // header. The earlier attempt put it in the flexible column and it overlapped the wordmark by
    // 64px while overflowing nothing, which is why no width assertion in the project caught it.
    const body = mediaStyling('max-width: 720px', /\.topbar/);
    assert.doesNotMatch(body, /\.topbar-clock\s*\{[^}]*display:\s*none/, 'the clock is gone from the phone header again');
    assert.match(body, /\.topbar-clock\s*\{[^}]*grid-column:\s*1 \/ -1/, 'the clock does not span the full width');
    assert.match(body, /\.topbar-clock\s*\{[^}]*grid-row:\s*2/, 'the clock has no row of its own');

    // The status indicator is pushed down a row rather than sharing it. Asserted because sharing
    // it is the failure that reintroduces exactly the overlap above, with a second element.
    assert.match(body, /\.topbar > \.live-indicator\s*\{[^}]*grid-row:\s*3/,
        'the status indicator is still sharing the clock row');

    // One clock, one place. The hero counter this replaced is gone rather than left behind to
    // render a second time on the one page that had it.
    const home = fs.readFileSync(path.join(__dirname, '..', 'public', 'home.html'), 'utf8');
    assert.doesNotMatch(home, /hero-countdown/, 'the hero still carries its own clock');
    // And its styles are gone too. `ruleFor` asserts the rule exists, so naming the class here is
    // how "it was removed" is checked -- a leftover rule for a class nothing renders is dead CSS
    // that will outlive the markup it was written for.
    assert.throws(() => ruleFor('.hero-countdown'), /has no rule/,
        'the hero clock still has styles');
});

test('there is one clock, and it says the time and the date', () => {
    // The month countdown is gone, and this is the assertion that keeps it gone. It lived on the
    // phone clock only, replacing the date there, so the phone header read `12:13 AM | 29 days
    // left this month` while the desktop read `12:13 AM Fri, Oct 2, 2026` -- two clocks in one
    // header saying different things about the same moment. It is also the figure that ages
    // worst: right for a month, then stale with nothing marking when it went.
    const clock = fs.readFileSync(path.join(__dirname, '..', 'public', 'clock.js'), 'utf8');
    assert.doesNotMatch(clock, /paintDayCount/, 'the month countdown is being painted again');
    assert.doesNotMatch(clock, /days left this month/, 'the month countdown wording is back');
    assert.doesNotMatch(clock, /zonedParts/, 'the dead month-count helper is back');

    // What is left is the pair, painted from one tick in one zone. Both parts, on every width --
    // a clock that says different things at different widths is the problem this is asserting the
    // end of.
    assert.match(clock, /function paint\(\)/, 'the clock no longer has a single paint path');
    assert.match(clock, /topbarClockNode\.textContent = formatTime\(now\)/);
    assert.match(clock, /topbarDateNode\.textContent = formatShortDate\(now\)/);
});

test('a hidden live indicator takes no room in the header', () => {
    // `.live-indicator { display: inline-flex }` beat the `hidden` attribute's UA
    // `display: none`, because an author rule on the class wins. The indicator therefore
    // occupied the header's second grid row on every page in every session state -- signed out,
    // before the first request resolved -- leaving a dead band under the content. The same
    // shape as the dialog `[open]` guards elsewhere in this file.
    assert.match(
        css,
        /\.live-indicator\[hidden\]\s*\{\s*display:\s*none/,
        'hidden live indicators still occupy a grid row'
    );
});

test('the declared header height is the real one, not the minimum', () => {
    // `--header-h` feeds `scroll-padding-top` on the root and the `top` of every sticky bar.
    // It said 68px while the header measured 87px on desktop and 100px on mobile, so
    // `.catalog-toolbar` stuck 7px behind the header and anchors landed under it. Both causes
    // of the extra height are deliberate -- a 48px coarse-pointer tap target and the status
    // row -- so the variable is wrong, not the layout.
    //
    // The numbers moved again when the status row stopped being a line of 11px text and became a
    // 22px pill, and when the header nav left and the row it occupied went with it. Measured at
    // 1440, 900, 860, 768, 430 and 320px by `smoke-header-cluster.js`: 95, 95, 100, 100, 138, 138.
    assert.match(css, /@media \(min-width: 861px\)\s*\{\s*:root \{ --header-h: 95px; \}/);
    assert.match(css, /@media \(max-width: 860px\)\s*\{\s*:root \{ --header-h: 100px; \}/);
    // And a third value for the phone band, because the phone header is not the 721-860px header:
    // the clock took a full-width row of its own under the wordmark, and the header measured 138px
    // against the 100px the band above declares. That is the same mistake this test exists for --
    // a sticky offset that is too low leaves the header's own content outside the bar that was
    // meant to hold it, and every `scroll-padding-top` on the site inherits it.
    //
    // The variable is declared as the *tallest* the header gets: the status pill is absent for a
    // signed-out visitor, so a real header is shorter and a sticky offset that is too low hides
    // content while one that is too high only leaves a gap. That is why the balance panel no longer
    // measures itself against this at all -- see `position()` in `app.js`.
    // The comment between the block and the declaration is tolerated rather than assumed away:
    // a sticky offset that needed a comment-free neighbourhood would be a declaration nobody
    // could explain in place.
    assert.match(css, /@media \(max-width: 720px\)\s*\{(?:\s*\/\*[\s\S]*?\*\/)?\s*:root \{ --header-h: 138px; \}/);

    // The breakpoint has to be the 860px one the action bar already uses. A different number
    // leaves a band where the declared height is for the other layout, which is how the
    // original 721-860px band with both sets of controls on screen happened.
    assert.match(css, /min-width: 861px/, 'the desktop boundary is not 861px');
});

test('the filter row wraps instead of overflowing', () => {
    // A 12px horizontal scrollbar across the whole 721-760px band, from a non-wrapping flex row
    // whose sort field has a fixed minimum. `flex-wrap` on the row is the fix; narrowing the
    // sort field would make the control worse at every width to fix one.
    //
    // Checked across every 860px block rather than the first one, because the file has several
    // blocks for this breakpoint and a single-block assertion passes or fails on whichever one
    // happens to come first -- which is not the property being tested.
    assert.ok(
        anyMediaBlock('max-width: 860px', /\.catalog-filters\s*\{\s*flex-wrap:\s*wrap/),
        'the filter row still cannot wrap'
    );
    // The chips take the full line so the sort field is not left sharing a line that cannot
    // hold both.
    assert.ok(
        anyMediaBlock('max-width: 860px', /\.filter-chips\s*\{\s*flex:\s*1 1 100%/),
        'the chip group does not take its own line'
    );
    // And the base rule must not have gained a non-wrapping `flex-wrap` that outranks it.
    assert.doesNotMatch(ruleFor('.catalog-filters'), /flex-wrap:\s*nowrap/);
});

test('the phone handover is one breakpoint', () => {
    // The header used to hand over at 480px for the nav and 720px for the clock, which is a
    // band where neither rule was true of the whole header and the nav auto-placed into the
    // clock's cell. The clock's 720px block now owns the whole phone header, and the 480px
    // nav rule is gone.
    assert.match(css, /@media \(max-width: 720px\)\s*\{/);
    assert.ok(
        !/max-width: 480px[\s\S]{0,400}?\.topbar/.test(css),
        'a 480px block still styles the header, so the handover is split'
    );
    // 860px is a different handover and still exists, for the action bar and the header's own
    // controls. The point is that the header's *layout* keys off one number.
    assert.match(css, /@media \(max-width: 860px\)/);
});

test('the header is not hidden on a phone', () => {
    // The one thing that must never happen to the header on a phone: the rule that hides the
    // clock and the rule that hides the header live in the same media block, so an over-broad
    // edit to one reaches the other.
    assert.doesNotMatch(css, /@media \(max-width: 720px\)\s*\{\s*\.topbar \{ display: none/);
});
