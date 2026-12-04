/**
 * History page.
 *
 * Renders the combined transaction list from `GET /api/user/history`, filtered by two tabs and
 * an "Others" menu. Reuses the auth and notification machinery from app.js (loaded before this
 * script) so the header, balance, and bell stay in sync with the rest of the site.
 *
 * Pagination is server-side. The alternative -- fetching everything and slicing it here -- was
 * what this used to do, and it cannot be made correct: the total that decides how many pages
 * exist lives in `X-Total-Count`, and a filter applied after a page has been cut can only count
 * the rows that survived it. The Deposits list would show a page of three under a header
 * claiming twenty, and "page 2" would skip or repeat rows depending on where the deposits
 * happened to fall. So the filter and the window are the same request.
 *
 * The page size is the reader's choice, from fifteen to a hundred rows, and it is remembered.
 * It used to be a constant of five, on the reasoning that twenty rows of transaction history is
 * a scroll rather than a list. That described a reader checking yesterday; it did not describe
 * one reconciling a year of activity, and it gave them no way to ask for more than five rows
 * without pressing Next eleven times.
 */

/** The sizes offered, and the only ones accepted. */
const PAGE_SIZES = [15, 30, 45, 60, 75, 90, 100];

/** What a reader gets before they have chosen, and after a stored value turns out to be nonsense. */
const DEFAULT_PAGE_SIZE = 15;

const PAGE_SIZE_KEY = 'offerNetworkHistoryPageSize';

/** Live for this page view. `initHistoryFilters` restores it from storage before the first fetch. */
let historyPageSize = DEFAULT_PAGE_SIZE;

/**
 * One of the offered sizes, or the default.
 *
 * A stored value is not trusted because storage is editable by hand and survives across releases
 * that change the list. Validating against the same array the `<select>` was built from means a
 * value this build does not offer falls back rather than reaching the endpoint, which is what
 * keeps the offset arithmetic and the server's own limit cap in agreement.
 */
function readPageSize(value) {
    const asked = Number.parseInt(String(value), 10);
    return PAGE_SIZES.includes(asked) ? asked : DEFAULT_PAGE_SIZE;
}

function readStoredPageSize() {
    try {
        return readPageSize(sessionStorage.getItem(PAGE_SIZE_KEY));
    } catch {
        // Storage disabled is not an error worth reporting; the default is the right answer.
        return DEFAULT_PAGE_SIZE;
    }
}

function storePageSize(size) {
    try {
        sessionStorage.setItem(PAGE_SIZE_KEY, String(size));
    } catch {
        // Same: the choice still applies to this page view.
    }
}


document.addEventListener('DOMContentLoaded', () => {
    // Before anything else, because the account page's tab strip is what decides which panel is
    // on screen, and `app.js` runs first because it is loaded first. The list has to be visible
    // before anything measures it or scrolls to it.
    window.addEventListener('offerNetwork:accountTab', onAccountTabShown);
    initHistoryFilters();
    initHistorySignIn();
    initHistoryPagination();
    initHistoryLiveRefresh();
    initHistoryFocus();
    loadHistory();
    scrollToHistoryOnDeepLink();
    // Sync the balance to the account page's larger display if present.
    const token = getSessionToken();
    if (token) {
        refreshBalance && refreshBalance();
    }

    // Refresh on tab focus -- the user may have completed an offer and come
    // back to see the reward land without a manual reload. Page one is reloaded rather
    // than the page they were on, because a newly arrived transaction belongs at the top and
    // silently moving someone off the page they were reading is worse than the delay it avoids.
    document.addEventListener('visibilitychange', () => {
        // Skipped while a walk is in progress, for the same reason the live refresh skips it:
        // resetting to page 1 mid-walk sends the search back to the start, and a tab that is
        // hidden and restored repeatedly would never reach its row.
        if (!document.hidden && !focusSearchActive) {
            historyPage = 1;
            loadHistory();
            if (getSessionToken()) {
                refreshBalance && refreshBalance();
            }
        }
    });
});

/**
 * Reloads when the live-sync poll reports that the ledger moved.
 *
 * This is what makes the list update in real time. The alternative -- a timer of this page's
 * own -- would poll the same server on a second, independent schedule, and would refetch the
 * whole list every few seconds even when nothing had changed. `/api/user/updates` already runs
 * on a timer, already answers `304` when the ledger is still, and already carries the rows
 * that moved, so listening to it costs one listener and no extra traffic.
 *
 * Page one is reloaded rather than the current page. A row that just arrived belongs at the
 * top, so a user on page 3 has not missed anything by being moved to page 1 -- and staying put
 * would leave them looking at a page whose contents have shifted underneath them.
 */
function initHistoryLiveRefresh() {
    window.addEventListener('offerNetwork:historyChanged', () => {
        if (document.hidden) return;
        // Not while a link is still being followed to its row. The search advances the page
        // itself, and a refresh that reset `historyPage` to 1 in the middle of it would send the
        // walk back to where it started on every tick -- a livelock that burns a request per
        // poll and never arrives. The row being looked for is, by construction, one that just
        // changed, so skipping the refresh costs nothing: the search's own request has it.
        if (focusSearchActive) return;
        historyPage = 1;
        loadHistory();
    });
}

