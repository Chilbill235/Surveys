/* Home page: a short catalog preview plus the summary figures in the stat strip. */

/**
 * Minimal toast implementation for the home page, which does not load app.js.
 * Reuses the same `.toast-region` element so the styling is identical. */
function showHomeToast(title, message, tone = 'info') {
    const region = document.getElementById('toast-region');
    if (!region) return;
    const toast = document.createElement('div');
    toast.className = `toast is-${tone}`;
    toast.setAttribute('role', 'status');
    toast.setAttribute('aria-live', 'polite');
    toast.innerHTML = `
        <div class="toast-body">
            <div class="toast-title">${title}</div>
            <div class="toast-message">${message}</div>
        </div>
        <button class="toast-close" type="button" aria-label="Dismiss notification">&times;</button>
    `;
    toast.querySelector('.toast-close').addEventListener('click', () => toast.remove());
    region.appendChild(toast);
    setTimeout(() => toast.remove(), 4500);
}

/**
 * How many offers the preview shows. The full catalog is one click away, and a
 * preview that shows everything is just a slower-loading version of that page.
 */
const PREVIEW_LIMIT = 3;

/**
 * Give up on the offer fetch after this long. Without a timeout, a request that
 * hangs -- a cold serverless function, a stalled connection -- leaves the
 * skeleton on screen forever, and the user has no way to tell whether the page
 * is still working or broken.
 */
const FETCH_TIMEOUT_MS = 10_000;

/**
 * The message shown when the catalog cannot be loaded.
 *
 * A fixed string, not `error.message`. The fetch error for a network failure is
 * `TypeError: Failed to fetch`, and for a 5xx it is whatever the server wrote in
 * the body. Both are debug text, and neither belongs on a page a user is reading.
 * The detail goes to the console, where it is useful.
 */
const LOAD_ERROR_MESSAGE = 'Offers could not be loaded right now.';

document.addEventListener('DOMContentLoaded', () => {
    initRevealOnScroll();
    initFragmentTargets();
    loadHomeOffers();

    const retry = document.getElementById('home-offers-retry');
    if (retry) {
        retry.addEventListener('click', () => {
            // The error banner is hidden on the new attempt so a slow retry does
            // not sit behind a stale failure message.
            hideError();
            loadHomeOffers();
        });
    }
});

/**
 * Fades each section in as it comes into view.
 *
 * The point is not decoration. This page is a scroll -- hero, figures, steps, offers, questions --
 * and a static page of five stacked blocks reads as a long list whatever it contains. Revealing
 * them one at a time gives the scroll a rhythm and, more usefully, tells a reader scrolling fast
 * that there is another section arriving rather than that the page has ended.
 *
 * Built on `IntersectionObserver` rather than a scroll listener, because the listener version
 * fires on every frame of a scroll and recomputes every element's position to answer a question
 * the browser will answer on its own.
 *
 * Skipped entirely under `prefers-reduced-motion`. This is not a nicety: the animation is
 * `opacity` and `translateY`, and a reduced-motion setting means exactly that the reader has asked
 * for nothing on screen to move. Applying it anyway would be the one part of this feature a reader
 * cannot opt out of, which makes it the one part that must be opt-in for everyone else too.
 *
 * `unobserve` after the first reveal. A section that animated once and then kept its observer
 * would re-run the entrance every time it scrolled back into view, which turns a page you can
 * re-read into a page that keeps restarting at you.
 */
function initRevealOnScroll() {
    const sections = document.querySelectorAll('.home-shell > section');
    if (!sections.length) return;

    // Asked once, up front, and the whole feature is skipped on a yes. This is the same question
    // the CSS could answer, but it is asked here because `prefers-reduced-motion` can change
    // while the page is open and the classes are already on the elements by then.
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;

    // No `IntersectionObserver` means a browser old enough that neither the animation nor the
    // check above is worth having. The sections are visible by default -- the class that hides
    // them is added below, and only when the observer exists -- so this branch is a no-op and
    // the page reads as static, which is correct.
    if (typeof IntersectionObserver !== 'function') return;

    for (const section of sections) {
        // The hero is above the fold on every width, so revealing it is a flash of nothing and
        // then the page -- the reader arrives after it has already animated, or catches it
        // half-done. Everything below it is genuinely arrived at.
        if (section.classList.contains('home-hero')) continue;
        section.classList.add('will-reveal');
    }

    const observer = new IntersectionObserver((entries) => {
        for (const entry of entries) {
            if (!entry.isIntersecting) continue;
            entry.target.classList.add('is-revealed');
            observer.unobserve(entry.target);
        }
    }, {
        // A section is most of a viewport tall, so the only moment it is genuinely "entering" is
        // before its top edge crosses the bottom of the screen. `rootMargin` shifts the boundary
        // up by 8% of the viewport so the animation starts just before it is visible, rather than
        // after -- a card that fades in once it is already on screen reads as a glitch.
        rootMargin: '0px 0px -8% 0px',
        threshold: 0.05,
    });

    for (const section of sections) {
        if (section.classList.contains('will-reveal')) observer.observe(section);
    }
}