function initHistoryFilters() {
    // The path decides which list opens, before anything is painted or fetched. It is read here
    // rather than at the point of use because every later step assumes it is already right: the
    // first request, the tab row, and the heading all read `historyFilter`.
    historyFilter = filterFromPath();
    paintHistoryFilterButtons();

    // Every control that names a filter, in both the tab row and the Others menu. Delegated from
    // one container because the two now carry the same `data-filter` and the same consequences;
    // binding each of the six by hand is where a filter that repaints but does not reload, or
    // reloads but does not become the address, comes from.
    const filters = document.querySelector('.history-filters');
    filters?.addEventListener('click', (event) => {
        const button = event.target.closest('[data-filter]');
        if (!button || !filters.contains(button)) return;
        // The filter becomes part of the request rather than a filter applied to the page that
        // came back, so the rows and the total describe the same set.
        historyFilter = button.dataset.filter || 'all';
        // Painted after the filter changes, not before, because the painter reads
        // `historyFilter` to decide which control is active. Painting first would repaint the
        // row the reader was already on, which would then be marked as a filter it is not showing.
        paintHistoryFilterButtons();
        // Each list is its own, so each starts at its own first page. Carrying page 3 of All over
        // to a filter with two pages would land the reader on an empty screen and read as "your
        // deposits are gone".
        historyPage = 1;
        // A deliberate change of filter ends the search: the reader has said which list they
        // want, and continuing to page through All in the background would move them off it.
        focusAttempts = FOCUS_SEARCH_PAGES;
        // Choosing something from the menu closes it. It is a destination, not a settings panel,
        // and leaving it hanging open over the rows it just filtered would cover the list.
        closeOthersMenu();
        // And it becomes the address, so the list is linkable and the Back button undoes it.
        // A history entry rather than a real navigation: the rows for this filter are already on
        // their way, and reloading the document to change a word in the path would throw away
        // the page, reset the balance panel's open state, and re-run every script on it.
        // Pushing rather than replacing, because the reader has genuinely gone somewhere:
        // Back from Deposits should be the list they were on, not a no-op.
        writeFilterToPath();
        loadHistory();
    });

    // The Others menu. A native `<details>`, so opening and closing are the element's own
    // behaviour, and this only has to add the two things it cannot: that choosing an item closes
    // it, and that a click elsewhere closes it too. Without the latter the menu stays open over
    // the page, which on a phone is most of the screen.
    const othersMenu = document.getElementById('history-others-menu');
    if (othersMenu) {
        othersMenu.addEventListener('toggle', () => {
            if (!othersMenu.open) return;
            // Opening it from the keyboard or a click puts focus on the first item, so the menu is
            // reachable without a pointer. `preventScroll` because the panel is positioned over
            // the list and scrolling to it would move the thing the reader is looking at.
            othersMenu.querySelector('.history-menu-item')?.focus({ preventScroll: true });
        });
        document.addEventListener('click', (event) => {
            if (!othersMenu.open) return;
            if (othersMenu.contains(event.target)) return;
            othersMenu.open = false;
        });
    }

    // The page size, read back before the first request so the list is not fetched at five rows
    // and then immediately refetched at the reader's size.
    const pageSize = document.getElementById('history-page-size');
    if (pageSize) {
        historyPageSize = readStoredPageSize();
        pageSize.value = String(historyPageSize);
        pageSize.addEventListener('change', () => {
            historyPageSize = readPageSize(pageSize.value);
            pageSize.value = String(historyPageSize);
            storePageSize(historyPageSize);
            // Page 3 of fifteen rows is page 1 of sixty. Carrying the page number over would land
            // the reader somewhere they did not ask to be, or past the end of a shorter list.
            historyPage = 1;
            focusAttempts = FOCUS_SEARCH_PAGES;
            loadHistory();
        });
    }

    // The Back button, and any other in-page link to a transaction path, arriving without a
    // document load. Without this the address and the list could disagree: the reader presses Back
    // to `/transactions` and is left looking at Deposits under a URL that says All.
    window.addEventListener('popstate', () => {
        const next = filterFromPath();
        if (next === historyFilter) return;
        historyFilter = next;
        historyPage = 1;
        focusAttempts = FOCUS_SEARCH_PAGES;
        paintHistoryFilterButtons();
        loadHistory();
    });
}

/**
 * The list the current path is asking for, and `all` for anything that is not asking.
 *
 * Read from `pathname` and matched against a fixed table rather than used as a query parameter.
 * A path segment is something a reader can see and repeat, and this one is a fixed set of five --
 * `all` apart, every one of them a word the filter row already shows in English, so
 * `/account/transactions` and "All" say the same thing. Anything unrecognised, including
 * `/account` itself, is `all`: the account page has to keep working at its own address, and a
 * path that is not a transaction path is not a claim about a list.
 *
 * Both families of path are matched, `/account/transactions` and `/transactions`. The first is
 * what this page writes; the second is what every notification and receipt from before the rename
 * points at. See `accountTabFromPath` in `app.js` for why there are two.
 */
function filterFromPath() {
    // `[a-z-]+` rather than `[a-z]+`. The slug table has a hyphen in it -- `credit-grants` --
    // and a pattern that stops at the hyphen reads that address as no address at all: the
    // segment fails to match, the whole regex falls through, and the reader lands on All under a
    // URL that says they asked for credit grants. There was nothing to catch it, because the
    // page 404s on an unknown segment and a pattern that silently declines to match produces the
    // same "open everything" answer as a genuinely unrecognised path.
    const match = /^\/(?:account\/)?transactions(?:\/([a-z-]+))?\/?$/.exec(window.location.pathname);
    if (!match) return 'all';
    const slug = match[1];
    if (!slug) return 'all';
    return SLUG_TO_FILTER[slug] || 'all';
}

/**
 * The slug for each filter, and the path that asks for it.
 *
 * One table, read in both directions, so the controls and the set of URLs cannot drift apart: an
 * item added to the markup and not to this table would be reachable by clicking and not by link,
 * which is the kind of half-feature that gets reported as a broken link.
 *
 * The keys are the same slugs `HISTORY_FILTERS` on the server uses, so the two vocabularies are
 * the same vocabulary. `all` has no path of its own. `/transactions` is the whole list, and a
 * second URL for it would mean two addresses for one screen and a canonical question with no
 * answer.
 */
const TRANSACTION_PATHS = {
    credit_grants: 'credit-grants',
    deposits: 'deposits',
    withdrawals: 'withdrawals',
    rewards: 'rewards',
    offers: 'offers',
    refunds: 'refunds'
};

/**
 * What each slug is called in the UI.
 *
 * Separate from the path table because they are allowed to differ, and two of them now do: the
 * path for a credit grant is `credit-grants` while the button says "Credit Grants", and the menu
 * shows the same word the path does for everything else. Keeping the words in one table is what
 * stops the trigger reading "Others" while the open filter is Deposits, which is the one piece of
 * this UI that can be wrong at a glance.
 */
const FILTER_LABELS = {
    all: 'All',
    credit_grants: 'Credit Grants',
    deposits: 'Deposits',
    withdrawals: 'Withdrawals',
    rewards: 'Rewards',
    offers: 'Offers',
    refunds: 'Refunds'
};

/** The filters that live inside the Others menu rather than on the tab row. */
const MENU_FILTERS = ['deposits', 'withdrawals', 'rewards', 'offers', 'refunds'];

/**
 * The same table the other way round, and it is derived rather than written twice.
 *
 * Written twice it would be the one place a typo turns `/transactions/deposits` into the whole
 * list with nothing broken anywhere else: the server serves the page, the page renders, and the
 * tab row highlights "All" under a URL that says Deposits. Deriving it means the two directions
 * cannot disagree, because there is only one of them.
 */
const SLUG_TO_FILTER = Object.fromEntries(
    Object.entries(TRANSACTION_PATHS).map(([filter, slug]) => [slug, filter])
);

/**
 * Replaces the address with the one that describes the list on screen.
 *
 * The hash is carried across rather than dropped. `#history` is what the activity panel links to,
 * and a reader who opened the list that way and then switched tabs should still have it once they
 * press Back, or the fragment tracking above will have nothing to clear.
 *
 * A no-op when the path is not a transaction path at all. `/account#history` is a real address the
 * account page links to, and rewriting it into a list address on a filter click would replace a
 * working link with a different one the reader did not ask for.
 *
 * Which family of path is written is the one the reader is already in, not always the new one.
 * A reader who arrived at `/transactions/deposits` from a receipt email should not have the
 * address under them change shape because they pressed a filter button -- the path changing
 * *family* is a different event from the path changing, and on a page with a history entry
 * behind it it is the kind of change Back then walks through.
 *
 * The test is a prefix rather than an anchored pattern for the bare path, because the bare path is
 * where this function lands *second*: the first tab click from the list leaves the reader on
 * `.../withdrawals`, and a guard that only recognised the address they started at meant the
 * second click changed the list and not the URL. A browser check found it; a test on the click
 * handler would not have, because the handler does call this.
 */
function writeFilterToPath() {
    const path = window.location.pathname;
    if (!/^\/(?:account\/)?transactions(\/|$)/.test(path)) return;
    const base = path.startsWith('/account/') ? '/account/transactions' : '/transactions';
    const slug = TRANSACTION_PATHS[historyFilter];
    const next = slug ? `${base}/${slug}` : base;
    if (next === path) return;
    window.history.pushState({ historyFilter }, '', next + window.location.hash);
}

/**
 * The account tab strip opened or closed this list, so the list goes back to what the path says.
 *
 * The path is the answer to "which list is this" everywhere else -- on arrival, on Back, and
 * after a filter click -- so it has to be the answer here too. Otherwise a reader who is on
 * Withdrawals, goes to Profile, and comes back finds the filter they chose still applied under
 * an address that says All. The panel and the address disagreeing is the failure this exists to
 * prevent, and the cost of avoiding it is that a filter does not survive a trip to another tab,
 * which is the same as what a fresh visit to `/transactions` does.
 *
 * A CustomEvent from `app.js` rather than a call into it: this file is about the list and that
 * file is about the page, and the page does not exist on the pages this file is not loaded on.
 */
function onAccountTabShown(event) {
    if (event.detail !== 'transactions') return;
    const next = filterFromPath();
    if (next === historyFilter) return;
    historyFilter = next;
    historyPage = 1;
    paintHistoryFilterButtons();
    loadHistory();
}

/**
 * Puts the reader at the list, on a cold load of a transaction URL.
 *
 * A deep link is a request for a list, and the list is below the balance, the profile card and
 * the activity panel. Loading `/transactions/deposits` and leaving the reader at the top of a
 * dashboard is the same as a link that did nothing: the page is right and the thing they asked
 * for is off the screen. The account page's own address is untouched, so a visit to `/account`
 * still starts at the top.
 *
 * `requestAnimationFrame` rather than doing it here, because the section's height is not final
 * until the profile card above it has rendered, and a scroll measured against a moving document
 * lands in the wrong place.
 */
function scrollToHistoryOnDeepLink() {
    if (window.location.pathname === '/account' || window.location.pathname === '/account/') return;
    if (!/^\/(?:account\/)?transactions(\/|$)/.test(window.location.pathname)) return;
    const section = document.getElementById('history');
    if (!section) return;
    requestAnimationFrame(() => {
        section.scrollIntoView({ block: 'start', behavior: 'auto' });
    });
}

/**
 * Wires the previous/next controls.
 *
 * `historyPage` is the single piece of state both controls and the loader agree on. It is
 * clamped rather than trusted on the way out, because the page count is derived from a total
 * that can change under the user -- a new transaction arriving between two clicks can make the
 * page they were on no longer exist.
 */
function initHistoryPagination() {
    const previous = document.getElementById('history-page-prev');
    const next = document.getElementById('history-page-next');
    if (previous) {
        previous.addEventListener('click', () => {
            if (historyPage <= 1) return;
            historyPage -= 1;
            loadHistory();
        });
    }
    if (next) {
        next.addEventListener('click', () => {
            if (historyPage >= historyPageCount()) return;
            historyPage += 1;
            loadHistory();
        });
    }
}

function initHistorySignIn() {
    // On the history/account page there is no standalone sign-in button to open the
    // offers page; instead the existing account-dialog (wired by app.js) handles it.
    // But if the page was loaded signed-out, a helper button may exist to bounce
    // the user to the offers page where they can sign in.
    const openOffers = document.getElementById('open-offers-signin');
    if (openOffers) {
        openOffers.addEventListener('click', () => {
            window.location.href = '/offers';
        });
    }
}

let historyCache = [];
let historyFilter = 'all';
let historyPage = 1;
// The tab's own total, as the server counted it for that tab. Kept separately from the rows on
// screen because the two answer different questions: the rows are this page, the total is every
// page of this tab.
let historyTotal = 0;

/** How many pages the current tab has, never less than one. */
function historyPageCount() {
    return Math.max(1, Math.ceil(historyTotal / historyPageSize));
}

/**
 * Loads one page of the current tab.
 *
 * A request carries a monotonically increasing id and a response that is not the newest is
 * dropped. Without it, the real-time refresh and a filter click race: the user switches to
 * Deposits, the in-flight All request lands afterwards, and the tab they just chose is
 * repainted with everyone's transactions. That is the failure a single in-flight guard is
 * there to prevent, and it is a visible one rather than a subtle data error.
 */
/**
 * Replaces the loading placeholder with a sentence.
 *
 * The placeholder holds skeleton rows, so setting `textContent` on it would leave it a bare
 * paragraph in a container sized and styled for a grid of bars -- and would do so permanently,
 * because neither caller here is followed by a successful load. Replacing the children outright
 * means the two states are genuinely exclusive rather than one being a mangled version of the
 * other.
 *
 * `aria-busy` comes off with them. A live region left marked busy after it has stopped being busy
 * is a region a screen reader is still waiting on.
 */
function showHistoryNotice(message) {
    const loading = document.getElementById('history-loading');
    if (!loading) return;
    const note = document.createElement('p');
    note.className = 'body-text';
    note.textContent = message;
    loading.setAttribute('aria-busy', 'false');
    loading.replaceChildren(note);
    loading.hidden = false;
}

let historyRequestId = 0;