/**
 * Makes a `#` link land on something the reader can actually see or act on.
 *
 * Both cases come from real links on real pages -- the footer here, and the footers of every other
 * page, which all point at `/#home-faq`:
 *
 *   1. A `<details>` that is closed. The donation form is behind one. A fragment target on a
 *      closed `<details>` scrolls to it with the panel shut, so the link appears to do nothing.
 *      Opening it is what makes the link mean anything.
 *
 *   2. A section that has not been revealed yet. `initRevealOnScroll` hides sections until the
 *      observer fires, and a native jump can land before that callback runs, leaving the reader at
 *      a blank block and a fair conclusion that the page is broken.
 *
 * The reveal case is fixed here rather than by disabling the animation, because the animation is
 * worth keeping for the rest of the page. Both classes are applied in the same task as the paint,
 * so the one section that was jumped to simply never animates and the rest of the page does.
 *
 * `hashchange` is handled as well as the initial load, since "see how it works" and "frequently
 * asked" are same-page links once the reader is already on this page. Native fragment navigation
 * scrolls on its own, but it does not open a `<details>`, which is the case that actually needs
 * JavaScript here.
 */
function initFragmentTargets() {
    const openFragmentTarget = () => {
        const target = document.getElementById(window.location.hash.slice(1));
        if (!target) return;

        // `<details>` exposes `open` as a boolean; a `<section>` does not have the property at all,
        // so this tests for the element being a disclosure rather than for a truthy value.
        if (typeof target.open === 'boolean') target.open = true;

        const section = target.closest('section');
        if (section) section.classList.add('is-revealed');

        // Left at the default `auto` behaviour on purpose, so this respects `prefers-reduced-motion`
        // exactly as the browser handles a fragment the reader clicked themselves.
        target.scrollIntoView();
    };

    openFragmentTarget();
    window.addEventListener('hashchange', openFragmentTarget);
}

function formatMoney(value) {
    const amount = Number(value);
    return Number.isFinite(amount)
        ? new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(amount)
        : '--';
}

function setStat(id, value) {
    const element = document.getElementById(id);
    if (element) element.textContent = value;
}

function showError(message) {
    const banner = document.getElementById('home-offers-error');
    const text = document.getElementById('home-offers-error-text');
    if (text) text.textContent = message;
    if (banner) banner.hidden = false;
}

function hideError() {
    const banner = document.getElementById('home-offers-error');
    if (banner) banner.hidden = true;
}

/** Marks the grid as busy and returns it, or null if the page is missing it. */
function beginLoading() {
    const grid = document.getElementById('home-offers');
    if (!grid) return null;

    // The skeletons are `aria-hidden`, so a screen reader sees an empty grid
    // while the fetch is running. `aria-busy` is what tells it to wait rather
    // than announce the emptiness.
    grid.setAttribute('aria-busy', 'true');
    return grid;
}

/** Clears the loading skeletons. Called once the real cards, or an error, are ready. */
function clearSkeletons(grid) {
    if (!grid) return;
    grid.removeAttribute('aria-busy');
    grid.replaceChildren();
}