async function loadHistory() {
    const loading = document.getElementById('history-loading');
    const errorBox = document.getElementById('history-error');
    const list = document.getElementById('history-list');
    const empty = document.getElementById('history-list-empty');

    const token = getSessionToken();
    if (!token) {
        showHistoryNotice('Sign in to see your transaction history.');
        return;
    }

    const requestId = ++historyRequestId;

    // The loading state is only shown for a first load. Re-showing it on every refresh or page
    // change blanks the list the user is reading, which is a worse answer to "show me the next
    // page" than a brief absence of the controls.
    const isFirstLoad = historyTotal === 0 && historyPage === 1 && historyCache.length === 0;
    if (isFirstLoad) {
        loading.setAttribute('aria-busy', 'true');
        loading.hidden = false;
        errorBox.hidden = true;
        list.hidden = true;
        empty.hidden = true;
    }

    try {
        // `type` is omitted for the All tab rather than sent as `all`, so the endpoint's own
        // unfiltered path is the one being exercised. The offset is derived from the page
        // number so the two cannot disagree.
        const params = new URLSearchParams({
            limit: String(historyPageSize),
            offset: String((historyPage - 1) * historyPageSize)
        });
        if (historyFilter !== 'all') params.set('type', historyFilter);

        const response = await fetch(`/api/user/history?${params.toString()}`, {
            headers: { Authorization: `Bearer ${token}` }
        });
        if (handleUnauthorizedResponse(response)) return;
        if (!response.ok) throw new Error('Could not load history.');

        const data = await response.json();
        // A newer request has already been issued, so this answer is stale.
        if (requestId !== historyRequestId) return;

        historyCache = Array.isArray(data) ? data : [];
        // The header is the only source of the true total. A missing or unparseable one falls
        // back to the rows received, which is right for a single-page list and degrades to
        // "no next page" rather than to an invented one.
        const reported = Number(response.headers.get('X-Total-Count'));
        historyTotal = Number.isFinite(reported) && reported >= 0 ? reported : historyCache.length;

        // The total can shrink under the user -- a refund can remove the only row on the last
        // page -- so a page beyond the end steps back rather than rendering an empty list.
        if (historyPage > historyPageCount()) {
            historyPage = historyPageCount();
            return loadHistory();
        }

        renderHistoryList(historyFilter);
        // After the rows exist, because the fragment in the url has to have something to match.
        // A link that names a specific row and lands on a page that has not found it yet is the
        // failure this exists to prevent, and the search has to run on every load because a
        // filter change or a page turn can put the target on screen later than the click.
        if (pendingFocusHash() && !focusHistoryTarget()) searchForHistoryTarget();
        // The busy flag comes off before the region is hidden, not with it. A live region that is
        // hidden while still marked busy is a region assistive tech is waiting to finish
        // announcing, and the thing it would announce is the placeholder the rows just replaced.
        loading.setAttribute('aria-busy', 'false');
        loading.hidden = true;
        errorBox.hidden = true;
    } catch (error) {
        if (requestId !== historyRequestId) return;
        loading.setAttribute('aria-busy', 'false');
        loading.hidden = true;
        errorBox.hidden = false;
    }
}

/**
 * The copy and the call to action for an empty history.
 *
 * Keyed by filter, because "you have no transactions" and "your deposits tab is empty" are
 * different situations with different sentences. What they are *not* is different enough to
 * warrant a different action: every one of them now offers "Browse offers" and nothing else.
 *
 * The `all` and `deposit` states used to carry a second button, "Add funds", pointing at
 * `/account`. That was a money control in a list of transactions, so on the account page -- the
 * page these states render on, below a balance card that already has Deposit and Withdraw, and
 * with the account menu carrying both in the header -- it was a fourth copy of the same two
 * controls. It also read as a *tab*, sitting in a row beside "Browse offers" with the same
 * button treatment, which is not what it was. One action per empty state, and it is the one
 * that actually adds something to the account.
 */
const EMPTY_HISTORY_COPY = {
    all: {
        title: 'No transactions yet',
        copy: 'Deposits, withdrawals, and rewards all land here. Complete an offer to start earning, or add funds to see a deposit receipt.',
        primary: { label: 'Browse offers', href: '/offers' },
        secondary: null
    },
    credit_grants: {
        title: 'No credit grants',
        copy: 'If we credit your account by hand -- a late partner payment, or a correction to a balance -- it is recorded here with what it was for.',
        // Nothing to offer. This state means an operator did something, not that the reader
        // forgot to do something, so a button pointing at the offer catalog would be answering a
        // question they did not ask.
        primary: null,
        secondary: null
    },
    deposits: {
        title: 'No deposits yet',
        copy: 'Anything you add to your balance shows up here with a receipt. Your balance is currently whatever you have earned from offers.',
        primary: { label: 'Browse offers', href: '/offers' },
        secondary: null
    },
    withdrawals: {
        title: 'No withdrawals yet',
        copy: 'When you request a payout it appears here with its status, and again if the money is returned to your balance.',
        primary: { label: 'Browse offers', href: '/offers' },
        secondary: null
    },
    rewards: {
        title: 'No rewards yet',
        copy: 'Complete an offer and the reward posts straight to your balance, with a line here showing what it was for and when it landed.',
        primary: { label: 'Browse offers', href: '/offers' },
        secondary: null
    },
    // Earned and reversed together, because that is what this list is: what completing offers
    // did to the balance, in both directions. Saying "no rewards" on a list that also holds
    // reversals would be wrong whenever somebody had one taken back.
    offers: {
        title: 'Nothing from offers yet',
        copy: 'Every reward you earn from an offer is recorded here, and so is any of them we have to take back.',
        primary: { label: 'Browse offers', href: '/offers' },
        secondary: null
    },
    refunds: {
        title: 'No refunds yet',
        copy: 'If a withdrawal cannot be completed the money goes back to your balance, and the return is recorded here.',
        primary: { label: 'Browse offers', href: '/offers' },
        secondary: null
    }
};

/**
 * Applies one of the empty states above to the markup.
 *
 * The buttons are left in the document and hidden rather than removed and rebuilt, so the
 * focus a user has on one of them survives the state change. Rebuilding them would drop a
 * keyboard user's focus to the body on every filter change, which is the one interaction
 * on this page that a keyboard user does repeatedly.
 */
function paintEmptyState(filter) {
    const empty = document.getElementById('history-list-empty');
    if (!empty) return;

    const copy = EMPTY_HISTORY_COPY[filter] || EMPTY_HISTORY_COPY.all;
    const title = document.getElementById('history-empty-title');
    const body = document.getElementById('history-empty-copy');
    const primary = document.getElementById('history-empty-primary');
    const secondary = document.getElementById('history-empty-secondary');

    if (title) title.textContent = copy.title;
    if (body) body.textContent = copy.copy;

    for (const [element, action] of [[primary, copy.primary], [secondary, copy.secondary]]) {
        if (!element) continue;
        // A state with no action for this filter hides the button rather than offering a
        // link to somewhere unhelpful. "No refunds yet" pointing at the offers page would be
        // an answer to a question nobody asked.
        element.hidden = !action;
        if (action) {
            element.textContent = action.label;
            element.setAttribute('href', action.href);
        }
    }

    empty.hidden = false;
}

function renderHistoryList(filter) {
    const list = document.getElementById('history-list');
    if (!list) return;

    // The intro and the filter row stay in place above the result. Hiding them when the
    // result was empty made the filters disappear at exactly the moment they were most
    // useful -- the user needs them to switch away from a tab with nothing on it.
    const intro = document.getElementById('history-intro');
    if (intro) intro.hidden = false;

    list.innerHTML = '';

    // Not filtered here. The server applied the tab and cut the page, so these rows are
    // already the answer to "deposits, page 2". Filtering them again would compare each row
    // against a filter it was selected by.
    const items = historyCache;

    if (items.length === 0) {
        list.hidden = true;
        // A page past the end of a tab that has rows is a stale page, not an empty history, so
        // it must not be answered with "No deposits yet". The loader steps back before
        // reaching here; this guard covers the case where the last page is emptied by a
        // deletion rather than by a refund of the row that made it current.
        paintEmptyState(historyTotal === 0 ? filter : 'all');
        renderHistoryPagination();
        return;
    }

    list.hidden = false;
    document.getElementById('history-list-empty').hidden = true;

    const fragment = document.createDocumentFragment();
    const wrapper = document.createElement('div');
    wrapper.className = 'history-card';
    for (const item of items) {
        const type = historyTypeFor(item.transaction_type);
        const test = isTestRow(item);
        const row = document.createElement('div');
        // `is-test` is set from the response flag, not from the type, so a test deposit and a
        // test reward are both marked the same way by the same rule.
        row.className = 'history-item is-' + type + (test ? ' is-test' : '');
        // The stable id a notification's link points at. Without it a notice about one specific
        // deposit could only send the reader to the top of a list, which is the same as saying
        // "something happened to your money" with no way to see what. `historyRowId` is in app.js
        // and is the only place the format exists, because the link and the id have to match
        // exactly or the link scrolls nowhere.
        const record = recordFor(item);
        if (record) row.id = historyRowId(record.kind, record.id);

        // For credit grants and removals (adjustments) show who did it (Owner / Admin / System)
        // alongside the reason so the reader is not left guessing who changed their balance.
        let actorLine = '';
        if (type === 'adjustment') {
            const actor = historyActorFor(item.source_id);
            const reason = item.description ? ` — ${escapeHtml(item.description)}` : '';
            actorLine = `<span class="history-item-actor">${escapeHtml(actor)}${reason}</span>`;
        }

        row.innerHTML = `
            <span class="history-item-icon" aria-hidden="true">
                ${historyIconFor(type)}
            </span>
            <div class="history-item-details">
                <div class="history-item-title">${escapeHtml(historyTitleFor(item))}</div>
                ${actorLine}
                ${item.description ? `<div class="history-item-desc">${escapeHtml(item.description)}</div>` : ''}
                ${test ? '<span class="history-item-badge">Test balance</span>' : ''}
                <div class="history-item-time">${formatDateTime(item.created_at)}</div>
            </div>
            <span class="history-item-amount is-${type}">
                ${formatHistoryAmount(item)}
            </span>
        `;
        const receipt = buildReceiptLink(record);
        if (receipt) row.append(receipt);
        wrapper.appendChild(row);
    }
    list.appendChild(wrapper);
    renderHistoryPagination();
}

/**
 * The deposit or withdrawal a ledger row is about, as the server resolved it.
 *
 * Only the server knows: `source_id` carries three different shapes depending on the row type,
 * and it is already normalised into `{ kind, id }` in the history response. Re-deriving it here
 * would mean a second copy of that table to keep correct.
 */
function recordFor(item) {
    const record = item?.record;
    if (!record || typeof record !== 'object') return null;
    if (record.kind !== 'deposit' && record.kind !== 'withdrawal') return null;
    return record;
}

/**
 * The receipt link for a row that has a record behind it.
 *
 * The history list is where someone goes to see their money in context, so it is the right place
 * for the receipt to be one click away -- the alternative is that the list shows a deposit and the
 * only route to its detail is the notification, which is exactly the thing that has usually
 * already been dismissed.
 *
 * Labelled by what it opens rather than by the generic "View receipt": the row is a deposit on
 * one page and a withdrawal on the other, and a reader scanning a mixed list reads "View receipt"
 * seventeen times without learning which is which. The visible text is the short form; the
 * `aria-label` carries the specific one, so the control is unambiguous to a screen reader without
 * the row growing a second column of words.
 */
function buildReceiptLink(record) {
    if (!record) return null;
    // `record.id` arrived from the server already validated as digits, and is re-checked here
    // because it becomes part of a url.
    if (!/^\d{1,19}$/.test(String(record.id))) return null;
    const isDeposit = record.kind === 'deposit';
    const noun = isDeposit ? 'deposit' : 'withdrawal';
    const link = document.createElement('a');
    link.className = 'history-item-receipt';
    link.href = `/receipt/${noun}/${encodeURIComponent(record.id)}`;
    // The arrow is decoration. The link already has a text label, and a screen reader reading
    // "View receipt, right arrow" once per row is noise on a list of twenty.
    link.innerHTML = `<span>View receipt</span><span aria-hidden="true">&rarr;</span>`;
    link.setAttribute('aria-label', `View ${noun} receipt`);
    return link;
}

/**
 * The fragment a notification's link is pointing at, when it names a history row.
 *
 * Validated against a pattern rather than used as-is. A fragment is attacker-reachable in the
 * sense that anything can send a user to `/account#anything`, and the value ends in a
 * `getElementById`; restricting it to the exact shape this page produces means a malformed or
 * hostile fragment is ignored rather than matched against whatever element happens to answer.
 */
function pendingFocusHash() {
    const hash = window.location.hash.slice(1);
    return /^history-(deposit|withdrawal)-\d{1,19}$/.test(hash) ? hash : '';
}