async function loadHomeOffers() {
    const count = document.getElementById('home-offer-count');
    const grid = beginLoading();
    if (!grid) return;

    if (count) count.textContent = 'Loading offers...';

    // A per-attempt controller. If the user clicks retry while the first request
    // is still in flight, the first request is aborted and its `catch` sees an
    // AbortError it can ignore, rather than racing the retry and rendering the
    // older result over the newer one.
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

    try {
        const response = await fetch('/api/offers', {
            signal: controller.signal,
            headers: { Accept: 'application/json' },
        });
        if (!response.ok) {
            throw new Error(`Offers endpoint returned ${response.status}.`);
        }

        const offers = await response.json();
        if (!Array.isArray(offers)) {
            throw new Error('The offers response was not an array.');
        }

        clearSkeletons(grid);
        hideError();
        renderStats(offers);
        renderOfferPreview(grid, offers, count);
    } catch (error) {
        // An abort is not a failure to report. It happens when the timeout fires
        // or when a retry cancels the first attempt, and in both cases the code
        // that initiated the abort has already decided what to do next.
        if (error.name === 'AbortError') {
            clearSkeletons(grid);
            if (count) count.textContent = 'Loading timed out';
            showError('The offer list took too long to load.');
            showHomeToast('Catalog unavailable', 'The offer list took too long to load.', 'warning');
            setStat('stat-offers', '--');
            setStat('stat-best', '--');
            setStat('stat-surveys', '--');
            return;
        }

        // The real message is for the console, not for the page. A user reading
        // `Failed to fetch` learns nothing; an operator reading it in the console
        // learns everything.
        console.error('Home page could not load offers:', error);
        clearSkeletons(grid);
        if (count) count.textContent = 'Offer catalog unavailable';
        showError(LOAD_ERROR_MESSAGE);
        showHomeToast('Catalog unavailable', LOAD_ERROR_MESSAGE, 'error');
        setStat('stat-offers', '--');
        setStat('stat-best', '--');
        setStat('stat-surveys', '--');
    } finally {
        clearTimeout(timeoutId);
    }
}

/**
 * Renders up to `PREVIEW_LIMIT` cards. The grid is already cleared by the caller,
 * so this only appends.
 */
function renderOfferPreview(grid, offers, count) {
    if (count) {
        count.textContent = offers.length === 0
            ? 'No offers are available right now'
            : `${offers.length} ${offers.length === 1 ? 'offer' : 'offers'} available`;
    }

    if (offers.length === 0) {
        // A user with no offers and a user whose fetch failed need different
        // messages, and the empty state is rendered as its own element rather
        // than as the grid's textContent so the two do not look the same.
        const empty = document.createElement('p');
        empty.className = 'empty-state';
        empty.textContent = 'New offers will appear here when partners confirm them.';
        grid.append(empty);
        return;
    }

    const fragment = document.createDocumentFragment();
    offers.slice(0, PREVIEW_LIMIT).forEach((offer, index) => {
        const isSurvey = offer.offer_type === 'survey';

        const item = document.createElement('article');
        item.className = 'home-offer';
        // Custom property through CSSOM; a style attribute is blocked by the CSP.
        item.style.setProperty('--card-delay', `${index * 60}ms`);

        const network = document.createElement('span');
        network.className = 'home-offer-network';
        network.textContent = `${isSurvey ? 'Survey' : 'Offer'} | ${String(offer.network_name || 'Partner')}`;

        const title = document.createElement('h3');
        title.textContent = String(offer.title || 'Untitled offer');

        const reward = document.createElement('span');
        reward.className = offer.is_demo ? 'home-offer-reward is-demo' : 'home-offer-reward';
        reward.textContent = offer.is_demo
            ? `Test-only credit: ${formatMoney(offer.payout)}`
            : formatMoney(offer.payout);

        item.append(network, title, reward);
        fragment.append(item);
    });

    // The whole preview is one append, which is one layout pass, rather than
    // three appends each triggering its own.
    grid.append(fragment);
}

/**
 * Fills in the three figures in the summary strip.
 *
 * `Math.max(...rewards)` spreads the array into an argument list, which throws
 * `RangeError: Maximum call stack size exceeded` somewhere around 100,000
 * elements. That is not a real catalogue size today, but the fix is one line and
 * the failure mode is a blank page.
 */
function renderStats(offers) {
    let best = null;
    let surveyCount = 0;

    for (const offer of offers) {
        if (offer.offer_type === 'survey') surveyCount += 1;

        const reward = Number(offer.payout);
        if (!Number.isFinite(reward)) continue;
        if (best === null || reward > best) best = reward;
    }

    setStat('stat-offers', String(offers.length));
    setStat('stat-best', best === null ? '--' : formatMoney(best));
    setStat('stat-surveys', String(surveyCount));
}