/**
 * Scrolls to the row a notification's link asked for, and marks it.
 *
 * Three things rather than one, because the browser's own fragment handling only does the first
 * and only when the element exists at load: the rows are rendered by JavaScript from an
 * authenticated request, so there is no element for the browser to find, and a link that changes
 * the hash without moving the reader anywhere reads as a page that ignored it.
 *
 * Focus is moved as well as scrolled. A keyboard or screen-reader user following this link would
 * otherwise have the page silently move under them with the viewport unchanged and no
 * announcement -- the one case where the destination is the whole point of the link and nothing
 * says which thing they arrived at.
 *
 * Returns whether the target was found, which is how the caller knows a search is still needed.
 */
function focusHistoryTarget() {
    const hash = pendingFocusHash();
    if (!hash) return false;
    const target = document.getElementById(hash);
    if (!target) return false;
    target.classList.add('is-focused');
    target.scrollIntoView({ block: 'center', behavior: 'smooth' });
    // `tabindex="-1"` makes a non-interactive row focusable without adding it to the tab order,
    // which is what lets focus land here without making every row in the list a tab stop.
    target.setAttribute('tabindex', '-1');
    target.focus({ preventScroll: true });
    // Arrived. Cleared here rather than at the call site because this is the only outcome that
    // means the walk is over, and a walk left marked active would keep suppressing the live
    // refresh for the rest of the page's life.
    focusSearchActive = false;
    // The missing-entry notice goes with it. It was a statement about this destination, and the
    // reader is now looking at the thing they asked for, so leaving it up would contradict what
    // is on screen.
    focusTargetMissing = false;
    renderHistoryTargetMissing();
    return true;
}

/**
 * Walks the list looking for the row a link asked for.
 *
 * The list is five rows to a page and the reader may be on the Withdrawals tab on page three, so
 * "the record is not on this page" says nothing about whether it exists. This is a bounded walk
 * rather than a single guess, and the bound is a real limit rather than a hopeful one: a
 * notification is about something that just happened, so its row is on the first page or very
 * near it, and a link to a record from months ago that is not found is an acceptable outcome --
 * the row is still listed, one filter away. Walking every page of a long account to find it would
 * be a burst of requests for something the reader has stopped caring about.
 */
const FOCUS_SEARCH_PAGES = 12;
let focusAttempts = 0;
// Whether a walk is in progress. One flag rather than a check of the counter, because the two
// mean different things: the counter counts how far the walk has got, this says whether one is
// running, and the live refresh and the visibility handler need the second.
let focusSearchActive = false;
// Whether a walk has run to its end without finding the row it was looking for. Distinct from
// "not looking": until this is set the walk may still succeed on a later page, and setting it
// early would announce a missing entry that is really on page three.
let focusTargetMissing = false;

const HISTORY_TARGET_MISSING_COPY =
    'That entry is not in your history. It may predate your transaction list, or be covered by another tab.';

/**
 * Announces, or withdraws, the notice that a linked row was not found.
 *
 * `hidden` rather than an empty element so assistive technology is not handed a blank status
 * region on every load, and cleared rather than left behind once the row turns up -- a notice
 * that outlives the reason for it is its own kind of wrong.
 */
function renderHistoryTargetMissing() {
    const notice = document.getElementById('history-target-missing');
    if (!notice) return;
    notice.hidden = !focusTargetMissing;
    notice.textContent = focusTargetMissing ? HISTORY_TARGET_MISSING_COPY : '';
}

function searchForHistoryTarget() {
    if (focusSearchActive || focusAttempts >= FOCUS_SEARCH_PAGES) return;
    focusSearchActive = true;
    focusAttempts += 1;
    if (historyFilter !== 'all') {
        // Widen to the unfiltered list. The record is in there whichever tab it is on, and the
        // tab the reader happened to be on is not a constraint on a link that asked for one
        // specific row. The tab buttons are repainted to match, because a highlighted tab that
        // does not describe the list is worse than no highlight.
        historyFilter = 'all';
        historyPage = 1;
        // The menu closed on the way to another list; leaving it open would show "Others" over a
        // list it no longer describes.
        closeOthersMenu();
        paintHistoryFilterButtons();
    } else if (historyPage < historyPageCount()) {
        historyPage += 1;
    } else {
        // The end of the list, and the row is not on any page of it. Stop, and let the walk be
        // considered finished rather than retrying the same last page forever.
        focusSearchActive = false;
        // Say so. A notification whose row cannot be found is otherwise the exact failure this
        // feature was built to remove: the reader follows "your withdrawal is on its way", the
        // page does not move, and nothing distinguishes that from a broken link. The record is
        // genuinely absent -- an entry from before history was kept, or one this list does not
        // cover -- so the honest answer is that, rather than silence or an error.
        focusTargetMissing = true;
        renderHistoryTargetMissing();
        return;
    }
    loadHistory();
}

/**
 * Reflects `historyFilter` on the tab row, so the visible highlight always describes the list.
 *
 * The click handler already does this by toggling each button; this is the same thing for a
 * filter the code changed rather than the user. Two places setting the same visual state is how
 * they drift, so both go through here.
 */
/**
 * Paints which filter is active, across the tab row and the Others menu.
 *
 * Both, because the reader can arrive at any of them by link and the controls have to agree with
 * the list in either direction. A menu that has Deposits open while the tabs all look inactive is
 * the failure this prevents, and it is invisible to a check that only looks at the tab row.
 *
 * The trigger reads the active filter's name rather than saying "Others" the whole time, so the
 * control that is currently in effect says what it is in effect on. It keeps the word "Others"
 * until something inside it is chosen, because before then there is no single thing to name and a
 * trigger labelled "Deposits" that has not been pressed yet is a claim about a state the reader
 * is not in.
 */
function paintHistoryFilterButtons() {
    document.querySelectorAll('[data-filter]').forEach((control) => {
        const active = (control.dataset.filter || 'all') === historyFilter;
        control.classList.toggle('is-active', active);
        // `aria-pressed` rather than `aria-selected`: these are buttons that toggle a view, not
        // tabs in a tabpanel, and `role="tab"` would require the panels to exist and to be wired
        // to arrow-key navigation. A toggle button says the same thing without that machinery.
        control.setAttribute('aria-pressed', String(active));
    });

    const label = document.getElementById('history-others-label');
    if (label) {
        const insideMenu = MENU_FILTERS.includes(historyFilter);
        label.textContent = insideMenu ? (FILTER_LABELS[historyFilter] || 'Others') : 'Others';
    }
    // Marked on the trigger itself so it can be styled as the control that is currently in
    // effect, which is what makes a filter chosen from the menu findable once the menu closes.
    const trigger = document.getElementById('history-others-trigger');
    if (trigger) {
        trigger.classList.toggle('is-active', MENU_FILTERS.includes(historyFilter));
        trigger.setAttribute('aria-pressed', String(MENU_FILTERS.includes(historyFilter)));
    }
}

/** Closes the Others menu, if it is open. Used after a choice, and before repainting on Back. */
function closeOthersMenu() {
    const menu = document.getElementById('history-others-menu');
    if (menu) menu.open = false;
}

/**
 * Wires the arrival of a link that names a specific row.
 *
 * Both entries, not one. A cold load has the fragment already in the url when this page starts,
 * and a click on a notification while the reader is already here changes only the hash -- no
 * navigation, no reload, no `DOMContentLoaded` -- so without the `hashchange` listener the link
 * would appear to do nothing at all.
 */
function initHistoryFocus() {
    if (pendingFocusHash()) focusAttempts = 0;
    window.addEventListener('hashchange', () => {
        focusAttempts = 0;
        // A previous walk may still be marked active, and a new destination deserves a fresh
        // one. Cleared before the attempt rather than after, so a walk in progress cannot block
        // the walk this click asked for.
        focusSearchActive = false;
        // Same for a notice about the previous destination: it described a row this click is not
        // asking for, so it must not stay up while the next one is being looked for.
        focusTargetMissing = false;
        renderHistoryTargetMissing();
        if (!focusHistoryTarget()) searchForHistoryTarget();
    });
    initFragmentTracking();
}

/**
 * Drops the fragment once the thing it pointed at is no longer on screen.
 *
 * Every in-page link here leaves a fragment behind -- `#history` from the account menu and the
 * activity panel, `#history-deposit-88` from a notification. Nothing ever removes it, so the url
 * keeps saying where the reader was rather than where they are, and a reload puts them back at
 * the top of a list they had already scrolled past. The fragment becomes a record of a visit
 * rather than a position.
 *
 * Cleared on three conditions rather than one, because "not on screen" means different things:
 *
 *   scrolled away   the destination left the viewport. `IntersectionObserver`, because this fires
 *                   on every scroll frame and a scroll listener would be that, sixty times a
 *                   second, for a check that almost always answers "nothing to do".
 *   focus moved     a row target that no longer has focus. Focus leaving a row is the clearest
 *                   possible statement that the reader is somewhere else, and it is the one case
 *                   a viewport check gets wrong -- a row can be scrolled to the middle of the
 *                   screen, stay fully visible, and still be nothing the reader is looking at.
 *   filter changed  the destination was filtered out of the list. The row is gone from the DOM,
 *                   so it cannot be intersecting and cannot take focus, and the fragment would
 *                   otherwise survive until a scroll.
 *
 * `replaceState`, never `assign` or a `pushState`. A fragment the reader did not ask to remove
 * must not become an entry in the Back button's history -- pressing Back should go to the page
 * they came from, not undo a cleanup that happened while they read.
 */
function initFragmentTracking() {
    const section = document.getElementById('history');
    if (!section || !('IntersectionObserver' in window)) return;

    const clearFragmentIfGone = () => {
        const hash = window.location.hash.slice(1);
        if (!hash) return;

        // Only the two fragments this page writes. Anything else -- `#profile-settings`,
        // `#add-funds` -- is somebody else's, and clearing it would break their own tracking.
        if (hash !== 'history' && !/^history-(deposit|withdrawal)-\d{1,19}$/.test(hash)) return;

        if (hash !== 'history' && document.activeElement?.id === hash) return;

        const target = document.getElementById(hash);
        // A target that no longer exists -- filtered out, or on a page number that has moved on
        // -- has nothing to point at either. Treated the same as "scrolled away".
        if (!target) {
            clearFragment();
            return;
        }

        const rect = target.getBoundingClientRect();
        const above = rect.bottom < 0;
        const below = rect.top > window.innerHeight;
        if (above || below) clearFragment();
    };

    // A `rootMargin` of a few pixels either side, so a destination scrolled exactly to the edge
    // of the viewport still counts as arrived. Without it, scrolling a section to the very top
    // leaves a sliver visible and the fragment sticks.
    const observer = new IntersectionObserver(clearFragmentIfGone, {
        rootMargin: '48px 0px 48px 0px',
        threshold: 0
    });
    observer.observe(section);

    document.addEventListener('focusout', (event) => {
        // Deferred to the next task: `focusout` fires *before* the new element takes focus, so
        // reading `document.activeElement` here reports the element being left, and the row the
        // reader just moved to would look unfocused.
        window.setTimeout(() => {
            const hash = window.location.hash.slice(1);
            if (/^history-(deposit|withdrawal)-\d{1,19}$/.test(hash) && document.activeElement?.id !== hash) {
                clearFragment();
            }
        }, 0);
    });

    window.addEventListener('scroll', clearFragmentIfGone, { passive: true });
}

/** Removes the fragment without touching the Back button. */
function clearFragment() {
    const { pathname, search } = window.location;
    window.history.replaceState(null, '', pathname + search);
}

/**
 * Shows the page controls, and only when there is somewhere to go.
 *
 * A single-page history hides the whole bar. "Page 1 of 1" is a control that cannot do
 * anything, and rendering it invites the reasonable question of what Next would do.
 *
 * The buttons are disabled rather than hidden at the ends, so the bar does not change width as
 * the user moves through it and the focus they may have on a control is not destroyed by it
 * disappearing.
 */
function renderHistoryPagination() {
    const nav = document.getElementById('history-pagination');
    if (!nav) return;

    const pageCount = historyPageCount();
    const status = document.getElementById('history-page-status');
    // Nothing to page through: either there is nothing at all, or it all fits on one page.
    if (historyTotal <= historyPageSize) {
        nav.hidden = true;
        // Cleared rather than left describing the page it was last on. It is not visible while
        // the bar is hidden, but it is the text a screen reader would read if the bar were ever
        // shown again without a fresh render, and "Showing 6-10 of 11" over a list of three
        // deposits is the sort of thing that gets read out verbatim.
        if (status) status.textContent = '';
        return;
    }

    nav.hidden = false;
    if (status) {
        const first = (historyPage - 1) * historyPageSize + 1;
        const last = Math.min(historyPage * historyPageSize, historyTotal);
        status.textContent = `Showing ${first}-${last} of ${historyTotal}`;
    }

    const previous = document.getElementById('history-page-prev');
    const next = document.getElementById('history-page-next');
    if (previous) previous.disabled = historyPage <= 1;
    if (next) next.disabled = historyPage >= pageCount;
}

/**
 * Every transaction type the stylesheet has a rule for, and the only values allowed to reach
 * `class="history-item is-..."` and the matching amount span.
 *
 * The raw column used to be concatenated straight into both the class and an `innerHTML`
 * template. That was wrong twice over. A type containing a space injected extra classes onto
 * the row through `className`; a missing or unrecognised type produced the literal class `is-`,
 * which matches no rule, so the amount silently lost its deposit/withdrawal colouring. And
 * because one of those two sites was inside a template string assigned to `innerHTML`, the
 * value reached the HTML parser unescaped -- the neighbouring `item.description` and title
 * are both run through `escapeHtml`, so this was an oversight rather than a decision, and any
 * path that ever put markup in a type would have executed it.
 *
 * Resolving through one fixed list makes both problems structurally impossible, which is why
 * the result is interpolated below without escaping: it can only ever be one of these
 * strings. Do not inline the raw column in markup instead -- use this.
 */
const HISTORY_TYPES = ['deposit', 'withdrawal', 'conversion', 'chargeback', 'refund', 'adjustment'];

function historyTypeFor(value) {
    return HISTORY_TYPES.includes(value) ? value : 'adjustment';
}

function historyIconFor(type) {
    switch (type) {
        case 'deposit':    return NOTIFICATION_CATEGORY_ICONS.deposit;
        case 'withdrawal': return NOTIFICATION_CATEGORY_ICONS.withdrawal;
        case 'conversion': return NOTIFICATION_CATEGORY_ICONS.reward;
        // A reversal is a reward taken back, so it reads as the negative of a reward rather than
        // as a gift. Reusing the refund icon would put an advertiser chargeback in the same
        // visual bucket as a withdrawal that never left, which are opposite events.
        case 'chargeback':  return NOTIFICATION_CATEGORY_ICONS.reward;
        case 'refund':     return NOTIFICATION_CATEGORY_ICONS.magic;
        case 'adjustment': return NOTIFICATION_CATEGORY_ICONS.survey;
        default:           return TOAST_ICONS.info;
    }
}

/**
 * Determines who performed an adjustment from its source_id.
 * source_id patterns:
 *   - owner:{ownerId}:{timestamp} → Owner
 *   - reward:* / affiliate:* / instant_rakeback:* / daily_rakeback:* / etc. → System (reward)
 *   - {userId}:{reference} (maintenance) → Admin
 *   - other → Unknown
 */
function historyActorFor(sourceId) {
    const s = String(sourceId || '');
    if (s.startsWith('owner:')) return 'Owner';
    if (s.startsWith('reward:') || s.startsWith('affiliate:') ||
        s.startsWith('instant_rakeback:') || s.startsWith('daily_rakeback:') ||
        s.startsWith('weekly_rakeback:') || s.startsWith('monthly_rakeback:') ||
        s.startsWith('daily_reload:')) return 'System';
    if (/^\d+:/.test(s)) return 'Admin'; // maintenance: userId:reference
    return 'Unknown';
}

/**
 * Whether a row moved the test balance rather than the real one.
 *
 * The history endpoint returns `is_demo` on every row rather than filtering these out. A
 * completed demo offer is the only thing a new user can actually do, so hiding its reward
 * behind a filter left the Rewards tab permanently on "No rewards yet" -- telling someone they
 * had earned nothing immediately after they had earned something.
 *
 * The response is honest about which balance moved; this is where it becomes honest on screen.
 * A test row is rendered with a "Test" badge, in the muted colour rather than the success
 * green, and with no `+` in front of the amount. `+$1.00` in green next to a real balance is
 * the exact thing the old exclusion was protecting against, and this keeps that protection
 * while letting the reward be seen at all.
 */
function isTestRow(item) {
    return item.is_demo === true;
}

function historyTitleFor(item) {
    // Switched on the resolved type rather than the raw column, so an unrecognised value
    // reads as the same neutral "adjustment" the icon and the colour already use, instead of
    // printing whatever the column happened to hold as the row's title.
    switch (historyTypeFor(item.transaction_type)) {
        case 'deposit':    return 'Deposit credited';
        case 'withdrawal':
            if (item.status === 'paid') return 'Withdrawal sent';
            if (item.status === 'failed') return 'Withdrawal failed';
            if (item.status === 'refunded') return 'Withdrawal refunded';
            return 'Withdrawal requested';
        case 'conversion': return isTestRow(item) ? 'Test offer reward' : 'Offer reward credited';
        // Named after what happened rather than after the ledger's word for it. "Reversed" says
        // to the person whose balance it was that money was taken back; "Chargeback" is the
        // network's term and tells them nothing they can act on.
        case 'chargeback':  return 'Reward reversed';
        case 'refund':     return 'Withdrawal refunded';
        // Named from the reader's side. The ledger calls this row an `adjustment`, which is the
        // database's word for it and reads as a system message; what happened is that the account
        // was credited. The signed variant is the same event in the other direction -- a grant
        // taken back -- and is worth saying outright rather than showing a negative amount with
        // the same title, because a reader who sees only a negative sign has to guess who took
        // it and why.
        case 'adjustment': return Number(item.amount) < 0 ? 'Credit grant reversed' : 'Credit granted';
        default:           return 'Balance adjustment';
    }
}

/**
 * The amount, with a sign only when the row moved real money.
 *
 * `+` is a claim that the balance went up by this much, and for a test row it did not -- so it
 * is dropped there. The number is still shown, because the test balance did go up by it and
 * that is what the user is checking.
 */
function formatHistoryAmount(item) {
    const amount = Number(item.amount);
    const formatted = formatBalance(Math.abs(amount));
    if (isTestRow(item)) return formatted;
    const symbol = amount < 0 ? '-' : '+';
    return `${symbol}${formatted}`;
}

function formatDateTime(ts) {
    if (!ts) return '';
    const date = new Date(ts);
    // An unparseable timestamp renders as "Invalid Date", which on a money history reads as a
    // corrupted record rather than as a missing value. Blanking it keeps a bad row from looking
    // worse than an empty one.
    if (Number.isNaN(date.getTime())) return '';
    // `hour12` is pinned rather than inherited from the reader's locale: a transaction history is
    // compared across records and across readers, so "16:16" for one person and "4:16 PM" for
    // the next is noise the reader has to translate back every time they look.
    return date.toLocaleString(undefined, {
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
        hour12: true
    });
}

function handleUnauthorizedResponse(response) {
    if (response.status === 401 || response.status === 403) {
        showHistoryNotice('Sign in to see your transaction history.');
        return true;
    }
    return false;
}
