/* Hoodbits casino client.
 *
 * Design notes worth keeping:
 *  - The casino, cashier, wallet and account state below are the only mutable module state.
 *  - The withdrawal asset/network pickers are built from GET /api/user/withdrawal-options
 *    rather than a hardcoded list, so the form can never offer a destination the server
 *    would reject. The server also owns address validation; the client only shows the
 *    per-network hint it supplies, which keeps the address rules in one place.
 *  - Nothing here sets a `style` attribute, because the Content-Security-Policy is
 *    `style-src 'self'`. Custom properties are set through CSSOM, which CSP allows.
 */

const accountTokenKey = 'hoodbitsCasinoSession';
// The slot this build used before the rename. Kept only for the one-time migration below;
// new sign-ins never write it.
const legacyAccountTokenKey = 'offerNetworkSessionToken';
/**
 * The signed-in address, kept beside the token and cleared with it.
 *
 * `contact.js` reads this to pre-fill the support form. It lives in `sessionStorage` rather
 * than `localStorage` because it is a property of the current session: an address left in
 * local storage outlives the sign-out, so a shared machine would offer the previous user's
 * address to whoever opened the contact form next, and a reply would go to them.
 */
const accountEmailKey = 'hoodbitsEmail';

/*
 * One overlay at a time.
 *
 * Native <dialog> already blocks the page behind it, but the app also has non-modal
 * popovers (notifications, account menu) and programmatic dialog opens. Patching the one
 * entry point means every existing `dialog.showModal()` gets the same behaviour without
 * touching dozens of call sites: any dialog already open is closed first, then a single
 * event lets popovers close themselves before the new panel appears.
 */
(function installSingleOverlayRule() {
    if (typeof HTMLDialogElement === 'undefined' || window.__hoodbitsSingleOverlay) return;
    const nativeShowModal = HTMLDialogElement.prototype.showModal;
    if (typeof nativeShowModal !== 'function') return;
    window.__hoodbitsSingleOverlay = true;
    HTMLDialogElement.prototype.showModal = function showSingleModal(...args) {
        for (const openDialog of document.querySelectorAll('dialog[open]')) {
            if (openDialog !== this) openDialog.close();
        }
        document.dispatchEvent(new CustomEvent('hoodbits:overlay-open', { detail: { element: this } }));
        if (this.open) return undefined;
        return nativeShowModal.apply(this, args);
    };
})();

/**
 * The session token, or `null` if there is not a usable one.
 *
 * Every read of `accountTokenKey` goes through here, and that is not tidiness -- it is the
 * fix for a bug that filled the server log with rejections nobody could act on.
 *
 * `completeSignIn` used to store `data.token` with no check. `sessionStorage.setItem(key,
 * undefined)` does not fail and does not store `undefined`; it stores the four-letter string
 * `"undefined"`. So any sign-in response that was not the shape the code expected -- a proxy
 * that answered 200 with an error body, an API field renamed, a partial response -- quietly
 * put a non-token in the session slot. From then on the page believed it was signed in and
 * every authenticated request sent `Authorization: Bearer undefined`, which the server
 * correctly rejected and logged as `jwt malformed` -- including on the live-sync poll, so
 * every few seconds, for as long as the tab was open, and again on the next page load.
 *
 * Two things have to be true for this to stop, and both are here:
 *
 *   1. A value that is not a token is never stored in the first place. `completeSignIn`
 *      validates before it writes.
 *   2. A value that is already in storage from an older build, or that got in some other way,
 *      is not trusted on the way out. This function treats anything that is not three
 *      base64url segments as "not signed in".
 *
 * The second is the one that matters for people already affected. Without it they would have
 * to clear site data by hand to stop the log filling up, because the poisoned value is
 * indistinguishable from a real one to every other line of code.
 *
 * The shape test is deliberately structural rather than a full parse: three non-empty
 * base64url segments joined by dots is what a JWT is, and the signature is verified on the
 * server. This is a check that stops garbage being sent, not a security boundary -- a caller
 * with a forged token still gets nowhere.
 */
function getSessionToken() {
    let raw = null;
    try {
        raw = sessionStorage.getItem(accountTokenKey);
        if (!getSessionTokenFrom(raw)) {
            const legacy = sessionStorage.getItem(legacyAccountTokenKey);
            if (getSessionTokenFrom(legacy)) {
                raw = legacy;
                sessionStorage.setItem(accountTokenKey, legacy);
            }
            if (legacy) sessionStorage.removeItem(legacyAccountTokenKey);
        }
    } catch {
        // Storage disabled or blocked. Not being able to read a session means not being
        // signed in, which is the correct answer rather than a reason to send a guess.
        return null;
    }
    return getSessionTokenFrom(raw);
}

/**
 * Whether `value` is shaped like a JWT: three non-empty base64url segments.
 *
 * Split out so the check applied to a token on its way into storage and the check applied to
 * one on its way out are the same test, defined once. Two copies of this is one more place
 * for the two to disagree, and the disagreement is the bug.
 *
 * This filters garbage; it is not a security boundary. It answers "is this worth sending".
 * Whether the token is genuine is decided by its signature, on the server.
 */
function getSessionTokenFrom(value) {
    if (typeof value !== 'string' || value.length < 20) return null;
    const parts = value.split('.');
    if (parts.length !== 3) return null;
    return parts.every((part) => /^[A-Za-z0-9_-]+$/.test(part)) ? value : null;
}

/**
 * The `Authorization` header for an authenticated request, or nothing at all.
 *
 * This exists so that no call site can accidentally send `Bearer null`. Interpolating a token
 * getter that can return `null` into a header string is the obvious thing to do, and it
 * produces exactly the bug the getter was added to stop: the string "null" is a perfectly good
 * bearer value as far as the server is concerned, and it logs a `jwt malformed` rejection for
 * every request.
 *
 * Returning `{}` instead of a header is the correct outcome when there is no session: the
 * request goes out anonymous, the route treats it as anonymous, and nothing is logged. Most of
 * these routes are already guarded by an explicit token check, so this is the second line --
 * but the second line is the one that is always on.
 *
 * Spread it: `headers: { ...authHeaders(), 'Content-Type': 'application/json' }`.
 */
function authHeaders() {
    const token = getSessionToken();
    return token ? { Authorization: `Bearer ${token}` } : {};
}

const depositState = {
    options: null,
    // The addresses this account already owns, keyed by our own asset code (`SOL`, `BTC`)
    // rather than the provider's (`sol`, `btc`): the dropdown's values are the provider's and
    // the server answers in ours, and reading one against the other is how a lookup silently
    // misses.
    //
    // A cache rather than something re-fetched per interaction, because a saved permanent
    // address never changes for the life of the account. Fetching on every dropdown move made
    // the one thing the panel exists for -- "show me the QR for this coin" -- take as long as a
    // round trip, which is the one delay nobody notices and everybody feels. Cached, switching
    // coins paints synchronously.
    savedAddresses: {},
    savedAddressesLoaded: false,
    savedAddressesLoading: false
};
/**
 * Ids of deposits already seen in a credited state.
 *
 * The success screen must fire on the *transition*, not on the state. Without this, every
 * poll re-announced the same already-credited deposit forever -- which is also why the
 * old code needed a one-shot `depositHistorySignature` flag to stop it looping.
 *
 * Backed by `sessionStorage` rather than kept in memory, because an in-memory set starts empty
 * on every page load: reloading the dashboard replayed the success screen for every deposit
 * ever credited, which is the opposite of what a transition is supposed to mean.
 *
 * `sessionStorage` rather than `localStorage` is deliberate. The announcement is real
 * information -- "your money arrived" -- and it should survive a reload, but not be suppressed
 * forever. With `localStorage`, a user whose tab closed on the success screen would never be
 * told about a credit that landed while they were away. Per-tab, and gone when the tab closes,
 * is the right lifetime for "you have already been shown this".
 *
 * Same interface as the `Set` it replaces (`has` / `add`), so the call sites are unchanged and
 * there is one place that owns the storage.
 */
const CREDITED_SEEN_KEY = 'hoodbitsDepositStatesSeen';
// Bounded so a long-lived tab cannot grow the entry without limit. Only the most recent events
// need remembering: anything older has long since been acknowledged, and the set is only
// consulted to avoid repeating something the user has already seen.
const CREDITED_SEEN_LIMIT = 50;

/** Session storage throws rather than returning null when it is disabled or full. */
function readCreditedSeen() {
    try {
        const raw = window.sessionStorage.getItem(CREDITED_SEEN_KEY);
        const parsed = raw ? JSON.parse(raw) : [];
        return new Set(Array.isArray(parsed) ? parsed.map(String) : []);
    } catch {
        // No storage, or corrupt contents. An empty set means announcements behave exactly as
        // they did before persistence existed, which is a usable fallback.
        return new Set();
    }
}

const creditedSeen = readCreditedSeen();

/**
 * Whether a deposit has already been announced in a given state, and marks it seen.
 *
 * Keyed on the state as well as the id, not just the id, and that is what lets a *failed* deposit
 * be announced as well as a credited one. Keyed on the id alone, the first announcement for a
 * deposit consumes the entry and every later state of the same deposit is silent -- so a deposit
 * that expired after being announced as pending, or failed after the user was told nothing, was
 * never reported at all. Those are the events a user most needs to hear about, and they are the
 * ones the id-only key swallowed.
 *
 * Same storage, same lifetime and the same trimming as the withdrawal states, deliberately: two
 * mechanisms that differ in one respect each is how a repeat gets announced on one path and
 * suppressed on the other.
 */
const depositStateSeen = {
    has(id, state) {
        return creditedSeen.has(`${String(id)}:${String(state)}`);
    },
    add(id, state) {
        creditedSeen.add(`${String(id)}:${String(state)}`);
        // Most recent last, so trimming from the front drops the oldest.
        if (creditedSeen.size > CREDITED_SEEN_LIMIT) {
            for (const stale of creditedSeen) {
                if (creditedSeen.size <= CREDITED_SEEN_LIMIT) break;
                creditedSeen.delete(stale);
            }
        }
        try {
            window.sessionStorage.setItem(CREDITED_SEEN_KEY, JSON.stringify([...creditedSeen]));
        } catch {
            // Storage full or unavailable. The in-memory set still suppresses repeats for the
            // rest of this page's life, so a repeat after a reload is a tolerable outcome
            // versus an exception thrown out of a status poll.
        }
    }
};

/**
 * The newest moment this browser had already told the user about, or null.
 *
 * This is the piece that makes "announce it once" survive a new tab, and it is the reason the
 * two sets above are not enough on their own. `sessionStorage` is scoped to one tab, so it is
 * empty the moment a user opens a second tab -- and with an empty set, the first poll after
 * that load reports every deposit this account has ever had credited and every withdrawal it
 * has ever had sent or failed, all at once. Twenty of them, for events that happened last
 * month. The `firstUpdate` guard handles the repeat-reload case; only a timestamp that outlives
 * the tab can tell a fresh tab which of those rows are new.
 *
 * `localStorage` rather than `sessionStorage` precisely because it has to outlive the tab. It
 * is a single ISO string, it is only ever read at load, and a read failure degrades to "announce
 * nothing" rather than to replaying history.
 */
const LAST_SEEN_AT_KEY = 'hoodbitsLastSeenAt';

function readLastSeenAt() {
    try {
        const raw = window.localStorage.getItem(LAST_SEEN_AT_KEY);
        if (!raw) return null;
        const at = Date.parse(raw);
        return Number.isFinite(at) ? at : null;
    } catch {
        return null;
    }
}

function writeLastSeenAt(at) {
    try {
        window.localStorage.setItem(LAST_SEEN_AT_KEY, new Date(at).toISOString());
    } catch {
        // Storage unavailable. The in-memory `lastSeenAt` still seeds correctly for the rest
        // of this page's life, so the only cost is a replay after a reload.
    }
}

// Read once, at load, and never re-read: the value that matters is the one from *before* this
// page existed, because the first update is the one being judged against it. Re-reading after
// the first update would compare every later event against itself and announce nothing.
const lastSeenAtBeforeLoad = readLastSeenAt();

/**
 * The instant before which a server notification is history rather than news.
 *
 * `lastSeenAtBeforeLoad` is absent on a first visit or after storage was cleared, and the old
 * notification announcer treated "no timestamp" as "announce every unread row" -- a fresh tab
 * could queue a month of deposit and withdrawal notices at once. Falling back to the moment this
 * page loaded keeps the bell complete while making the toast stream start at the present.
 */
const notificationAnnounceBaselineAt = lastSeenAtBeforeLoad ?? Date.now();

/**
 * Whether an event is new enough to announce, judged against the pre-load timestamp.
 *
 * A row with no usable event time is treated as *not* new. That is the one case where this
 * returns the wrong answer on purpose: a missing timestamp means the app cannot order the row,
 * and the alternative -- announcing it -- is a burst on every fresh tab, which is the failure
 * this whole mechanism exists to prevent. The row is still in the history list, so nothing is
 * actually hidden from the user; the only cost is a toast that did not arrive.
 */
function isEventSinceLastSeen(eventAt) {
    if (lastSeenAtBeforeLoad === null) return false;
    if (!eventAt) return false;
    const at = Date.parse(eventAt);
    if (!Number.isFinite(at)) return false;
    return at > lastSeenAtBeforeLoad;
}

/* ==========================================================================
   Toast notifications
   --------------------------------------------------------------------------
   Side-of-screen toasts for deposits, withdrawals, and account events. Desktop
   anchors top-right; mobile anchors bottom-center so a phone held in portrait
   keeps them under the thumb. Each toast is dismissible and announced to
   screen readers as a polite live region.
   ========================================================================== */

const toastRegion = document.getElementById('toast-region');
let toastCount = 0;

const TOAST_ICONS = {
    success: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M3 8.5l3 3 7-7" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    info: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="8" cy="8" r="6" stroke="currentColor" stroke-width="2"/><path d="M8 5v3M8 11.5v.5" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
    warning: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M8 2l6 11H2L8 2z" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/><path d="M8 7v3M8 12.5v.5" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
    error: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M4 4l8 8M12 4L4 12" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg>'
};

/**
 * The short stage label a money toast carries beside its title.
 *
 * A deposit and a withdrawal each move through several states, and the sentence beneath the
 * title is prose. The pill is the one word a reader can scan -- "Detected", "Confirming",
 * "Credited" -- so the same toast can change stage without the reader re-reading the paragraph,
 * and so a pending deposit is visibly not a credited one.
 */
const TOAST_STAGES = {
    deposit_detected: { label: 'Detected', tone: 'pending' },
    deposit_chain_confirmed: { label: 'Confirming', tone: 'pending' },
    deposit: { label: 'Credited', tone: 'success' },
    deposit_failed: { label: 'Not credited', tone: 'error' },
    deposit_cancelled: { label: 'Cancelled', tone: 'warning' },
    withdrawal_requested: { label: 'Requested', tone: 'pending' },
    withdrawal_processing: { label: 'Processing', tone: 'pending' },
    withdrawal_sending: { label: 'Sending', tone: 'pending' },
    withdrawal_confirming: { label: 'Confirming', tone: 'pending' },
    withdrawal_paid: { label: 'Sent', tone: 'success' },
    withdrawal_failed: { label: 'Returned', tone: 'error' },
    withdrawal_cancelled: { label: 'Cancelled', tone: 'warning' }
};

const NOTIFICATION_CATEGORY_ICONS = {
    deposit: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M14 10h2v6H2v-6h2M6 2h4v4H6zM6 2l-4 4M10 2l4 4" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    deposit_detected: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M14 10h2v6H2v-6h2M6 2h4v4H6zM6 2l-4 4M10 2l4 4" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    deposit_chain_confirmed: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M14 10h2v6H2v-6h2M6 2h4v4H6zM6 2l-4 4M10 2l4 4" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    withdrawal: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M3 7l5 5 5-5" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/><path d="M8 12V2" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
    reward: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M8 2l2 6h6l-5 4 2 6-5-4-5 4 2-6-5-4h6z" stroke="currentColor" stroke-width="2" fill="none"/></svg>',
    magic: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M8 2v4l2 2 2-2V2h-4zM6 14h6V6H6v8zM6 14a2 2 0 1 1-4 0 2 2 0 0 1 4 0z" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    weekly_race: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M5 2h6v4a3 3 0 0 1-6 0V2Z" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/><path d="M11 3h2.5v2A2.5 2.5 0 0 1 11 7.5M5 3H2.5v2A2.5 2.5 0 0 0 5 7.5M8 9v3M5.5 14h5" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>'
};

/**
 * The most toasts on screen at once.
 *
 * Three, because that is what fits between the header and the fold on a laptop without
 * covering the content, and because the app can fire several at once on one action -- a
 * completion pushes a success, a balance update, and a history entry. Uncapped, a slow
 * connection turned that into a column of cards down the right-hand side of the page with
 * the newest at the bottom, below the fold, so the message that mattered was the one the
 * user could not see.
 */
const MAX_VISIBLE_TOASTS = 3;

/**
 * Toasts already on screen, by what they say, so the same sentence cannot appear twice.
 *
 * A net under the structural once-only rules, not a substitute for them. Those decide whether
 * an event is new by comparing timestamps and ids; this only catches two calls arriving for the
 * same words in the same moment, which is what a double-clicked submit, or a burst of parallel
 * requests all failing the same way, produces.
 *
 * Keyed on the title and the message together, so two genuinely different toasts never collide
 * even when they share a title -- "Reward credited" twice for two different offers is two
 * events and both must be shown. The window is short because a toast lives about four seconds:
 * anything repeating after that is either a new event or a real bug, and either way it should
 * not be silently swallowed by a longer window.
 */
const TOAST_DEDUPE_MS = 8000;
const recentToasts = new Map();
const TOAST_DEDUPE_LIMIT = 60;

function toastAlreadyShown(title, message) {
    const key = `${title} ${message}`;
    const now = Date.now();
    const previous = recentToasts.get(key);
    if (previous !== undefined && now - previous < TOAST_DEDUPE_MS) return true;
    recentToasts.set(key, now);
    while (recentToasts.size > TOAST_DEDUPE_LIMIT) {
        const oldest = recentToasts.keys().next();
        if (oldest.done) break;
        if (now - recentToasts.get(oldest.value) >= TOAST_DEDUPE_MS) {
            recentToasts.delete(oldest.value);
            continue;
        }
        break;
    }
    return false;
}

/**
 * Where each kind of notification points, so clicking it takes you to what it is about.
 *
 * A toast is a sentence about something that happened on another page, and reading it is
 * usually the first half of a two-step action: the message tells you a deposit landed, and then
 * you have to go and find it. Leaving the destination implicit means every one of these is a
 * dead end -- a notice that reports a change and offers no way to look at it, which is the same
 * class of bug as a button that renders and does nothing.
 *
 * Keyed by the `category` the notification helpers already pass, rather than by matching on the
 * title. Titles are prose and get reworded; a category is a decision, and matching text would
 * silently stop matching the first time someone improves a sentence.
 *
 * `null` is a real answer, not a gap: a notice with nowhere to go stays a plain, non-clickable
 * card. Offering a click that does nothing is worse than not looking clickable, so the control
 * is only added when there is a destination.
 *
 * A deposit points at its own receipt, which is the one page that can answer "did the right
 * amount arrive" -- the account list can only say it was confirmed. `depositId` is used when the
 * caller knows it and falls back to the account list when it does not, so a deposit notice is
 * never a link to nowhere.
 */
const NOTIFICATION_TARGETS = {
    // Every category the server records has an entry here.
    //
    // The list is exhaustive rather than a default plus a few cases, because a category with no
    // entry renders a row with no destination: a bell full of things you cannot click is worse
    // than an empty one, because it tells you the feature exists and does not work. A new category
    // on the server has to be added here, and `notificationContract.test.js` reads the server's
    // list and fails on the first one that is missing.
    //
    // Deposits and withdrawals point at their own history list, which is where the record is.
    // The stages -- pending, processing, paid, cancelled -- all land on the same list rather than
    // each inventing an anchor, because the list is filtered by state there and a link that has to
    // guess the filter is a link that lands on the wrong list. A notice that carries a record id
    // is narrowed to that one row by `notificationTarget` below.
    // A category with no record id can only ever name a list, so it points at the history sub-tab
    // that holds it. `notificationTarget` below narrows any of these to a single history row the
    // moment the notice carries a record id, which is the common case.
    deposit: { href: '/account/history/deposits', label: 'View deposits' },
    'deposit_pending': { href: '/account/history/deposits', label: 'View deposits' },
    'deposit_processing': { href: '/account/history/deposits', label: 'View deposits' },
    'deposit_detected': { href: '/account/history/deposits', label: 'View deposit' },
    'deposit_chain_confirmed': { href: '/account/history/deposits', label: 'View deposit' },
    'deposit_failed': { href: '/account/history/deposits', label: 'View deposits' },
    'deposit_cancelled': { href: '/account/history/deposits', label: 'View deposits' },
    withdrawal: { href: '/account/history/withdrawals', label: 'View withdrawals' },
    'withdrawal_requested': { href: '/account/history/withdrawals', label: 'View withdrawals' },
    'withdrawal_processing': { href: '/account/history/withdrawals', label: 'View withdrawals' },
    'withdrawal_sending': { href: '/account/history/withdrawals', label: 'View withdrawals' },
    'withdrawal_confirming': { href: '/account/history/withdrawals', label: 'View withdrawals' },
    'withdrawal_paid': { href: '/account/history/withdrawals', label: 'View withdrawals' },
    'withdrawal_failed': { href: '/account/history/withdrawals', label: 'View withdrawals' },
    'withdrawal_cancelled': { href: '/account/history/withdrawals', label: 'View withdrawals' },
    // Rewards are credited to the balance rather than listed in their own table, so the notice
    // opens the history section instead of a list that would not contain the reward.
    reward: { href: '/account/history', label: 'View history' },
    // A referral points at the Referral page rather than the account list. The notice is about
    // this account's earnings and the people it brought, and the account list is a list of money
    // movements -- a referral is not one, so a link there lands the reader on a page with nothing
    // matching what they were just told.
    'referral': { href: '/referral', label: 'View referrals' },
    // A tip points at the account's own transactions. The notice is about money arriving, and the
    // ledger is where money arriving is recorded -- the tip panel is a convenience view over the
    // same fact, and a notice pointing at it would open on a page the reader did not ask for.
    'tip_received': { href: '/account/history/tips', label: 'View tips' },
    magic: { href: '/casino/originals', label: 'Open casino' }
};

/**
 * The destination for a notification, or null when it has none.
 *
 * `href` given by the caller always wins, because a caller that knows a specific record should
 * not be overruled by a category's general page. The deposit receipt is the one case where a
 * category is refined by data, since "your deposit landed" is about one specific deposit.
 */
function notificationTarget({ category, href, recordId, depositId, withdrawalId }) {
    // The record first, and that ordering is the fix for a whole class of dead links.
    //
    // The destination is deliberately *derived* from the record rather than resolved once and
    // stored on the notification. A stored `href` is a cached answer to "where should this go",
    // and the rules for that answer changed here more than once -- from a receipt page, to a
    // history row, and the stored copies kept winning. Every notification already sitting in a
    // user's bell carries the answer its own version of the code produced, so any change to the
    // rules is invisible to every one of them, and the link stays wrong until it is dismissed
    // by hand. Deriving at render time means there is one rule and every entry follows it.
    //
    // The two record cases, which are the whole point of having this function. A category on
    // its own can only ever point at a list, and a list is a thing you have to search: being
    // told your deposit landed and then being dropped on a page where the row is one of many is
    // the same as not being told which row.
    //
    // The destination is the *history row*, not the record's own page, and that is a deliberate
    // choice in the other direction. The history list is where a person goes to see their money
    // in context -- what else happened, what the balance did -- and it can offer the receipt from
    // there. Sending them straight to a receipt answers a narrower question than the one they
    // had, and the record is then one link away rather than zero.
    const record = depositId ?? withdrawalId ?? recordId;
    if (category === 'deposit' && record) {
        return { href: `/account/history/deposits#${historyRowId('deposit', record)}`, label: 'View in history' };
    }
    // A deposit that failed or expired writes no ledger row, so there is no history row to scroll
    // to and the same link would land on a page with nothing on it. The receipt is the one place
    // that can show what went wrong and when. This is a separate category on the wire rather than a
    // flag on the same one so that a stored `href` cannot quietly take priority over the derivation
    // above, which is the bug this function exists to prevent.
    if (category === 'deposit_failed' && record) {
        return { href: `/receipt/deposit/${encodeURIComponent(record)}`, label: 'View receipt' };
    }
    // All withdrawal stages link to the same history row. Grouped rather than written out
    // three times because the three categories exist only to stop the dedup index swallowing one
    // stage behind another, and the moment they are listed separately someone will "simplify"
    // them back to one -- which reintroduces a notification that silently never appears.
    if (record && (category === 'withdrawal'
        || category === 'withdrawal_requested'
        || category === 'withdrawal_processing'
        || category === 'withdrawal_sending'
        || category === 'withdrawal_confirming'
        || category === 'withdrawal_paid'
        || category === 'withdrawal_failed')) {
        return { href: `/account/history/withdrawals#${historyRowId('withdrawal', record)}`, label: 'View in history' };
    }
    // Deposit progress stages link to the deposit receipt. They now have a real row from the
    // detection callback onward, so the receipt can show the address, transaction hash and
    // current stage before the balance moves.
    if (record && (category === 'deposit_pending'
        || category === 'deposit_processing'
        || category === 'deposit_detected'
        || category === 'deposit_chain_confirmed')) {
        return { href: `/receipt/deposit/${encodeURIComponent(record)}`, label: 'View deposit' };
    }
    // The caller's own href, for a case that genuinely is not a record link: a rejected deposit
    // writes no ledger row, so there is nothing in the history list to scroll to and the receipt
    // is the only page that can show what went wrong. Checked after the record so it is a
    // deliberate choice for that case rather than a way for a stale value to win.
    if (href) return { href, label: 'View details' };
    return NOTIFICATION_TARGETS[category] || null;
}

/**
 * The DOM id of a history row, for one kind of record and id.
 *
 * The one place this string is built. It appears in a notification's `href` and in the id the
 * history list puts on the row it describes, and those two have to agree exactly -- a mismatch is
 * a link to a fragment that matches nothing, which scrolls nowhere and looks like the page is
 * broken. Keeping the format behind one function is what stops a change to one side from
 * silently orphaning every notification already stored in a user's bell.
 */
function historyRowId(kind, id) {
    return `history-${String(kind || '').replace(/[^a-z-]/g, '')}-${encodeURIComponent(String(id ?? ''))}`;
}

/**
 * A brief notice, anchored top-right on desktop and above the action bar on a phone.
 *
 * Four behaviours here that are not obvious from the call sites:
 *
 * - An error stays until it is dismissed. Every toast had a 4.5 second life, including the
 *   ones saying a deposit failed or a withdrawal was refused. A message about money that
 *   disappears before it is read is not a message, and the user's response to it -- the
 *   thing they were supposed to do next -- was gone with it.
 * - Hovering or focusing the toast stops the countdown. A toast that removes itself while
 *   the pointer is on it, or while a screen reader is inside it, is WCAG 2.2.1 timing that
 *   cannot be adjusted -- and the fix is to pause rather than to extend, which also means
 *   the remaining time is still there when the pointer leaves.
 * - The oldest is dropped when there are more than `MAX_VISIBLE_TOASTS`. Dropped, not
 *   queued: a queued toast fires minutes later about something that has been resolved.
 * - A toast with somewhere to go is a real control, and one without stays a plain card.
 *
 * On that last point. The whole clickable area is a `<button>`, not the toast div with a click
 * handler: this codebase has been bitten twice by a control that was reachable, looked right,
 * and did nothing, and once more by a `div` acting as a button, so the rule here is that
 * anything clickable is a real element with a role the browser and a screen reader already
 * understand. That gets keyboard activation, focus, and the accessible name for free, and the
 * only thing it costs is that the markup nests differently than the old one.
 *
 * A toast with no target keeps `role="status"` and stays put. Adding a button that navigates
 * nowhere would be worse than not looking clickable, so `null` is a real answer here.
 */
let toastDialogHost = null;
let openDialogStack = [];

/**
 * The modal that a toast should be painted inside, if any.
 *
 * Modal dialogs are always top layer, and in Chromium they stay above a popover even if
 * the popover is hidden and re-shown afterwards. Re-promoting was therefore not enough:
 * the dialog's backdrop still received the click aimed at the toast's X. Moving the toast
 * host *inside* the open dialog puts it in the same top-layer subtree as the dialog, and
 * a fixed-position child of that subtree paints above the dialog panel and its backdrop.
 *
 * The stack is maintained from `toggle` and the `open` attribute observer because DOM
 * order is not top-layer order once more than one dialog has been opened. A fallback scan
 * catches a dialog that was already open before this script started.
 */
function topOpenDialog() {
    for (const dialog of document.querySelectorAll('dialog[open]')) {
        if (!openDialogStack.includes(dialog)) openDialogStack.push(dialog);
    }
    openDialogStack = openDialogStack.filter((dialog) => dialog.isConnected && dialog.open);
    return openDialogStack[openDialogStack.length - 1] || null;
}

function releaseToastRegion() {
    if (!toastRegion || !toastDialogHost) return;
    toastDialogHost = null;
    if (toastRegion.parentElement !== document.body) document.body.appendChild(toastRegion);
}

/**
 * Hosts the toast region in the top dialog, or returns false when there is no dialog.
 * The popover attribute is removed while hosted: a fixed child of the dialog needs no
 * top-layer promotion of its own, and leaving the popover open inside the dialog can
 * create a second hit-testing layer that the dialog does not expect.
 */
function hostToastRegionInDialog() {
    const dialog = topOpenDialog();
    if (!dialog) {
        releaseToastRegion();
        return false;
    }
    if (toastDialogHost !== dialog || toastRegion.parentElement !== dialog) {
        try {
            if (typeof toastRegion.hidePopover === 'function' && toastRegion.matches(':popover-open')) {
                toastRegion.hidePopover();
            }
        } catch {}
        toastRegion.removeAttribute('popover');
        dialog.appendChild(toastRegion);
        toastDialogHost = dialog;
    }
    return true;
}

function promoteToastRegion() {
    if (!toastRegion) return;
    if (hostToastRegionInDialog()) return;
    try {
        if (!toastRegion.hasAttribute('popover')) {
            toastRegion.setAttribute('popover', 'manual');
        }
        if (typeof toastRegion.showPopover === 'function') {
            if (toastRegion.matches(':popover-open')) {
                toastRegion.hidePopover();
            }
            toastRegion.showPopover();
        }
    } catch {}
}

function hideToastRegionIfEmpty() {
    if (!toastRegion) return;
    if (toastRegion.querySelectorAll('.toast').length > 0) return;
    releaseToastRegion();
    try {
        if (typeof toastRegion.hidePopover === 'function' && toastRegion.matches(':popover-open')) {
            toastRegion.hidePopover();
        }
    } catch {}
}

/**
 * Watches every route by which a dialog changes state, then re-homes the toast. Both
 * signals are needed: `toggle` is direct and the attribute observer catches dialogs that
 * are created and opened dynamically by other modules.
 */
function watchToastLayering() {
    if (!toastRegion) return;
    let scheduled = false;
    const sync = (dialog) => {
        if (!(dialog instanceof HTMLDialogElement)) return;
        if (dialog.open) {
            openDialogStack = openDialogStack.filter((entry) => entry !== dialog);
            openDialogStack.push(dialog);
        } else {
            openDialogStack = openDialogStack.filter((entry) => entry !== dialog);
        }
        if (scheduled) return;
        scheduled = true;
        requestAnimationFrame(() => {
            scheduled = false;
            if (toastRegion.querySelector('.toast')) promoteToastRegion();
            else releaseToastRegion();
        });
    };

    document.addEventListener('toggle', (event) => sync(event.target), true);

    if (typeof MutationObserver !== 'function') return;
    const observer = new MutationObserver((records) => {
        for (const record of records) {
            if (record.target instanceof HTMLDialogElement) sync(record.target);
        }
    });
    observer.observe(document.body, {
        subtree: true,
        attributes: true,
        attributeFilter: ['open']
    });
}

watchToastLayering();

function showToast(title, message, { tone = 'info', duration = 4500, category = null, href = null, depositId = null, withdrawalId = null } = {}) {
    if (!toastRegion) return;
    // Checked after the region guard so a page with no toast region still records nothing,
    // and before the counter is incremented so a suppressed toast does not burn an id and
    // leave a gap in the sequence the DOM ids are built from.
    if (toastAlreadyShown(String(title || ''), String(message || ''))) return;

    // One announcement per withdrawal/deposit event, however many code paths see it.
    //
    // A returned withdrawal is observed three ways in the same poll: the withdrawal
    // list (status -> failed), the ledger (a refund row), and the server's own
    // notification. Each used to fire its own toast, so the reader got three at once.
    // Keyed on the record id and the event family, the first to show wins and the rest
    // collapse within a short window. Genuine later stages (submitted -> paid) are
    // minutes apart and are not affected.
    const eventKey = eventToastKey(category, { withdrawalId, depositId });
    if (eventKey && eventToastRecentlyShown(eventKey)) return;

    const id = ++toastCount;
    const persistent = tone === 'error';
    const target = notificationTarget({ category, href, depositId, withdrawalId });

    const toast = document.createElement('div');
    toast.className = `toast is-${tone}`;
    toast.dataset.id = id;
    toast.setAttribute('role', 'status');
    toast.setAttribute('aria-live', 'polite');
    // The animation reads this custom property, and so does the pause below -- which is why
    // the duration has to live on the element rather than only in the timeout.
    toast.style.setProperty('--toast-duration', `${duration / 1000}s`);
    // The category is on the element so the stylesheet can give a deposit-progress toast its
    // own treatment (a scanning ring while pending, a solid check when credited) without the
    // JavaScript carrying a class name for every stage.
    if (category) toast.dataset.category = String(category);

    const stage = TOAST_STAGES[String(category || '')] || null;
    const body = `
        <span class="toast-icon" aria-hidden="true">${TOAST_ICONS[tone] || TOAST_ICONS.info}</span>
        <div class="toast-body">
            <div class="toast-head">
                <div class="toast-title">${escapeHtml(title)}</div>
                ${stage ? `<span class="toast-stage is-${stage.tone}">${escapeHtml(stage.label)}</span>` : ''}
            </div>
            ${message ? `<div class="toast-message">${escapeHtml(message)}</div>` : ''}
        </div>
    `;

    if (target) {
        // The label is appended as a separate line rather than folded into the title, so the
        // title still reads as the sentence it is. A title that ended in "View transactions"
        // would be read by a screen reader as one long claim about money.
        toast.classList.add('is-link');
        toast.innerHTML = `
            <button class="toast-action" type="button">
                ${body}
                <span class="toast-action-label">${escapeHtml(target.label)}</span>
            </button>
            <button class="toast-close" type="button" aria-label="Dismiss notification">&times;</button>
        `;
        // Activating the toast dismisses it first. Without that the old one stays on screen
        // for the rest of its timer over the page it just navigated to, and on a slow
        // connection the user lands on the destination and then watches a message about the
        // thing they just clicked fade out.
        toast.querySelector('.toast-action').addEventListener('click', () => {
            dismissToast(id);
            followNotificationTarget(target.href);
        });
    } else {
        toast.innerHTML = `
            ${body}
            <button class="toast-close" type="button" aria-label="Dismiss notification">&times;</button>
        `;
    }

    // A toast can end up inside the open dialog's subtree, so pointer events must stop here
    // as well: without this a click on the toast's padding bubbles to the dialog's
    // click-outside handler and closes the UI the notification is describing.
    toast.addEventListener('pointerdown', (event) => event.stopPropagation());
    toast.addEventListener('click', (event) => event.stopPropagation());
    toast.querySelector('.toast-close').addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        dismissToast(id);
    });

    // Append before hosting so a dialog that opens between these two lines still gets the
    // toast in its subtree, with the close button already wired.
    toastRegion.appendChild(toast);
    promoteToastRegion();

    // Trimmed after appending, so the count includes the one just shown and the toast that
    // goes is always the oldest rather than the newest.
    const visible = [...toastRegion.querySelectorAll('.toast:not(.is-leaving)')];
    for (const stale of visible.slice(0, Math.max(0, visible.length - MAX_VISIBLE_TOASTS))) {
        dismissToast(Number(stale.dataset.id));
    }

    if (persistent) {
        // No timeout. The close button is the only way out, which is the point.
        return id;
    }

    let remaining = duration;
    let elapsed = 0;
    let startedAt = Date.now();
    let timer = null;

    const stopCountdown = () => {
        if (timer === null) return;
        clearTimeout(timer);
        timer = null;
        elapsed += Date.now() - startedAt;
    };
    const startCountdown = () => {
        if (timer !== null || remaining <= 0) return;
        startedAt = Date.now();
        timer = setTimeout(() => {
            timer = null;
            dismissToast(id);
        }, remaining);
    };

    for (const event of ['mouseenter', 'focusin']) toast.addEventListener(event, stopCountdown);
    for (const event of ['mouseleave', 'focusout']) toast.addEventListener(event, startCountdown);

    // The visible bar is driven by the same remaining time as the timeout, so the bar does
    // not keep draining while the toast is being read.
    const syncBar = () => {
        const left = Math.max(0, remaining - (timer === null ? 0 : Date.now() - startedAt));
        toast.style.setProperty('--toast-progress', `${Math.max(0, left / duration)}`);
    };
    const barTimer = setInterval(syncBar, 100);

    startCountdown();
    // Cleared when the toast goes, whether by its own timeout or by being dismissed early.
    const originalRemove = toast.remove.bind(toast);
    toast.remove = () => {
        clearInterval(barTimer);
        stopCountdown();
        originalRemove();
    };

    return id;
}

function dismissToast(id) {
    const toast = toastRegion.querySelector(`.toast[data-id="${id}"]`);
    if (!toast) return;
    toast.classList.add('is-leaving');
    setTimeout(() => {
        toast.remove();
        hideToastRegionIfEmpty();
    }, 200);
}

/**
 * Shows an info dialog with a title and message, returns a promise that resolves
 * when the user clicks OK.
 */
function showInfoDialog(title, message) {
    return new Promise((resolve) => {
        const dialog = document.createElement('dialog');
        dialog.className = 'dialog dialog-info';
        dialog.innerHTML = `
            <div class="dialog-panel">
                <div class="dialog-heading">
                    <h2>${escapeHtml(title)}</h2>
                    <button type="button" class="icon-button" aria-label="Close">${'×'}</button>
                </div>
                <div class="dialog-body">
                    <p>${escapeHtml(message)}</p>
                </div>
                <div class="dialog-actions">
                    <button type="button" class="button button-accent" data-action="ok">OK</button>
                </div>
            </div>
        `;
        
        document.body.appendChild(dialog);
        dialog.showModal();
        
        const closeBtn = dialog.querySelector('.icon-button');
        const okBtn = dialog.querySelector('[data-action="ok"]');
        
        const cleanup = () => {
            dialog.close();
            dialog.remove();
        };
        
        const onClose = () => {
            cleanup();
            resolve(false);
        };
        
        const onOk = () => {
            cleanup();
            resolve(true);
        };
        
        closeBtn.addEventListener('click', onClose);
        okBtn.addEventListener('click', onOk);
        dialog.addEventListener('close', onClose);
    });
}

/**
 * Shows a dialog asking for a 6-digit code, returns the code or null if cancelled.
 */
function showCodeInputDialog(message) {
    return new Promise((resolve) => {
        const dialog = document.createElement('dialog');
        dialog.className = 'dialog dialog-code-input';
        dialog.innerHTML = `
            <div class="dialog-panel">
                <div class="dialog-heading">
                    <h2>Verify your email</h2>
                    <button type="button" class="icon-button" aria-label="Close">${'×'}</button>
                </div>
                <div class="dialog-body">
                    <p>${escapeHtml(message)}</p>
                    <div class="code-input-group">
                        <input type="text" id="code-input" maxlength="6" pattern="\d{6}" inputmode="numeric" autocomplete="one-time-code" placeholder="000000" aria-label="6-digit code">
                    </div>
                </div>
                <div class="dialog-actions">
                    <button type="button" class="button button-light" data-action="cancel">Cancel</button>
                    <button type="button" class="button button-accent" data-action="submit">Verify</button>
                </div>
            </div>
        `;
        
        document.body.appendChild(dialog);
        dialog.showModal();
        
        const closeBtn = dialog.querySelector('.icon-button');
        const cancelBtn = dialog.querySelector('[data-action="cancel"]');
        const submitBtn = dialog.querySelector('[data-action="submit"]');
        const codeInput = dialog.querySelector('#code-input');
        
        // Auto-focus and format input
        setTimeout(() => codeInput.focus(), 100);
        codeInput.addEventListener('input', (e) => {
            e.target.value = e.target.value.replace(/\D/g, '').slice(0, 6);
        });
        
        const cleanup = () => {
            dialog.close();
            dialog.remove();
        };
        
        const onCancel = () => {
            cleanup();
            resolve(null);
        };
        
        const onSubmit = () => {
            const code = codeInput.value.trim();
            if (code.length === 6 && /^\d{6}$/.test(code)) {
                cleanup();
                resolve(code);
            } else {
                codeInput.focus();
            }
        };
        
        closeBtn.addEventListener('click', () => {
            cleanup();
            resolve(null);
        });
        cancelBtn.addEventListener('click', () => {
            cleanup();
            resolve(null);
        });
        submitBtn.addEventListener('click', onSubmit);
        codeInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') onSubmit();
        });
        dialog.addEventListener('close', () => {
            cleanup();
            resolve(null);
        });
    });
}
const NOTIFICATIONS_LIMIT = 50;
/** Recently pushed notifications, used to collapse one event that arrived twice. */
const notificationDedupe = new Map();
const NOTIFICATION_DEDUPE_MS = 10000;
const NOTIFICATION_DEDUPE_LIMIT = 50;

// Per-event toast/notification collapse.
//
// A single withdrawal or deposit event is observed by several code paths in the same
// poll (the history list, the ledger, and the server's stored notification). Without a
// shared key each path announced it, so a returned withdrawal produced three toasts at
// once. Keyed on the record id and event family, the first announcement wins and the
// rest collapse within this window. Real stage changes (submitted -> paid) are minutes
// apart and pass through.
const EVENT_TOAST_COOLDOWN_MS = 6000;
const recentEventToastAt = new Map(); // 'w:<id>' | 'd:<id>' -> timestamp

/** The collapse key for a withdrawal/deposit event, or null if it is not one.
 *  The stage (category) is part of the key so a real progression
 *  (requested -> processing -> confirming -> paid) is NOT collapsed, while the
 *  several code paths that report the SAME stage collapse to one. */
function eventToastKey(category, { withdrawalId = null, depositId = null } = {}) {
    const cat = String(category || '').toLowerCase();
    if (cat.startsWith('withdrawal') && withdrawalId != null && withdrawalId !== '') return `w:${withdrawalId}:${cat}`;
    if (cat.startsWith('deposit') && depositId != null && depositId !== '') {
        // Detection and blockchain confirmation can arrive seconds apart. They still both belong
        // in the bell, but two toasts in that window read as a burst, so the two progress stages
        // share one collapse key. The credited state keeps its own key and is always shown.
        const stage = cat === 'deposit_detected' || cat === 'deposit_chain_confirmed' ? 'progress' : cat;
        return `d:${depositId}:${stage}`;
    }
    return null;
}

/**
 * Records that `key` was just announced and returns true when it was announced too
 * recently, so the caller should suppress this duplicate.
 */
function eventToastRecentlyShown(key) {
    if (!key) return false;
    const now = Date.now();
    const last = recentEventToastAt.get(key);
    if (last !== undefined && now - last < EVENT_TOAST_COOLDOWN_MS) return true;
    recentEventToastAt.set(key, now);
    if (recentEventToastAt.size > 200) {
        for (const [k, t] of recentEventToastAt) {
            if (now - t >= EVENT_TOAST_COOLDOWN_MS) recentEventToastAt.delete(k);
        }
    }
    return false;
}

/**
 * Shape version for a stored notification.
 *
 * Bumped whenever what a notification records about its destination changes. It exists because
 * the entries in `localStorage` outlive the code that wrote them, and an entry written before a
 * rule change holds a cached answer that is now wrong -- and, for the ones below, cannot be
 * repaired at all.
 */
const NOTIFICATION_SHAPE_VERSION = 2;

function loadNotifications() {
    try {
        const raw = window.localStorage.getItem(NOTIFICATIONS_KEY);
        const parsed = raw ? JSON.parse(raw) : [];
        if (!Array.isArray(parsed)) return [];
        // Anything without the current shape is dropped rather than migrated.
        //
        // These are the entries written before a notification recorded *which* record it was
        // about. They stored a pre-resolved `href` -- `/account` -- and no id, so there is
        // nothing in the entry from which the real destination can be recovered: the id was
        // never written, and guessing one would produce a link to an arbitrary transaction. So
        // the choice is a link known to be wrong, kept until dismissed by hand, or no link at
        // all. Dropping is the better of the two, and the entries are a convenience list with no
        // financial meaning -- every one of them names something that is still in the history
        // list and on its receipt.
        return parsed.filter((entry) => entry && Number(entry.v) === NOTIFICATION_SHAPE_VERSION);
    } catch {
        return [];
    }
}

function saveNotifications(list) {
    try {
        window.localStorage.setItem(NOTIFICATIONS_KEY, JSON.stringify(list.slice(-NOTIFICATIONS_LIMIT)));
    } catch {
        // Storage full or unavailable. The in-memory version still works for this tab.
    }
}

let notificationStore = loadNotifications();

/**
 * Replaces the whole list, and repaints the bell from it.
 *
 * The one place `notificationStore` is assigned. The load path and the live poll both end here
 * because they bring the same list by different routes -- a fetch on open, and the payload on
 * every update -- and two assignments in two places is how a notification appears in one and not
 * the other. The store is still written to `localStorage` so a reload before the first fetch
 * lands has something to show rather than an empty bell.
 */
function replaceNotifications(list) {
    // Normalised through `map` rather than assigned straight in, so a row from the server and a
    // row written by this tab are the same shape before either is painted. The server sends
    // `read` as a boolean and the tab may hold one written before a version bump; assigning
    // either straight through means the bell reads two shapes.
    //
    // `v` is stamped on the way in, and that is load-bearing rather than tidiness: `loadNotifications`
    // drops anything whose shape version is not this one, so a server row stored unstamped is
    // filtered out on the next load and the bell empties itself every time the API was what
    // filled it. Which is exactly what happened before the stamp existed.
    notificationStore = list.map((entry) => ({
        ...entry,
        read: Boolean(entry?.read),
        v: NOTIFICATION_SHAPE_VERSION
    })).slice(-NOTIFICATIONS_LIMIT);
    try {
        window.localStorage.setItem(NOTIFICATIONS_KEY, JSON.stringify(notificationStore));
    } catch {
        // Storage full or unavailable. The in-memory version still works for this tab, which is
        // the whole reason the store is an array as well.
    }
    renderNotificationBell();
}

/**
 * Fills the bell from the server.
 *
 * The server's list is authoritative and replaces whatever is in the tab rather than being merged
 * into it. A deposit credited while the tab was closed has to appear; keeping the local copy as
 * well would leave the bell showing a record of something that has since been read on another
 * device, which is the state a bell cannot recover from on its own.
 */
async function hydrateNotifications() {
    if (!getSessionToken()) return;
    try {
        const response = await fetch('/api/user/notifications', {
            headers: authHeaders(),
            cache: 'no-store'
        });
        // A failure leaves the local store alone. A cleared bell is worse than a stale one: the
        // tab still knows what happened before the request went out, and an empty bell tells the
        // reader their history has been emptied rather than that this request failed.
        if (!response.ok) return;
        const body = await response.json();
        const list = body.notifications || body.rows || [];
        replaceNotifications(list);
    } catch (error) {
        // Non-fatal, and deliberately silent. Whatever the tab already had is still on screen, and
        // the next live update brings the server's list anyway. An expired session is handled by
        // the shared path rather than here.
    }
}

/**
 * Follows a notification's destination, including when it is the page already open.
 *
 * `location.assign` to the URL you are already on is not a no-op that the reader can see as
 * "nothing moved" -- it is genuinely nothing. Same path, same fragment: no navigation, no
 * document load, no `hashchange`, because the fragment did not change. The list on screen is
 * never re-examined, so clicking the same notification twice leaves the second click with no
 * effect whatsoever, and if the first click arrived before the row was on the page there is
 * nothing on the page to recover to.
 *
 * Re-dispatching `hashchange` is the fix rather than a new event, because the page that consumes
 * it already listens for exactly that and already knows how to find and focus its rows. A second
 * event type would be a second path into that same code, and the two would drift.
 *
 * Harmless on a page with no such listener, which is the point of reusing the name rather than
 * importing anything.
 */
function followNotificationTarget(href) {
    if (!href) return;
    const current = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    if (current === href) {
        window.dispatchEvent(new Event('hashchange'));
        return;
    }
    window.location.assign(href);
}

/**
 * The server's copy of this notification, if it is one the server knows about.
 *
 * The bell used to be built entirely in this browser, which made every notification a property of
 * this tab: gone when it closed, absent on a phone, and read-state that disagreed between devices.
 * The record now lives in the database, so a locally-announced event is written back to it and the
 * list is rehydrated from the API. Without this write-back the two halves would disagree -- the
 * server's list would only ever hold what the server itself happened to observe, which is not the
 * same set, and a notification that appeared while this tab was open would be missing next time.
 *
 * Fire and forget, like every other notification write here. The entry is already in the local
 * store and already rendered, so a failed write costs persistence and nothing else; blocking the
 * render on a round trip would make the bell slower, which is the opposite of the point.
 *
 * The one thing that is not fire-and-forget is the id. A locally-created entry has a
 * client-side id (a timestamp plus a random suffix) that the server never issues, so a
 * dismiss or "mark read" on it -- both of which only send ids matching `/^\d+$/` to the
 * server -- silently did nothing durable. On the next load `hydrateNotifications` brought
 * the same row back from the database, which is the "it shows again after a reload" bug.
 * Adopting the server's id the moment the write returns is what makes a dismiss or a read
 * stick: the entry in the store and the row in the database become the same id, so the
 * delete and the read target a row that exists.
 */
function persistNotification(entry) {
    const token = getSessionToken();
    if (!token) return;

    const recordId = entry.recordId;
    // Nothing to deduplicate against without one, and a notification with no record is one the
    // server's partial unique index does not cover, so writing it would risk a duplicate every
    // time. Money events all have one; the session-expiry warning is the counterexample and is
    // deliberately not written.
    if (recordId === null || recordId === undefined || entry.category === 'session') return;

    fetch(`/api/user/notifications`, {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json'
        },
        body: JSON.stringify({
            category: entry.category,
            tone: entry.tone,
            title: entry.title,
            message: entry.message,
            href: entry.href,
            recordId: String(recordId)
        })
    }).then(async (response) => {
        // 409 is the server saying it already has this one, which is the expected outcome when the
        // webhook and this tab both noticed the same event. Not an error worth surfacing.
        if (response.ok || response.status === 409) {
            // The server's row, whether it just created it (201) or already had it (200/409).
            // Adopting its id ties the local entry to the durable row so a later dismiss or
            // read reaches the database instead of dying on a client-side id.
            const saved = await response.json().catch(() => null);
            if (saved && saved.id !== null && saved.id !== undefined) {
                adoptNotificationId(entry.id, saved);
            }
            return;
        }
        if (response.status === 401) return;
        const body = await response.json().catch(() => ({}));
        console.warn('Could not save notification to the server:', body.error || response.status);
    }).catch(() => {
        // Offline, or the tab was closed mid-request. The local copy stands.
    });
}

/**
 * Points a locally-created store entry at the server's row.
 *
 * Matches on the client-side id the entry was pushed with, then rewrites that entry to
 * carry the server's id and read-state. Without this the bell and the database hold two
 * rows for one event with different ids, and only the database one survives a reload.
 */
function adoptNotificationId(localId, saved) {
    let changed = false;
    notificationStore = notificationStore.map((item) => {
        if (String(item.id) !== String(localId)) return item;
        changed = true;
        return {
            ...item,
            id: String(saved.id),
            read: Boolean(saved.read),
            readAt: saved.readAt ?? item.readAt ?? null,
            timestamp: saved.timestamp ?? item.timestamp,
            v: NOTIFICATION_SHAPE_VERSION
        };
    });
    if (!changed) return;
    saveNotifications(notificationStore);
    renderNotificationBell();
    if (notificationDropdown && !notificationDropdown.hidden) renderNotificationList();
}

function pushNotification({ title, message, tone = 'info', href = null, category = null, depositId = null, withdrawalId = null }) {
    // Collapse an event that arrived twice, and only that.
    //
    // The key is the whole notification, not the title. The previous key was the title alone
    // inside a three-second window, which failed in both directions at once: two different
    // withdrawals of the same amount failing together shared a title, so the second was
    // silently discarded and the user was never told their money had failed twice; and the same
    // event arriving four seconds apart passed straight through, because the window had closed
    // and nothing was recording that it had already been announced.
    //
    // Keyed on all three fields, two genuinely different notifications never collide however
    // close together they land, and one event delivered by two code paths in the same tick
    // still collapses to a single bell entry.
    const dedupeKey = `${category || ''} ${title} ${message}`;
    const now = Date.now();

    // Same per-event collapse as `showToast`, so the bell does not get a second copy
    // of an event the toast already announced (or vice versa).
    const eventKey = eventToastKey(category, { withdrawalId, depositId });
    if (eventKey && eventToastRecentlyShown(eventKey)) {
        return;
    }

    const previous = notificationDedupe.get(dedupeKey);
    if (previous !== undefined && now - previous < NOTIFICATION_DEDUPE_MS) {
        return;
    }
    notificationDedupe.set(dedupeKey, now);
    // Pruned on write rather than by a `setTimeout` per notification. A timer per push is a
    // live handle that outlives the entry it exists to clear, and the map would only ever be
    // trimmed if the tab kept running. Entries older than the window are worthless, so the
    // oldest are dropped whenever a new one arrives.
    while (notificationDedupe.size > NOTIFICATION_DEDUPE_LIMIT) {
        const oldest = notificationDedupe.keys().next();
        if (oldest.done) break;
        if (now - notificationDedupe.get(oldest.value) >= NOTIFICATION_DEDUPE_MS) {
            notificationDedupe.delete(oldest.value);
            continue;
        }
        break;
    }

    const entry = {
        id: Date.now() + Math.random(),
        title,
        message,
        tone,
        href,
        category,
        // The record this notification is about, stored so the bell can resolve the same
        // destination the toast did. The id rather than a resolved url, because a url resolved
        // at push time is frozen against whatever the rules were at that moment and then goes
        // stale silently -- see `notificationTarget`.
        recordId: depositId ?? withdrawalId ?? null,
        v: NOTIFICATION_SHAPE_VERSION,
        read: false,
        timestamp: Date.now()
    };
    notificationStore.push(entry);
    saveNotifications(notificationStore);
    persistNotification(entry);
    renderNotificationBell();
    if (notificationDropdown && !notificationDropdown.hidden) {
        renderNotificationList();
    }
    // Sounded here rather than at each caller.
    //
    // Every caller that raises a notification is a caller that can forget the sound: there were
    // four, and the one that gets forgotten is the one nobody notices until a reader says
    // deposits stopped making a noise. One place, so it cannot be left out.
    //
    // Throttled, because a burst of events -- several deposits confirming together, or a
    // withdrawal that was returned and then failed -- used to fire a chord of overlapping
    // chimes. The toasts are staggered through the queue; the sound is one chime for the
    // burst, and the next event a beat later is heard on its own.
    playNotificationSoundThrottled();
}

let lastNotificationSoundAt = 0;
const NOTIFICATION_SOUND_THROTTLE_MS = 900;
function playNotificationSoundThrottled() {
    const now = Date.now();
    if (now - lastNotificationSoundAt < NOTIFICATION_SOUND_THROTTLE_MS) return;
    lastNotificationSoundAt = now;
    playNotificationSound();
}

function markNotificationRead(id) {
    notificationStore = notificationStore.map((n) =>
        n.id === id ? { ...n, read: true } : n
    );
    saveNotifications(notificationStore);
    persistReadState([id]);
}

function markAllNotificationsRead() {
    notificationStore = notificationStore.map((n) => ({ ...n, read: true }));
    saveNotifications(notificationStore);
    // Every id, so locally-originated entries that were never persisted simply fail to match and
    // the server is asked about the ones it issued.
    persistReadState(notificationStore.map((n) => n.id));
    renderNotificationList();
    renderNotificationBell();
}

/**
 * Tell the server that these notifications are read.
 *
 * Local first, always. The reader clicked "mark all read" and the list has to reflect that in this
 * frame; waiting on a request to repaint is the lag this whole area is trying to remove. The
 * request goes out afterwards and its failure is not surfaced -- the next load rehydrates from the
 * server and would show them unread again, which is the correct outcome for a write that did not
 * happen, and much better than a button that appears not to work.
 *
 * Only ids the server issued are sent. A notification that came from the local store and was never
 * persisted has no server id, and asking to read it would be a guaranteed 404.
 */
function persistReadState(ids) {
    const token = getSessionToken();
    if (!token) return;
    const serverIds = ids.filter((id) => typeof id === 'string' && /^\d+$/.test(id));
    if (serverIds.length === 0) return;

    const send = (method, path) => fetch(path, {
        method,
        headers: { Authorization: `Bearer ${token}` }
    }).catch(() => {});

    if (serverIds.length === 1) {
        send('PUT', `/api/user/notifications/${encodeURIComponent(serverIds[0])}/read`);
    } else {
        send('PUT', '/api/user/notifications/read-all');
    }
}

function clearAllNotifications() {
    notificationStore = [];
    saveNotifications(notificationStore);
    // "Clear all" is a delete, not a read: the reader asked for these to be gone, and leaving the
    // rows server-side would make the next load put the same list straight back.
    const token = getSessionToken();
    if (token) fetch('/api/user/notifications', { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } }).catch(() => {});
    if (notificationDropdown && !notificationDropdown.hidden) renderNotificationList();
    renderNotificationBell();
}

function dismissNotification(id) {
    notificationStore = notificationStore.filter((n) => n.id !== id);
    saveNotifications(notificationStore);
    const token = getSessionToken();
    if (token && typeof id === 'string' && /^\d+$/.test(id)) {
        fetch(`/api/user/notifications/${encodeURIComponent(id)}`, {
            method: 'DELETE',
            headers: { Authorization: `Bearer ${token}` }
        }).catch(() => {});
    }
    if (notificationDropdown && !notificationDropdown.hidden) renderNotificationList();
    renderNotificationBell();
}

function unreadCount() {
    return notificationStore.filter((n) => !n.read).length;
}

function renderNotificationBell() {
    const bell = document.getElementById('notification-bell');
    const count = document.getElementById('notification-count');
    if (!bell || !count) return;

    // The bell is a session control: it ships `hidden`, and `syncAccountControls` reveals it
    // once there is a session to show notifications for. This function runs after every change to
    // the store -- which is after `initNotifications`, which is after `syncAccountControls` -- and
    // it used to set `hidden = false` on both of its branches, so the last word belonged to it and
    // a signed-out visitor was given a bell over an empty list. On a page whose header shows the
    // bell that is a control with nothing behind it; on the pages with an action bar the header
    // copy is `display: none` on a phone but not on a desktop, so it showed there too.
    if (!getSessionToken()) {
        bell.hidden = true;
        count.hidden = true;
        return;
    }

    const countValue = unreadCount();
    if (countValue > 0) {
        bell.hidden = false;
        count.textContent = String(countValue > 99 ? '99+' : countValue);
        count.hidden = false;
    } else {
        bell.hidden = false;
        count.hidden = true;
    }

    // The action-bar bell carries its own badge element, and it was never written to. On a
    // phone the header bell is `display: none`, so this badge is the only unread count the
    // visitor could ever have seen -- and it stayed at its initial value of `0` and hidden.
    const mobileCount = document.getElementById('notification-count-mobile');
    if (mobileCount) {
        mobileCount.textContent = String(countValue > 99 ? '99+' : countValue);
        mobileCount.hidden = countValue === 0;
    }
}

function renderNotificationList() {
    const list = document.getElementById('notification-list');
    if (!list) return;

    const recent = [...notificationStore].reverse();
    if (recent.length === 0) {
        list.innerHTML = '<p class="notification-empty">No notifications yet.</p>';
        return;
    }

    list.innerHTML = '';
    const fragment = document.createDocumentFragment();
    for (const item of recent) {
        // Marked read on the way in, whether or not the row is a link. An unread row that
        // navigates away still has to be read -- otherwise reading it by following the link
        // leaves the badge claiming it was never seen.
        const target = notificationTarget({
            category: item.category,
            href: item.href,
            // The stored record, so a notification that was created before this tab opened
            // still resolves to its own receipt rather than falling back to the account list.
            recordId: item.recordId
        });
        if (!item.read) markNotificationRead(item.id);

        if (target) {
            // A real `<a>`, so the destination is in the DOM, middle-click and "open in new
            // tab" work, and the row is reachable by keyboard. It used to be a `div` with a
            // click handler and an `href` that nothing ever set, which is a control that
            // looked live, took focus as nothing, and navigated nowhere.
            const link = document.createElement('a');
            link.className = `notification-item is-${item.tone} ${item.read ? '' : 'unread'} is-link`;
            link.href = target.href;
            // Kept as a real link so the destination is in the DOM and middle-click and
            // "open in new tab" keep working, and intercepted for a plain left click for one
            // reason: a link to the page and fragment already open is a click with no effect at
            // all, and browsers are not consistent about firing `hashchange` for it. The handler
            // defers to the browser for every modified click, which is the same rule
            // `wireCopyLink` uses on the receipt pages.
            link.addEventListener('click', (event) => {
                if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
                event.preventDefault();
                event.stopPropagation();
                markNotificationRead(item.id);
                closeNotificationDropdown();
                followNotificationTarget(target.href);
            });
            link.innerHTML = `
                <span class="notification-item-icon" aria-hidden="true">${iconSvgFor(item)}</span>
                <div class="notification-item-content">
                    <div class="notification-item-title">${escapeHtml(item.title)}</div>
                    ${item.message ? `<div class="notification-item-message">${escapeHtml(item.message)}</div>` : ''}
                    <div class="notification-item-time">${formatTimeAgo(item.timestamp)}</div>
                </div>
                <span class="notification-item-go" aria-hidden="true">&rarr;</span>
            `;
            fragment.appendChild(link);
            continue;
        }

        const el = document.createElement('div');
        el.className = `notification-item is-${item.tone} ${item.read ? '' : 'unread'}`;
        el.innerHTML = `
            <span class="notification-item-icon" aria-hidden="true">${iconSvgFor(item)}</span>
            <div class="notification-item-content">
                <div class="notification-item-title">${escapeHtml(item.title)}</div>
                ${item.message ? `<div class="notification-item-message">${escapeHtml(item.message)}</div>` : ''}
                <div class="notification-item-time">${formatTimeAgo(item.timestamp)}</div>
            </div>
            <button type="button" class="notification-item-close" aria-label="Dismiss">&times;</button>
        `;
        const closeButton = el.querySelector('.notification-item-close');
        if (closeButton) closeButton.addEventListener('click', () => dismissNotification(item.id));
        fragment.appendChild(el);
    }
    list.appendChild(fragment);
}

/** The icon for a stored notification: its category first, then its tone. */
function iconSvgFor(item) {
    return NOTIFICATION_CATEGORY_ICONS[item.category] || TOAST_ICONS[item.tone] || TOAST_ICONS.info;
}

function formatTimeAgo(ts) {
    const date = new Date(ts);
    if (!date || Number.isNaN(date.getTime())) return 'unknown';
    const seconds = Math.round((Date.now() - date.getTime()) / 1000);
    if (seconds < 60) return 'now';
    const minutes = Math.round(seconds / 60);
    if (minutes < 60) return `${minutes}m ago`;
    const hours = Math.round(minutes / 60);
    return `${hours}h ago`;
}

const notificationDropdown = document.getElementById('notification-dropdown');

/**
 * There are two bells for one dropdown: the header bell, and the action-bar bell that the
 * stylesheet swaps in on narrow screens (`#notification-bell` becomes `display: none` and
 * `#notification-bell-mobile` becomes `display: flex`).
 *
 * Only the header bell was ever wired. The action-bar bell kept the `hidden` attribute from
 * the markup, had no click handler, and had its badge element never written to -- so on a
 * phone the visitor had no notification bell at all, and no unread count. Because the
 * header bell is still in the DOM (merely not displayed), the shared code below kept working
 * and nothing errored: the dropdown could be toggled, just never by anyone on a phone.
 *
 * Both are collected into one list so every state change applies to whichever one is
 * actually visible.
 */
const notificationBells = [
    document.getElementById('notification-bell'),
    document.getElementById('notification-bell-mobile')
].filter(Boolean);

/**
 * Wallet dropdown handling.
 */
const walletDropdown = document.getElementById('wallet-dropdown');
const walletTrigger = document.getElementById('header-wallet-btn');
const walletDropdownBalance = document.getElementById('wallet-dropdown-balance-amount');
const walletTabs = document.querySelectorAll('.wallet-dropdown-tab');
const walletTabPanels = {
    deposit: document.getElementById('wallet-tabpanel-deposit'),
    withdraw: document.getElementById('wallet-tabpanel-withdraw'),
    tip: document.getElementById('wallet-tabpanel-tip')
};
const walletDropdownBtns = document.querySelectorAll('.wallet-dropdown-btn');

function toggleWalletDropdown() {
    if (!walletDropdown || !walletTrigger) return;
    const isOpen = !walletDropdown.hidden;
    walletDropdown.hidden = isOpen;
    walletTrigger.setAttribute('aria-expanded', String(!isOpen));
    if (!isOpen) {
        announceHeaderPopover('wallet');
        updateWalletDropdownBalance();
    }
}

function closeWalletDropdown() {
    if (!walletDropdown || !walletTrigger) return;
    walletDropdown.hidden = true;
    walletTrigger.setAttribute('aria-expanded', 'false');
}

function updateWalletDropdownBalance() {
    if (!walletDropdownBalance) return;
    const balance = accountState.balance;
    walletDropdownBalance.textContent = Number.isFinite(balance) ? formatBalance(balance) : '--';
}

function switchWalletTab(tabName) {
    for (const [name, panel] of Object.entries(walletTabPanels)) {
        if (panel) panel.hidden = name !== tabName;
    }
    for (const tab of walletTabs) {
        const isActive = tab.dataset.tab === tabName;
        tab.classList.toggle('is-active', isActive);
        tab.setAttribute('aria-selected', String(isActive));
    }
}

function initWalletDropdown() {
    if (!walletDropdown || !walletTrigger) return;

    closeOnOtherHeaderPopover('wallet', closeWalletDropdown);

    // Update balance when it changes
    const originalPaintBalanceCluster = paintBalanceCluster;
    paintBalanceCluster = function(...args) {
        originalPaintBalanceCluster.apply(this, args);
        updateWalletDropdownBalance();
    };

    walletTrigger.addEventListener('click', (event) => {
        event.stopPropagation();
        toggleWalletDropdown();
    });

    // Tab switching
    for (const tab of walletTabs) {
        tab.addEventListener('click', () => {
            switchWalletTab(tab.dataset.tab);
        });
    }

    // Action buttons
    for (const btn of walletDropdownBtns) {
        btn.addEventListener('click', (event) => {
            event.stopPropagation();
            closeWalletDropdown();
            const action = btn.dataset.action;
            if (action === 'deposit') openDeposits();
            else if (action === 'withdraw') openWithdrawal();
            else if (action === 'tip') openTipDialog();
        });
    }

    // Close on outside click
    document.addEventListener('click', (event) => {
        if (!walletDropdown || walletDropdown.hidden) return;
        if (walletDropdown.contains(event.target)) return;
        if (walletTrigger === event.target || walletTrigger.contains(event.target)) return;
        closeWalletDropdown();
    });

    // View all link
    const viewAllLink = walletDropdown.querySelector('.wallet-dropdown-view-all');
    if (viewAllLink) {
        viewAllLink.addEventListener('click', (event) => {
            event.preventDefault();
            closeWalletDropdown();
            window.location.href = viewAllLink.href;
        });
    }
}

/**
 * One header panel open at a time.
 *
 * The header carries five popovers -- the balance menu, rewards, notifications, the account
 * menu and the wallet -- and each of them only knew how to close itself on an outside click.
 * Every one of their triggers stops propagation on its own click (without that, the outside
 * handler closes the panel on the click that opened it), so the guard never ran and two panels
 * stacked on top of each other: the rewards list behind the notification sheet, both anchored
 * to the same right edge. A single document event, announced by whichever panel is opening,
 * lets every other panel close without any of them knowing about the rest.
 */
const HEADER_POPOVER_EVENT = 'header-popover:open';

function announceHeaderPopover(name) {
    document.dispatchEvent(new CustomEvent(HEADER_POPOVER_EVENT, { detail: { name } }));
}

function closeOnOtherHeaderPopover(name, close) {
    document.addEventListener(HEADER_POPOVER_EVENT, (event) => {
        if (event.detail?.name === name) return;
        close();
    });
}

function toggleNotificationDropdown() {
    if (!notificationDropdown || notificationBells.length === 0) return;
    const isOpen = !notificationDropdown.hidden;
    notificationDropdown.hidden = isOpen;
    for (const bell of notificationBells) {
        bell.setAttribute('aria-expanded', String(!isOpen));
    }
    if (!isOpen) {
        announceHeaderPopover('notifications');
        renderNotificationList();
        markAllNotificationsRead();
    }
}

function closeNotificationDropdown() {
    if (!notificationDropdown || notificationBells.length === 0) return;
    notificationDropdown.hidden = true;
    for (const bell of notificationBells) {
        bell.setAttribute('aria-expanded', 'false');
    }
}

function initNotifications() {
    renderNotificationBell();

    // Opening any other header panel closes this one (see `announceHeaderPopover`).
    closeOnOtherHeaderPopover('notifications', closeNotificationDropdown);

    // Pull the server's list in the background. Deliberately after the first render rather than
    // instead of it: the local store is painted immediately so the bell is never blank while a
    // request is in flight, and then the server's copy replaces it once it arrives. Waiting for the
    // request before the first render would put a network round trip in front of the header.
    hydrateNotifications();

    for (const bell of notificationBells) {
        bell.addEventListener('click', (event) => {
            event.stopPropagation();
            toggleNotificationDropdown();
        });
    }

    document.addEventListener('click', (event) => {
        if (!notificationDropdown || notificationDropdown.hidden) return;
        if (notificationDropdown.contains(event.target)) return;
        // A click on either bell is the toggle's own click, already stopped above. Without
        // this the outside-click handler would immediately close the dropdown the bell had
        // just opened, which reads as a bell that does nothing.
        if (notificationBells.some((bell) => bell === event.target || bell.contains(event.target))) return;
        closeNotificationDropdown();
    });

    document.getElementById('notification-mark-all')?.addEventListener('click', (event) => {
        event.stopPropagation();
        markAllNotificationsRead();
    });

    document.getElementById('notification-clear-all')?.addEventListener('click', (event) => {
        event.stopPropagation();
        clearAllNotifications();
    });

    // Initialize wallet dropdown
    initWalletDropdown();
}

function escapeHtml(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}
// Convenience wrappers matching the events that need them.
//
// Each one passes the same `category` to the toast and to the bell. They used to pass it only
// to the bell, which is why clicking a notification in the bell navigated nowhere: the store
// had an `href` field and a `window.location.assign` behind it, and nothing ever filled it in.
// The category is now the single thing that decides where a notice goes, and it is set on both
// halves so a toast and its bell entry cannot point at different pages.

function notifyDepositConfirmed(item) {
    const title = 'Deposit credited';
    // The amount that actually arrived, in the asset that was sent, whenever the provider
    // recorded it. The USD credit is still shown as the spendable balance, but the notice must
    // not turn 0.0042 BTC into "$310.00 BTC" or imply a different coin was deposited.
    const coin = String(item.pay_currency || item.asset_code || item.currency_code || '').toUpperCase();
    const coinAmount = Number(item.actually_paid ?? item.pay_amount);
    const message = coin && Number.isFinite(coinAmount) && coinAmount > 0
        ? `${coinAmount} ${coin} added — ${formatBalance(item.amount)} credited to your balance.`
        : `${formatBalance(item.amount)} ${item.currency_code || 'USD'} added to your balance.`;
    // The record, not a pre-resolved url: the bell resolves it through the same
    // `notificationTarget` the toast does, so there is one rule and not two copies of it.
    queueToast({ title, message, tone: 'success', category: 'deposit', depositId: item.id ?? null });
    pushNotification({
        title,
        message,
        tone: 'success',
        category: 'deposit',
        depositId: item.id ?? null
    });
}

/**
 * Announces a deposit that will not be credited.
 *
 * The one notification that links to the receipt rather than to the history list, and the reason
 * is not a preference. A credit writes a row to `balance_transactions` and a failure writes
 * none -- no money moved, so there is no movement to record -- which means the list this product
 * would otherwise link to has no row to scroll to. A link to a fragment that matches nothing is
 * the exact failure this feature exists to remove, so the destination is chosen from what
 * actually exists for each outcome rather than uniformly.
 *
 * The message leads with the money, not the failure. What a person wants to know first is whether
 * their balance still holds it, and a toast that says "Deposit failed" above a balance card has
 * already been read as a loss.
 */
function notifyDepositRejected(item) {
    const title = 'Deposit not completed';
    const expired = String(item.status || '').toLowerCase() === 'expired';
    const message = expired
        ? `${formatBalance(item.amount)} ${item.currency_code || 'USD'} was not paid before its address expired. `
          + 'Nothing was taken from your balance.'
        : `${formatBalance(item.amount)} ${item.currency_code || 'USD'} was not credited. `
          + 'Nothing was taken from your balance.';
    const href = item.id === null || item.id === undefined
        ? null
        : `/receipt/deposit/${encodeURIComponent(item.id)}`;
    const depositId = item.id ?? null;
    queueToast({ title, message, tone: 'error', category: 'deposit_failed', href, depositId });
    // `deposit_failed`, not `deposit`, for the same reason the withdrawals are split by stage: the
    // dedup index is (user, category, record id), so a rejected deposit sharing the credited
    // deposit's category would be swallowed by whichever was written first. The server records
    // this event as `deposit_failed` too, so this collapses into one entry rather than two.
    pushNotification({ title, message, tone: 'error', category: 'deposit_failed', href, depositId });
}

/**
 * Announces a withdrawal the user has just submitted.
 *
 * The wording is the server's, not a sentence written here. `POST /api/user/withdraw` returns
 * `message` and `withdrawalId` and deliberately does not return the amount -- a submission
 * receipt needs no echo of a number the server has already committed, and returning it would be
 * a second place the amount could disagree with the ledger. This function read `item.amount`
 * anyway, so every "Withdrawal submitted" toast read "Your request to withdraw -- is being
 * processed", and it overwrote the one line that actually distinguishes the two outcomes:
 * "Withdrawal sent" versus "queued for review -- funds have not been sent yet".
 *
 * That distinction is the whole reason to announce a submission at all. A user who is told
 * only that a request "is being processed" reasonably believes the money is on its way, and
 * the provider may not have been handed the payout yet.
 */
function notifyWithdrawalSubmitted(result) {
    const title = 'Withdrawal submitted';
    const message = String(result?.message || '').trim()
        || 'Your withdrawal request has been received.';
    // The id, so this notice also lands on the right row. Unlike a payout in flight -- which has
    // no history row and could not be linked -- a *request* writes its ledger row in the same
    // transaction that debits the balance, so the row saying "Withdrawal request queued" exists
    // before this notification is ever built. That row is also the honest answer to the question
    // this notice raises: where is my money right now.
    const withdrawalId = result?.withdrawalId ?? null;
    queueToast({ title, message, tone: 'info', category: 'withdrawal_requested', withdrawalId });
    // The category is the stage, not the kind, and it has to match what the server writes for the
    // same event. A client `withdrawal` and a server `withdrawal_requested` are two rows in the
    // dedup index rather than one, so the reader is told they requested a withdrawal twice.
    pushNotification({ title, message, tone: 'info', category: 'withdrawal_requested', withdrawalId });
}

function notifyWithdrawalPaid(item) {
    const title = 'Withdrawal sent';
    const message = `${formatBalance(item.amount)} has been sent to your payment method.`;
    // The withdrawal id, so both halves land on this payout's own receipt. A user who has been
    // told their money was sent and then dropped on the account list is being asked to search
    // for the one row it was in -- at the exact moment they most want to check it arrived.
    queueToast({ title, message, tone: 'success', category: 'withdrawal_paid', withdrawalId: item.id ?? null });
    pushNotification({ title, message, tone: 'success', category: 'withdrawal_paid', withdrawalId: item.id ?? null });
}

function notifyWithdrawalFailed(item) {
    const title = 'Withdrawal failed';
    // Composed from the row's state rather than quoted from `failure_reason`. That field is
    // written for an operator -- it is often the provider's own error, naming a third party, an
    // HTTP status and an endpoint path -- and it was being put straight into a toast. Worse, an
    // "Insufficient balance" from a payout provider describes *our* account, not the user's, so
    // read literally the toast told them their own balance was short. The user-facing sentence
    // says the thing they can act on: whether the money is back.
    const message = withdrawalFailureText(item)
        || 'We were not able to send this withdrawal. Any amount taken from your balance has been returned.';
    queueToast({ title, message, tone: 'error', category: 'withdrawal_failed', withdrawalId: item.id ?? null });
    pushNotification({ title, message, tone: 'error', category: 'withdrawal_failed', withdrawalId: item.id ?? null });
}

/**
 * Withdrawal states already seen, so a transition can be announced once.
 *
 * Like `creditedDepositsSeen` but keyed on the status a withdrawal has reached,
 * because the events that matter here are transitions into a terminal state --
 * paid, failed -- not the fact that a row exists. A withdrawal that was already
 * paid when the page loaded must not fire "your money has been sent" on every
 * poll.
 */
const WITHDRAWAL_SEEN_KEY = 'hoodbitsWithdrawalStatesSeen';
const WITHDRAWAL_SEEN_LIMIT = 100;

/** Session storage throws rather than returning null when it is disabled or full. */
function readWithdrawalStatesSeen() {
    try {
        const raw = window.sessionStorage.getItem(WITHDRAWAL_SEEN_KEY);
        const parsed = raw ? JSON.parse(raw) : [];
        return new Set(Array.isArray(parsed) ? parsed.map(String) : []);
    } catch {
        return new Set();
    }
}

const withdrawalStatesSeen = readWithdrawalStatesSeen();

function persistWithdrawalStatesSeen() {
    try {
        const arr = [...withdrawalStatesSeen];
        if (arr.length > WITHDRAWAL_SEEN_LIMIT) {
            arr.splice(0, arr.length - WITHDRAWAL_SEEN_LIMIT);
        }
        window.sessionStorage.setItem(WITHDRAWAL_SEEN_KEY, JSON.stringify(arr));
    } catch {
        // Storage full or unavailable. In-memory set still suppresses repeats for the
        // rest of this page's life, so a repeat after a reload is a tolerable outcome
        // versus an exception thrown out of a status poll.
    }
}

function markWithdrawalSeen(id, status) {
    const key = `${id}:${status}`;
    if (withdrawalStatesSeen.has(key)) return;
    withdrawalStatesSeen.add(key);
    persistWithdrawalStatesSeen();
}

function withdrawalStateSeen(id, status) {
    return withdrawalStatesSeen.has(`${id}:${status}`);
}
// `codeFor` is the amount/coin/destination a confirmation code was issued for, or null. It
// exists so an edit after the code arrived is caught in the form instead of at the server.
/**
 * The withdrawal panel's state.
 *
 * `method` is `crypto` and nothing else -- PayPal and Venmo were removed, so a default of
 * `'paypal'` selected a method the server refuses, and the panel opened showing an error the
 * reader had not caused.
 *
 * `assetSelect` holds the currency picker once built. Kept on the state so it is built once per
 * page rather than once per options load, which would tear down and rebuild an open listbox
 * every time the balance moved.
 */
const withdrawState = { options: null, method: 'crypto', asset: '', network: '', codeFor: null, assetSelect: null };
const accountState = { balance: NaN };
/**
 * Whether this user wants deposit and withdrawal email, and whether we have actually asked.
 *
 * `loaded` is separate from `enabled` because the switch is rendered before the session is
 * known. A page that painted "off" while loading would be claiming the user had switched
 * their receipts off, and a page that painted "on" would be claiming a setting it had not
 * read -- which for a user who genuinely did switch it off is the more annoying of the two,
 * because the switch would jump under their cursor.
 */

/**
 * The display name and profile picture, and whether the form is showing unsaved edits.
 *
 * `saved` is kept alongside the working values because the save button is enabled by
 * "has something changed", and answering that question from the values alone means
 * re-deriving the server's normalisation on every keystroke. Holding what the server last
 * confirmed is the only way to know the difference between "the user typed something" and
 * "the user typed something different from what is stored".
 *
 * `avatarData` holds a data URL rather than a `File`. The file is read and drawn onto a
 * canvas immediately, so the object URL is never retained: a blob URL left alive keeps the
 * whole picked file in memory for the life of the page, and the downscaled result is a few
 * kilobytes. The size that actually gets submitted is produced here, which is why it fits
 * the server's 16 KB cap and the request body's 32 KB one without the user being told to
 * resize anything themselves.
 */
const profileState = {
    displayName: '',
    avatarData: null,
    level: 0,
    progressPercent: 0,
    maxLevel: 0,
    // Read from the server alongside everything else rather than from `sessionStorage`. The
    // stored copy is a claim made at sign-in time: it survives a password change that should
    // have changed the account, and on a shared device it belongs to whoever used the tab
    // last. The header and the account menu both name the person, so both need a value that
    // is a fact about the present.
    email: '',
    // The numeric account id, used only for the support reference. It identifies the
    // account to a human and grants nothing, which is why it is safe to put on the clipboard.
    accountId: null,
    // ISO timestamp from `/api/user/profile`. Held here rather than only on the stats response
    // so the "Joined …" line can paint as soon as the identity loads.
    joinedAt: null,
    // The permanent identifier and the account's own share code, both from `/api/user/profile`.
    // Neither is ever editable from the client -- `username` is refused by a database trigger
    // (migration 035) -- so they are held only to be rendered.
    username: '',
    // Player-card numbers. Written by `applyPlayerStats` from `/api/user/stats`, which is also
    // what the live poll refreshes while the card is open.
    totalBets: 0,
    totalWagered: 0,
    highestWin: 0,
    rakeback: 0,
    totalProfit: 0,
    totalDeposited: 0,
    totalWithdrawn: 0,
    netDeposits: 0,
    referralCode: '',
    // The total earned through sharing this account's referral code. Read from the database
    // rather than hardcoded, so the panel shows whatever the server holds. See migration 036.
    referralEarnings: 0,
    // The accounts this one referred, newest first. Loaded separately from the profile because it
    // is a list and the profile is a scalar: asking for both in one statement would mean one of
    // them paginates and the other does not, and the panel only ever wants the first page.
    referrals: [],
    referralsLoaded: false,
    referralsLoading: false,
    referralsError: null,
    saved: { displayName: '', avatarData: null },
    loaded: false,
    saving: false,
    dirty: false
};

/**
 * The pixel size the picked picture is drawn at before it is sent.
 *
 * 128 is chosen against the largest place the avatar is rendered -- a 64 px preview in the
 * settings card -- with headroom for a high-density display, at which point a 128 px source
 * is still 2x. Beyond that the extra pixels are invisible while every one of them is bytes
 * in a JSON body and a row in the database.
 */
const PROFILE_AVATAR_SIZE = 128;

/**
 * The largest source file a person may pick, in bytes. 10 MB.
 *
 * This is deliberately far larger than what is stored, and the two numbers answer different
 * questions. The source limit is about what people actually have: a modern phone photo from a
 * 12 MP camera is routinely 4-6 MB as a HEIC or a high-quality JPEG, and a screenshot or a
 * scan can pass 10 MB. Capping the *picked file* at 16 KB, which is what the stored size is
 * capped at, rejected essentially every real photograph -- the user got "that file is too
 * large" for a picture that was never too large for anything, only too large after we had
 * already shrunk it for them.
 *
 * The stored cap stays small and that is the one that matters. By the time anything is sent,
 * the image has been centre-cropped to PROFILE_AVATAR_SIZE and re-encoded as PNG, which is a
 * few kilobytes regardless of what went in. So the upload is a few KB, the request body limit
 * of 32 KB still holds, and the database row stays small. A 10 MB input costs one local decode
 * and nothing downstream.
 *
 * The check is here rather than on the input's `accept` attribute or the server because
 * neither can catch it at the right moment. `accept` is a filter hint the browser is free to
 * ignore, and the server would have to buffer 10 MB to produce a message about a file the
 * browser could have described without reading a byte of it.
 */
const PROFILE_AVATAR_MAX_SOURCE_BYTES = 10 * 1024 * 1024;


/**
 * The deposit the instructions panel is currently showing, and its status line.
 *
 * Held as state rather than looked up on demand so the live sync can tell "this deposit
 * confirmed" from "some other deposit on the account confirmed" -- the user only cares
 * about the one in front of them.
 */
let activeDeposit = null;

/** The most recent deposit and withdrawal rows the live sync received, reused by the status line. */
let lastKnownDeposits = [];
let lastKnownWithdrawals = [];

const cryptoCurrencyNames = {
    ada: 'Cardano (ADA)', avax: 'Avalanche (AVAX)', bch: 'Bitcoin Cash (BCH)',
    bnb: 'BNB (BNB)', btc: 'Bitcoin (BTC)', doge: 'Dogecoin (DOGE)',
    dot: 'Polkadot (DOT)', eth: 'Ethereum (ETH)', ltc: 'Litecoin (LTC)',
    matic: 'Polygon (POL)', sol: 'Solana (SOL)', ton: 'Toncoin (TON)',
    trx: 'TRON (TRX)', usdc: 'USD Coin (USDC)', usdt: 'Tether (USDT)',
    xrp: 'XRP (XRP)'
};

const statusLabels = {
    pending: 'Pending', confirming: 'Confirming', confirmed: 'Confirmed',
    paid: 'Paid', failed: 'Failed', expired: 'Expired',
    cancelled: 'Cancelled', processing: 'Processing'
};

/**
 * True while a magic link is being exchanged for a session.
 *
 * The link is the sign-in, so the sign-in form must not be put in front of it: a dialog
 * opening over a page that is about to become a signed-in session asks the person to do
 * something they have already done by clicking the link in their email.
 */
let magicLinkPending = false;

/**
 * Everything below this line is page wiring, and none of it runs for a visitor the gate
 * refused.
 *
 * `session-gate.js` is loaded before this file, so by the time this statement executes the
 * decision has already been made and the redirect is in flight. Registering the listener
 * anyway would mean the casino lobby, the balance poll, and the notification badge all
 * start behind a page the visitor is already leaving -- a burst of requests that come back
 * 401 and each raise a "session expired" toast on the way out. The API is still the
 * authority; this only avoids doing work for someone who cannot use the results.
 */
const mayUseThisPage = window.HoodbitsSession ? window.HoodbitsSession.enforce() : true;

// The sign-in page has no page content behind it, so there is nothing to hide and no dialog
// to dismiss. This only covers the Back button: history can hold a gated page from before
// the session existed, and walking back onto one would put the visitor on a private page
// without a session.
if (window.HoodbitsSession) window.HoodbitsSession.watchForPrivateHistory();

/**
 * Fetch the page a link points at while the pointer is still travelling towards it.
 *
 * Every navigation in here is a full page load -- Express serves these pages as markup and there
 * is no client router -- so a click is a round trip for HTML, a stylesheet, a dozen scripts and a
 * session check before anything appears. That is the "slow" people feel when they click a link on
 * this site, and it is a network wait, not a slow handler: there is nothing in the click path to
 * optimise.
 *
 * So the work moves to the 100-300ms before the click, when the pointer has already committed to
 * a target. `<link rel="prefetch">` is a hint: the browser decides whether to spend the bandwidth,
 * and nothing here waits on it, so a slow or ignored prefetch costs nothing but a wasted request.
 *
 * Three things it deliberately does not do:
 *
 *   - It only prefetches on `pointerover` and `focusin`, both of which mean the reader is already
 *     pointing at or tabbing to that link. `pointerenter` on the document would fire for every link
 *     a cursor sweeps across on the way somewhere else.
 *   - It skips a link to the page already open, including a different fragment on it. Fetching the
 *     current document to satisfy `#history-withdrawal-88` is a whole extra page download for
 *     something the browser handles with no load at all.
 *   - It respects `navigator.connection.saveData`. A reader who has asked for reduced data usage
 *     does not get a background prefetch behind their back, and neither does a reader on a
 *     2G connection -- which is exactly who cannot afford it.
 */
function prefetchLinkedPages() {
    const seen = new Set();
    const connection = navigator.connection;
    // `saveData` is the explicit opt-out. An `effectiveType` of slow-2g is not -- it is a hint
    // about the link, and prefetching is precisely the request that hurts most on that link, so it
    // is honoured too rather than left to a user agent that may reasonably disagree.
    if (connection && (connection.saveData || /^(slow-2g|2g)$/.test(connection.effectiveType || ''))) {
        return;
    }

    const hint = (anchor) => {
        const href = anchor.getAttribute('href');
        if (!href || href.startsWith('#')) return;
        // Only http(s) on this origin. A `mailto:`, a download or a cross-origin link is not
        // something to fetch speculatively, and the href is resolved so a relative one is compared
        // as the destination rather than as the string on the attribute.
        let url;
        try {
            url = new URL(href, window.location.href);
        } catch {
            return;
        }
        if (url.origin !== window.location.origin) return;
        if (!/^https?:$/.test(url.protocol)) return;
        if (url.pathname === window.location.pathname && !url.search) return;
        // A path that ends in a file extension is a download, not a page: `/invoices/2026-09.csv`
        // passes every other check here and would have the reader's browser fetch the whole file
        // because they rested the pointer near it. The export links on the account page are exactly
        // that shape. The heuristic is the last segment's extension rather than a list of known
        // types, because a link added tomorrow with a type nobody enumerated still gets caught.
        if (/\.[a-z0-9]{1,8}$/i.test(url.pathname)) return;
        if (seen.has(url.href)) return;
        seen.add(url.href);

        const link = document.createElement('link');
        link.rel = 'prefetch';
        link.as = 'document';
        // `fetchpriority` is about the request this hint causes, not the visible one, so it stays
        // low. A prefetch that outranked the page the reader is actually on would make the page
        // slower in order to make the next one faster.
        link.fetchPriority = 'low';
        link.href = url.href;
        document.head.appendChild(link);
    };

    const from = (event) => {
        const anchor = event.target instanceof Element
            ? event.target.closest('a[href]')
            : null;
        if (anchor) hint(anchor);
    };

    document.addEventListener('pointerover', from, { passive: true });
    document.addEventListener('focusin', from);
}

// Ungated, unlike most of this file: the footer and the header are on the public pages too, and a
// reader on `/terms` clicking through to `/privacy` is exactly the navigation this helps.
document.addEventListener('DOMContentLoaded', prefetchLinkedPages);

if (mayUseThisPage) document.addEventListener('DOMContentLoaded', () => {
    document.getElementById('account-button')?.addEventListener('click', handleAccountButton);
    initAccountToolsSurface();

    // Prefetch the cashier catalogues on page load, not when the wallet opens. By the time a
    // reader clicks "Wallet", the deposit and withdrawal options are already in flight or cached,
    // so the dialog renders its pickers instantly instead of showing empty selects and a spinner.
    if (getSessionToken()) {
        initSiteFeatureGating();
        initAccountStatus();
        // The catalogues are only needed when the cashier opens, so they wait for an idle
        // moment instead of competing with the balance, notifications and rewards reads that
        // make the page usable. The dialog still opens against cached options.
        const prefetchCashier = () => {
            fetchCashierDepositOptions();
            fetchCashierWithdrawalOptions();
        };
        if (typeof window.requestIdleCallback === 'function') {
            window.requestIdleCallback(prefetchCashier, { timeout: 4000 });
        } else {
            window.setTimeout(prefetchCashier, 2500);
        }
    }

    // The money pair lives in the account page's balance card, which is the page you come to in
    // order to move money -- it is the only money control on screen there. The lobby has
    // none in its card on purpose: the header's account menu carries "Add funds" and "Withdraw"
    // on every page, and that page's narrow action bar mirrors them. The home page has no card
    // and no bar, so the menu is its only path, which is why the menu keeps them.
    //
    // All of them are optional, because each page carries only the ones it owns, and all of
    // them ship `disabled` in the markup: a listener is not optional for them, or
    // `syncAccountControls()` would enable a control that looks live and does nothing.
    //
    // The header's Wallet button lands on Deposit rather than Withdraw: a withdrawal needs funds
    // to withdraw, so opening on it greets a fresh account with a form it cannot use.
    document.getElementById('header-wallet-btn')?.addEventListener('click', () => {
        // The menu's selection carries into the cashier: pick LTC in the wallet menu, press
        // Wallet, and the deposit form is already on LTC. USD is the site's cash balance, not a
        // cashier currency, so it leaves the cashier on its saved default.
        const selected = String(walletCoinSelection.coin || 'USD').toUpperCase();
        if (selected !== 'USD') cashierDepositState.currency = selected;
        closeBalancePanel();
        openCashier('deposit');
    });
    // Keep rewards available beside the profile on casino, landing, and account pages.
    const pathname = window.location.pathname || '/';
    const isCasinoPage = pathname === '/' || pathname.startsWith('/casino');
    const isAccountPage = pathname.startsWith('/account');
    const isLeaderboardPage = pathname === '/leaderboard' || pathname.startsWith('/leaderboard/');
    const hasAccountRewards = Boolean(document.getElementById('account-rewards'));
    if (isCasinoPage || isAccountPage || isLeaderboardPage) {
        initRewardsPopover();
    }
    // Fetch the real reward state on every page that can show it. The panel used to paint
    // invented "claimable" defaults until it was opened, which read as a reward the account
    // did not actually have.
    if (getSessionToken() && (isCasinoPage || isAccountPage || isLeaderboardPage || hasAccountRewards)) {
        loadUserRewards();
    }

    // Load and render the Rewards & Rakeback section on the account page
    if (hasAccountRewards) {
        loadUserRewards().then(() => {
            renderAccountRewards();
        });
        initAccountRaceSummary();
    }

    // Referral page initialization
    const isReferralPage = pathname === '/referral' || pathname.startsWith('/referral/');
    if (isReferralPage && getSessionToken()) {
        initReferralPage();
    }

    // The cashier tab bar. One unified dialog with tabs for Deposit/Withdraw/Tip/Redeem/Coin.
    document.querySelectorAll('.cashier-tab[data-cashier-tab]').forEach((button) => {
        button.addEventListener('click', () => {
            const target = button.dataset.cashierTab;
            const cashierDialog = document.getElementById('cashier-dialog');
            if (!cashierDialog) return;
            // If the target tab is already active, do nothing
            const activeTab = cashierDialog.querySelector('.cashier-tab.is-active');
            if (activeTab?.dataset.cashierTab === target) return;
            switchCashierTab(target);
            // Each tab owns its own data. Opening the dialog loads only the tab it opened on,
            // so switching to another tab has to fetch that tab's options too -- otherwise the
            // second tab was an empty form with a permanently disabled submit.
            loadCashierTab(target);
        });
        // Arrow-key roving focus for the tablist proper. The action-bar buttons also carry
        // `data-cashier-tab`, but they are ordinary buttons, not tabs, so they are excluded.
        if (button.getAttribute('role') !== 'tab') return;
        button.addEventListener('keydown', (event) => {
            const keys = ['ArrowLeft', 'ArrowRight', 'Home', 'End'];
            if (!keys.includes(event.key)) return;
            const tablist = button.closest('[role="tablist"]');
            const tabs = tablist ? Array.from(tablist.querySelectorAll('[role="tab"]')) : [];
            if (tabs.length === 0) return;
            event.preventDefault();
            const current = tabs.indexOf(button);
            let next = current;
            if (event.key === 'ArrowLeft') next = (current - 1 + tabs.length) % tabs.length;
            else if (event.key === 'ArrowRight') next = (current + 1) % tabs.length;
            else if (event.key === 'Home') next = 0;
            else if (event.key === 'End') next = tabs.length - 1;
            const target = tabs[next];
            if (!target) return;
            target.focus();
            target.click();
        });
    });
    // "Max" fills the cashier tip amount with everything available. Floored to cents: a tip
    // above the balance, even by a fraction, would be rejected at the money layer.
    document.getElementById('cashier-tip-max')?.addEventListener('click', () => {
        const amount = document.getElementById('cashier-tip-amount');
        const balance = accountState.balance;
        if (!amount || !Number.isFinite(balance) || balance < TIP_MINIMUM_USD) return;
        amount.value = (Math.floor(balance * 100) / 100).toFixed(2);
        amount.dispatchEvent(new Event('input'));
    });

    document.getElementById('account-password-btn')?.addEventListener('click', openPasswordReset);
    // The menu's own items. Each closes the menu first, so the panel is never left hanging
    // over whatever the item just opened.
    document.getElementById('account-menu-signout')?.addEventListener('click', () => {
        closeAccountMenu();
        signOut({ leave: true });
    });
    document.getElementById('account-tabs-logout')?.addEventListener('click', () => {
        signOut({ leave: true });
    });
    // The two links now name a path on the account page (`/account/profile`,
    // `/account/history`) rather than an in-page fragment, so the menu closes on the way out.
    for (const id of ['account-menu-profile', 'account-menu-history']) {
        document.getElementById(id)?.addEventListener('click', () => {
            setTimeout(closeAccountMenu, 0);
        });
    }
    document.getElementById('account-export-btn')?.addEventListener('click', exportTransactions);
    document.getElementById('account-copy-ref-btn')?.addEventListener('click', copyAccountReference);
    document.getElementById('account-revoke-sessions-btn')?.addEventListener('click', revokeAllSessions);
    document.getElementById('profile-form')?.addEventListener('submit', (event) => {
        event.preventDefault();
        saveProfile();
    });
    for (const id of ['profile-avatar-edit-btn', 'profile-edit-open', 'settings-edit-name']) {
        document.getElementById(id)?.addEventListener('click', openProfileDialog);
    }
    document.getElementById('profile-avatar-choose')?.addEventListener('click', () => {
        document.getElementById('profile-avatar-upload')?.click();
    });
    document.getElementById('profile-view-card-btn')?.addEventListener('click', openPlayerModal);
    document.getElementById('profile-nickname')?.addEventListener('input', (event) => {
        profileState.displayName = event.target.value;
        updateProfileDirty();
    });
    document.getElementById('profile-nickname-save')?.addEventListener('click', saveProfile);
    document.getElementById('profile-dialog-close')?.addEventListener('click', closeProfileDialog);
    // "Sign out" here only closes this browser tab, because the token lives in sessionStorage. On
    // a shared or borrowed device the previous user reopens the page and is still signed in, and
    // that is what someone is actually asking about when they go looking for a sign-out button --
    // so the section has two rows and they do different things. This is the one that leaves.
    document.getElementById('account-signout-this-device-btn')?.addEventListener('click', () => { signOut({ leave: true }); });
    // The other ends every session everywhere, which is the one that matters on a device that is
    // not this one.
    document.getElementById('account-revoke-sessions-btn')?.addEventListener('click', revokeAllSessions);
    document.getElementById('two-factor-goto-passkey')?.addEventListener('click', focusPasskeyCard);

    // The tip form. `submit` rather than a click listener, so the button works from the keyboard
    // the way every other form in the app does.
    document.getElementById('tip-form')?.addEventListener('submit', (event) => {
        event.preventDefault();
        submitTip();
    });

    // The password reveal.
    //
    // `aria-pressed` rather than a label that changes between "Show" and "Hide": the button's job
    // is to be in one of two states, and a screen reader announcing a changed label means the
    // reader has to go back and re-locate the control to hear what it now says. A pressed state
    // is announced on the control itself.
    document.getElementById('account-password-toggle')?.addEventListener('click', (event) => {
        const input = document.getElementById('account-password');
        const button = event.currentTarget;
        if (!input) return;
        const revealed = input.type === 'text';
        input.type = revealed ? 'password' : 'text';
        button.setAttribute('aria-pressed', String(!revealed));
        button.setAttribute('aria-label', revealed ? 'Show password' : 'Hide password');
        // Caret to the end, because flipping the type moves it to the start in some browsers and
        // a password field that resets your cursor mid-edit is maddening.
        try {
            input.setSelectionRange(input.value.length, input.value.length);
        } catch {
            // Some input types refuse selection APIs. Nothing to do about it.
        }
    });
    document.getElementById('tip-max')?.addEventListener('click', () => {
        const amount = document.getElementById('tip-amount');
        const balance = accountState.balance;
        if (!amount || !Number.isFinite(balance)) return;
        amount.value = Math.max(0, balance).toFixed(2);
    });
    for (const id of ['tip-username', 'tip-amount']) {
        document.getElementById(id)?.addEventListener('input', () => setTipMessage(''));
    }
    document.getElementById('profile-display-name')?.addEventListener('input', (event) => {
        profileState.displayName = event.target.value;
        updateProfileDirty();
    });
    document.getElementById('profile-avatar-upload')?.addEventListener('change', async (event) => {
        const file = event.target.files && event.target.files[0];
        // Reset immediately, so picking the same file twice in a row fires `change` again.
        // Without this the second pick of an already-selected file is silently ignored,
        // which reads to the user as the picker being broken.
        event.target.value = '';
        if (!file) return;
        try {
            profileState.avatarData = await readPickedAvatar(file);
            updateProfileDirty();
        } catch (error) {
            const status = document.getElementById('profile-status');
            if (status) {
                status.textContent = error.message || 'That file could not be used.';
                status.classList.add('is-error');
            }
        }
    });
    document.getElementById('profile-avatar-remove')?.addEventListener('click', () => {
        // Clears the working value only. The stored one is replaced when Save is pressed,
        // so a mis-click is not destructive -- the same contract as the name field.
        profileState.avatarData = null;
        updateProfileDirty();
    });
    document.getElementById('account-form')?.addEventListener('submit', connectAccount);
    // The referral field follows its checkbox, both ways. Ticking reveals it; unticking takes it
    // away again, so a reader who ticked it by accident is not left with a box they did not ask
    // for and a code they did not type.
    document.getElementById('account-has-referral')?.addEventListener('change', (event) => {
        setReferralOpen(event.target.checked);
    });
    document.getElementById('withdraw-form')?.addEventListener('submit', submitWithdrawal);
    document.getElementById('withdraw-code-send')?.addEventListener('click', sendWithdrawalCode);
    document.getElementById('withdraw-code-resend')?.addEventListener('click', sendWithdrawalCode);
    document.getElementById('withdraw-code')?.addEventListener('input', (event) => {
        // Digits only, capped at six. A pasted "123 456" or an autocorrected one is the
        // difference between a code that works and one of five attempts spent.
        event.target.value = event.target.value.replace(/\D/g, '').slice(0, 6);
    });
    document.getElementById('deposit-form')?.addEventListener('submit', createDeposit);

    // Changing coin re-reads the provider's options for the pair, so the panel's note about
    // what will be accepted is always about the coin currently selected rather than the one the
    // panel was opened with.
    document.getElementById('deposit-currency')?.addEventListener('change', () => {
        clearDepositMessage();
        loadDepositOptions().then(showExistingAddressIfAny);
    });

    document.getElementById('withdraw-asset-options')?.addEventListener('change', (event) => {
        if (event.target.name === 'withdrawAsset') {
            withdrawState.asset = event.target.value;
            withdrawState.network = '';
            renderNetworkChoices();
            updateWithdrawFields();
        }
    });
    document.getElementById('withdraw-network')?.addEventListener('change', (event) => {
        withdrawState.network = event.target.value;
        updateWithdrawFields();
    });
    document.getElementById('withdraw-amount')?.addEventListener('input', updateWithdrawSummary);
    document.getElementById('withdraw-address')?.addEventListener('input', updateWithdrawSummary);
    document.getElementById('withdraw-max')?.addEventListener('click', () => {
        // "Withdraw all" means the whole balance, but only up to the provider's own cap:
        // offering $5,000 to someone holding $40,000 produces a request that is refused.
        const options = withdrawState.options;
        const balance = accountState.balance;
        if (!Number.isFinite(balance)) return;
        const ceiling = Number.isFinite(options?.maximumUsd) ? Math.min(balance, options.maximumUsd) : balance;
        const amount = document.getElementById('withdraw-amount');
        if (!amount) return;
        amount.value = ceiling.toFixed(2);
        updateWithdrawSummary();
        amount.focus();
    });
    document.getElementById('withdraw-address')?.addEventListener('input', (event) => {
        clearWithdrawMessage();
        // A TRON address rules out every other chain, so it is allowed to pick the network for
        // the reader. A `0x` address is left alone -- see `guessNetworkFromAddress`.
        const guessed = guessNetworkFromAddress(event.target.value);
        if (guessed && guessed !== withdrawState.network) {
            withdrawState.network = guessed;
            const select = document.getElementById('withdraw-network');
            if (select) select.value = guessed;
            updateWithdrawSummary();
        }
    });

    document.querySelectorAll('[data-auth-mode]').forEach((button) => {
        button.addEventListener('click', () => setAuthMode(button.dataset.authMode));
    });
    document.getElementById('forgot-password-link')?.addEventListener('click', () => {
        setFormMessage('account-message', '');
        setAuthMode('forgot');
    });

    // Email confirmation. The code box submits on Enter, so the flow is one keypress from
    // pasting the six digits rather than a hunt for the button.
    document.getElementById('verify-submit')?.addEventListener('click', submitVerification);
    document.getElementById('verify-resend')?.addEventListener('click', resendVerificationCode);
    document.getElementById('verify-code')?.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
            event.preventDefault();
            submitVerification();
        }
    });
    document.getElementById('verify-code')?.addEventListener('input', (event) => {
        // Digits only, even if the code was pasted with a space or a hyphen in it. The field
        // is `maxlength=6`, so stripping rather than truncating is what makes a pasted
        // "123 456" work instead of silently becoming "123 45".
        const cleaned = event.target.value.replace(/\D/g, '').slice(0, 6);
        if (cleaned !== event.target.value) event.target.value = cleaned;
    });
    document.getElementById('verify-back')?.addEventListener('click', () => {
        hideVerifyStep();
        setAuthMode('login');
        document.getElementById('account-email')?.focus();
    });
    document.getElementById('verify-magic-link')?.addEventListener('click', sendMagicLink);

    // Magic link returned from the email: read the token from the URL fragment
    // and exchange it for a session silently.
    checkMagicLinkReturn();
    if (!checkOAuthChallenge()) {
        checkOAuthReturn();
        checkOAuthError();
        initOAuthButtons();
    }

    initLegalModal();

    // Referral link returned from a share. `/r/CODE` redirects here as
    // `/u/register?ref=CODE`, so the form arrives with the referral box already ticked and the
    // code in it.
    checkReferralLinkReturn();

    // The sign-in page needs nothing here: the form is the page, and focusing the email
    // field is the useful default. A magic link is the exception -- it signs in on its own,
    // and focusing a password box over the top of it asks someone who is already signed in
    // to sign in again.
    if (!getSessionToken() && !magicLinkPending) {
        if (window.HoodbitsSession?.isLoginPath()) {
            // Default to sign in, unless a link explicitly asked for the create-account tab. A
            // shared referral link arrives with `?mode=register`, and the switch above has already
            // made it; this must not quietly switch it back, or the link lands on "Sign in" with
            // the code sitting in a field that is not on screen -- which reads as a broken link.
            const requested = new URLSearchParams(window.location.search).get('mode');
            const isRegisterPath = /\/register\/?$/i.test(window.location.pathname);
            if (requested === 'register' || isRegisterPath) {
                setAuthMode('register');
                document.getElementById('account-username')?.focus();
            } else {
                setAuthMode('login');
                document.getElementById('account-email')?.focus();
            }
        }
        // A signed-out visitor is not shown the old embedded sign-in dialog any more. It
        // flashed the dialog's markup over whatever page they had opened and duplicated the
        // real sign-in page. Pages that need a session are redirected by `session-gate`; for
        // the public ones the dialog simply stays closed until they choose to sign in.
    }

    // The narrow-screen action bar duplicates some of the header controls, because the header
    // has to stay one row on a phone and the primary actions belong under the thumb. Each bar
    // button forwards to its header counterpart, so the behaviour, the disabled state, and the
    // sign-in label all have exactly one implementation.
    //
    // This was registered inside the sign-in handler rather than here, which meant the
    // buttons in the bottom bar did nothing at all until the visitor had signed in
    // once -- and then registered a fresh listener on every subsequent sign-in. It is
    // page-level wiring: it runs once, and the per-button state is `syncAccountControls`'s
    // job, which is already called on load, on sign-in, and on sign-out.
    //
    // The Account item that used to be here is gone. It mirrored `account-button`, which is
    // `display: none` while signed in, and a hidden button still fires its handler on
    // `.click()` -- so the item could sign the user out with nothing on screen saying that is
    // what it does. The profile button and its menu are in the header on every width and
    // already carry identity, transactions, money and sign out, so nothing was lost with it.
    document.querySelectorAll('[data-mirror]').forEach((barButton) => {
        const target = document.getElementById(barButton.dataset.mirror);
        if (!target) return;
        barButton.addEventListener('click', () => {
            // If the bar button specifies a cashier tab, open that directly
            const cashierTab = barButton.dataset.cashierTab;
            if (cashierTab) {
                openCashier(cashierTab);
            } else {
                target.click();
            }
        });
    });

    document.querySelectorAll('[data-close]').forEach((button) => {
        button.addEventListener('click', () => {
            const dialog = document.getElementById(button.dataset.close);
            if (dialog) dialog.close();
        });
    });

    // The header's balance cluster: the popover, the coin list inside it, and the two display
    // preferences in the settings dialog it opens. Wired here rather than where it is painted so
    // a page that has the markup but never opens the panel still gets working controls.
    wireBalanceCluster();
    initWalletSettings();
    // The account page's security, data, and history controls, and the incoming-deposit panel
    // in the wallet. Both are defined at the foot of this file.
    wireAccountPageActions();
    initWalletDepositTracker();
    // The lobby tiles on both the casino page and the home page.
    initCasinoTileMotion();
    // sounds.js loads before this file in the pages that want sound, but nothing here may
    // depend on that order: a page without it, or a load where it failed, still works silently.
    if (typeof initNotificationSounds === 'function') initNotificationSounds();
    initProfileGamesSort();
    initAccountTabs();

    // Any dialog dismisses on a backdrop click or Escape. Native <dialog> handles
    // Escape, but a click outside the panel does not close it by default.
    document.querySelectorAll('dialog').forEach((dialog) => {
        dialog.addEventListener('click', (event) => {
            if (event.target === dialog) dialog.close();
        });
    });

    document.getElementById('cashier-dialog')?.addEventListener('close', () => {
        // Clear any messages when cashier dialog closes
        for (const id of [
            'cashier-deposit-message',
            'cashier-withdraw-message',
            'cashier-tip-message',
            'cashier-redeem-message'
        ]) {
            const el = document.getElementById(id);
            if (el) { el.textContent = ''; el.hidden = true; el.classList.remove('is-error', 'is-success'); }
        }
    });

    document.getElementById('deposit-success-close')?.addEventListener('click', () => {
        document.getElementById('deposit-success-dialog')?.close();
    });

    // Popovers yield to any dialog that opens, so Notifications cannot stay painted behind a
    // cashier or profile modal. The listener is registered once and uses the existing close
    // functions, which also clean up aria-expanded and focus state.
    document.addEventListener('hoodbits:overlay-open', () => {
        closeNotificationDropdown();
        closeAccountMenu();
    });

    normalizeAccountMenu();
    syncAccountControls();
    initAccountMenu();
    ensurePlayerModal();
    window.openPlayerModal = openPlayerModal;
    initPlayerModal();
    initPlayerCardTriggers();
    updateWithdrawFields();
    refreshBalance();
    initNotifications();
    openMoneyActionFromHash();
    // The page keeps itself current from here on. Seeded with the deposits that are already
    // credited so the first sync does not re-announce a payment that happened before the
    // page loaded, then started: the initial history read is what tells us which those are.
    if (getSessionToken()) {
        loadDepositHistory().finally(() => {
            startLiveSync();
            paintLiveIndicator();
        });
        loadProfile();
    } else {
        startLiveSync();
        paintLiveIndicator();
        renderProfileEditor();
    }

    document.addEventListener('visibilitychange', () => {
        if (document.hidden) return;
        // Coming back to the tab is the moment a stale page is most visible, so it syncs
        // immediately instead of waiting out whatever remained of the interval.
        paintLiveIndicator();
        syncNow();
    });

    // A window can be focused while another window sits in front of it, and on some platforms
    // that never fires `visibilitychange` -- the document is never hidden, it is merely not what
    // the reader is looking at. Focusing this window is that reader saying "show me where I am",
    // so it syncs on that too. `focus` does not bubble, hence `addEventListener` on `window`.
    window.addEventListener('focus', () => {
        // Cleared first: a page that was syncing happily while hidden, and then failed twice in
        // the background, would otherwise spend its first focused moments in a backoff it has no
        // reason to still be in. The failure count is what the network restores, not the fact
        // that time passed.
        if (liveState.consecutiveFailures > 0) {
            liveState.consecutiveFailures = 0;
            paintLiveIndicator();
        }
        syncNow();
    });

    // The reconnection case, and the one the backoff made worst. Coming back online is a fact
    // the browser tells us for free, and the old behaviour was to keep waiting out an interval
    // that could be up to two minutes -- so the network returned and the page sat there still
    // announcing a lost connection, refusing to update, until the backoff expired. The event is
    // the answer; waiting for it to expire was never the plan.
    window.addEventListener('online', () => {
        liveState.consecutiveFailures = 0;
        paintLiveIndicator();
        syncNow();
    });

    // Worth saying out loud. `navigator.onLine === false` is a real, immediate, trustworthy
    // signal that the browser itself is offline -- and it is the one state where the honest
    // message is "You are offline", not "the connection to the site was lost". Those send the
    // reader to different places: one to their wifi, the other to a page reload.
    window.addEventListener('offline', () => {
        paintLiveIndicator();
    });

    // A session that goes away should stop the loop rather than keep failing against an
    // endpoint with a dead token until the tab is closed.
    window.addEventListener('pagehide', stopLiveSync);
    // ...and coming back has to start it again, or the stop above is permanent. `pagehide` also
    // fires when a page enters the back/forward cache, and a page restored from there never
    // re-runs this script -- so without this the balance sat frozen at whatever it was when the
    // user clicked away, with the indicator still reading "Live", for the rest of that page's
    // life. Back is exactly the gesture people use to come back and check their money.
    window.addEventListener('pageshow', (event) => {
        // `persisted` is true only for a bfcache restore. A normal load is already starting the
        // loop from above, and starting it twice would leave two timers racing.
        if (event.persisted) startLiveSync();
    });
});

function startLiveSync() {
    window.clearTimeout(liveState.timer);
    liveState.timer = undefined;
    // Cleared, because a stop set by `stopLiveSync` is what a start is undoing. Without this the
    // two cannot be called in any order.
    liveState.stopped = false;
    liveState.consecutiveFailures = 0;
    if (!getSessionToken()) {
        paintLiveIndicator();
        return;
    }
    syncNow();
}

function stopLiveSync() {
    liveState.stopped = true;
    window.clearTimeout(liveState.timer);
    liveState.timer = undefined;
}

/* ---------------------------------------------------------------- live sync */

/**
 * Keeping the page current without a reload.
 *
 * The page used to poll only while the deposit dialog was open, plus a single check on
 * load and on tab focus. So a payment that confirmed two minutes after the dialog was
 * closed was never seen: the balance on the header was a number that changed at some point
 * in the past, and the only way to find out was to refresh. That is the difference between
 * "my money arrived" being an event and being a number.
 *
 * Server-Sent Events would be the obvious way to do this properly, and it is deliberately
 * not used. This deploys to Vercel, where a request is a billed function invocation with a
 * wall-clock ceiling: an SSE stream is one invocation held open for as long as the client
 * listens, and every one of them occupies a slot against the concurrency limit for the
 * whole time. A poll that answers 304 in a few dozen bytes and then waits is far cheaper and
 * behaves identically for this use, where the state that changes is "a payment confirmed"
 * -- an event that happens on the order of minutes, not milliseconds.
 *
 * The interval adapts rather than being fixed. While a deposit is outstanding the user is
 * waiting on it, so it is asked every few seconds. When nothing is outstanding the page has
 * nothing to announce, so it settles into a slower beat, and it stops entirely while the tab
 * is hidden -- a background tab is the single biggest waste available here, and browsers
 * already throttle timers in it, so the explicit check keeps the behaviour predictable.
 * Coming back to the tab syncs immediately rather than waiting out the remaining interval.
 */
const liveState = {
    timer: undefined,
    version: '',
    /**
     * Whether the loop has been deliberately stopped.
     *
     * Clearing the timer is not enough on its own: `syncNow` reschedules itself from a
     * `finally`, so a stop requested while a request was still in flight got undone when that
     * request settled. `scheduleLiveSync` honours this instead, which is what makes the auth
     * path actually stop instead of resuming against a session it has already discarded.
     */
    stopped: false,
    /** Set while a request is in flight, so two syncs cannot overlap. */
    busy: false,
    /** A deposit the user is waiting on, which is what justifies a fast interval. */
    awaitingDeposit: false,
    lastSyncedAt: 0,
    consecutiveFailures: 0,
    /**
     * Balance the live sync last saw, so a reward that arrives between polls can be
     * detected: the balance simply goes up, with no deposit row to explain it.
     */
    lastKnownBalance: NaN,
    lastKnownDemoBalance: NaN,
    /**
     * The promo-code change timestamp last seen, so an open owner console can tell
     * when a code was created, toggled, or deleted elsewhere and repaint the list.
     */
    lastPromosAt: '',
    /**
     * Ledger rows already announced, by id.
     *
     * Needed because a credit can be announced by its deposit row, by its withdrawal refund
     * row, or by the ledger entry that explains it -- and the same credit is present in more
     * than one of those lists. Without this the $10 would be announced once as a deposit
     * credit and again as a reward.
     */
    seenTransactionIds: new Set(),
    /**
     * Whether any update has been applied yet. The first one seeds the announcement state
     * instead of reporting everything the account has already been credited.
     */
    seeded: false
};

/**
 * How long one sync request is given before it is abandoned.
 *
 * Without a ceiling, a request that never settles -- a laptop lid closing, a phone leaving wifi
 * mid-request, a proxy holding the connection open -- is worse than a failed one. A failure
 * rejects, `finally` runs, the loop reschedules and the next attempt recovers. A hang does none
 * of that: `liveState.busy` stays true forever, so every later `syncNow` returns at its first
 * line, and the `finally` that would have rescheduled it never runs at all. The balance freezes
 * silently and never recovers, with nothing on screen to say so. That is the difference between
 * a blip the user rides out and a page that needs reloading.
 *
 * Longer than the 20s idle interval on purpose: a request this slow is not going to produce
 * anything useful, and aborting it early buys a retry rather than a result.
 */
const LIVE_SYNC_TIMEOUT_MS = 20000;

/**
 * How many failed polls in a row it takes to call the connection lost.
 *
 * It used to take one. A phone changing network, a single slow response, a proxy hiccup -- each
 * of those painted "Connection lost" immediately and started the backoff, so the page announced
 * a broken connection for a blip that was over before the user could read it, and then spent the
 * next two minutes waiting out an interval it had grown purely in response to the blip. The
 * indicator and the backoff were both answering a question nobody asked: not "has this stopped
 * working" but "did this fail at all".
 *
 * Two is the point where the pattern is a pattern. One failure still retries promptly.
 */
const LIVE_SYNC_FAILURE_THRESHOLD = 2;

/** Whether the sync has failed often enough, in a row, to be worth telling the user about. */
function liveConnectionFailing() {
    return liveState.consecutiveFailures >= LIVE_SYNC_FAILURE_THRESHOLD;
}

/** How long to wait before the next check, given whether something is outstanding. */
function liveIntervalMs() {
    // Sustained failure first, and unconditionally. The deposit fast-path used to be checked
    // ahead of it, which meant a deposit in progress pinned the interval at five seconds no
    // matter how badly the connection was failing -- so the one moment the loop is guaranteed to
    // be running is the one moment it cannot back off.
    if (liveConnectionFailing()) {
        // Capped at 30s, not the two minutes it used to reach. A long cap is right for a client
        // that has nothing better to do and wrong for a balance page: two minutes of a figure
        // that is known not to be current is a long time to look at a wrong number, and there is
        // no state in this app where two minutes of staleness is better than thirty seconds of
        // one request.
        return Math.min(
            30000,
            4000 * 2 ** Math.min(3, liveState.consecutiveFailures - LIVE_SYNC_FAILURE_THRESHOLD)
        );
    }
    // Faster than the twenty seconds it was. This endpoint answers a single indexed lookup and
    // an unchanged account costs a 304 with no body, so the interval was trading a real delay in
    // every balance, deposit and withdrawal update for a saving nobody was asking for.
    // Slow enough not to flood the network tab, fast enough that a deposit landing is seen
    // while the player is still looking at it. The 3s/5s pair this replaces turned
    // `/api/user/updates` into the busiest line in the console for a page that was idle, and
    // an unchanged account already answers 304.
    if (liveState.awaitingDeposit || liveState.awaitingWithdrawal) return 6000;
    return 15000;
}

function scheduleLiveSync() {
    // Respects a stop. It has to be checked here rather than only where the timer is cleared,
    // because `syncNow` reschedules from a `finally`, and a stop requested while a request was
    // in flight would otherwise be undone by that `finally` -- the loop restarting seconds after
    // it was stopped, which is what made the auth path below keep polling a session it had
    // already thrown away.
    if (liveState.stopped) return;
    window.clearTimeout(liveState.timer);
    liveState.timer = window.setTimeout(() => { syncNow(); }, liveIntervalMs());
}

/**
 * Polls once and applies anything that changed.
 *
 * Returns true when the server reported a change, so a caller that wants to know whether
 * it is worth continuing (a form, a confirmation) can branch on it.
 */
async function syncNow() {
    const token = getSessionToken();
    if (!token || liveState.busy) return false;
    if (document.hidden) {
        // Nothing is rendered while hidden, so there is no reason to spend the request.
        // Coming back triggers an immediate sync through the visibilitychange handler.
        scheduleLiveSync();
        return false;
    }
    liveState.busy = true;
    // A hung request is indistinguishable from a slow one from here, and only the second is
    // worth waiting for, so the request is given a ceiling. See `LIVE_SYNC_TIMEOUT_MS`.
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const abortTimer = controller
        ? window.setTimeout(() => { controller.abort(); }, LIVE_SYNC_TIMEOUT_MS)
        : undefined;
    try {
        const response = await fetch(`/api/user/updates${liveState.version ? `?version=${encodeURIComponent(liveState.version)}` : ''}`, {
            headers: { Authorization: `Bearer ${token}` },
            cache: 'no-store',
            // Absent where `AbortController` is unsupported rather than passed as undefined, so
            // the request is made exactly as it was before.
            ...(controller ? { signal: controller.signal } : {})
        });
        if (response.status === 304) {
            // The common case, and the reason this endpoint exists: nothing moved.
            liveState.consecutiveFailures = 0;
            liveState.lastSyncedAt = Date.now();
            paintLiveIndicator();
            return false;
        }
        if (!response.ok) {
            const error = new Error(`Sync failed (${response.status})`);
            error.status = response.status;
            if (handleUnauthorized(error)) {
                // The session is gone: stop the live-sync loop, there is nothing left to poll.
                stopLiveSync();
                return false;
            }
            throw error;
        }

        const payload = await response.json();
        liveState.version = payload.version;
        liveState.consecutiveFailures = 0;
        liveState.lastSyncedAt = Date.now();
        applyLiveUpdate(payload);
        paintLiveIndicator();
        return true;
    } catch (error) {
        liveState.consecutiveFailures += 1;
        paintLiveIndicator();
        return false;
    } finally {
        // Released first: an aborted request whose timeout is not cleared keeps the timer alive
        // for the full window after the loop has already moved on.
        if (abortTimer !== undefined) window.clearTimeout(abortTimer);
        liveState.busy = false;
        scheduleLiveSync();
    }
}

/**
 * Applies a change the server reported.
 *
 * Every step is conditional on the data having actually changed, so a sync that arrives
 * while the user is typing in the amount field cannot move the cursor, re-render a list
 * under the pointer, or replace a message they are reading.
 */
/**
 * Announces money returning to the balance, and links to the withdrawal that explains it.
 *
 * The link is the reason this can resolve a destination at all: a refund row's `source_id` is
 * `withdrawal:<id>`, which is the one ledger shape that names the record it belongs to, so the
 * row id is derivable without the server adding a field. Everything else in the live payload is
 * keyed on shapes that cannot say which withdrawal they are for.
 */
function announceLedgerRefund(entry, amount) {
    const match = /^withdrawal:(\d+)$/.exec(String(entry.source_id || '').trim());
    const title = 'Refund received';
    const message = `${formatBalance(amount)} returned to your balance.`;
    const options = match
        ? {
            tone: 'info',
            // `withdrawal_failed`, not `withdrawal`: the live ledger poll sees the refund the
            // server already recorded as a failed withdrawal, and any other category is a second
            // row in the dedup index -- so the reader would see the refund announced once by the
            // server and once by this poll.
            category: 'withdrawal_failed',
            withdrawalId: match[1]
        }
        : { tone: 'info', category: 'reward' };
    queueToast({ title, message, ...options });
    // The bell entry carries the id rather than a resolved link, so `notificationTarget` can
    // rebuild the destination from the row that is actually there. See `pushNotification`.
    pushNotification({
        title,
        message,
        tone: options.tone,
        category: options.category,
        ...(match ? { withdrawalId: match[1] } : {})
    });
}

/**
 * Refreshes the account panels that are not part of the live payload's core (rewards and
 * the level card). Coalesced so a burst of ledger/deposit changes produces one refetch.
 */
let liveViewRefreshTimer = null;
function scheduleLiveViewRefresh() {
    if (liveViewRefreshTimer) return;
    liveViewRefreshTimer = window.setTimeout(() => {
        liveViewRefreshTimer = null;
        loadUserRewards({ silent: true });
        updateAccountMenuLevel();

        // The account tabs show numbers that move with play, and a tab left open used to keep
        // yesterday's figures until a reload. Only the visible panel is refreshed, so a poll
        // does not fetch three screens nobody is looking at.
        const profilePanel = document.getElementById('account-panel-profile');
        if (profilePanel && !profilePanel.hidden && typeof loadProfileStats === 'function') {
            loadProfileStats();
        }

        const limitsPanel = document.getElementById('account-panel-limits');
        if (limitsPanel && !limitsPanel.hidden) {
            // Not while the player is typing a limit: rewriting the inputs under the cursor
            // reads as the form fighting back. The usage bars are still refreshed by the next
            // poll once the field is left.
            const active = document.activeElement;
            const editingLimits = active && active.tagName === 'INPUT'
                && String(active.id || '').startsWith('limits-');
            if (!editingLimits) loadLimits();
        }

        const toolsPanel = document.getElementById('account-panel-tools');
        if (toolsPanel && !toolsPanel.hidden && casinoToolsLoaded) {
            loadCasinoToolStats();
        }
    }, 600);
}

/**
 * The live payload carries the cash balance but not the per-coin holdings, so a credited
 * deposit used to update the dollar figure while the coin list beside it stayed at the
 * previous reading. Refetching the balance answer fills both from one reading.
 */
let liveBalanceRefreshTimer = null;
function scheduleBalanceRefresh() {
    if (liveBalanceRefreshTimer) return;
    liveBalanceRefreshTimer = window.setTimeout(() => {
        liveBalanceRefreshTimer = null;
        refreshBalance({ silent: true });
    }, 800);
}

function applyLiveUpdate(payload) {
    // The very first update establishes what already happened rather than reporting it.
    //
    // Without this, opening the page fires a toast for every reward the account has ever been
    // paid -- twenty of them, at once, for a reward that arrived last month. The first payload
    // is the state of the world as the page found it, so every row in it is marked seen without
    // being announced, and only rows that appear *after* this point are events.
    //
    // This is the same seeding the deposit path does with `creditedDepositsSeen`, and it is why
    // the flag is per-page-load rather than persisted: a reload should not replay history, but
    // it should also announce a reward that landed while the tab was closed.
    const firstUpdate = !liveState.seeded;
    liveState.seeded = true;

    if (typeof payload.balance === 'string' || payload.balance === null) {
        const nextBalanceNum = payload.balance === null ? 0 : Number(payload.balance);
        const nextDemoNum = payload.demoBalance === null || payload.demoBalance === undefined
            ? 0
            : Number(payload.demoBalance);
        const balanceChanged = nextBalanceNum !== accountState.balance;
        const demoChanged = typeof payload.demoBalance === 'string' &&
            nextDemoNum !== liveState.lastKnownDemoBalance;
        if (balanceChanged || demoChanged) {
            // `applyBalance` is the one place that writes the header and keeps the withdrawal
            // ceiling in step, so the live path routes through it rather than repeating it. A
            // live update that painted the header but left the withdrawal form capped at the
            // old balance would let someone request more than they have.
            //
            // `balance` can be `null` when the user has only demo funds -- the header still
            // needs to repaint, so `null` is coerced to `0` for display but is not treated as a
            // reward transition.
            applyBalance(payload.balance ?? '0', payload.demoBalance ?? '0');
            // The header figure is already current, but the coin list and the cashier's
            // source list come from the balance endpoint, so they are refetched together.
            scheduleBalanceRefresh();
            const cashierDialog = document.getElementById('cashier-dialog');
            if (cashierDialog?.open && cashierDialog.querySelector('#cashier-panel-withdraw:not([hidden])')) {
                updateCashierWithdrawFields();
            }
        }
    }

    const deposits = Array.isArray(payload.deposits) ? payload.deposits : [];
    const withdrawals = Array.isArray(payload.withdrawals) ? payload.withdrawals : [];
    // Kept so the deposit panel and live header indicator can read the status without issuing extra requests.
    lastKnownDeposits = deposits;
    lastKnownWithdrawals = withdrawals;
    // The wallet's incoming-deposit panel, painted from the same rows rather than fetching
    // them again: this poll already carries the status of every deposit on the account.
    adoptWalletDeposits(deposits);

    // The activity panel, repainted from these same lists rather than by asking for them again.
    // A second fetch would be the same two lists over the wire several times a minute, forever,
    // to render a panel that is on screen the whole time.
    renderLiveActivity(deposits, withdrawals);

    // Whether a payment is still outstanding decides how fast the next check is, and it is
    // also what the "waiting for payment" hint in the deposit panel reads from.
    liveState.awaitingDeposit = deposits.some((item) => {
        const status = String(item.status || '').toLowerCase();
        return status !== 'confirmed' && status !== 'paid' && status !== 'failed' && status !== 'expired' && status !== 'refunded';
    });
    liveState.awaitingWithdrawal = withdrawals.some((item) => {
        const status = String(item.status || '').toLowerCase();
        return status !== 'paid' && status !== 'failed' && status !== 'rejected' && status !== 'cancelled';
    });

    const cashierDialog = document.getElementById('cashier-dialog');
    const isDepositPanelOpen = cashierDialog?.open && cashierDialog.querySelector('#cashier-panel-deposit:not([hidden])');
    const isWithdrawPanelOpen = cashierDialog?.open && cashierDialog.querySelector('#cashier-panel-withdraw:not([hidden])');

    if (isDepositPanelOpen) {
        renderHistoryInto('deposit-history', deposits, 'deposit', 'No deposits yet.');
        paintDepositStatus();
    }
    if (isWithdrawPanelOpen) {
        renderHistoryInto('withdrawal-history', withdrawals, 'withdrawal', 'No withdrawals yet.');
    }

    // A credit that happened with no dialog open is announced rather than silently
    // redrawing a number, because the balance going up is the thing a user is waiting for
    // and they should not have to be watching the header to notice it.
    //
    // On the first update every row is seeded, whether or not it is announced. Without that,
    // opening a tab for an account with any deposit history fired "Deposit credited" once per
    // historical deposit -- the toast burst the `firstUpdate` note above describes, which had
    // been applied to the ledger rows and never to these two loops. The guard is
    // `isEventSinceLastSeen` rather than a blanket "skip the first update", so a credit that
    // landed while the tab was closed is still announced: it happened after the last moment
    // this browser was told about, which is the definition of an event.
    for (const item of deposits) {
        const status = String(item.status || '').toLowerCase();
        const credited = status === 'confirmed' || status === 'paid';
        const rejected = status === 'failed' || status === 'expired';

        // Pending / confirming / partially paid is deliberately silent in this loop. The
        // server writes those stages as durable `deposit_detected` and
        // `deposit_chain_confirmed` notifications, which the live notification stream renders
        // once. Announcing the same progress here would duplicate them and would also turn every
        // poll into another toast. Only a settled credit (or a terminal failure) is a client-side
        // local event.
        if (!credited && !rejected) continue;

        const state = credited ? 'credited' : 'rejected';
        if (depositStateSeen(item.id, state)) continue;
        depositStateSeen(item.id, state);
        if (firstUpdate && !isEventSinceLastSeen(credited ? item.credited_at : item.updated_at)) continue;

        if (credited) {
            // Announce the credit everywhere: when the dialog is open the user sees the
            // success screen, otherwise they get just the toast and bell so the money
            // arriving is an event, not a number they have to be watching for.
            const cashierDialog = document.getElementById('cashier-dialog');
            if (cashierDialog?.open && cashierDialog.querySelector('#cashier-panel-deposit:not([hidden])')) {
                showDepositSuccess(item);
            } else {
                notifyDepositConfirmed(item);
            }
        } else {
            notifyDepositRejected(item);
        }
    }

    // A withdrawal reaching a terminal state is announced the same way, and for the same
    // reason: the user is elsewhere on the page and should not have to poll their history
    // to learn their money left or was returned. Only the transitions into paid and failed
    // are announced -- a request sitting in `pending` is not an event, and saying so on
    // every poll would be noise.
    //
    // The event time differs per state on purpose. `paid_at` is when the money left, which is
    // what the user cares about and what `isEventSinceLastSeen` should be comparing. A failure
    // has no `paid_at`, and `updated_at` is the only record of when it was refused.
    for (const item of withdrawals) {
        const status = String(item.status || '').toLowerCase();
        const seenStatus = status === 'paid' ? 'paid' : status === 'failed' ? 'failed' : null;
        if (!seenStatus || withdrawalStateSeen(item.id, seenStatus)) continue;
        markWithdrawalSeen(item.id, seenStatus);
        if (firstUpdate && !isEventSinceLastSeen(status === 'paid' ? item.paid_at : item.updated_at)) continue;
        if (seenStatus === 'paid') {
            notifyWithdrawalPaid(item);
        } else {
            notifyWithdrawalFailed(item);
        }
    }

    // A balance can go up for reasons that have nothing to do with finishing an offer: an
    // operator correcting a row, a bonus, a migration, a test credit inserted by hand in the
    // database. The previous version of this code compared the balance delta against the
    // deposits and withdrawals it had already announced and, for anything left over, said
    // "Reward credited -- $10.00 credited to your balance from a completed offer." That is a
    // guess, and it was wrong every time the cause was not an offer: the only conclusion
    // available from a number was a hard-coded one, and a hand-inserted $10 came back as an
    // reward the user never earned.
    //
    // The server now sends the ledger rows that caused the change, so the cause is read rather
    // than inferred. A `conversion` is an offer reward and is announced as one. Anything else
    // -- an `adjustment`, a `bonus`, a row with no type this client knows -- is announced with
    // whatever description the ledger carries, or not at all if there is nothing to say.
    const transactions = Array.isArray(payload.transactions) ? payload.transactions : [];

    // The server's notifications, on the same poll that brings everything else.
    //
    // A notification raised by a path this tab cannot see -- the reconciliation cron settling a
    // payout, a stage recorded on another device -- moves none of the fields the version covers,
    // so without it on the payload the bell stays empty until a reload. Which is the whole reason
    // the notifications table exists rather than the bell being assembled in the browser.
    if (Array.isArray(payload.notifications)) {
        const incoming = payload.notifications;
        // Announce what is new to this tab, before the list replaces what it had.
        //
        // Without this a tip -- or any notification raised by a path this tab cannot see -- landed
        // in the bell and nowhere else, and the bell is the one place a reader does not look. The
        // ids already known are compared first so a poll that carries the same rows ten times a
        // minute does not announce them ten times; the toast is for the arrival, not the presence.
        announceNewNotifications(incoming, notificationStore);
        replaceNotifications(incoming);
    }

    // The Affiliates panel. The server has been putting `referrals` and `referralEarnings` on
    // this payload since the panel was added, but nothing read them -- so a new signup or a
    // referral credit only appeared after a reload. Applying them here is what makes the
    // panel live without a second poller of its own.
    if (Array.isArray(payload.referrals)) {
        profileState.referrals = payload.referrals;
        profileState.referralsLoaded = true;
        profileState.referralsError = null;
        if (payload.affiliateSummary && typeof payload.affiliateSummary === 'object') {
            const summary = payload.affiliateSummary;
            profileState.affiliateSummary = {
                totalEarned: Number(summary.totalEarned ?? profileState.referralEarnings ?? 0),
                pendingPayout: Number(summary.pendingPayout ?? 0),
                paidOut: Number(summary.paidOut ?? 0),
                referralCount: Number(summary.referralCount ?? payload.referrals.length),
                verifiedReferralCount: Number(summary.verifiedReferralCount ?? 0),
                currentPayoutAt: summary.currentPayoutAt || null,
                nextPayoutAt: summary.nextPayoutAt || null,
                scheduleLabel: summary.scheduleLabel || 'Every 2 weeks on Friday'
            };
        }
        const earned = Number(payload.referralEarnings);
        if (Number.isFinite(earned)) {
            profileState.referralEarnings = earned;
            if (profileState.affiliateSummary) {
                profileState.affiliateSummary.totalEarned = earned;
            }
        }
        renderAffiliatePanel();
    }

    // Owner-controlled withdrawal limits, on the same poll that detects the change.
    //
    // An owner can change the minimum/maximum at any time; without this an open
    // cashier kept showing (and accepting) the range from when it was opened, so a
    // $1 withdrawal still looked valid against a $4 minimum. Applying the fresh
    // limits here repaints the hint and the input bounds in real time.
    if (payload.gamblingLimits && typeof payload.gamblingLimits === 'object') {
        const nextMin = Number(payload.gamblingLimits.minimumUsd);
        const nextMax = Number(payload.gamblingLimits.maximumUsd);
        let limitsChanged = false;
        if (Number.isFinite(nextMin) && nextMin !== cashierWithdrawState.minimumUsd) {
            cashierWithdrawState.minimumUsd = nextMin;
            limitsChanged = true;
        }
        if (Number.isFinite(nextMax) && nextMax !== cashierWithdrawState.maximumUsd) {
            cashierWithdrawState.maximumUsd = nextMax;
            limitsChanged = true;
        }
        if (limitsChanged) paintCashierWithdrawLimits();
    }

    // Site feature flags, so a toggle an owner flips shows or hides the matching
    // cashier tab immediately rather than after a reload.
    if (payload.siteFeatures && typeof payload.siteFeatures === 'object' && !Array.isArray(payload.siteFeatures)) {
        let featuresChanged = false;
        for (const [name, enabled] of Object.entries(payload.siteFeatures)) {
            if (Object.prototype.hasOwnProperty.call(siteFeatureState, name)) {
                const next = Boolean(enabled);
                if (next !== siteFeatureState[name]) {
                    siteFeatureState[name] = next;
                    featuresChanged = true;
                }
            }
        }
        if (featuresChanged) applySiteFeatureGating();
    }

    // Account status, so freezing/banning an account re-gates an open cashier in
    // real time (deposit/tip/redeem hidden when restricted, all hidden when banned).
    if (typeof payload.accountStatus === 'string' && payload.accountStatus !== accountStatusState.status) {
        accountStatusState.status = payload.accountStatus;
        applyAccountStatusGating();
    }
    if (typeof payload.accountStatusReason === 'string') {
        accountStatusState.reason = payload.accountStatusReason;
    }

    // Promo code changes, so an owner console open on another device (or this one)
    // repaints the promo list the moment a code is created, toggled, or deleted.
    // Guarded against clobbering the limits form while the owner is typing in it.
    if (typeof payload.promosAt === 'string' && payload.promosAt !== liveState.lastPromosAt) {
        liveState.lastPromosAt = payload.promosAt;
        const promoList = document.getElementById('promo-list');
        const active = document.activeElement;
        const editingLimits = active && active.id && active.id.startsWith('owner-') &&
            active.tagName === 'INPUT' && active.type !== 'checkbox';
        if (promoList && !editingLimits && typeof loadOwnerOverview === 'function') {
            loadOwnerOverview();
        }
    }

    // Rewards and the level card are derived server state, so they are not repeated in every
    // poll. They are refetched only when this payload says something actually moved, which is
    // the point at which they can have changed too.
    scheduleLiveViewRefresh();
    let newLedgerRows = 0;
    for (const entry of transactions) {
        const id = String(entry?.id ?? '');
        if (id && liveState.seenTransactionIds.has(id)) continue;
        if (id) {
            liveState.seenTransactionIds.add(id);
            newLedgerRows += 1;
        }

        // Seeded rather than announced on the first update. See the `firstUpdate` note above.
        if (firstUpdate) continue;

        const amount = Number(entry?.amount);
        if (!Number.isFinite(amount) || amount <= 0) continue;

        // A refund is money coming *back*, and it was announced by nobody. The comment below used
        // to say a debit "is a withdrawal, and the withdrawal list already has its own
        // announcement for that" -- which was true of a payout that completes, because
        // `notifyWithdrawalPaid` fires from the webhook. It was not true of the refund, which is
        // written by a payout *run* rather than a webhook and therefore has no client-side
        // caller at all: the only trace it left was a row in the ledger. So when a withdrawal was
        // abandoned because the provider could not fund it, the user's money came back and the
        // page said nothing about it.
        if (entry.transaction_type === 'refund') {
            announceLedgerRefund(entry, amount);
            continue;
        }

        // Only a credit is an event worth announcing. A debit here is a withdrawal request, and
        // the withdrawal list already announces the one that matters -- the payout.
        if (entry.transaction_type !== 'conversion') continue;
        // The description is the ledger's own words for what paid out, which is more useful
        // than a fixed sentence and is what makes an offer reward read as an offer reward.
        const what = String(entry.description || '').trim() || 'a casino reward';
        // Demo and real rewards are the same event with a different balance behind it, so they
        // are announced from the same row. The only difference is which one the user can spend,
        // and saying so is the difference between a useful notice and one that overstates what
        // just happened to their money.
        const isDemo = entry.is_demo === true;
        const title = isDemo ? 'Demo reward credited' : 'Reward credited';
        // "your demo balance", not "your balance" with "demo" in front of the amount. A demo
        // credit does not reach the balance the user can spend, and the sentence is the only
        // thing that says which balance changed -- so the two wordings have to differ in the
        // phrase that carries the meaning, not by a word inserted earlier in the line. That also
        // keeps them distinguishable to anything reading the text, which is what stops a demo
        // reward being reported as spendable money.
                const balanceLabel = isDemo ? 'your demo balance' : 'your balance';
        const message = `${formatBalance(amount)} added to ${balanceLabel} from ${what}.`;

        // A demo reward is recorded but not toasted.
        //
        // Completing a survey is one click, so a reader working through a catalogue can earn four
        // in a minute and get four full-width toasts stacked over the page they are trying to
        // read -- each one styled as a balance change. The bell keeps the record; a toast would
        // interrupt, and it would be interrupting to say something the reader just caused and can
        // already see in the balance.
        if (!isDemo) {
            showToast(title, message, { tone: 'success', category: 'reward' });
        }
        pushNotification({
            title,
            message,
            tone: isDemo ? 'info' : 'success',
            category: 'reward',
            href: NOTIFICATION_TARGETS.reward.href
        });
    }

    // Update the tracked previous balances. Nothing announces from them any more -- the demo
    // notice above reads a ledger row, so it is keyed on that row's id and cannot fire twice
    // for one reward the way a difference between two numbers could.
    // `balance` can be `null` for demo-only accounts; coerced so the value is a number.
    if (typeof payload.balance === 'string' || payload.balance === null) {
        liveState.lastKnownBalance = payload.balance === null ? 0 : Number(payload.balance);
    }
    if (typeof payload.demoBalance === 'string') {
        liveState.lastKnownDemoBalance = Number(payload.demoBalance);
    }

    // Tell the history page that the ledger moved, so it refetches instead of waiting for a
    // reload. This is the whole real-time path for that list: `/api/user/updates` already runs
    // on a timer and already carries the rows that changed, so the list does not need a second
    // poller of its own competing with it for the same request.
    //
    // Keyed on ledger rows this payload actually introduced, which is what the comment above
    // this dispatch always claimed it did. `transactions.length > 0` is not that test: the
    // endpoint returns the twenty most recent ledger rows, so for any account with a single
    // transaction the length is twenty on every poll forever, and the list was refetching every
    // five seconds for a result that could not differ. A deposit moving from `processing` to
    // `confirmed` adds no ledger row, so it correctly does not refetch the transaction list --
    // it changes the deposit list, which `applyLiveUpdate` has already redrawn above.
    if (newLedgerRows > 0) {
        window.dispatchEvent(new CustomEvent('hoodbits:historyChanged', {
            detail: { version: payload.version }
        }));
    }

    // Everything in this payload has now been judged and either announced or deliberately
    // skipped, so "now" is the point any later tab should measure new events against. Written
    // at the end rather than the start, so a payload that throws partway through cannot leave
    // a timestamp claiming the user was told about things the rest of this function never got
    // to announce.
    // The player card is a live view of money that moves while it is on screen. Refreshing it
    // here is what makes a settled bet change the card instead of waiting for a reopen.
    schedulePlayerCardRefresh();

    writeLastSeenAt(Date.now());
}

/**
 * Paints the live status of the deposit currently on screen.
 *
 * The instructions panel used to say one fixed sentence for the whole life of the deposit,
 * which is the least useful sentence at the exact moment a user is staring at it: the money
 * has not arrived, and nothing on the page has changed to say so. The status comes from the
 * deposit rows the live sync already fetched, so it costs no extra request.
 */
/**
 * The progress line across the wallet while a deposit is in flight.
 *
 * The provider does not quote a confirmation time, so the bar is deliberately
 * open-ended: it eases toward 88% while waiting, holds there while the network
 * confirms, and completes when the credit lands. It is painted on the cashier
 * panel and on the balance panel so the whole wallet shows the same state, and
 * it is a hairline that never covers a control.
 *
 * `state` is one of 'waiting', 'confirming', 'credited', 'failed' or 'idle'.
 */
function paintDepositProgress(state) {
    for (const panel of document.querySelectorAll('.cashier-panel, .balance-panel')) {
        let bar = panel.querySelector(':scope > .cashier-progress');
        if (!bar) {
            bar = document.createElement('div');
            bar.className = 'cashier-progress';
            bar.setAttribute('aria-hidden', 'true');
            bar.append(document.createElement('span'));
            panel.prepend(bar);
        }
        if (state === 'idle') delete panel.dataset.depositState;
        else panel.dataset.depositState = state;
    }
}

function paintDepositStatus() {
    if (!activeDeposit || !activeDeposit.note) return;
    const cashierDialog = document.getElementById('cashier-dialog');
    if (!cashierDialog?.open || !cashierDialog.querySelector('#cashier-panel-deposit:not([hidden])')) return;

    const rows = lastKnownDeposits;
    if (!rows.length) {
        // An address has been generated but nothing has arrived yet: the waiting state is
        // exactly what the wallet should be showing.
        paintDepositProgress('waiting');
        return;
    }
    // A permanent address shows the newest arrival that is still in flight. Falling back to
    // `rows[0]` there would announce an old, already-credited deposit under a fresh address --
    // and when nothing has arrived yet, the note correctly stays on "waiting".
    const deposit = activeDeposit.id
        ? rows.find((item) => item.id === activeDeposit.id)
        : activeDeposit.permanent
            ? rows.find((item) => item.status === 'pending' || item.status === 'confirming')
            : rows[0];
    if (!deposit) return;

    const status = String(deposit.status || '').toLowerCase();
    const note = activeDeposit.note;
    note.classList.remove('is-credited', 'is-failed');

    if (status === 'confirmed' || status === 'paid') {
        note.classList.add('is-credited');
        note.textContent = `Credited to your balance on ${formatDateTime(deposit.credited_at || deposit.created_at)}.`;
        paintDepositProgress('credited');
        return;
    }
    if (status === 'failed' || status === 'expired') {
        note.classList.add('is-failed');
        note.textContent = status === 'expired'
            ? 'This address expired before the payment arrived. Start a new deposit to get a fresh address.'
            : 'The provider reported this payment as failed. Nothing was credited; you can start a new deposit.';
        paintDepositProgress('idle');
        return;
    }
    if (status === 'confirming') {
        note.textContent = 'The payment arrived and is being confirmed on the network. This usually takes a few minutes.';
        paintDepositProgress('confirming');
        return;
    }
    note.textContent = 'Waiting for the payment to arrive. Your balance updates automatically once the provider confirms it.';
    paintDepositProgress('waiting');
}

function isDialogOpen(id) {
    const dialog = document.getElementById(id);
    return Boolean(dialog && dialog.open);
}

/**
 * Says how current the page is, without a spinner.
 *
 * A page that updates itself needs to be able to say it stopped: a "live" indicator that
 * never acknowledges a failure is worse than none, because it tells the user the numbers
 * are current when they may not be. It is only rendered once a session exists, since a
 * logged-out visitor has nothing to sync.
 */
function paintLiveIndicator() {
    paintBalanceFreshness();

    const indicator = document.getElementById('live-indicator');
    if (!indicator) return;
    const token = getSessionToken();
    if (!token) {
        indicator.hidden = true;
        const rp = document.getElementById('rewards-popover');
        if (rp) rp.hidden = true;
        return;
    }
    indicator.hidden = false;
    const rp = document.getElementById('rewards-popover');
    if (rp) rp.hidden = false;

    const stateEl = document.getElementById('live-indicator-state');
    const ageEl = document.getElementById('live-indicator-age');
    const syncTrackEl = document.getElementById('live-track-sync');
    const depositTrackEl = document.getElementById('live-track-deposit');
    const withdrawalTrackEl = document.getElementById('live-track-withdrawal');
    const balanceTrackEl = document.getElementById('live-track-balance');
    const footEl = document.getElementById('live-indicator-panel-foot');

    const failing = liveConnectionFailing();
    const pendingDeposits = (Array.isArray(lastKnownDeposits) ? lastKnownDeposits : []).filter((d) => {
        const s = String(d.status || '').toLowerCase();
        return s !== 'confirmed' && s !== 'paid' && s !== 'failed' && s !== 'expired' && s !== 'refunded';
    });
    const confirmingDeposit = pendingDeposits.find((d) => {
        const s = String(d.status || '').toLowerCase();
        return s === 'confirming' || s === 'sending' || s === 'partially_paid';
    });
    const pendingWithdrawals = (Array.isArray(lastKnownWithdrawals) ? lastKnownWithdrawals : []).filter((w) => {
        const s = String(w.status || '').toLowerCase();
        return s !== 'paid' && s !== 'failed' && s !== 'rejected' && s !== 'cancelled';
    });

    const waiting = pendingDeposits.length > 0 || pendingWithdrawals.length > 0;
    const secondsAgo = liveState.lastSyncedAt
        ? Math.max(0, Math.round((Date.now() - liveState.lastSyncedAt) / 1000))
        : null;
    const ageText = secondsAgo === null ? '' : (secondsAgo < 3 ? 'just now' : `${secondsAgo}s ago`);

    if (navigator.onLine === false) {
        indicator.classList.add('is-stale');
        indicator.classList.remove('is-waiting');
        if (stateEl) stateEl.textContent = 'Offline';
        if (ageEl) ageEl.textContent = '';
        if (syncTrackEl) syncTrackEl.textContent = 'Browser offline — Waiting for network';
        if (footEl) footEl.textContent = 'Reconnect to resume live updates';
    } else if (failing) {
        indicator.classList.add('is-stale');
        indicator.classList.remove('is-waiting');
        if (stateEl) stateEl.textContent = 'Reconnecting...';
        if (ageEl) ageEl.textContent = ageText;
        if (syncTrackEl) {
            syncTrackEl.textContent = secondsAgo !== null
                ? `Connection lost — Last synced ${ageText}`
                : 'Connection lost — Retrying';
        }
        if (footEl) footEl.textContent = 'Retrying automatically';
    } else {
        indicator.classList.remove('is-stale');
        indicator.classList.toggle('is-waiting', waiting);

        if (confirmingDeposit) {
            const amt = Number(confirmingDeposit.usd_amount ?? confirmingDeposit.amount_usd ?? confirmingDeposit.amount);
            const coin = String(confirmingDeposit.pay_currency || confirmingDeposit.asset_code || '').toUpperCase();
            const label = Number.isFinite(amt) && amt > 0 ? `${formatBalance(amt)}${coin ? ` ${coin}` : ''}` : (coin || 'Crypto');
            if (stateEl) stateEl.textContent = `Confirming deposit — ${label}`;
        } else if (pendingDeposits.length > 0) {
            if (stateEl) stateEl.textContent = pendingDeposits.length === 1 ? 'Deposit incoming — Waiting' : `${pendingDeposits.length} deposits incoming`;
        } else if (pendingWithdrawals.length > 0) {
            const firstW = pendingWithdrawals[0];
            const amt = Number(firstW.amount);
            if (stateEl) stateEl.textContent = Number.isFinite(amt) && amt > 0 ? `Payout processing — ${formatBalance(amt)}` : 'Payout processing';
        } else {
            if (stateEl) stateEl.textContent = 'Live';
        }

        if (ageEl) ageEl.textContent = ageText;
        if (syncTrackEl) syncTrackEl.textContent = ageText ? `Connected — Synced ${ageText}` : 'Connected — Syncing';
        if (footEl) footEl.textContent = waiting ? 'Fast polling every 3s while pending' : 'Auto-updates every 8s';
    }

    if (depositTrackEl) {
        if (confirmingDeposit) {
            const coin = String(confirmingDeposit.pay_currency || confirmingDeposit.asset_code || 'crypto').toUpperCase();
            depositTrackEl.textContent = `Confirming ${coin} on chain (${pendingDeposits.length} active)`;
        } else if (pendingDeposits.length > 0) {
            depositTrackEl.textContent = `${pendingDeposits.length} deposit awaiting payment`;
        } else {
            depositTrackEl.textContent = 'No incoming deposits';
        }
    }

    if (withdrawalTrackEl) {
        if (pendingWithdrawals.length > 0) {
            const firstW = pendingWithdrawals[0];
            const amt = Number(firstW.amount);
            withdrawalTrackEl.textContent = pendingWithdrawals.length === 1 && Number.isFinite(amt)
                ? `Processing ${formatBalance(amt)} payout`
                : `${pendingWithdrawals.length} payouts processing`;
        } else {
            withdrawalTrackEl.textContent = 'No pending payouts';
        }
    }

    if (balanceTrackEl) {
        balanceTrackEl.textContent = Number.isFinite(accountState.balance)
            ? `${formatBalance(accountState.balance)} available`
            : 'Up to date';
    }
}

/* ------------------------------------------------- how fresh is the balance figure */

/**
 * How long the highlight on a changed balance lasts, and why.
 *
 * Long enough to see on a second glance, short enough that it is not decoration. Longer than
 * about a second and a balance that ticks every few seconds leaves the card permanently lit,
 * which stops meaning anything; much shorter and it is missed entirely, which leaves the class
 * looking like a bug rather than a signal.
 */
const BALANCE_FLASH_MS = 1500;

/** The account page's freshness line. Null on every page that has no balance card. */
const freshnessEl = document.getElementById('account-freshness');
const freshnessTextEl = document.getElementById('account-freshness-text');

let freshnessTimer = null;
let balanceFlashTimer = null;
/** When the figure last changed, or 0 if it never has. */
let balanceChangedAt = 0;
/**
 * How the freshness line was last worded, so the age is only rewritten when the wording
 * actually differs. Rewriting the text node on every tick is what turns a polite live region
 * into one that announces itself once a second.
 */
let freshnessWord = '';

/**
 * Says the balance changed, in the only place that knows: `applyBalance`.
 *
 * Not in the DOM observer or the live-sync poller, because both of those would report a change
 * that was not one -- the first paint, a re-render that rewrites the same figure, and a poll
 * that returned identical numbers are all writes to the element and none of them are news. This
 * compares the number, so "changed" means changed.
 *
 * Direction matters for the message: a rise is a reward landing, and saying so is the whole
 * point of a balance that updates itself. A fall is a withdrawal the visitor just made, which
 * they know about and do not need announced.
 */
function noteBalanceChange(previous, next) {
    if (!Number.isFinite(previous) || !Number.isFinite(next) || previous === next) return;
    balanceChangedAt = Date.now();

// Both figures that moved, so the flash is visible whether the reader is looking at the
    // collapsed trigger or has the panel open. It used to be the removed balance card's id,
    // which meant the highlight ran on an element that is not on the page -- invisible, and free.
    //
    // Written as a list rather than two blocks because the reset-then-reflow dance has to happen
    // on each of them, and doing it twice by hand is how one of them ends up missing.
    for (const id of ['balance-trigger-amount', 'balance-panel-cash']) {
        const figure = document.getElementById(id);
        if (!figure) continue;
        figure.classList.remove('is-updated');
        // Re-adding without a reflow in between does not restart a CSS animation, and this
        // class is the only thing the highlight runs off.
        void figure.offsetWidth;
        figure.classList.add('is-updated');
    }
    window.clearTimeout(balanceFlashTimer);
    balanceFlashTimer = setTimeout(() => {
        for (const id of ['balance-trigger-amount', 'balance-panel-cash']) {
            document.getElementById(id)?.classList.remove('is-updated');
        }
    }, BALANCE_FLASH_MS);

    // Wording, not a celebration. Which of the two it is, though, is worth saying: a rise is a
    // reward landing, which is the moment the card exists to report, and a fall is a withdrawal
    // the visitor just made and already knows about. The highlight is the alarm either way.
    freshnessWord = next > previous ? 'Reward received - balance updated' : 'Balance updated';
    paintBalanceFreshness(true);
}

/**
 * Paints "updated just now", or why it cannot say that.
 *
 * Four states, and the last is the one that matters:
 *
 *   no session      nothing to be fresh about, so the line is hidden
 *   never changed   the first figure has loaded but nothing has moved since
 *   failing         the connection is down and this number is the last known one, said
 *                   plainly, because a stale figure that looks live is worse than no figure
 *   aged            how long ago the number moved
 *
 * The wording is deliberately coarse. A precise "Updated 13s ago" would change every second,
 * and this line is inside an `aria-live="polite"` region: rewriting its text node on every
 * tick makes a screen reader say the same sentence over and over, which is worse than saying
 * less. Three wordings cover the first minute -- "just now", "less than a minute", then one
 * per minute -- so the region is written at most a few times a minute.
 *
 * Nothing is written at all when the wording is unchanged, which is the other half of that:
 * this runs off the live-sync timer, and that timer ticks several times a minute.
 */
function paintBalanceFreshness(force = false) {
    if (!freshnessEl || !freshnessTextEl) return;
    if (!getSessionToken()) {
        freshnessEl.hidden = true;
        return;
    }
    freshnessEl.hidden = false;

    const failing = liveConnectionFailing();
    const waiting = liveState.awaitingDeposit;
    const seconds = balanceChangedAt ? Math.round((Date.now() - balanceChangedAt) / 1000) : null;

    let wording;
    let tone;
    if (navigator.onLine === false) {
        // The same distinction the header indicator makes, for the same reason. This number is
        // stale because the reader has no network, which is a different sentence from the site
        // having stopped answering, and it needs a different response.
        tone = 'is-stale';
        wording = 'You are offline - balance may be out of date';
    } else if (failing) {
        tone = 'is-stale';
        wording = seconds === null
            ? 'Connection lost - balance may be out of date'
            : `Connection lost - last update ${seconds < 60 ? `${seconds}s ago` : `${Math.round(seconds / 60)} min ago`}`;
    } else if (waiting) {
        tone = 'is-waiting';
        wording = 'Waiting for a payment to arrive';
    } else if (seconds === null) {
        tone = '';
        wording = 'Checking your balance';
    } else if (seconds < 15) {
        tone = 'is-fresh';
        wording = 'Updated just now';
    } else if (seconds < 60) {
        tone = 'is-fresh';
        wording = 'Updated less than a minute ago';
    } else {
        const minutes = Math.round(seconds / 60);
        tone = minutes < 5 ? '' : 'is-stale';
        wording = `Updated ${minutes} min ago`;
    }

    // The first paint after a change has to land even if the previous wording was identical,
    // which is what `force` is for. Everything else waits for the words to differ.
    if (wording === freshnessWord && !force) return;
    freshnessWord = wording;
    freshnessTextEl.textContent = wording;
    freshnessEl.classList.toggle('is-fresh', tone === 'is-fresh');
    freshnessEl.classList.toggle('is-waiting', tone === 'is-waiting');
    freshnessEl.classList.toggle('is-stale', tone === 'is-stale');
}

/* ---------------------------------------------------------------- helpers */

async function requestJson(url, options = {}) {
    const headers = new Headers(options.headers);
    // Auto-set Content-Type for JSON bodies if not already set
    if (options.body && typeof options.body === 'string' && !headers.has('Content-Type')) {
        headers.set('Content-Type', 'application/json');
    }
    const response = await fetch(url, { ...options, headers });
    const contentType = response.headers.get('content-type') || '';
    const payload = contentType.includes('application/json')
        ? await response.json()
        : await response.text();

    if (!response.ok) {
        const error = new Error(payload?.error || payload || 'The request could not be completed.');
        error.status = response.status;
        error.payload = payload;
        throw error;
    }
    return payload;
}

function formatBalance(value) {
    const balance = Number(value);
    return Number.isFinite(balance)
        ? new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(balance)
        : '--';
}

function setFormMessage(id, text, variant) {
    const element = document.getElementById(id);
    if (!element) return;
    element.className = 'form-message';
    if (variant) element.classList.add(`is-${variant}`);
    element.textContent = text;
    if (text && variant === 'error') element.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

function clearDepositMessage() { setFormMessage('deposit-message', ''); }
function clearWithdrawMessage() { setFormMessage('withdraw-message', ''); }

function setHint(id, text, isError) {
    const hint = document.getElementById(id);
    if (!hint) return;
    hint.textContent = text;
    hint.classList.toggle('is-error', Boolean(isError));
}

/** Ends a session: invalidates the server-side token, then clears the local copy. */
function signOut({ leave = false } = {}) {
    const token = getSessionToken();
    if (token) {
        // Fire-and-forget: the local token is cleared immediately below, so a
        // server call that is still in flight when the tab closes does not delay
        // the sign-out. The fetch is not awaited because callers (handleUnauthorized,
        // handleAccountButton) treat this as synchronous.
        fetch('/api/auth/logout', {
            method: 'POST',
            headers: { Authorization: `Bearer ${token}` },
            body: '{}'
        }).catch(() => {});
    }
    sessionStorage.removeItem(accountTokenKey);
    // With the token. The address belongs to the session that just ended, and leaving it
    // would pre-fill the support form for whoever signs in next on this tab.
    sessionStorage.removeItem(accountEmailKey);
    // The switch belongs to the session that just ended. Left painted at whatever it was, it
    // would show the previous user's setting to whoever signs in next on this tab.
    // The profile belongs to the session that just ended, and it is the sharper case of the
    // same problem: a name and a picture left painted belong to someone who is no longer
    // signed in, and the next person to use this tab would be looking at their own account
    // page with the previous user's name on it.
    profileState.displayName = '';
    profileState.avatarData = null;
    profileState.email = '';
    profileState.accountId = null;
    profileState.joinedAt = null;
    profileState.saved = { displayName: '', avatarData: null };
    profileState.loaded = false;
    profileState.saving = false;
    profileState.dirty = false;
    const profileNameInput = document.getElementById('profile-display-name');
    if (profileNameInput) profileNameInput.value = '';
    if (typeof resetCashierDepositState === 'function') {
        resetCashierDepositState();
    }
    lastRenderedCoins = null;
    walletSettingsLoadedToken = '';
    // The selected currency is part of the wallet's view, and the wallet is about to belong to
    // somebody else. Back to USD rather than the previous account's last coin.
    walletCoinSelection.coin = 'USD';
    try { window.localStorage.removeItem(WALLET_CURRENCY_KEY); } catch {}
    try { window.localStorage.removeItem('hoodbits:wallet-settings'); } catch {}
    // The coin defaults are account-specific too. Leaving them behind would open the cashier
    // for the next person on this browser on the previous account's saved coin.
    if (typeof walletDefaults !== 'undefined') {
        walletDefaults.depositCoin = '';
        walletDefaults.withdrawCoin = '';
        walletDefaults.network = '';
        walletDefaults.autoCopy = false;
    }
    try { window.localStorage.removeItem('hoodbits:wallet-defaults'); } catch {}
    syncAccountControls();
    renderProfileEditor();

    // Signing out of a page that requires a session leaves the visitor somewhere they can
    // no longer do anything: the controls have just gone grey and the gate would refuse them
    // on the next reload. So a deliberate sign-out leaves the private area, rather than
    // stranding them on it. `handleUnauthorized` passes `leave: false` because it sends them
    // to sign in itself, which is the better answer for an expired session.
    if (leave && document.body?.dataset.requiresSession === 'true' && window.HoodbitsSession) {
        // Signing out is a signed-out state, so it ends on the sign-in page rather than on `/`,
        // which would only bounce through the gate a moment later.
        window.HoodbitsSession.goToLogin('/');
    }
}

/**
 * Whether this tab has already reacted to losing its session.
 *
 * Read and written only by `handleUnauthorized`, and never reset. See the note there.
 */
let sessionExpiryHandled = false;

/**
 * What happens when the server says the token is no longer good.
 *
 * The token is checked only by the API, so an expired or revoked session is discovered
 * here rather than at page load. Signing out alone left the visitor on a page whose
 * controls had just gone grey, with a toast that said "session expired" and nothing to do
 * about it -- so they were sent to sign in, and returned to the page they were on. The
 * toast is kept because it says *why*, which a bare sign-in form does not.
 *
 * Returns true when the error was a 401, so callers can skip their own failure handling:
 * a re-authentication prompt is not something to also render as "Could not load your
 * history".
 */
let lastAccountToastAt = 0;
let lastAccountToastMsg = '';

/**
 * A calm, deduped toast for "you can't do that on this account".
 *
 * A banned/frozen account is still signed in -- the action is refused, not the
 * session -- so a blocking page error is the wrong shape. This shows one tidy
 * toast and collapses an identical one within a few seconds, so a user tapping a
 * blocked control repeatedly gets a single calm message instead of a stack.
 */
function showAccountStatusToast(message) {
    const text = String(message || '').trim() || 'This action is not available on your account right now.';
    const now = Date.now();
    if (text === lastAccountToastMsg && now - lastAccountToastAt < 4000) return;
    lastAccountToastMsg = text;
    lastAccountToastAt = now;
    if (typeof showToast === 'function') {
        showToast('Not available', text, { tone: 'warning', category: 'account' });
    }
}

/**
 * The full-screen "account disabled" panel shown to a banned user.
 *
 * A banned account is not a sign-in problem, so the login dialog is the wrong
 * thing to show. This replaces it with a clear panel that states the account is
 * disabled and, when the operator gave one, the reason. Built in JS so it works
 * on every page without per-page markup.
 */
function showBannedDialog(reason) {
    let overlay = document.getElementById('banned-overlay');
    if (!overlay) {
        overlay = document.createElement('div');
        overlay.id = 'banned-overlay';
        overlay.className = 'banned-overlay';
        overlay.innerHTML = `
            <div class="banned-card" role="alertdialog" aria-modal="true" aria-labelledby="banned-title">
                <div class="banned-icon" aria-hidden="true">⛔</div>
                <h2 class="banned-title" id="banned-title">Account disabled</h2>
                <p class="banned-lead">This account has been banned and can no longer access the site.</p>
                <p class="banned-reason" id="banned-reason" hidden></p>
                <p class="banned-help">If you believe this is a mistake, contact support.</p>
                <div class="banned-actions">
                    <a class="button button-accent" href="/banned">View full decision</a>
                    <button type="button" class="button button-quiet banned-contact" id="banned-contact">Contact support</button>
                </div>
            </div>
        `;
        overlay.querySelector('#banned-contact')?.addEventListener('click', () => {
            // Reuse the site's contact dialog if it is on the page.
            const trigger = document.querySelector('[data-contact-trigger]');
            if (trigger) {
                trigger.click();
                return;
            }
            const dialog = document.getElementById('contact-dialog');
            if (dialog && typeof dialog.showModal === 'function') {
                dialog.showModal();
                return;
            }
            // Last resort: open the visitor's mail client to the site's support address.
            window.location.href = 'mailto:support@' + window.location.hostname;
        });
        document.body.appendChild(overlay);
    }
    const reasonEl = overlay.querySelector('#banned-reason');
    const text = String(reason || '').trim();
    if (reasonEl) {
        reasonEl.textContent = text ? `Reason: ${text}` : '';
        reasonEl.hidden = !text;
    }
    overlay.hidden = false;
}

function handleUnauthorized(error) {
    // A banned/frozen account is not a session problem. Show a toast for the
    // blocked action instead of the raw "This account has been disabled." page
    // error, and stop the caller from also printing it.
    if (error.status === 403) {
        const code = error.payload?.code || '';
        const message = error.payload?.message || error.message || '';
        const isBanned = code === 'account_disabled' || /banned|account has been disabled/i.test(message);
        const accountRelated = isBanned || code === 'account_restricted'
            || /account is currently|frozen|under investigation|restricted/i.test(message);
        if (isBanned) {
            // The banned page carries the provider reference, the date and the device
            // evidence. A toast on whatever page the player happened to be on cannot tell
            // them why the account closed, so send them to the page that can.
            if (window.location.pathname !== '/banned') {
                window.location.replace('/banned');
                return true;
            }
            // Pull the operator's reason out of the message when it carries one.
            const match = message.match(/Reason:\s*(.+)$/i);
            showBannedDialog(match ? match[1] : (accountStatusState.reason || ''));
            return true;
        }
        if (accountRelated) {
            showAccountStatusToast(message);
            return true;
        }
        return false;
    }
    if (error.status !== 401) return false;

    // Only the first 401 does the work. Several requests are in flight whenever this happens --
    // the live sync, a history fetch, a balance read -- and they all come back 401 together.
    // Each one used to run the whole handler: sign out, push a "Session expired" toast, push a
    // bell entry, open the sign-in dialog. So an expired session produced a stack of identical
    // toasts and several sign-in dialogs fighting over the same modal, and the visitor's first
    // impression of signing in was a pile of duplicates.
    //
    // The flag is deliberately never reset. A tab that has lost its session has lost it, and
    // signing in again navigates, so re-arming this would only serve the case where a new
    // session in the same document expires again -- which is not reachable without a reload.
    if (sessionExpiryHandled) return true;
    sessionExpiryHandled = true;

    signOut();
    // Straight to the sign-in page. The embedded `#account-dialog` used to open in place here,
    // which painted the old auth markup over the page the visitor was on and left an expired
    // session looking like a pop-up rather than a redirect. No toast either: the navigation is
    // immediate, so it would only flash on the way out.
    if (window.HoodbitsSession) {
        window.HoodbitsSession.goToLogin(window.HoodbitsSession.currentReturnPath());
    } else {
        window.location.replace('/identity/u/login');
    }
    return true;
}

/**
 * Paints every part of the account identity: the header menu, the greeting, and the mark.
 *
 * The user's own picture when they have set one, the brand mark otherwise. The mark is not a
 * generic "signed in" glyph: it is the logo the rest of the product uses, and it stays
 * correct for a visitor who has not chosen a picture -- which is everyone on their first
 * visit, and anyone who never sets one.
 *
 * The same values are written to several places -- the trigger, the panel header, the
 * greeting -- from one state object, so they cannot disagree with each other. A header that
 * says "Ada" above a panel that says "Your account" is the kind of small wrongness that
 * makes a whole page feel unfinished.
 */
/**
 * Paints the account avatar/name/email into the header and account menu.
 * Reads from a single `profileState` so the header and menu never disagree.
 */
const HB_AVATAR_SVG = `<svg viewBox="0 0 120 120" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Hoodbits"><defs><linearGradient id="hb-grad" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#4ade80"/><stop offset="0.5" stop-color="#10b981"/><stop offset="1" stop-color="#059669"/></linearGradient><radialGradient id="hb-glow" cx="50%" cy="50%" r="50%"><stop offset="0" stop-color="#34d399" stop-opacity="0.4"/><stop offset="1" stop-color="#059669" stop-opacity="0"/></radialGradient></defs><circle cx="60" cy="60" r="54" fill="url(#hb-glow)"/><rect x="12" y="12" width="96" height="96" rx="24" fill="url(#hb-grad)" stroke="#064e3b" stroke-width="2"/><rect x="16" y="16" width="88" height="88" rx="20" fill="none" stroke="#6ee7b7" stroke-width="1" opacity="0.3"/><text x="60" y="72" font-family="system-ui, -apple-system, sans-serif" font-size="48" font-weight="900" fill="#04130d" text-anchor="middle" letter-spacing="-0.05em">HB</text><circle cx="30" cy="30" r="4" fill="#fef3c7" opacity="0.9"/><circle cx="90" cy="90" r="3" fill="#fef3c7" opacity="0.7"/><circle cx="90" cy="30" r="3" fill="#a7f3d0" opacity="0.8"/><circle cx="30" cy="90" r="2" fill="#a7f3d0" opacity="0.6"/></svg>`;
/**
 * The default avatar as a data URL, for the `<img>` previews that need a `src`.
 *
 * `btoa` is a browser global, and a page is not the only place this file is evaluated: it is
 * also read top to bottom in a bare context by `check:runtime`, where `btoa` does not exist
 * at all -- and an exception on this line stopped the whole file, so every declaration
 * after it silently never happened and the check reported the next thing to touch one as
 * being read "before initialization". A plain percent-encoded data URL is just as valid an
 * answer there, so the avatar is still an image in both contexts.
 */
const HB_AVATAR_DATA_URL = typeof btoa === 'function'
    ? 'data:image/svg+xml;base64,' + btoa(HB_AVATAR_SVG)
    : 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(HB_AVATAR_SVG);

function setAvatarElement(element, avatarData) {
    if (!element) return;
    // `SVGElement.width` is an SVGAnimatedLength object, not a number. Assigning it to an
    // <img> produced an invalid width and let the picture escape its slot, which is one of
    // the ways the header avatar looked wrong after an upload. Read the numeric attributes
    // and fall back to the rendered box instead.
    const attributeSize = (name, fallback) => {
        const fromAttr = Number(element.getAttribute?.(name));
        if (Number.isFinite(fromAttr) && fromAttr > 0) return fromAttr;
        const fromProp = element[name];
        if (typeof fromProp === 'number' && Number.isFinite(fromProp) && fromProp > 0) return fromProp;
        return fallback;
    };
    const width = attributeSize('width', 38);
    const height = attributeSize('height', width);

    if (avatarData) {
        // User has custom avatar - replace SVG with img if needed
        if (element.tagName === 'SVG') {
            const img = document.createElement('img');
            img.id = element.id;
            img.className = element.className;
            img.width = width;
            img.height = height;
            img.alt = '';
            img.src = avatarData;
            element.replaceWith(img);
            return img;
        } else {
            element.src = avatarData;
            return element;
        }
    } else {
        // No custom avatar - ensure SVG is shown (replace img with SVG if needed)
        if (element.tagName === 'IMG') {
            const svgContainer = document.createElement('div');
            svgContainer.id = element.id;
            svgContainer.className = element.className;
            svgContainer.innerHTML = HB_AVATAR_SVG;
            const svg = svgContainer.firstElementChild;
            // Guarded, because this markup is a string: if it ever stops parsing there is no
            // first element, and the exception would leave the avatar half-replaced rather
            // than simply unchanged.
            if (!svg) return element;
            svg.setAttribute('width', String(width));
            svg.setAttribute('height', String(height));
            element.replaceWith(svg);
            return svg;
        }
        return element;
    }
}


/**
 * Renders an avatar (img or SVG) into a container element that can be either
 * an existing img/svg or a div wrapper that will receive the avatar as a child.
 */
function renderAvatarInto(container, avatarData, size) {
    if (!container) return;
    const existingImg = container.querySelector('img');
    const existingSvg = container.querySelector('svg');

    if (avatarData) {
        if (existingImg) {
            existingImg.src = avatarData;
            existingImg.width = size;
            existingImg.height = size;
            existingImg.hidden = false;
            if (existingSvg) existingSvg.hidden = true;
        } else {
            // Remove any SVG
            if (existingSvg) existingSvg.remove();
            const img = document.createElement('img');
            img.src = avatarData;
            img.width = size;
            img.height = size;
            img.alt = '';
            img.style.width = size + 'px';
            img.style.height = size + 'px';
            img.style.borderRadius = 'inherit';
            img.style.objectFit = 'cover';
            container.appendChild(img);
        }
    } else {
        // Show default HB avatar SVG
        if (existingImg) existingImg.remove();
        if (!existingSvg) {
            // The default avatar is the SVG itself, not a wrapper around it. The wrapper was
            // a `div.avatar-wrapper` that was never appended -- the SVG was appended in its
            // place and the wrapper was thrown away -- so the class reached no element at all,
            // and `querySelector('div.avatar-wrapper')` could only ever return null.
            const template = document.createElement('div');
            template.innerHTML = HB_AVATAR_SVG;
            const svg = template.firstElementChild;
            if (!svg) return;
            svg.width = size;
            svg.height = size;
            container.appendChild(svg);
        } else {
            existingSvg.width = size;
            existingSvg.height = size;
            existingSvg.hidden = false;
        }
    }
}

/**
 * The level percentage as a person should read it: exact to two decimals when
 * it has a fraction, and a plain integer when it does not. The level maths
 * carries the fraction anyway; rounding it to a whole number here was the only
 * reason 67.07% could never be shown.
 */
function formatLevelPercent(value) {
    const number = Number(value);
    if (!Number.isFinite(number)) return '0';
    const clamped = Math.min(100, Math.max(0, number));
    return Number.isInteger(clamped) ? String(clamped) : clamped.toFixed(2);
}

function paintAccountAvatar() {
    const connected = Boolean(getSessionToken());
    const avatarData = connected && profileState.avatarData ? profileState.avatarData : null;

    // Header avatar (shown on pages without account menu)
    const headerAvatar = document.getElementById('account-avatar');
    if (headerAvatar) {
        const newEl = setAvatarElement(headerAvatar, avatarData);
        if (newEl) {
            newEl.hidden = !connected || document.getElementById('account-menu') !== null;
        }
    }

    const name = connected ? profileState.displayName?.trim() : '';
    const email = connected ? profileState.email : '';
    const username = connected ? profileState.username : '';

    const menu = document.getElementById('account-menu');
    if (menu) menu.hidden = !connected;
    const accountButton = document.getElementById('account-button');
    if (accountButton && connected) {
        accountButton.hidden = document.getElementById('account-menu') !== null;
    }

    // --- NEW: Render Account Menu Trigger (Header) ---
    const triggerAvatar = document.getElementById('account-menu-trigger-avatar');
    if (triggerAvatar) {
        renderAvatarInto(triggerAvatar, avatarData, 32);
    }
    const triggerName = document.getElementById('account-menu-trigger-name');
    if (triggerName) triggerName.textContent = name || username || 'Your account';
    const triggerLevel = document.getElementById('account-menu-trigger-level');
    if (triggerLevel) {
        if (connected && Number(profileState.level) > 0) {
            triggerLevel.textContent = 'Level ' + profileState.level;
            triggerLevel.hidden = false;
        } else {
            triggerLevel.hidden = true;
        }
    }

    // Menu avatars (legacy - kept for compatibility with existing pages)
    for (const id of ['account-menu-avatar', 'account-menu-avatar-lg']) {
        const el = document.getElementById(id);
        if (el) setAvatarElement(el, avatarData);
    }
    for (const id of ['account-menu-name', 'account-menu-header-name']) {
        const element = document.getElementById(id);
        if (element) element.textContent = name || username || 'Your account';
    }
    const menuEmailEl = document.getElementById('account-menu-email');
    if (menuEmailEl) {
        menuEmailEl.textContent = email || '';
        menuEmailEl.hidden = !(email && email.length > 0);
    }
    const headerEmailEl = document.getElementById('account-menu-header-email');
    if (headerEmailEl) {
        const statusLabel = profileState.isOwner ? 'Owner' : (email ? 'Member' : '');
        headerEmailEl.textContent = statusLabel;
        headerEmailEl.hidden = !statusLabel;
    }

    // --- NEW: Render Dropdown User Row ---
    const userRowAvatar = document.getElementById('account-menu-user-avatar');
    if (userRowAvatar) {
        renderAvatarInto(userRowAvatar, avatarData, 48);
    }
    const userRowName = document.getElementById('account-menu-user-name');
    if (userRowName) userRowName.textContent = name || username || 'Your account';
    const userRowLevel = document.getElementById('account-menu-user-level');
    if (userRowLevel) {
        if (connected && Number(profileState.level) > 0) {
            userRowLevel.textContent = 'Level ' + profileState.level;
            userRowLevel.hidden = false;
        } else {
            userRowLevel.hidden = true;
        }
    }

    // --- NEW: Render XP Progress Bar in Dropdown ---
    const xpProgress = document.getElementById('account-menu-xp-progress');
    const xpFill = document.getElementById('account-menu-xp-fill');
    const xpBar = xpFill?.parentElement;
    const xpLabelLeft = document.getElementById('account-menu-xp-label-left');
    const xpLabelCenter = document.getElementById('account-menu-xp-label-center');
    const xpLabelRight = document.getElementById('account-menu-xp-label-right');
    if (xpProgress && xpFill && xpBar && xpLabelLeft && xpLabelCenter && xpLabelRight) {
        if (connected && profileState.level > 0) {
            const percent = Math.min(100, Math.max(0, Math.round(profileState.progressPercent || 0)));
            xpFill.style.width = percent + '%';
            xpBar.setAttribute('aria-valuenow', String(percent));
            xpBar.setAttribute('aria-valuetext', `Level ${profileState.level}, ${formatLevelPercent(profileState.progressPercent)}% complete`);
            xpProgress.hidden = false;
            xpLabelLeft.textContent = 'Level ' + profileState.level;
            xpLabelCenter.textContent = formatLevelPercent(profileState.progressPercent) + '%';
            xpLabelRight.textContent = 'Level ' + Math.min(Number(profileState.maxLevel) || 50, profileState.level + 1);
        } else {
            xpProgress.hidden = true;
        }
    }

    // Update XP progress bar in legacy level card (for compatibility)
    updateAccountMenuLevel();

    const greeting = document.getElementById('account-greeting');
    if (greeting) {
        const salutation = name || (email ? email.split('@')[0] : '');
        greeting.textContent = salutation ? 'Welcome back, ' + salutation : '';
        greeting.hidden = !connected || salutation.length === 0;
    }

    renderAffiliatePanel();

    if (!connected) closeAccountMenu();
}

/**
 * What one confirmed referral pays.
 *
 * Written here rather than read from the server because the panel quotes it in two places -- the
 * note under the earnings card and every row of the referred-users table -- and a figure the
 * server owns would have to be fetched before either could be drawn. The amount is fixed and
 * documented on the server (`identity.REFERRAL_CREDIT_USD`); if it ever changes, it changes in
 * both places, and the test that follows the total through the panel is what would catch a
 * mismatch.
 */
const REFERRAL_CREDIT_USD = 1.00;

/**
 * Paints the Affiliates panel from the profile and the referrals list.
 *
 * Split out of `paintAccountAvatar` so the panel can be re-rendered on its own -- it is repainted
 * when the live sync arrives, and that happens after the avatar paint. Keeping it in the avatar
 * function would mean the panel's state depends on the order of two unrelated updates.
 *
 * The link is composed here rather than stored: it is the site's own address plus the code, so if
 * the deployment's address ever changes the panel still shows the right one. The code itself stays
 * visible too, because some people will type it into a signup form rather than click a link, and
 * both spellings are correct.
 *
 * The link wraps rather than being shortened. It used to carry a second span with the absolute URL
 * shown only when the first was clipped, but the check could never fire: the link wraps with
 * `word-break: break-all`, so its scroll width never exceeded its box and the fallback was
 * therefore always visible -- which put two addresses for the same code on the page, the exact
 * duplication the fallback existed to prevent. One wrapping address is better than two.
 *
 * The earnings figure is read from the database rather than hardcoded, so the moment a payout is
 * wired up the panel shows the real number without a markup edit.
 */
function renderAffiliatePanel() {
    const code = (profileState.referralCode || '').trim();

    // The link and the code. Both appear only when there is something to show, so the panel
    // never presents an empty box as a broken code.
    const link = document.getElementById('affiliate-link');
    const copyLink = document.getElementById('affiliate-copy-link');
    const copyCode = document.getElementById('account-referral-copy-code');
    const inlineCodeNode = document.getElementById('account-referral-code-inline');
    const shareRow = document.getElementById('affiliate-share-row');
    const codeRow = document.getElementById('affiliate-code-row');

    if (code) {
        const href = `/r/${code}`;
        if (shareRow) shareRow.hidden = false;
        if (codeRow) codeRow.hidden = false;
        if (link) {
            link.href = href;
            link.textContent = href;
            // The URL is the link's visible text, which is also its accessible name -- and a bare
            // URL announces as "link to /r/QUIETONE", which is accurate but useless to a screen
            // reader navigating by control. The label says what it is for.
            link.setAttribute('aria-label', `Shareable referral link: ${href}`);
            link.hidden = false;
        }
        if (copyLink) {
            // The absolute URL goes on the clipboard, not the relative one. `/r/CODE` is what the
            // link is; `https://the-site/r/CODE` is what can actually be pasted into a chat, and
            // sending someone a path they have to reassemble is the whole thing a shareable link
            // exists to avoid.
            copyLink.dataset.value = new URL(href, window.location.origin).href;
            copyLink.hidden = false;
        }
        if (inlineCodeNode) inlineCodeNode.textContent = code;
        if (copyCode) {
            copyCode.dataset.value = code;
            copyCode.hidden = false;
        }
    } else {
        // Signed out, or an account with no code yet. Everything that shows a value is hidden,
        // so the panel reads as "there is nothing here" rather than as a row of dashes.
        for (const element of [link, copyLink, copyCode, inlineCodeNode, shareRow, codeRow]) {
            if (element) element.hidden = true;
        }
    }

    // Copy button handlers for the affiliate link and code.
    async function copyToClipboard(text, button, label) {
        try {
            if (navigator.clipboard?.writeText) {
                await navigator.clipboard.writeText(text);
                button.title = `Copied ${label}!`;
                setTimeout(() => { button.title = `Copy ${label}`; }, 2000);
            } else {
                throw new Error('Clipboard not available');
            }
        } catch {
            // Fallback: select the text for manual copy
            const temp = document.createElement('input');
            temp.value = text;
            document.body.appendChild(temp);
            temp.select();
            document.execCommand('copy');
            document.body.removeChild(temp);
            button.title = `Copied ${label}!`;
            setTimeout(() => { button.title = `Copy ${label}`; }, 2000);
        }
    }

    if (copyLink) {
        copyLink.onclick = () => copyToClipboard(copyLink.dataset.value, copyLink, 'link');
    }
    if (copyCode) {
        copyCode.onclick = () => copyToClipboard(copyCode.dataset.value, copyCode, 'code');
    }

    // Earnings. Every number comes from the server; the countdown is derived from the schedule
    // the server sent, so the panel cannot invent a payout date.
    const earnings = document.getElementById('affiliate-earnings-value');
    const pendingPayoutEl = document.getElementById('affiliate-pending-payout');
    const paidOutEl = document.getElementById('affiliate-paid-out');
    const nextPayout = document.getElementById('affiliate-next-payout');
    const referredCount = document.getElementById('affiliate-referred-count');
    const verifiedNote = document.getElementById('affiliate-verified-note');
    const referralsPill = document.getElementById('affiliate-referrals-pill');
    const countdown = document.getElementById('affiliate-payout-countdown');
    const payoutFill = document.getElementById('affiliate-payout-fill');
    const payoutBar = document.getElementById('affiliate-payout-bar');

    const affSummary = profileState.affiliateSummary || {};
    const totalEarnedVal = Number.isFinite(Number(affSummary.totalEarned))
        ? Number(affSummary.totalEarned)
        : (profileState.referralEarnings ?? 0);
    const pendingVal = Number(affSummary.pendingPayout ?? 0);
    const paidOutVal = Number(affSummary.paidOut ?? 0);
    const fallbackCount = profileState.referrals.length;
    const referralCountVal = Number.isFinite(Number(affSummary.referralCount))
        ? Number(affSummary.referralCount)
        : fallbackCount;
    const verifiedCountVal = Number.isFinite(Number(affSummary.verifiedReferralCount))
        ? Number(affSummary.verifiedReferralCount)
        : profileState.referrals.filter((row) => row.emailVerified).length;

    if (earnings) earnings.textContent = formatBalance(totalEarnedVal);
    if (pendingPayoutEl) pendingPayoutEl.textContent = formatBalance(pendingVal);
    if (paidOutEl) paidOutEl.textContent = formatBalance(paidOutVal);
    if (referredCount) referredCount.textContent = String(referralCountVal);
    if (verifiedNote) {
        verifiedNote.textContent = referralCountVal > 0
            ? `${verifiedCountVal} of ${referralCountVal} verified`
            : 'No referrals yet';
    }
    if (referralsPill) referralsPill.textContent = String(referralCountVal);

    if (nextPayout || countdown || payoutFill || payoutBar) {
        const nextMs = affSummary.nextPayoutAt ? new Date(affSummary.nextPayoutAt).getTime() : NaN;
        const currentMs = affSummary.currentPayoutAt ? new Date(affSummary.currentPayoutAt).getTime() : NaN;
        if (Number.isFinite(nextMs)) {
            const span = Number.isFinite(currentMs) && nextMs > currentMs
                ? nextMs - currentMs
                : 14 * 86400000;
            const elapsed = Number.isFinite(currentMs)
                ? Math.min(span, Math.max(0, Date.now() - currentMs))
                : 0;
            const percent = Math.round((elapsed / span) * 100);
            const diffMs = Math.max(0, nextMs - Date.now());
            const days = Math.floor(diffMs / 86400000);
            const hrs = Math.floor((diffMs % 86400000) / 3600000);
            const mins = Math.floor((diffMs % 3600000) / 60000);
            const dateLabel = new Date(nextMs).toLocaleDateString('en-US', {
                weekday: 'short', month: 'short', day: 'numeric'
            });

            if (nextPayout) nextPayout.textContent = `${dateLabel} · ${affSummary.scheduleLabel || 'Every 2 weeks on Friday'}`;
            if (countdown) {
                countdown.textContent = days > 0
                    ? `${days}d ${hrs}h`
                    : hrs > 0
                        ? `${hrs}h ${mins}m`
                        : `${Math.max(1, mins)}m`;
            }
            if (payoutFill) payoutFill.style.width = `${percent}%`;
            if (payoutBar) {
                payoutBar.setAttribute('aria-valuenow', String(percent));
                payoutBar.setAttribute('aria-valuetext', `${percent}% of the way to the next payout on ${dateLabel}`);
            }
        } else {
            if (nextPayout) nextPayout.textContent = affSummary.scheduleLabel || 'Every 2 weeks on Friday';
            if (countdown) countdown.textContent = '⏳';
            if (payoutFill) payoutFill.style.width = '0%';
            if (payoutBar) payoutBar.setAttribute('aria-valuenow', '0');
        }
    }

    // The referred users, as table rows. A table rather than a list of terms because the answer
    // is four columns -- who, status, how much, when -- and a list makes a screen reader announce
    // each cell without saying which column it belongs to.
    const body = document.getElementById('affiliate-referrals-list');
    const table = document.getElementById('affiliate-referrals-table');
    const empty = document.getElementById('affiliate-referrals-empty');
    const error = document.getElementById('affiliate-referrals-error');
    const hasRows = profileState.referrals.length > 0;

    if (body) {
        body.replaceChildren();
        for (const referral of profileState.referrals) {
            const row = document.createElement('tr');

            const player = document.createElement('td');
            player.className = 'aff-cell-name';
            const avatar = document.createElement('span');
            avatar.className = 'aff-avatar';
            avatar.setAttribute('aria-hidden', 'true');
            const name = String(referral.displayName || referral.username || 'member');
            avatar.textContent = name.trim().charAt(0).toUpperCase() || '?';
            const nameText = document.createElement('span');
            nameText.className = 'aff-name-text';
            nameText.textContent = name;
            player.append(avatar, nameText);

            const status = document.createElement('td');
            const verified = Boolean(referral.emailVerified);
            const statusPill = document.createElement('span');
            statusPill.className = `aff-status ${verified ? 'is-verified' : 'is-pending'}`;
            statusPill.textContent = verified ? 'Verified' : 'Pending email';
            status.appendChild(statusPill);

            const earned = document.createElement('td');
            earned.className = 'aff-cell-numeric';
            // The credit lands when the referral verifies their email, so a pending row shows
            // a dash rather than a dollar figure that has not been paid yet.
            earned.textContent = verified ? formatBalance(REFERRAL_CREDIT_USD) : '—';

            const joined = document.createElement('td');
            joined.className = 'aff-cell-when';
            joined.textContent = formatDateTime(referral.joinedAt);

            row.append(player, status, earned, joined);
            body.append(row);
        }
    }
    if (table) table.hidden = !hasRows;
    if (empty) empty.hidden = hasRows || Boolean(profileState.referralsError);
    if (error) {
        error.hidden = !profileState.referralsError;
        if (profileState.referralsError) error.textContent = profileState.referralsError;
    }
}

/**
 * Toasts the notifications that are new to this tab.
 *
 * A poll brings the server's whole list every few seconds, so "what arrived" has to mean "what
 * this tab has not seen", not "what is in the list" -- otherwise the same row is announced on
 * every tick. Ids already present are compared against, which is what makes one arrival one toast
 * however often it is polled.
 *
 * Only unread rows are announced. A row the reader has already seen on another device is a
 * record, not an event, and re-announcing it would be the app shouting at someone for reading
 * their own post.
 */
// Server notifications are announced one at a time, spaced out, so a deposit or
// withdrawal that progressed through several stages while the reader was away
// reads as a calm sequence (requested -> processing -> confirming -> paid) rather
// than three toasts landing on top of each other.
const notifQueue = [];
const notifQueuedIds = new Set();
let notifDraining = false;
const NOTIF_STAGGER_MS = 1600;
const NOTIF_QUEUE_MAX = 5;

/** Drops the oldest queued toasts past the cap, keeping the most recent few. */
function trimNotifQueue() {
    while (notifQueue.length > NOTIF_QUEUE_MAX) {
        const dropped = notifQueue.shift();
        if (dropped) notifQueuedIds.delete(dropped.id);
    }
}

/**
 * Queues a toast to be shown on the stagger, rather than all at once.
 *
 * Deposit and withdrawal events are announced through here so a burst -- several
 * deposits confirming together, or a withdrawal that was returned and then failed --
 * reads as a calm sequence instead of a wall of cards. Dedupe and the per-event
 * collapse are left to `showToast` at presentation time: running them here as well
 * would record the event the moment it is queued and then suppress its own
 * presentation a second later, and it would let a server notification for the same
 * event through beside the client one. Presented one at a time, the first wins and
 * the rest collapse within the window, which is the intended behaviour.
 */
function queueToast(options) {
    if (!options) return;
    notifQueue.push({
        id: options.id ?? `local-${Date.now()}-${Math.random().toString(36).slice(2)}`,
        title: String(options.title || ''),
        message: String(options.message || ''),
        opts: options
    });
    trimNotifQueue();
    drainNotifQueue();
}

function drainNotifQueue() {
    if (notifDraining) return;
    notifDraining = true;
    const step = () => {
        const item = notifQueue.shift();
        if (!item) {
            notifDraining = false;
            return;
        }
        notifQueuedIds.delete(item.id);
        showToast(item.title, item.message, item.opts);
        setTimeout(step, NOTIF_STAGGER_MS);
    };
    step();
}

function announceNewNotifications(incoming, known) {
    if (!Array.isArray(incoming)) return;
    const alreadySeen = new Set((Array.isArray(known) ? known : []).map((entry) => entry.id));
    for (const entry of incoming) {
        if (!entry || entry.read || alreadySeen.has(entry.id) || notifQueuedIds.has(entry.id)) continue;
        // A row created before this page opened is part of the bell's history. It is still
        // rendered by `replaceNotifications`, but it is not a live event and must not be toasted.
        const rawCreatedAt = entry.timestamp ?? entry.createdAt;
        const createdAt = typeof rawCreatedAt === 'number' ? rawCreatedAt : Date.parse(rawCreatedAt);
        if (!Number.isFinite(createdAt) || createdAt <= notificationAnnounceBaselineAt) continue;
        // Derive the record id so the server's own notification shares the same
        // per-event collapse key as the client-side announcements. Without this the
        // server copy slipped past the dedup and the reader saw the event twice.
        const recordId = entry.recordId ?? null;
        const cat = String(entry.category || '').toLowerCase();
        const withdrawalId = cat.startsWith('withdrawal') ? recordId : null;
        const depositId = cat.startsWith('deposit') ? recordId : null;
        notifQueue.push({
            id: entry.id,
            title: entry.title || 'Update',
            message: entry.message || '',
            opts: {
                tone: entry.tone === 'error' ? 'error' : entry.tone === 'success' ? 'success' : 'info',
                category: entry.category || null,
                href: entry.href || null,
                withdrawalId,
                depositId
            }
        });
        notifQueuedIds.add(entry.id);
    }
    // A long backlog should not replay forever; keep the most recent few.
    trimNotifQueue();
    drainNotifQueue();
}

/**
 * Loads the accounts this one referred, for the Affiliates panel.
 *
 * Guarded against re-entry because the panel is repainted from several places and a switch that
 * lands while a request is in flight would fire a second one for the same page. The flag is
 * cleared when the request finishes, so a later switch re-loads.
 */
async function loadReferrals() {
    if (!profileState.accountId) return;
    if (profileState.referralsLoading) return;
    profileState.referralsLoading = true;
    try {
        const result = await requestJson('/api/user/referrals', {
            headers: authHeaders(),
            cache: 'no-store'
        });
        profileState.referrals = Array.isArray(result.rows) ? result.rows : [];
        profileState.affiliateSummary = {
            totalEarned: Number(result.totalEarned ?? profileState.referralEarnings ?? 0),
            pendingPayout: Number(result.pendingPayout ?? 0),
            paidOut: Number(result.paidOut ?? 0),
            referralCount: Number(result.referralCount ?? (Array.isArray(result.rows) ? result.rows.length : 0)),
            verifiedReferralCount: Number(result.verifiedReferralCount ?? 0),
            currentPayoutAt: result.currentPayoutAt || null,
            nextPayoutAt: result.nextPayoutAt || null,
            scheduleLabel: result.scheduleLabel || 'Every 2 weeks on Friday'
        };
        profileState.referralsLoaded = true;
        profileState.referralsError = null;
    } catch (error) {
        // Non-fatal. The panel shows a line rather than breaking the page, and `handleUnauthorized`
        // sends the visitor to sign in if the session is gone.
        if (handleUnauthorized(error)) return;
        profileState.referrals = [];
        profileState.referralsError = 'Could not load your referrals.';
    } finally {
        profileState.referralsLoading = false;
        renderProfileEditor();
    }
}

/**
 * A definition term, with its label lowercased.
 *
 * The referral list pairs a label and a value in a `<dl>`, and the labels are all lowercase
 * ("Player", "Joined") -- which reads as a label rather than as a heading. Built here rather than
 * inline because the same pair appears twice per row and the two labels share a class.
 */
function makeTerm(text, className) {
    const element = document.createElement('dt');
    if (className) element.className = className;
    element.textContent = text;
    return element;
}

/** A definition value, the thing the label describes. */
function makeValue(text, className) {
    const element = document.createElement('dd');
    if (className) element.className = className;
    element.textContent = text;
    return element;
}

function showPageMessage(message) {
    const box = document.getElementById('page-message');
    if (!box) return;
    box.replaceChildren(document.createTextNode(message));
    box.hidden = false;
}

/* ---------------------------------------------------------------- account */

function syncAccountControls() {
    const connected = Boolean(getSessionToken());
    // "Connect account" only, and only while signed out.
    //
    // This used to become "Sign out" on sign-in, which is what made the account page offer
    // the same destructive action twice: once here and once in the settings card. With the
    // account menu in the header, signing out happens there, and this button is the way in
    // rather than the way out. Its visibility is decided in `paintAccountAvatar`, which is
    // the one place that knows whether the menu exists on this page.
    const accountButton = document.getElementById('account-button');
    if (accountButton) {
        accountButton.setAttribute('aria-label', 'Log in or create an account');
        accountButton.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4"/><path d="m10 17 5-5-5-5"/><path d="M15 12H3"/></svg><span>Log in</span>';
    }
    paintAccountAvatar();

    // The header's Wallet button, which is the one way into the wallet. It ships disabled so a
    // logged-out visitor cannot press it, and is lifted here the moment there is a session.
    // It remains enabled even when deposits are off: the wallet dialog opens and notifies
    // the user that deposits are disabled, falling back to another tab.
    const headerWalletBtn = document.getElementById('header-wallet-btn');
    if (headerWalletBtn) headerWalletBtn.disabled = !connected;

    // The mirrored wallet button on narrow screens.
    for (const button of document.querySelectorAll('[data-mirror="header-wallet-btn"]')) {
        button.disabled = headerWalletBtn?.disabled || false;
    }

    // The notification bell is only useful when signed in; hide it (and close any
    // open dropdown) for a logged-out visitor. Both bells are toggled: the header one is
    // `display: none` on a phone and the action-bar one is hidden there, so a signed-in
    // visitor on either layout needs its own copy revealed.
    for (const id of ['notification-bell', 'notification-bell-mobile']) {
        const bell = document.getElementById(id);
        if (!bell) continue;
        bell.hidden = !connected;
        if (!connected) closeNotificationDropdown();
    }

    // Mirror the header state onto the narrow-screen action bar. Every mirrored control now
    // ships `disabled` in the markup and is lifted here, so a bar button is never live while
    // the header control it forwards to is not.
    document.querySelectorAll('[data-mirror]').forEach((barButton) => {
        const target = document.getElementById(barButton.dataset.mirror);
        if (!target) return;
        barButton.disabled = target.disabled;
    });

    // Signed out, the cluster's figures are cleared rather than left at whatever a previous
    // session painted. They are not read from the removed card's ids: the balance lives in one
    // place now, and a second set of figures that has to be kept in step is exactly the thing
    // that drifts.
    if (!connected) {
        const triggerAmount = document.getElementById('balance-trigger-amount');
        if (triggerAmount) triggerAmount.textContent = '--';
        const panelCash = document.getElementById('balance-panel-cash');
        if (panelCash) panelCash.textContent = '--';
        const list = document.getElementById('coin-list');
        const empty = document.getElementById('coin-list-empty');
        if (list) list.replaceChildren();
        if (empty) {
            empty.hidden = false;
            empty.textContent = 'Sign in to see your coins.';
        }
        const cluster = document.getElementById('balance-cluster');
        if (cluster) cluster.hidden = true;
    }
}


/* ---------------------------------------------------------------- account data */

/**
 * Quotes one CSV field.
 *
 * The naive `field.replace(/"/g, '""')` is not enough on its own: a value containing a
 * comma, a newline, or a leading `=` is not just a display problem. Excel and Google Sheets
 * both treat a cell beginning with `=`, `+`, `-`, or `@` as a formula, so a transaction
 * description that happens to start with one is executed on open. Prefixing an apostrophe
 * is the standard way to force the cell to be read as text, and it is invisible to the
 * person looking at the sheet.
 */
function csvField(value) {
    if (value === null || value === undefined) return '""';
    let text = String(value);
    if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
    return `"${text.replace(/"/g, '""')}"`;
}

/**
 * Downloads the account's transactions as a CSV.
 *
 * Built in the browser from the same `/api/user/history` the page already renders, rather
 * than from a new server-side export. That is a deliberate choice: it is the identical data
 * the user is looking at, so the file and the screen cannot disagree, and there is no second
 * query to keep in step with the first.
 *
 * The export asks for the endpoint's ceiling rather than the page's window. The list on the
 * account page is five rows at a time for readability, which is the wrong number for a file --
 * an export that quietly covered one page would be indistinguishable from an account with five
 * transactions, and the user has no way to tell which they have. Five hundred is the endpoint's
 * own `HISTORY_MAX_LIMIT`, and if a user ever exceeds it the count in the confirmation is the
 * real number of rows written rather than the total, so a truncated file says so.
 */
async function exportTransactions() {
    const status = document.getElementById('account-data-status');
    const button = document.getElementById('account-export-btn');
    const token = getSessionToken();
    if (!token) return;

    if (button) button.disabled = true;
    if (status) {
        status.textContent = 'Preparing your transactions...';
        status.classList.remove('is-error');
    }

    try {
        const rows = await requestJson('/api/user/history?limit=500', {
            headers: { Authorization: `Bearer ${token}` },
            cache: 'no-store'
        });

        const header = ['Date', 'Type', 'Amount (USD)', 'Description', 'Reference'];
        const lines = [header.map(csvField).join(',')];
        for (const row of Array.isArray(rows) ? rows : []) {
            lines.push([
                row.created_at || '',
                row.transaction_type || '',
                row.amount ?? '',
                row.description || '',
                row.source_id || ''
            ].map(csvField).join(','));
        }

        // The BOM is what makes Excel read the file as UTF-8 rather than as the local
        // codepage, which is what turns every non-ASCII character in a description into
        // mojibake. Harmless to every other reader.
        const csv = `\uFEFF${lines.join('\r\n')}`;
        const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
        const link = document.createElement('a');
        link.href = url;
        link.download = `hoodbits-transactions-${new Date().toISOString().slice(0, 10)}.csv`;
        document.body.appendChild(link);
        link.click();
        link.remove();
        // Revoked on the next tick rather than immediately: Safari cancels the download if
        // the object URL disappears in the same task that started it.
        setTimeout(() => URL.revokeObjectURL(url), 1000);

        const count = Array.isArray(rows) ? rows.length : 0;
        if (status) {
            status.textContent = count > 0
                ? `Downloaded ${count} transaction${count === 1 ? '' : 's'}.`
                : 'There are no transactions to download yet.';
        }
        if (button) button.disabled = false;
    } catch (error) {
        if (button) button.disabled = false;
        if (handleUnauthorized(error)) return;
        if (status) {
            status.textContent = error.message || 'Could not build your transactions file.';
            status.classList.add('is-error');
        }
    }
}

/**
 * Copies the reference support asks for, to the clipboard.
 *
 * Deliberately the account *id* and not anything secret. Support needs to find the account,
 * and the id is the only value that does that without handing over a credential -- a support
 * agent who can paste an id into a query is useful; one holding a working session token is a
 * liability.
 */
async function copyAccountReference() {
    const status = document.getElementById('account-data-status');
    const button = document.getElementById('account-copy-ref-btn');
    const reference = `Hoodbits account ${profileState.accountId || '(id unavailable)'} · ${profileState.email || '(no address on file)'}`;

    try {
        // The async Clipboard API is unavailable on http:// origins other than localhost,
        // which includes any deployment still behind a plain-HTTP tunnel. It is not a rare
        // edge: it is the whole local development environment.
        if (navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(reference);
        } else {
            throw new Error('The clipboard is not available in this browser.');
        }
        if (status) {
            status.textContent = 'Copied. Paste it into a message to support.';
            status.classList.remove('is-error');
        }
    } catch {
        // The text is shown either way. A copy button that fails silently on an insecure
        // origin is worse than no copy button, and showing the value means the feature still
        // does the one thing it is for.
        if (status) {
            status.textContent = `Copy this: ${reference}`;
            status.classList.remove('is-error');
        }
    }
    if (button) button.disabled = false;
}

/**
 * Ends every session on the account.
 *
 * The button is disabled for the duration rather than the request being fire-and-forget,
 * because the response means this tab is signed out too and the user needs to be told that
 * before they click anything else. `signOut` then clears the local copy; its own call to
 * `/api/auth/logout` is now made with a token that no longer verifies, which is harmless
 * because the server has already done the work by this point.
 */
async function revokeAllSessions() {
    const button = document.getElementById('account-revoke-sessions-btn');
    const status = document.getElementById('account-revoke-sessions-status');
    const token = getSessionToken();
    if (!token || (button && button.disabled)) return;

    if (button) button.disabled = true;
    if (status) {
        status.textContent = 'Ending every session...';
        status.classList.remove('is-error');
    }

    try {
        const result = await requestJson('/api/user/sessions/revoke', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${token}`
            },
            body: '{}'
        });
        showToast('Signed out everywhere', result.message || 'Every session on this account has ended.');
        // `leave: true` because this page needs a session and there no longer is one, so
        // staying would leave the user staring at controls that are all about to go grey.
        signOut({ leave: true });
    } catch (error) {
        if (button) button.disabled = false;
        if (handleUnauthorized(error)) return;
        if (status) {
            status.textContent = error.message || 'Could not end your other sessions.';
            status.classList.add('is-error');
        }
    }
}

/* ---------------------------------------------------------------- account menu */

/**
 * Opens or closes the account menu.
 *
 * The one piece of state is `aria-expanded` on the trigger, and the panel's `hidden` is
 * derived from it, so the two cannot drift. A menu that is visually open while the trigger
 * still says `collapsed` is announced as closed to a screen reader and is dismissed by the
 * first Escape -- which reads as the menu ignoring the keyboard.
 */
function prefersReducedMotion() {
    return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function animateHide(el, onFinish, durationMs = 155) {
    if (!el) return;
    if (el._closeTimer) {
        clearTimeout(el._closeTimer);
        el._closeTimer = null;
    }
    if (el.hidden || prefersReducedMotion()) {
        el.classList.remove('is-closing');
        el.hidden = true;
        if (typeof onFinish === 'function') onFinish();
        return;
    }
    el.classList.add('is-closing');
    el._closeTimer = setTimeout(() => {
        el._closeTimer = null;
        el.classList.remove('is-closing');
        el.hidden = true;
        if (typeof onFinish === 'function') onFinish();
    }, durationMs);
}

function cancelAnimateHide(el) {
    if (!el) return;
    if (el._closeTimer) {
        clearTimeout(el._closeTimer);
        el._closeTimer = null;
    }
    el.classList.remove('is-closing');
}

function animateCloseDialog(dialog, durationMs = 160) {
    if (!dialog || !dialog.open) return;
    if (dialog._closeTimer) {
        clearTimeout(dialog._closeTimer);
        dialog._closeTimer = null;
    }
    if (prefersReducedMotion()) {
        dialog.classList.remove('is-closing');
        dialog.close();
        return;
    }
    dialog.classList.add('is-closing');
    dialog._closeTimer = setTimeout(() => {
        dialog._closeTimer = null;
        dialog.classList.remove('is-closing');
        if (dialog.open) dialog.close();
    }, durationMs);
}

function normalizeAccountMenu() {
    const panel = document.getElementById('account-menu-panel');
    if (!panel) return;

    const legacyHeader = panel.querySelector(':scope > .account-menu-header');
    const legacyUserRow = legacyHeader?.querySelector('.account-menu-header-top');
    if (legacyUserRow) {
        legacyUserRow.id = 'account-menu-user-row';
        legacyUserRow.classList.add('account-menu-user-row');
        const info = legacyUserRow.querySelector('.account-menu-header-text');
        const name = info?.querySelector('.account-menu-header-name');
        if (info) info.classList.add('account-menu-user-info');
        if (name) name.classList.add('account-menu-user-name');
        if (info && !info.querySelector('#account-menu-user-level')) {
            const level = document.createElement('span');
            level.className = 'account-menu-user-level';
            level.id = 'account-menu-user-level';
            level.hidden = true;
            if (name) name.insertAdjacentElement('afterend', level);
            else info.append(level);
        }
    }

    const progressLabels = panel.querySelector('.account-menu-level-progress-labels');
    const progressPercent = panel.querySelector('#account-menu-level-progress-percent');
    if (progressLabels && progressPercent && progressPercent.parentElement !== progressLabels) {
        progressLabels.insertBefore(progressPercent, progressLabels.children[1] || null);
    }
    panel.querySelectorAll('.account-menu-level-vip').forEach((item) => item.remove());

    const itemSpecs = [
        {
            id: 'account-menu-profile',
            label: 'Profile',
            href: '/account/profile',
            icon: '<path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"></path><circle cx="12" cy="7" r="4"></circle>'
        },
        {
            id: 'account-menu-settings',
            label: 'Settings',
            href: '/account/settings',
            icon: '<circle cx="12" cy="12" r="3"></circle><path d="m19.4 15 .1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5v.2a2 2 0 1 1-4 0V19a1.7 1.7 0 0 0-1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.2a1.7 1.7 0 0 0 1.5-1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3 1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.2a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8 1.7 1.7 0 0 0 1.5 1h.2a2 2 0 1 1 0 4h-.2a1.7 1.7 0 0 0-1.5 1z"></path>'
        },
        {
            // Identity verification is an account action, so it belongs in this list rather
            // than only in the prompt a refused action opens. The row is how a player finds
            // the page before they hit a gate.
            id: 'account-menu-verify',
            label: 'Verify identity',
            href: '/verify',
            icon: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z"></path><path d="m9 12 2 2 4-4"></path>'
        },
        {
            id: 'account-menu-history',
            label: 'History',
            href: '/account/history',
            icon: '<circle cx="12" cy="12" r="9"></circle><path d="M12 7v5l3 2"></path>'
        },
        {
            // A page, not a popover. "VIP Rewards" names the whole rewards surface, and a
            // menu row that opened a small panel of the same name made the page behind it
            // undiscoverable -- it looked like the panel was all there was. Wallet settings
            // lives in the balance panel, where the balances it configures are, and the
            // leaderboard is reached from the race board on the lobby; neither is an
            // account action, so neither belongs in this list.
            id: 'account-menu-vip',
            label: 'VIP Rewards',
            href: '/account/rewards',
            icon: '<path d="m3 8 4 3 5-7 5 7 4-3-2 12H5z"></path><path d="M6 17h12"></path>'
        },
        {
            id: 'account-menu-referral',
            label: 'Referral',
            href: '/referral',
            icon: '<circle cx="9" cy="8" r="3"></circle><path d="M3 20v-1a6 6 0 0 1 12 0v1M16 5h5m-2.5-2.5v5M17 14a5 5 0 0 1 4 5v1"></path>'
        },
        {
            id: 'account-menu-signout',
            label: 'Logout',
            button: true,
            danger: true,
            icon: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"></path><path d="m16 17 5-5-5-5M21 12H9"></path>'
        }
    ].filter((spec) => !(spec.id === 'account-menu-verify'
        && (profileState.isOwner || profileState.kycStatus === 'verified')));
    const menuItems = itemSpecs.map((spec) => {
        let item = panel.querySelector(`#${spec.id}`);
        // The markup ships several of these as buttons from when they only opened a dialog.
        // A row that navigates has to be an anchor, or the address it points at is invisible
        // to the browser -- no middle click, no copy link, and no href for a check to read.
        const wantedTag = spec.button ? 'BUTTON' : 'A';
        if (item && item.tagName !== wantedTag) {
            const replacement = document.createElement(spec.button ? 'button' : 'a');
            replacement.id = spec.id;
            // `replaceWith` is missing from the minimal DOM used by `check:runtime`, and an
            // exception here stops the rest of the file from being defined. The DOM method
            // every implementation has is `replaceChild`.
            if (item.parentNode) item.parentNode.replaceChild(replacement, item);
            item = replacement;
        }
        if (!item) {
            item = document.createElement(spec.button ? 'button' : 'a');
            item.id = spec.id;
        }
        if (spec.button) item.type = 'button';
        else item.href = spec.href;
        item.classList.add('account-menu-item');
        item.classList.toggle('is-danger', Boolean(spec.danger));
        item.setAttribute('role', 'menuitem');
        if (item.tagName === 'A') item.href = spec.href;
        if (item.tagName === 'BUTTON') item.type = 'button';

        const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        icon.classList.add('account-menu-item-icon');
        icon.setAttribute('viewBox', '0 0 24 24');
        icon.setAttribute('fill', 'none');
        icon.setAttribute('stroke', 'currentColor');
        icon.setAttribute('stroke-width', '1.8');
        icon.setAttribute('stroke-linecap', 'round');
        icon.setAttribute('stroke-linejoin', 'round');
        icon.setAttribute('aria-hidden', 'true');
        icon.innerHTML = spec.icon;

        const label = document.createElement('span');
        label.textContent = spec.label;
        item.replaceChildren(icon, label);
        return item;
    });

    const identityNodes = legacyHeader
        ? [legacyHeader]
        : Array.from(panel.children).filter((child) =>
            child.id === 'account-menu-user-row' || child.id === 'account-menu-level-card'
        );
    const separator = panel.querySelector(':scope > .account-menu-divider')
        || document.createElement('div');
    separator.className = 'account-menu-divider';
    separator.setAttribute('role', 'separator');
    panel.replaceChildren(...identityNodes, ...menuItems.slice(0, -1), separator, menuItems[menuItems.length - 1]);
}

function setAccountMenuOpen(open) {
    const trigger = document.getElementById('account-menu-trigger');
    const panel = document.getElementById('account-menu-panel');
    if (!trigger || !panel) return;
    trigger.setAttribute('aria-expanded', String(open));
    if (open) {
        announceHeaderPopover('account');
        cancelAnimateHide(panel);
        panel.hidden = false;
        const first = panel.querySelector('.account-menu-item');
        if (first) first.focus();
    } else {
        animateHide(panel);
    }
}

function closeAccountMenu() {
    setAccountMenuOpen(false);
}

function accountMenuIsOpen() {
    return document.getElementById('account-menu-trigger')?.getAttribute('aria-expanded') === 'true';
}

/**
 * Wires the account menu: open on click, close on Escape, on outside click, and on blur.
 *
 * Closing on blur rather than only on an outside click is what makes it behave like a menu
 * rather than a panel -- tabbing past the last item closes it, instead of leaving a floating
 * box open behind the page while the user carries on somewhere else.
 */
function initAccountMenu() {
    const trigger = document.getElementById('account-menu-trigger');
    const panel = document.getElementById('account-menu-panel');
    if (!trigger || !panel) return;

    closeOnOtherHeaderPopover('account', closeAccountMenu);

    panel.addEventListener('click', (event) => {
        const item = event.target instanceof Element ? event.target.closest('.account-menu-item') : null;
        if (!item || !panel.contains(item)) return;

        const destinations = {
            'account-menu-profile': '/account/profile',
            'account-menu-settings': '/account/settings',
            'account-menu-verify': '/verify',
            'account-menu-history': '/account/history',
            'account-menu-leaderboard': '/leaderboard',
            'account-menu-vip': '/account/rewards',
            'account-menu-referral': '/referral'
        };
        const destination = destinations[item.id];
        if (!destination) return;
        closeAccountMenu();
        if (item.tagName === 'BUTTON') {
            event.preventDefault();
            window.location.assign(destination);
        }
    });

    trigger.addEventListener('click', (event) => {
        event.stopPropagation();
        setAccountMenuOpen(!accountMenuIsOpen());
    });

    // Escape, and Tab out of the last item.
    panel.addEventListener('keydown', (event) => {
        if (event.key === 'Escape') {
            event.stopPropagation();
            closeAccountMenu();
            trigger.focus();
            return;
        }
        if (event.key !== 'Tab') return;
        const items = [...panel.querySelectorAll('.account-menu-item')].filter((item) => !item.disabled);
        if (items.length === 0) return;
        const first = items[0];
        const last = items[items.length - 1];
        // Only wrap the ends. Wrapping everywhere turns the menu into a carousel, which makes
        // reaching anything on the page behind it with the keyboard impossible.
        if (event.shiftKey && document.activeElement === first) {
            event.preventDefault();
            last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault();
            first.focus();
        }
    });

    // Any click outside the menu closes it. Capture phase, so a click that also dismisses a
    // dialog does not reopen it on the way through.
    document.addEventListener('click', (event) => {
        if (!accountMenuIsOpen()) return;
        if (!event.target.closest('#account-menu')) closeAccountMenu();
    }, true);

    // Focus leaving the menu entirely closes it, for the same reason the Tab wrap exists.
    document.addEventListener('focusin', (event) => {
        if (!accountMenuIsOpen()) return;
        if (!event.target.closest('#account-menu')) closeAccountMenu();
    });

    // The menu is anchored below the trigger. On a short window it would open off the bottom
    // of the screen, so it flips above instead of being clipped.
    const positionMenu = () => {
        if (!accountMenuIsOpen()) return;
        const rect = panel.getBoundingClientRect();
        const spaceBelow = window.innerHeight - rect.top;
        if (rect.height > spaceBelow && rect.top > rect.height) {
            panel.style.top = 'auto';
            panel.style.bottom = 'calc(100% + 10px)';
        } else {
            panel.style.top = 'calc(100% + 10px)';
            panel.style.bottom = 'auto';
        }
    };
    window.addEventListener('resize', positionMenu, { passive: true });
    window.addEventListener('orientationchange', positionMenu, { passive: true });
    trigger.addEventListener('click', () => requestAnimationFrame(positionMenu));
}

/**
 * Paints the profile card from whatever is currently known.
 *
 * Three states, matching the email switch's. Signed out there is no session to read a
 * profile from, so the controls are disabled rather than showing an empty form that a save
 * would silently attach to nobody. Loading and saving are their own states so a slow round
 * trip cannot let the user press save twice, which on a partial form would send the second
 * request for the same change and report a confusing sequence of successes.
 */
function renderProfileEditor() {
    // The header identity is painted first and unconditionally. It used to sit *after* the
    // early return below, which is the second half of the bug this was written for: the
    // guard correctly skipped the editor on a page that has no editor, and then skipped the
    // account menu and greeting with it. So on the lobby -- which has a menu and no
    // editor -- the header kept its initial "Your account" and brand mark forever, and
    // loading the profile changed nothing visible.
    paintAccountAvatar();

    const nameInput = document.getElementById('profile-display-name');
    const removeBtn = document.getElementById('profile-avatar-remove');
    const saveBtn = document.getElementById('profile-save');
    const avatarInput = document.getElementById('profile-avatar-upload');
    if (!nameInput) return;

    const connected = Boolean(getSessionToken());
    const picture = profileState.avatarData;
    const displayName = profileState.displayName?.trim() || profileState.username || 'Your account';
    const displayNameHeading = document.getElementById('profile-display-name-heading');
    if (displayNameHeading) displayNameHeading.textContent = displayName;
    const username = document.getElementById('profile-username');
    if (username) username.textContent = profileState.username ? `@${profileState.username}` : '';

    // The joined line is painted from the profile response, not from the slower stats read.
    // An invalid or missing timestamp hides the whole sentence instead of leaving a bare
    // "Joined" with an empty <time> next to it.
    const joinedLine = document.getElementById('profile-joined');
    const joinedDate = document.getElementById('profile-joined-date');
    if (joinedLine && joinedDate) {
        const joined = profileState.joinedAt ? new Date(profileState.joinedAt) : null;
        if (connected && joined && Number.isFinite(joined.getTime())) {
            joinedDate.textContent = joined.toLocaleDateString('en-GB', {
                day: 'numeric', month: 'short', year: 'numeric'
            });
            joinedDate.dateTime = joined.toISOString();
            joinedLine.hidden = false;
        } else {
            joinedDate.textContent = '';
            joinedDate.removeAttribute('datetime');
            joinedLine.hidden = true;
        }
    }

    for (const preview of document.querySelectorAll('[data-profile-avatar-preview]')) {
        preview.replaceChildren();
        renderAvatarInto(preview, picture, 72);
    }
    if (removeBtn) removeBtn.hidden = !picture || !connected;
    if (avatarInput) avatarInput.disabled = !connected || profileState.saving;

    const nicknameInput = document.getElementById('profile-nickname');
    const nicknameSave = document.getElementById('profile-nickname-save');
    if (document.activeElement !== nameInput) nameInput.value = profileState.displayName || '';
    if (nicknameInput) {
        if (document.activeElement !== nicknameInput) nicknameInput.value = profileState.displayName || '';
        nicknameInput.disabled = !connected || profileState.saving;
    }
    if (nicknameSave) nicknameSave.disabled = !connected || profileState.saving || !profileState.dirty;

    nameInput.disabled = !connected || profileState.saving;
    if (saveBtn) saveBtn.disabled = !connected || profileState.saving || !profileState.dirty;

    // The counter, from the field's own `maxlength` rather than a number written out here, so it
    // cannot disagree with the limit the input actually enforces. `[...value].length` rather than
    // `value.length`, because a 60-character limit counted in UTF-16 code units tells an emoji
    // user they have 60 characters available and then refuses them at 30.
    const counter = document.getElementById('profile-name-count');
    if (counter) {
        const limit = Number(nameInput.getAttribute('maxlength')) || 0;
        const used = [...(nameInput.value || '')].length;
        counter.textContent = limit ? `${used} / ${limit}` : '';
        // Warning well before the limit, and not at it: the browser silently refuses the
        // characters past the end, so by the time the count reads the limit the user has already
        // been stopped typing without being told why.
        counter.classList.toggle('is-warning', limit > 0 && used >= limit - 10);
    }

    const status = document.getElementById('profile-status');
    if (!status) return;
    if (profileState.saving) {
        status.textContent = 'Saving...';
        status.classList.remove('is-error');
        return;
    }
    if (!connected) {
        status.textContent = 'Sign in to change this.';
        status.classList.remove('is-error');
        return;
    }
    if (!profileState.loaded) {
        status.textContent = '';
        status.classList.remove('is-error');
    }
}

/**
 * Records that the form no longer matches what is stored, which is what enables Save.
 *
 * Comparing the working values against the last confirmed ones is the honest definition of
 * "changed". A save button that is merely always-on would let a user press it with nothing
 * to save and get a confirmation for a write that changed nothing; a button that is enabled
 * per-keystroke by any edit would go dead the moment the user typed a name and then deleted
 * it back to exactly what was already stored.
 */
function updateProfileDirty() {
    profileState.dirty =
        profileState.displayName !== profileState.saved.displayName ||
        profileState.avatarData !== profileState.saved.avatarData;
    renderProfileEditor();
}

/**
 * Reads the profile from the server.
 *
 * Silent on failure, like the email preference: the page has not asked the user to change
 * anything yet, so a request that did not succeed is better left unreported than surfaced
 * as an error they did not cause. The card stays empty and editable, and a save that then
 * works is the real answer.
 */
/**
 * Reads the profile from the server.
 *
 * Runs on every page that shows *any* of the account identity, not only the one with the
 * profile editor in it. The gate used to be `#profile-display-name`, which exists only on the
 * account page -- so on the lobby the header had nothing to draw from and painted the
 * fallback: "Your account" and the brand mark, for a visitor who was signed in and had a name
 * and a picture saved. The session and the profile are two facts, and the page was reading
 * one of them.
 *
 * Silent on failure, like the email preference: the page has not asked the user to change
 * anything yet, so a request that did not succeed is better left unreported than surfaced
 * as an error they did not cause. The controls stay empty and editable, and a save that then
 * works is the real answer.
 */
async function loadProfile() {
    // Any of these means the page draws the account's name or picture. The editor is the
    // one that is optional; the menu and the bare mark are the ones that must be fed.
    const hasIdentity = Boolean(
        document.getElementById('profile-display-name') ||
        document.getElementById('account-menu') ||
        document.getElementById('account-avatar')
    );
    if (!hasIdentity) return;

    if (!getSessionToken()) {
        profileState.loaded = false;
        profileState.dirty = false;
        profileState.email = '';
        profileState.accountId = null;
        renderProfileEditor();
        return;
    }

    try {
        const result = await requestJson('/api/user/profile', {
            headers: authHeaders(),
            cache: 'no-store'
        });
        profileState.displayName = result.displayName || '';
        profileState.avatarData = result.avatarData || null;
        profileState.email = result.email || sessionStorage.getItem(accountEmailKey) || '';
        profileState.accountId = result.id ?? null;
        profileState.joinedAt = result.joinedAt || null;
        profileState.username = result.username || '';
        profileState.referralCode = result.referralCode || '';
        profileState.referralEarnings = Number(result.referralEarnings ?? 0);
        profileState.isOwner = Boolean(result.isOwner);
        profileState.kycStatus = String(result.kycStatus || 'unverified');
        profileState.isModerator = Boolean(result.isModerator);
        profileState.isStaff = Boolean(result.isStaff);
        profileState.role = result.role || result.accountStatus || 'member';
        profileState.accountStatus = result.accountStatus || 'member';
        syncOwnerVisibility();
        syncStaffVisibility();
        // What the server reported, not what was typed into the form. Without this the `saved`
        // baseline stays empty, `updateProfileDirty` sees a difference on a freshly loaded
        // page, and Save is enabled with nothing to save.
        profileState.saved = { displayName: profileState.displayName, avatarData: profileState.avatarData };
        profileState.loaded = true;
        // The referrals list is a separate endpoint because it is a list and the profile is a
        // scalar. Loading it here would couple the two, and the panel only ever wants the first
        // page anyway. Failures are non-fatal: the panel shows an error line rather than breaking
        // the profile load.
        loadReferrals();

        // --- NEW: Fetch player stats for PLAYER modal ---
        try {
            const stats = await requestJson('/api/user/stats', { headers: authHeaders(), cache: 'no-store' });
            if (stats && typeof stats === 'object') applyPlayerStats(stats);
        } catch (statsError) {
            console.debug('Could not load player stats:', statsError.message);
        }
    } catch (error) {
        profileState.loaded = false;
        if (handleUnauthorized(error)) return;
    }

    const nameInput = document.getElementById('profile-display-name');
    // Only written when the user is not mid-edit. A response that lands after they have
    // started typing would otherwise replace what they are typing with what they typed
    // before, which reads as the field fighting back.
    if (nameInput && !profileState.dirty) nameInput.value = profileState.displayName;
    updateProfileDirty();
}

/**
 * Turns a picked file into the data URL that will actually be stored.
 *
 * The file is decoded, drawn centred and square-cropped onto a canvas, and re-encoded as
 * PNG. Doing the resize here rather than asking the server to do it is what keeps the
 * request inside the 32 KB body limit and the stored row inside its 16 KB cap, and it means
 * the user picks any picture their device has rather than having to pre-crop one to a
 * square themselves.
 *
 * `Promise` around the `FileReader` because the alternative is an event handler that has to
 * remember what to do on failure, and a rejected promise routes into the same error path as
 * everything else in this file.
 */
function readPickedAvatar(file) {
    return new Promise((resolve, reject) => {
        // Checked before the reader, because the reader will happily pull 10 MB into a data
        // URL and the decode below will then run for a second and a half before failing on a
        // file that was never going to be usable. `size` is metadata the browser already has,
        // so this costs nothing. The message names the real limit and says what it means in
        // the units people check in their file manager, because "too large" alone makes a
        // user re-pick the same photo twice.
        if (file.size > PROFILE_AVATAR_MAX_SOURCE_BYTES) {
            const limitMb = Math.round(PROFILE_AVATAR_MAX_SOURCE_BYTES / (1024 * 1024));
            const actualMb = (file.size / (1024 * 1024)).toFixed(1);
            reject(new Error(`That photo is ${actualMb} MB, and the limit is ${limitMb} MB. `
                + 'Most phones can make a smaller one: in Photos, use Share and choose '
                + 'Save a Copy or Compress, or take a screenshot of it.'));
            return;
        }

        // HEIC is what an iPhone camera produces and most desktops cannot decode. It is
        // checked before anything else so the message can say what to do about it, rather
        // than surfacing as a generic "that file is not an image we can use" after a decode
        // attempt that was never going to work. Safari can open HEIC, so the image path is
        // still attempted -- this is a hint, not a refusal.
        const isHeic = /image\/(heic|heif)/i.test(file.type) || /\.hei[cf]$/i.test(file.name);

        const reader = new FileReader();
        reader.onerror = () => reject(new Error('That file could not be read.'));
        reader.onload = () => {
            const image = new Image();
            image.onerror = () => reject(new Error(isHeic
                ? 'That looks like a HEIC photo, which this browser cannot open. In Photos, choose Export and pick JPEG, or take the screenshot.'
                : 'That file is not an image this browser can open.'));
            image.onload = () => {
                try {
                    const size = PROFILE_AVATAR_SIZE;
                    const canvas = document.createElement('canvas');
                    canvas.width = size;
                    canvas.height = size;
                    const context = canvas.getContext('2d');
                    if (!context) {
                        reject(new Error('This browser cannot prepare the picture.'));
                        return;
                    }
                    // Centre crop: the longest edge fills the square and the overflow is
                    // trimmed equally from both sides, so a wide photo is not squashed into
                    // a circle by being stretched to fit.
                    const scale = Math.max(size / image.width, size / image.height);
                    const width = image.width * scale;
                    const height = image.height * scale;
                    context.drawImage(
                        image,
                        (size - width) / 2,
                        (size - height) / 2,
                        width,
                        height
                    );
                    // Always PNG, whatever came in. The browser has already decoded the
                    // original, so this normalises every accepted format to one the server
                    // can verify from its first eight bytes -- and a 1x1 or 0x0 image is
                    // refused here rather than being stored as a blank square.
                    if (image.width < 1 || image.height < 1) {
                        reject(new Error('That image is too small to use.'));
                        return;
                    }
                    resolve(canvas.toDataURL('image/png'));
                } catch {
                    reject(new Error('That file could not be prepared.'));
                }
            };
            image.src = String(reader.result);
        };
        reader.readAsDataURL(file);
    });
}

/**
 * Saves whichever of the two fields the user actually changed.
 *
 * Only the changed fields are sent. A request carrying both would need the client to know
 * the current value of the one it is not changing, and reading it first is a race between
 * two open tabs -- so a name change in one tab and a picture change in the other would
 * lose one of them. Sending just the edits makes each save mean exactly what it says.
 */
async function saveProfile() {
    if (!getSessionToken() || profileState.saving || !profileState.dirty) return;

    const patch = {};
    if (profileState.displayName !== profileState.saved.displayName) {
        patch.displayName = profileState.displayName;
    }
    if (profileState.avatarData !== profileState.saved.avatarData) {
        patch.avatarData = profileState.avatarData;
    }
    if (Object.keys(patch).length === 0) return;

    profileState.saving = true;
    renderProfileEditor();

    try {
        const result = await requestJson('/api/user/profile', {
            method: 'PATCH',
            headers: {
                ...authHeaders(),
                'Content-Type': 'application/json'
            },
            body: JSON.stringify(patch)
        });
        // What the server stored, not what was submitted. A name is trimmed and its spacing
        // collapsed there, and reporting the submitted value would show the user a name
        // that is not the one on their account.
        profileState.displayName = result.displayName || '';
        profileState.avatarData = result.avatarData || null;
        if (result.joinedAt) profileState.joinedAt = result.joinedAt;
        // The save response carries the whole resource, so the identity is refreshed from
        // the same answer rather than left over from a read that is now stale.
        if (result.email) profileState.email = result.email;
        if (result.id) profileState.accountId = result.id;
        profileState.saved = { displayName: profileState.displayName, avatarData: profileState.avatarData };
        profileState.saving = false;
        profileState.loaded = true;

        const nameInput = document.getElementById('profile-display-name');
        if (nameInput) nameInput.value = profileState.displayName;
        updateProfileDirty();
        showToast('Profile saved', 'Your name and picture are updated on this account.');
        // Closed here rather than left for the backdrop. A dialog that does not dismiss itself
        // after its one job is done leaves the reader looking at a form they have already
        // submitted, with the fields filled in and no signal that anything happened.
        closeProfileDialog();
    } catch (error) {
        profileState.saving = false;
        renderProfileEditor();
        if (handleUnauthorized(error)) return;
        const status = document.getElementById('profile-status');
        if (status) {
            status.textContent = error.message || 'Could not save your profile.';
            status.classList.add('is-error');
        }
        // Re-read rather than trusting the form: the value that failed may be one the
        // server rejected for a reason the form never applied, and leaving it in place
        // invites the user to press the same button again.
        await loadProfile();
    }
}

function handleAccountButton() {
    if (getSessionToken()) {
        signOut({ leave: true });
        setFormMessage('account-message', '');
        return;
    }
    if (window.HoodbitsSession) {
        window.HoodbitsSession.goToLogin(window.HoodbitsSession.currentReturnPath());
    }
}

/**
 * "Change password" on the account page.
 *
 * There is no password form for a signed-in user, and building one would mean deciding what
 * proof it needs (current password? a fresh emailed token?) and how it interacts with
 * `token_version`. The flow that already exists, and that the card's own copy describes, is
 * the emailed reset: `forgotPassword` issues a single-use token and the link in the message
 * sets the new password. So the button opens the account dialog already in its `forgot` mode,
 * rather than a dialog that looks like it will change the password and cannot.
 *
 * Note this does not sign the visitor out. The reset link lands them on `/reset-password`,
 * which is a separate page and completes on its own.
 */
function openPasswordReset() {
    setFormMessage('account-message', '');
    setAuthMode('forgot');
    const dialog = document.getElementById('account-dialog');
    if (dialog) dialog.showModal();
    document.getElementById('account-email')?.focus();
}

function setAuthMode(mode) {
    const register = mode === 'register';
    const forgot = mode === 'forgot';
    const form = document.getElementById('account-form');
    const title = document.getElementById('account-title');
    const submit = document.getElementById('connect-submit');
    const password = document.getElementById('account-password');
    const passwordLabel = document.getElementById('account-password-label');

    if (!form || !title || !submit) return;

    form.dataset.authMode = forgot ? 'forgot' : register ? 'register' : 'login';
    title.textContent = forgot ? 'Reset your password' : register ? 'Create your account' : 'Welcome back';
    submit.textContent = forgot ? 'Email me a reset link' : register ? 'Create account' : 'Sign in';

    const subtitle = document.getElementById('account-subtitle');
    if (subtitle) {
        subtitle.textContent = forgot
            ? 'Enter your email address and we will send you a password reset link.'
            : register
                ? 'Create your Hoodbits account to start earning and withdrawing.'
                : 'Sign in to see your balance, play the casino, and move money.';
    }

    const emailLabel = document.getElementById('account-email-label');
    const emailInput = document.getElementById('account-email');
    if (emailLabel) {
        emailLabel.textContent = (register || forgot) ? 'Email address' : 'Email or username';
    }
    if (emailInput) {
        emailInput.type = (register || forgot) ? 'email' : 'text';
        emailInput.autocomplete = (register || forgot) ? 'email' : 'username';
        emailInput.placeholder = (register || forgot) ? 'you@example.com' : 'you@example.com or yourusername';
    }

    if (document.body?.classList.contains('login-page')) {
        document.title = forgot
            ? 'Reset password | Hoodbits'
            : register
                ? 'Create account | Hoodbits'
                : 'Sign in | Hoodbits';
    }

    // The password row is hidden during a reset. The `hidden` attribute is enough
    // because the stylesheet forces `[hidden]` to win over component display rules.
    if (passwordLabel) passwordLabel.hidden = forgot;
    if (password) {
        password.hidden = forgot;
        password.required = !forgot;
        password.autocomplete = register ? 'new-password' : 'current-password';
        password.minLength = register ? 12 : 1;
    }
    // A pending authenticator challenge belongs to the sign-in attempt that produced it. The
    // row and the code are cleared while switching tabs, so returning to sign-in does not show
    // a code box for an account somebody has just navigated away from.
    delete form.dataset.twoFactorPending;
    const twoFactorRow = document.getElementById('account-2fa-row');
    if (twoFactorRow) twoFactorRow.hidden = true;
    const twoFactorInput = document.getElementById('account-2fa-code');
    if (twoFactorInput) twoFactorInput.value = '';

    const passwordHint = document.getElementById('password-hint');
    if (passwordHint) passwordHint.hidden = !register;
        const forgotLink = document.getElementById('forgot-password-link');
    if (forgotLink) forgotLink.hidden = register || forgot;

    // The registration-only rows. They are hidden with `hidden` rather than removed, and each one
    // carries its own `required` state, because a field that is visually gone but still required
    // blocks submission with a message about an input the reader cannot see -- which is the single
    // most confusing thing a sign-in form can do.
    //
    // Without this the create-account tab showed the email and password fields and nothing else,
    // so there was nowhere to type a username, nowhere to tick the terms, and nowhere to enter a
    // referral code. The form submitted, the server refused it for a missing username, and the
    // message named a field that was not on screen.
    const usernameRow = document.getElementById('account-username-row');
    const username = document.getElementById('account-username');
    if (usernameRow) usernameRow.hidden = !register;
    if (username) {
        username.disabled = !register;
        username.required = register;
    }

    const termsRow = document.getElementById('account-terms-row');
    const terms = document.getElementById('account-terms');
    if (termsRow) termsRow.hidden = !register;
    if (terms) {
        terms.disabled = !register;
        // Not `required`: a hidden required checkbox blocks the form with a browser message about
        // a box that is not there. `connectAccount` checks it instead, where the message can be
        // about the thing the reader was actually looking at.
        //
        // Cleared on the way out, so returning to sign-in and then back does not leave an
        // agreement ticked by someone who is not there any more.
        if (!register) terms.checked = false;
    }

    const referralRow = document.getElementById('account-referral-row');
    const hasReferral = document.getElementById('account-has-referral');
    if (referralRow) referralRow.hidden = !register;
    if (hasReferral) {
        hasReferral.disabled = !register;
        if (!register) {
            hasReferral.checked = false;
            setReferralOpen(false);
        }
    }

    document.querySelectorAll('[data-auth-mode]').forEach((button) => {
        const selected = button.dataset.authMode === form.dataset.authMode;
        button.classList.toggle('is-active', selected);
        button.setAttribute('aria-selected', String(selected));
    });

    // The sliding highlight is positioned from this attribute rather than from `:has()`.
    // It keeps the switch working in browsers without `:has()` and gives the panel one
    // value to read instead of re-deriving the selected tab from its children.
    const modeSwitch = document.querySelector('.auth-mode');
    if (modeSwitch) modeSwitch.dataset.active = form.dataset.authMode || 'login';

    // A short entrance on the fields makes the two modes feel like one panel changing
    // rather than two forms being swapped without a transition. It is skipped for reduced
    // motion, and the timer is replaced on a fast double-switch so the class cannot stick.
    if (!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
        form.classList.remove('is-auth-switching');
        void form.offsetWidth;
        form.classList.add('is-auth-switching');
        clearTimeout(form._authSwitchTimer);
        form._authSwitchTimer = setTimeout(() => form.classList.remove('is-auth-switching'), 340);
    }

    // The provider buttons say "Sign up with" on the create-account tab and "Continue with"
    // on the sign-in one. They belong to the same mode switch as the fields around them.
    updateOAuthLabels();

    // Leaving the confirmation screen by switching mode, so the credentials are never
    // sitting behind a code box that has been dismissed.
    hideVerifyStep();
}

/**
 * Shows or hides the referral-code field.
 *
 * The field is behind a checkbox rather than simply present, because the overwhelming majority
 * of people are referred by nobody and an empty box labelled "referral code" is a question every
 * one of them has to answer and most cannot. Ticking the box is the only way to see the field.
 *
 * Called from the checkbox and from `checkReferralLinkReturn`, so a shared link arrives with the
 * field already open rather than with the code typed into something invisible.
 */
function setReferralOpen(open) {
    const field = document.getElementById('account-referral-field');
    if (field) field.hidden = !open;
}

const legalDocCache = new Map();

async function loadLegalDocument(docKey) {
    const body = document.getElementById('legal-modal-body');
    const title = document.getElementById('legal-modal-title');
    if (!body) return;

    const key = docKey === 'privacy' ? 'privacy' : 'terms';
    if (title) {
        title.textContent = key === 'privacy' ? 'Privacy Policy' : 'Terms & Conditions';
    }
    document.querySelectorAll('.legal-modal-tab[data-legal-tab]').forEach((tab) => {
        const active = tab.dataset.legalTab === key;
        tab.classList.toggle('is-active', active);
        tab.setAttribute('aria-selected', String(active));
    });

    if (legalDocCache.has(key)) {
        body.replaceChildren(legalDocCache.get(key).cloneNode(true));
        body.scrollTop = 0;
        return;
    }

    body.innerHTML = '<p class="legal-modal-loading">Loading document&hellip;</p>';
    try {
        const res = await fetch(key === 'privacy' ? '/privacy' : '/terms');
        if (!res.ok) throw new Error('Could not load document.');
        const html = await res.text();
        const doc = new DOMParser().parseFromString(html, 'text/html');
        const main = doc.querySelector('main') || doc.body;
        const fragment = document.createElement('div');
        if (main) {
            fragment.innerHTML = main.innerHTML;
            fragment.querySelectorAll('script, style, link, .site-header, .site-footer, nav').forEach((el) => el.remove());
            fragment.querySelectorAll('[style]').forEach((el) => el.removeAttribute('style'));
        }
        legalDocCache.set(key, fragment);
        body.replaceChildren(fragment.cloneNode(true));
        body.scrollTop = 0;
    } catch {
        const fallback = document.createElement('p');
        fallback.textContent = key === 'privacy'
            ? 'We collect only the account, session, and payment details required to operate Hoodbits and process your deposits and withdrawals.'
            : 'By creating a Hoodbits account, you agree to provide accurate account information, comply with applicable laws, and abide by our wagering and payout rules.';
        body.replaceChildren(fallback);
    }
}

function openLegalModal(docKey = 'terms') {
    const modal = document.getElementById('legal-modal');
    if (!modal) return false;
    loadLegalDocument(docKey);
    if (!modal.open && typeof modal.showModal === 'function') {
        modal.showModal();
    }
    return true;
}

function initLegalModal() {
    const modal = document.getElementById('legal-modal');
    if (!modal) return;

    document.querySelectorAll('a[data-legal-doc]').forEach((link) => {
        link.addEventListener('click', (event) => {
            event.preventDefault();
            openLegalModal(link.dataset.legalDoc || 'terms');
        });
    });

    document.querySelectorAll('.legal-modal-tab[data-legal-tab]').forEach((tab) => {
        tab.addEventListener('click', () => {
            loadLegalDocument(tab.dataset.legalTab || 'terms');
        });
    });

    document.getElementById('legal-modal-close')?.addEventListener('click', () => animateCloseDialog(modal));
    document.getElementById('legal-modal-cancel')?.addEventListener('click', () => animateCloseDialog(modal));
    document.getElementById('legal-modal-accept')?.addEventListener('click', () => {
        const termsEl = document.getElementById('account-terms');
        if (termsEl) {
            termsEl.checked = true;
            termsEl.dispatchEvent(new Event('change', { bubbles: true }));
        }
        setFormMessage('account-message', '');
        animateCloseDialog(modal);
    });

    modal.addEventListener('click', (event) => {
        if (event.target === modal) animateCloseDialog(modal);
    });
}

/**
 * Fills the referral field from a shared link, if one is in the address.
 *
 * A referral link is `/r/CODE`, and the route serving it redirects here as
 * `/u/register?ref=CODE`. This reads that parameter, switches the form to create-account, ticks
 * the box and drops the code in -- so the visitor who clicked a link lands on a form that is
 * already filled in.
 *
 * Read once, on load. The code is not a secret and leaving it in the address means a reload
 * re-fills the field, which is what someone who fat-fingers their email wants.
 */
function checkReferralLinkReturn() {
    const checkbox = document.getElementById('account-has-referral');
    const input = document.getElementById('account-referral');
    if (!checkbox || !input) return;

    let code = '';
    try {
        code = new URLSearchParams(window.location.search).get('ref') || '';
    } catch {
        return;
    }
    if (!code) return;

    // A code is spent at registration, so a shared link opens the create-account form. Without
    // this the visitor sees "Sign in" with the code sitting in a field that is not on screen,
    // and concludes the link is broken.
    setAuthMode('register');

    checkbox.checked = true;
    input.value = code;
    setReferralOpen(true);
}

/**
 * Shows the confirmation screen and hides the credentials.
 *
 * A separate screen because after submitting there is nothing left to correct -- the only
 * remaining action is typing the code that was emailed. Leaving the fields visible would
 * invite edits that no longer do anything, which reads as a broken form.
 */
function showVerifyStep(email, expiresInMinutes) {
    const step = document.getElementById('verify-step');
    const form = document.getElementById('account-form');
    if (!step || !form) return;

    const verifyEmail = document.getElementById('verify-email');
    if (verifyEmail) verifyEmail.textContent = email;
    const verifyExpiry = document.getElementById('verify-expiry');
    if (verifyExpiry) verifyExpiry.textContent = expiresInMinutes
        ? `It expires in ${expiresInMinutes} minutes.`
        : '';

    // The email is remembered because confirming needs it and the field is about to be
    // hidden. Reading it back from the field would be a hidden dependency on a value the
    // user can no longer see or correct.
    form.dataset.verifyEmail = email;

    setFormMessage('verify-message', '');
    const verifyCode = document.getElementById('verify-code');
    if (verifyCode) verifyCode.value = '';
    const verifySubmit = document.getElementById('verify-submit');
    if (verifySubmit) verifySubmit.disabled = false;
    const verifyResend = document.getElementById('verify-resend');
    if (verifyResend) verifyResend.disabled = false;

    for (const id of ['account-email', 'account-password', 'account-password-label',
        'password-hint', 'connect-submit', 'forgot-password-link', 'account-message']) {
        const element = document.getElementById(id);
        if (element) element.hidden = true;
    }
    document.querySelector('.auth-mode')?.setAttribute('hidden', '');

    step.hidden = false;
    if (verifyCode) verifyCode.focus();
}

function hideVerifyStep() {
    const step = document.getElementById('verify-step');
    if (!step || step.hidden) return;
    step.hidden = true;
    for (const id of ['account-email', 'account-password', 'account-password-label',
        'password-hint', 'connect-submit', 'forgot-password-link', 'account-message']) {
        const element = document.getElementById(id);
        if (element) element.hidden = false;
    }
    const tabs = document.querySelector('.auth-mode');
    if (tabs) tabs.removeAttribute('hidden');
    const form = document.getElementById('account-form');
    if (form) form.dataset.verifyEmail = '';
}

/**
 * Confirms the address and signs the account in.
 *
 * The session comes from this call, not from registration, so the balance shown afterwards is
 * read from a server that has already accepted the address.
 */
async function submitVerification() {
    const form = document.getElementById('account-form');
    const emailEl = document.getElementById('account-email');
    const verifyCode = document.getElementById('verify-code');
    const button = document.getElementById('verify-submit');
    if (!button || !form || !verifyCode) return;

    const email = form.dataset.verifyEmail || (emailEl ? emailEl.value.trim() : '');
    const code = verifyCode.value.trim();

    if (!/^\d{6}$/.test(code)) {
        setFormMessage('verify-message', 'Enter the 6-digit code from your email.', 'error');
        return;
    }

    button.disabled = true;
    button.textContent = 'Confirming...';
    setFormMessage('verify-message', '');

    try {
        const data = await requestJson('/api/auth/verify-email', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email, code })
        });
        completeSignIn(data);
    } catch (error) {
        setFormMessage('verify-message', error.message, 'error');
        button.disabled = false;
        button.textContent = 'Confirm email';
        // The field is cleared and refocused: a rejected code should not sit there being
        // retyped character by character, and the next one may have come from a new email.
        verifyCode.value = '';
        verifyCode.focus();
    }
}

/** Asks for another code. The address is shown, so a wrong entry is corrected here. */
async function resendVerificationCode() {
    const form = document.getElementById('account-form');
    const emailEl = document.getElementById('account-email');
    const button = document.getElementById('verify-resend');
    if (!button || !form) return;

    const email = form.dataset.verifyEmail || (emailEl ? emailEl.value.trim() : '');

    button.disabled = true;
    setFormMessage('verify-message', '');

    try {
        const data = await requestJson('/api/auth/resend-verification', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email })
        });
        setFormMessage('verify-message', data.message || 'If that address needs confirming, a new code is on its way.', 'success');
    } catch (error) {
        setFormMessage('verify-message', error.message, 'error');
    } finally {
        button.disabled = false;
    }
}

/**
 * Sends a magic link to the email shown on the confirm screen.
 *
 * The user has already proven they own the password (they just typed it on
 * register or login), so no additional identity check is needed before sending
 * the link. The link is single-use and expires in 15 minutes.
 */
async function sendMagicLink() {
    const form = document.getElementById('account-form');
    const emailEl = document.getElementById('account-email');
    const button = document.getElementById('verify-magic-link');
    const messageBox = document.getElementById('verify-message');
    if (!button || !form) return;

    const email = form.dataset.verifyEmail || (emailEl ? emailEl.value.trim() : '');

    button.disabled = true;
    button.textContent = 'Sending magic link...';
    setFormMessage('verify-message', '');

    try {
        const data = await requestJson('/api/auth/magic-link', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email })
        });
        setFormMessage('verify-message', data.message || 'If an unconfirmed account exists for that email, a magic link is on its way.', 'success');
        pushNotification({
            title: 'Magic link sent',
            message: 'Check your email for a sign-in link.',
            tone: 'success',
            category: 'magic'
        });
        button.textContent = 'Magic link sent';
        setTimeout(() => {
            button.disabled = false;
            button.textContent = 'Resend magic link';
        }, 2000);
    } catch (error) {
        setFormMessage('verify-message', error.message, 'error');
        button.disabled = false;
        button.textContent = 'Send me a magic link instead';
    }
}

/**
 * Checks the URL fragment for a magic link token and exchanges it for a session
 * if one is present. The fragment is removed from the URL before the exchange
 * so it never lands in browser history or gets copied by the user.
 */
function checkMagicLinkReturn() {
    // The token is looked for in the fragment first and in the return path second, because
    // a magic link is an email addressed to someone who is not signed in yet. The gate
    // therefore intercepted it on the way to the sign-in page, and carried the fragment
    // along inside `next` rather than leaving it in the address bar -- reading only the
    // fragment made every magic link a dead link the moment a page became private.
    let fragment = window.location.hash.startsWith('#') ? window.location.hash.slice(1) : '';
    if (!fragment) {
        const query = new URLSearchParams(window.location.search);
        const pending = window.HoodbitsSession?.peekReturnTo?.() || query.get('ReturnUrl') || query.get('next');
        const hashIndex = typeof pending === 'string' ? pending.indexOf('#') : -1;
        if (hashIndex !== -1) fragment = pending.slice(hashIndex + 1);
    }
    if (!fragment) return;
    const params = new URLSearchParams(fragment);
    const token = params.get('magic');
    if (!token || !/^[0-9a-f]{64}$/i.test(token)) return;

    // Remove the fragment from the address bar immediately, before any navigation, and drop
    // the return path with it: the token has been used to sign in, so the page it was
    // addressed to is no longer somewhere the visitor needs sending back to.
    window.history.replaceState(null, '', window.location.pathname);
    window.location.hash = '';
    magicLinkPending = true;

    exchangeMagicLink(token);
}

/** Exchanges a magic link token for a session, then signs the user in. */
async function exchangeMagicLink(token) {
    try {
        const data = await requestJson('/api/auth/magic-link/consume', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ token })
        });
        pushNotification({
            title: 'Signed in',
            message: 'You are signed in via magic link.',
            tone: 'success'
        });
        completeSignIn(data);
    } catch (error) {
        // The link did not work. The visitor is standing on the sign-in page with no way
        // forward unless the form is in front of them, which is the only thing that turns a
        // dead link into a way to sign in.
        magicLinkPending = false;
        showToast('Magic link failed', error.message || 'Could not sign in with that link.', { tone: 'error' });
        const dialog = document.getElementById('account-dialog');
        if (dialog && !dialog.open) {
            setFormMessage('account-message', 'That link did not work. Sign in with your password, or ask for a new one.');
            setAuthMode('login');
            dialog.showModal();
        }
    }
}

/**
 * Completes a Google/X sign-in returned by the provider.
 *
 * The token arrives in the URL fragment, so it is read and stripped exactly like a magic
 * link: it never reaches the server in a request line, and it is not left in browser
 * history. The `next` path travels beside it, and is applied through `ReturnUrl` because
 * that is what `session-gate` already reads when `completeSignIn` decides where to go.
 */
let oauthChallengeToken = '';

/** Carries a post-sign-in destination through as `ReturnUrl`, which `completeSignIn` reads. */
function applyOAuthNext(next) {
    if (typeof next !== 'string' || !next.startsWith('/') || next.startsWith('//') || next.startsWith('/\\')) return;
    const url = new URL(window.location.href);
    url.searchParams.set('ReturnUrl', next);
    window.history.replaceState(null, '', url.toString());
}

/**
 * Shows the authenticator step when a provider sign-in came back with a challenge.
 *
 * The provider has already proved who the visitor is; what the callback withheld is the
 * session. Everything else in the card is hidden rather than disabled -- a password form
 * next to a code prompt invites a second, competing sign-in -- and the challenge itself is
 * stripped from the URL exactly like the session token is.
 */
function checkOAuthChallenge() {
    const hash = window.location.hash.startsWith('#') ? window.location.hash.slice(1) : '';
    if (!hash) return false;
    const params = new URLSearchParams(hash);
    const challenge = params.get('twofactor');
    if (!challenge) return false;
    const provider = params.get('provider') || '';
    const next = params.get('next');

    window.history.replaceState(null, '', window.location.pathname + window.location.search);
    oauthChallengeToken = challenge;
    applyOAuthNext(next);

    const panel = document.getElementById('oauth-2fa-panel');
    const form = document.getElementById('account-form');
    if (!panel || !form) return false;

    form.classList.add('is-oauth-2fa');
    panel.hidden = false;

    const providerName = document.getElementById('oauth-2fa-provider');
    if (providerName) {
        providerName.textContent = provider === 'x' ? 'X' : provider === 'google' ? 'Google' : 'your provider';
    }

    const input = document.getElementById('oauth-2fa-code');
    const submit = document.getElementById('oauth-2fa-submit');
    const cancel = document.getElementById('oauth-2fa-cancel');

    if (submit && submit.dataset.oauthBound !== '1') {
        submit.dataset.oauthBound = '1';
        submit.addEventListener('click', submitOAuthChallenge);
    }
    if (cancel && cancel.dataset.oauthBound !== '1') {
        cancel.dataset.oauthBound = '1';
        cancel.addEventListener('click', cancelOAuthChallenge);
    }
    if (input && input.dataset.oauthBound !== '1') {
        input.dataset.oauthBound = '1';
        input.addEventListener('input', () => {
            input.value = input.value.replace(/\D/g, '').slice(0, 6);
        });
        input.addEventListener('keydown', (event) => {
            if (event.key !== 'Enter') return;
            event.preventDefault();
            submitOAuthChallenge();
        });
    }

    window.setTimeout(() => input?.focus(), 60);
    return true;
}

/** Exchanges the code for the session the provider sign-in withheld. */
async function submitOAuthChallenge() {
    const input = document.getElementById('oauth-2fa-code');
    const submit = document.getElementById('oauth-2fa-submit');
    const code = String(input?.value || '').replace(/\D/g, '');

    if (!oauthChallengeToken) {
        setFormMessage('oauth-2fa-message', 'This sign-in expired. Start again.', 'error');
        return;
    }
    if (code.length !== 6) {
        setFormMessage('oauth-2fa-message', 'Enter the six-digit code from your authenticator app.', 'error');
        input?.focus();
        return;
    }

    if (submit) {
        submit.disabled = true;
        submit.textContent = 'Checking…';
    }
    setFormMessage('oauth-2fa-message', '');

    try {
        const data = await requestJson('/api/auth/oauth/2fa', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ token: oauthChallengeToken, code })
        });
        oauthChallengeToken = '';
        applyOAuthNext(data.nextPath);
        completeSignIn({ token: data.token, user: data.user });
    } catch (error) {
        if (input) {
            input.value = '';
            input.focus();
        }
        setFormMessage('oauth-2fa-message', error.message || 'That code could not be verified.', 'error');
        // A challenge that expired or ran out of attempts cannot recover; the only way
        // forward is a fresh provider sign-in, so the cancel button says what it does.
        if (!error.payload?.requiresTwoFactor) {
            const cancel = document.getElementById('oauth-2fa-cancel');
            if (cancel) cancel.textContent = 'Back to sign in';
        }
    } finally {
        if (submit) {
            submit.disabled = false;
            submit.textContent = 'Verify and sign in';
        }
    }
}

/**
 * Abandons the challenge and returns to the sign-in form with no session.
 *
 * `replace`, not a history push: Back should not land on the step that was just given up.
 * The server-side row is deleted as well, so the challenge cannot be finished later from
 * another tab.
 */
async function cancelOAuthChallenge() {
    const challenge = oauthChallengeToken;
    oauthChallengeToken = '';
    if (challenge) {
        try {
            await fetch('/api/auth/oauth/2fa/cancel', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ token: challenge })
            });
        } catch { /* the row expires in ten minutes either way */ }
    }
    window.location.replace('/identity/u/login');
}

function checkOAuthReturn() {
    const hash = window.location.hash.startsWith('#') ? window.location.hash.slice(1) : '';
    if (!hash) return false;
    const params = new URLSearchParams(hash);
    const token = params.get('oauth');
    if (!token) return false;
    const next = params.get('next');

    window.history.replaceState(null, '', window.location.pathname + window.location.search);
    if (typeof next === 'string' && next.startsWith('/') && !next.startsWith('//') && !next.startsWith('/\\')) {
        const url = new URL(window.location.href);
        url.searchParams.set('ReturnUrl', next);
        window.history.replaceState(null, '', url.toString());
    }
    try {
        completeSignIn({ token });
    } catch (error) {
        showToast('Sign-in failed', error.message || 'That sign-in link was not valid.', { tone: 'error' });
    }
    return true;
}

/** Surfaces a provider failure that the callback put in the query string. */
function checkOAuthError() {
    const params = new URLSearchParams(window.location.search);
    const message = params.get('oauth_error');
    if (!message) return;
    params.delete('oauth_error');
    const cleaned = params.toString();
    window.history.replaceState(null, '', window.location.pathname + (cleaned ? `?${cleaned}` : ''));
    if (document.getElementById('account-message')) {
        setFormMessage('account-message', message, 'error');
    }
    showToast('Sign-in failed', message, { tone: 'error' });
}

/**
 * Reveals the provider buttons this deployment can actually use, and wires them.
 *
 * A button is only shown when the server has both a client id and a secret. Showing one that
 * always answers 503 is worse than not showing it: the visitor reads the refusal as their
 * account being broken rather than as the operator not having configured an OAuth client.
 * The same handler is used on the sign-in page and in the account dialog, so there is one
 * definition of "what clicking Continue with Google does".
 */
async function initOAuthButtons() {
    const wrap = document.getElementById('oauth-buttons');
    if (!wrap) return;
    let providers = {};
    try {
        const response = await fetch('/api/auth/oauth/providers', { headers: { accept: 'application/json' } });
        if (response.ok) providers = (await response.json()).providers || {};
    } catch {
        return;
    }
    const available = wrap.querySelectorAll('[data-oauth-provider]');
    let any = false;
    const missing = [];
    for (const button of available) {
        const provider = button.dataset.oauthProvider;
        const name = provider === 'google' ? 'Google' : 'X';
        const configured = providers[provider] === true;
        // Both options are part of the page whether or not this deployment has keys for
        // them. Hiding the unconfigured one made it look as if X had never been built, and
        // the half that was shown looked like the whole feature. A disabled button that says
        // which provider it is and why it cannot be used is the honest version, and it turns
        // into the working pair the moment the keys are present.
        button.hidden = false;
        button.disabled = !configured;
        button.dataset.oauthAvailable = String(configured);
        button.classList.toggle('is-unavailable', !configured);
        if (!configured) {
            missing.push(name);
            button.title = `${name} sign-in and sign-up are not configured on this deployment yet.`;
            continue;
        }
        button.removeAttribute('title');
        any = true;
        if (button.dataset.wired === 'true') continue;
        button.dataset.wired = 'true';
        button.addEventListener('click', () => startOAuth(provider));
    }
    const divider = document.getElementById('oauth-divider');
    const note = document.getElementById('oauth-note');
    wrap.hidden = false;
    wrap.classList.toggle('is-unconfigured', missing.length > 0);
    if (divider) divider.hidden = false;
    if (note) {
        note.hidden = missing.length === 0;
        note.classList.toggle('is-unconfigured', missing.length > 0);
        if (missing.length > 0) {
            note.textContent = `${missing.join(' and ')} ${missing.length === 1 ? 'is' : 'are'} not configured on this deployment yet. Add the provider keys to enable ${missing.length === 1 ? 'it' : 'them'}.`;
        }
    }
    updateOAuthLabels();
}

/** The mode the form is in, as the provider buttons read it. */
function updateOAuthLabels() {
    const register = (document.getElementById('account-form')?.dataset.authMode || 'login') === 'register';
    for (const button of document.querySelectorAll('[data-oauth-provider]')) {
        const label = button.querySelector('.oauth-label');
        if (!label) continue;
        const name = button.dataset.oauthProvider === 'google' ? 'Google' : 'X';
        // The mode label is the point: the same button has to read "Sign up with" on the
        // create-account tab and "Continue with" on the sign-in one, or the tab that says
        // "Create account" offers a button that says "sign in".
        label.textContent = button.dataset.oauthAvailable === 'false'
            ? `${name} ${register ? 'sign-up' : 'sign-in'} unavailable`
            : (register ? `Sign up with ${name}` : `Continue with ${name}`);
    }
    const note = document.getElementById('oauth-note');
    // The unconfigured note is an operator message, not the sign-in hint. `initOAuthButtons`
    // writes it once and this label refresh runs after it; without the guard it replaced the
    // explanation with "use a provider you already linked" over two disabled buttons.
    if (note && !note.classList.contains('is-unconfigured')) {
        note.hidden = false;
        note.textContent = register
            ? 'Google shares a verified email. X needs the email above so the account can be created.'
            : 'Use a provider you already linked in Settings, or create an account first.';
    }
}

/** Starts the provider redirect, carrying whatever the form already knows. */
function startOAuth(provider) {
    const register = (document.getElementById('account-form')?.dataset.authMode || 'login') === 'register';
    const email = document.getElementById('account-email')?.value.trim() || '';
    if (register && provider === 'x' && !email) {
        setFormMessage('account-message', 'Enter your email first, then continue with X.', 'error');
        document.getElementById('account-email')?.focus();
        return;
    }
    const params = new URLSearchParams({ mode: register ? 'register' : 'login' });
    if (email) params.set('email', email);
    const username = document.getElementById('account-username')?.value.trim() || '';
    if (username) params.set('username', username);
    const referral = document.getElementById('account-referral')?.value.trim() || '';
    if (referral) params.set('ref', referral);
    const query = new URLSearchParams(window.location.search);
    const next = query.get('ReturnUrl') || query.get('next');
    if (next) params.set('next', next);
    window.location.href = `/api/auth/oauth/${encodeURIComponent(provider)}/start?${params.toString()}`;
}

/** Everything that has to happen once a session exists, for either sign-in route. */
function completeSignIn(data) {
    // The token is checked before it is stored, not after.
    //
    // `setItem(key, undefined)` does not throw and does not store `undefined` -- it stores the
    // string "undefined". So a sign-in response that was not the expected shape, which any
    // 200-with-an-error-body from a proxy or a renamed API field will produce, put a non-token
    // into the session slot. Everything downstream then believed it was signed in and sent
    // `Bearer undefined`, and the server logged a `jwt malformed` rejection for every request
    // from then on, including one per live-sync poll.
    //
    // A response without a usable token is a failed sign-in, so it is treated as one: nothing
    // is written, whatever was there before is cleared, and the caller is told. `getSessionToken`
    // is the same test applied on the way out, which covers slots poisoned by an older build
    // that this one can never repair.
    // `data.token`, not `data`.
    //
    // `getSessionTokenFrom` takes the string. Handed the response object it sees a non-string
    // and returns null, so *every* successful sign-in took the branch below and threw "Sign in
    // did not return a session" with a perfectly good token sitting in the response. The check
    // was added to stop `setItem(key, undefined)` storing the string "undefined", and it did --
    // by refusing every session, which is a worse version of the same fault.
    if (!getSessionTokenFrom(data.token)) {
        try {
            sessionStorage.removeItem(accountTokenKey);
            sessionStorage.removeItem(accountEmailKey);
        } catch {
            // Storage unavailable; there is nothing to clear and nothing was written.
        }
        throw new Error('Sign-in did not return a session. Please try again.');
    }

    sessionStorage.setItem(accountTokenKey, data.token);
    if (data.user?.email) sessionStorage.setItem(accountEmailKey, data.user.email);

    // Where the visitor was sent from. Read before anything else, because the session now
    // exists and the gate would let them stay on this page either way -- the sign-in would
    // "work" and leave them looking at a sign-in page they had already satisfied, which is
    // the same dead end as a gate that never returns anyone.
    //
    // On the sign-in page there is a destination even when the visitor did not name one: it
    // is a page with nothing on it but the form, so staying put would leave a signed-in
    // person staring at a sign-in form. `/` is the front page; the lobby is normalised to it
    // so a sign-in no longer drops people on `/casino/originals`. Everywhere else -- the
    // header button on a public page -- no destination was named and the right answer is to
    // stay where they are, because the page behind the form is the one they were using.
    const returned = window.HoodbitsSession ? window.HoodbitsSession.consumeReturnTo() : null;
    const onward = window.HoodbitsSession
        ? (returned !== null
            ? window.HoodbitsSession.postLoginDestination(returned)
            : (window.HoodbitsSession.isLoginPath() ? '/' : null))
        : null;
    if (onward) {
        window.location.replace(onward);
        return;
    }

    applyBalance(data.user.balance, data.user.demoBalance);
    // The bar and the header have to agree the moment a session exists, because the
    // header controls were disabled for a signed-out visitor and the mirrored ones were
    // disabled to match. `syncAccountControls` is what lifts both, and it also enables
    // the live sync's indicator for the first time.
    syncAccountControls();
    paintLiveIndicator();
    loadProfile();
    syncNow();

    hideVerifyStep();
    const dialog = document.getElementById('account-dialog');
    if (dialog) dialog.close();
    const password = document.getElementById('account-password');
    if (password) password.value = '';
    // A deposit created before sign-in would have been blocked, so a fresh catalog
    // read is enough; no history needs reloading here.
}

async function connectAccount(event) {
    event.preventDefault();
    const emailEl = document.getElementById('account-email');
    const passwordEl = document.getElementById('account-password');
    const button = document.getElementById('connect-submit');
    const form = document.getElementById('account-form');
    if (!button || !form) return;

    // Login accepts an email *or* a username, and the reader types whichever they know into the
    // one field visible in this mode. The username row is hidden here (it is register-only), so
    // the identifier is whatever is in the email field -- which may well be a username. The
    // server tells the two apart by shape.
    const email = emailEl ? emailEl.value.trim() : '';
    const password = passwordEl ? passwordEl.value : '';
    const mode = form.dataset.authMode || 'login';
    const twoFactorInput = document.getElementById('account-2fa-code');
    const twoFactorCode = mode === 'login' ? String(twoFactorInput?.value || '').replace(/\D/g, '') : '';

    // Registration carries three more things, gathered here rather than at the call site so the
    // request body has exactly one shape.
    let username = '';
    let referralCode = '';
    if (mode === 'register') {
        const usernameEl = document.getElementById('account-username');
        const termsEl = document.getElementById('account-terms');
        const hasReferral = document.getElementById('account-has-referral');
        const referralEl = document.getElementById('account-referral');

        username = usernameEl ? usernameEl.value.trim() : '';

        if (!username) {
            setFormMessage('account-message', 'Choose a username.', 'error');
            usernameEl?.focus();
            button.disabled = false;
            button.textContent = 'Create account';
            return;
        }
        if (!/^[A-Za-z0-9_-]{3,32}$/.test(username)) {
            setFormMessage(
                'account-message',
                'Usernames are 3-32 characters: letters, numbers, underscores or hyphens.',
                'error'
            );
            usernameEl?.focus();
            button.disabled = false;
            button.textContent = 'Create account';
            return;
        }

        // Checked here rather than with `required` on the element: the box is only visible in
        // register mode, and a browser-level "please fill out this field" about something the
        // reader cannot see is a message they cannot act on.
        if (termsEl && !termsEl.checked) {
            setFormMessage('account-message', 'Please accept the Terms & Conditions and Privacy Policy.', 'error');
            openLegalModal('terms');
            termsEl.focus();
            button.disabled = false;
            button.textContent = 'Create account';
            return;
        }

        if (hasReferral && hasReferral.checked) {
            referralCode = referralEl ? referralEl.value.trim() : '';
        }
    }

    button.disabled = true;
    button.textContent = mode === 'register' ? 'Creating...' : mode === 'forgot' ? 'Sending...' : 'Signing in...';
    setFormMessage('account-message', '');

    try {
        if (mode === 'forgot') {
            const data = await requestJson('/api/auth/forgot-password', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ email })
            });
            setFormMessage('account-message', data.message, 'success');
            showToast('Reset link sent', data.message || 'Check your email for a password reset link.', { tone: 'success' });
            return;
        }

        const data = await requestJson(`/api/auth/${mode}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            // `username` and `referralCode` are register-only. Sending them on sign-in would be
            // harmless but pointless, and the server ignores them there anyway -- this is just
            // so the request says what it means.
            body: JSON.stringify(mode === 'register'
                ? { email, password, username, referralCode }
                : { email, password, ...(twoFactorCode ? { twoFactorCode } : {}) })
        });

        // Both routes can stop here and ask for a code instead of returning a session.
        //
        // Registration always does, because the address has not been proven. Login does it
        // for an account created before verification existed, or one whose confirmation was
        // never finished -- arriving at the same screen from either direction means the
        // recovery is one place, not two.
        if (data.requiresVerification) {
            showVerifyStep(data.email || email, data.expiresInMinutes);
            return;
        }

        completeSignIn(data);
    } catch (error) {
        // `login` refuses an unconfirmed account with 403 rather than 200, so for that case
        // the code screen is reached from the failure path and not the success one. Without
        // this, someone signing in to an account that predates verification -- or one whose
        // confirmation was never finished -- would be told to confirm their address and then
        // given no way to type the code.
        if (error.payload?.requiresVerification) {
            showVerifyStep(error.payload.email || email, undefined);
            return;
        }
        if (error.payload?.requiresTwoFactor) {
            const row = document.getElementById('account-2fa-row');
            if (row) row.hidden = false;
            // The password was accepted, so what is left is the second factor. The button has
            // to say so: left on "Sign in", the reader presses it expecting to be signed in
            // and is told the code they have not been asked for is wrong.
            form.dataset.twoFactorPending = 'true';
            if (twoFactorInput) {
                twoFactorInput.value = '';
                twoFactorInput.focus();
            }
            setFormMessage('account-message', error.message || 'Enter your authenticator code.', 'error');
            button.textContent = 'Verify code';
            return;
        }
        setFormMessage('account-message', error.message, 'error');
    } finally {
        button.disabled = false;
        button.textContent = form.dataset.twoFactorPending === 'true'
            ? 'Verify code'
            : mode === 'forgot'
                ? 'Email me a reset link'
                : mode === 'register' ? 'Create account' : 'Sign in';
    }
}

/**
 * Shows a balance change before the server's next full paint.
 *
 * The casino debits a bet the moment it is placed, but the settled result is not shown until
 * the reels/road/ball have finished. Without this the header stayed on the old figure for the
 * length of the animation, then jumped to the net result. This writes the projected figure
 * immediately and marks it as a debit; the win uses `credit` after the reveal.
 *
 * Only the header's two money nodes are touched. `accountState` is left alone on purpose: the
 * next playable balance still comes from the server, and a failed request calls
 * `refreshBalance` to put the real figure back.
 */
window.previewBalance = function previewBalance(next, tone = 'debit') {
    if (!Number.isFinite(Number(next))) return;
    const text = `$${Number(next).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    for (const id of ['balance-trigger-amount', 'balance-panel-cash']) {
        const node = document.getElementById(id);
        if (!node) continue;
        node.textContent = text;
        node.classList.remove('is-debit', 'is-credit', 'is-updated');
        void node.offsetWidth;
        node.classList.add(tone === 'credit' ? 'is-credit' : 'is-debit');
        window.setTimeout(() => node.classList.remove('is-debit', 'is-credit'), 900);
    }
};

function applyBalance(balance, demoBalance) {
    // The header's balance cluster, which is where the money figures live on every page now.
    // Written from the same values as the plain elements above rather than by fetching again,
    // so the two cannot disagree: a header showing a different balance from the card beside it is
    // the one bug this cluster must not have.
    const previous = accountState.balance;
    accountState.balance = Number(balance);
    paintBalanceCluster(balance, demoBalance);
    // Seed the live-sync baseline so reward detection works from the first poll,
    // not the second one. Only set when NaN so a live update does not clobber
    // the tracked previous balance before the delta comparison runs.
    if (!Number.isFinite(liveState.lastKnownBalance)) liveState.lastKnownBalance = Number(balance);
    if (!Number.isFinite(liveState.lastKnownDemoBalance)) liveState.lastKnownDemoBalance = Number(demoBalance ?? 0);
    syncWithdrawBalance();
    updateCashierBalance();

    // After the write, so the flash runs off the new figure, and only when the number really
    // moved -- `previous` is NaN on the first load, which is a first figure rather than a
    // change, and is not something to announce.
    noteBalanceChange(previous, accountState.balance);
    paintBalanceFreshness();
}

/**
 * Paints the header's balance cluster.
 *
 * One place the money figures in the top bar are written, called from `applyBalance` so the
 * cluster and the older `#user-balance` elements can never disagree. Each write is null-checked
 * because the cluster is not on every page -- the sign-in card is deliberately the whole screen on
 * `login.html`, and a header there would be clutter.
 *
 * The test-only figure is a caveat on the balance rather than part of it, so it is set apart and
 * hidden at zero: "spendable and withdrawable — $0.00 is test-only" reads as one administrative
 * sentence, and the fact that matters -- that the number above is real money -- passes over.
 */
function paintBalanceCluster(balance, demoBalance) {
    const cluster = document.getElementById('balance-cluster');
    if (!cluster) return;
    cluster.hidden = false;

    const cash = Number(balance);
    const testOnly = Number(demoBalance);

    // The pill and the menu rows are painted from one selection, so a refresh cannot leave the
    // header showing a different currency from the row marked selected underneath it.
    paintWalletCoinSelection();

    const panelTestOnly = document.getElementById('balance-panel-testonly');
    const panelTestOnlyAmount = document.getElementById('balance-panel-testonly-amount');
    if (panelTestOnlyAmount) panelTestOnlyAmount.textContent = formatBalance(testOnly);
    if (panelTestOnly) panelTestOnly.hidden = !Number.isFinite(testOnly) || testOnly <= 0;

    // The header's own Wallet control. Disabled in the markup so it cannot be pressed before a
    // session exists, and enabled here the moment one does -- a permanently disabled primary
    // control is the exact failure the markup's comment warns about.
    for (const button of document.querySelectorAll('#header-wallet-btn, [data-mirror="header-wallet-btn"]')) {
        button.disabled = false;
    }
}

let rewardsState = [];
let rewardsLevel = null;
let rewardsTiers = [];
let rewardsTiersError = null;
let rewardsSelectedTier = null;
let rewardsSelectedLevel = null;
let rewardsTickTimer = null;
let rewardsRefreshTimer = null;
let rewardsClaimInFlight = false;
let rewardsLoaded = false;
let rewardsError = null;
let rewardsRefreshInFlight = null;
let rewardsNextExpiryReloadAt = 0;

const REWARD_ROW_META = {
    daily_reload: { icon: '🎁', cls: 'is-blue', subPrefix: 'Today:' },
    level_rewards: { icon: '🛡︝', cls: 'is-purple', subPrefix: 'Pending:' },
    instant_rakeback: { icon: '💰', cls: '', subPrefix: 'Pending:' },
    daily_rakeback: { icon: '1', cls: 'is-blue', subPrefix: 'Pending:' },
    weekly_rakeback: { icon: '7', cls: 'is-pink', subPrefix: 'Pending:' },
    monthly_rakeback: { icon: '🎝', cls: 'is-amber', subPrefix: 'Pending:' }
};

function formatRewardsCountdown(ms) {
    const totalSec = Math.max(0, Math.floor(ms / 1000));
    const days = Math.floor(totalSec / 86400);
    const hrs = Math.floor((totalSec % 86400) / 3600);
    const mins = Math.floor((totalSec % 3600) / 60);
    const secs = totalSec % 60;
    const pad = (n) => String(n).padStart(2, '0');
    if (days > 0) return `${days}d ${pad(hrs)}:${pad(mins)}:${pad(secs)}`;
    return `${pad(hrs)}:${pad(mins)}:${pad(secs)}`;
}

/**
 * Milliseconds until a reward can be claimed again. `nextClaimAt` is authoritative, but
 * `remainingMs` is used as a fallback so an older API answer that has one and not the
 * other still shows a countdown instead of a permanently disabled row.
 */
function rewardsRemainingMs(item, now = Date.now()) {
    if (item?.nextClaimAt) {
        const at = new Date(item.nextClaimAt).getTime();
        if (Number.isFinite(at)) return Math.max(0, at - now);
    }
    const ms = Number(item?.remainingMs);
    return Number.isFinite(ms) ? Math.max(0, ms) : 0;
}

function initRewardsPopover() {
    const tools = document.querySelector('.account-tools');
    if (!tools || document.getElementById('rewards-popover')) return;

    const wrap = document.createElement('div');
    wrap.className = 'rewards-popover';
    wrap.id = 'rewards-popover';
    wrap.hidden = !getSessionToken();
    wrap.innerHTML = ''
        + '<button type="button" class="rewards-trigger" id="rewards-trigger" aria-label="Rewards and rakeback" aria-haspopup="dialog" aria-expanded="false" aria-controls="rewards-panel">'
        + '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">'
        + '<polyline points="20 12 20 22 4 22 4 12"></polyline>'
        + '<rect x="2" y="7" width="20" height="5"></rect>'
        + '<line x1="12" y1="22" x2="12" y2="7"></line>'
        + '<path d="M12 7H7.5a2.5 2.5 0 0 1 0-5C11 2 12 7 12 7z"></path>'
        + '<path d="M12 7h4.5a2.5 2.5 0 0 0 0-5C13 2 12 7 12 7z"></path>'
        + '</svg>'
        + '</button>'
        + '<div class="rewards-panel" id="rewards-panel" role="dialog" aria-label="Rewards and rakeback" hidden>'
        + '<div class="rewards-list" id="rewards-list"></div>'
        + '<div class="rewards-footer">'
        + '<button type="button" class="rewards-redeem-btn" id="rewards-redeem-btn">Redeem a code</button>'
        + '<a class="rewards-all-btn" id="rewards-all-btn" href="/account/rewards">All Rewards</a>'
        + '</div>'
        + '</div>';

    const bell = document.getElementById('notification-popover') || document.getElementById('account-menu');
    if (bell && bell.parentElement === tools) {
        tools.insertBefore(wrap, bell);
    } else {
        tools.appendChild(wrap);
    }

    const trigger = document.getElementById('rewards-trigger');
    const panel = document.getElementById('rewards-panel');

    const closeRewards = () => {
        if (!panel || panel.hidden) return;
        panel.hidden = true;
        trigger?.setAttribute('aria-expanded', 'false');
        // The countdown ticker keeps running: the account page's own rewards grid needs it
        // too, and it only touches text nodes. Only the panel's data refresh stops here.
        window.clearInterval(rewardsRefreshTimer);
        rewardsRefreshTimer = null;
    };

    trigger?.addEventListener('click', (e) => {
        e.stopPropagation();
        if (!panel) return;
        const opening = panel.hidden;
        if (opening) {
            announceHeaderPopover('rewards');
            panel.hidden = false;
            trigger.setAttribute('aria-expanded', 'true');
            loadUserRewards();
            // Countdowns are cheap to repaint once a second; the data itself is refreshed
            // on a slower beat and by the live-sync poll, so the panel cannot sit on a
            // balance that was true when it was first opened.
            startRewardsTicker();
            window.clearInterval(rewardsRefreshTimer);
            rewardsRefreshTimer = window.setInterval(() => loadUserRewards({ silent: true }), 60000);
        } else {
            closeRewards();
        }
    });

    document.addEventListener('click', (e) => {
        if (!panel || panel.hidden) return;
        if (!wrap.contains(e.target)) closeRewards();
    });

    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') closeRewards();
    });

    closeOnOtherHeaderPopover('rewards', closeRewards);

    document.getElementById('rewards-redeem-btn')?.addEventListener('click', () => {
        closeRewards();
        if (typeof openCashier === 'function') openCashier('redeem');
    });

    renderRewardsList();
}

async function updateAccountMenuLevel() {
    const tierBadge = document.getElementById('account-menu-tier-badge');
    const accountLevelCard = document.getElementById('account-level');
    const profileLevelCard = document.getElementById('profile-level');
    // The menu's own level card is gone, but the trigger chip and the row under the name
    // still show the level on every page. Without them in this guard the whole read was
    // skipped on pages that have no profile card, and the header level went stale.
    const triggerLevelNode = document.getElementById('account-menu-trigger-level');
    const userRowLevelNode = document.getElementById('account-menu-user-level');
    if (!accountLevelCard && !profileLevelCard && !triggerLevelNode && !userRowLevelNode) return;
    if (!getSessionToken()) {
        if (tierBadge) tierBadge.hidden = true;
        if (accountLevelCard) accountLevelCard.hidden = true;
        if (profileLevelCard) profileLevelCard.hidden = true;
        return;
    }

    try {
        const data = await requestJson('/api/user/level', { headers: authHeaders(), cache: 'no-store' });
        if (!data || typeof data !== 'object') return;

        const tierConfig = data.tierConfig && typeof data.tierConfig === 'object' ? data.tierConfig : {};
        const tier = String(data.tier || tierConfig.name || '');
        const emoji = String(tierConfig.emoji || '');
        const asNumber = (value, fallback = 0) => {
            if (value === null || value === undefined || value === '') return fallback;
            const number = Number(value);
            return Number.isFinite(number) ? number : fallback;
        };
        const maxLevel = Math.max(1, Math.round(asNumber(data.maxLevel, 100)));
        profileState.maxLevel = maxLevel;
        const levelValue = asNumber(data.level);
        if (levelValue < 1) throw new Error('Level response did not include a valid level.');
        const level = Math.min(maxLevel, Math.max(1, Math.round(levelValue)));
        const xp = Math.max(0, asNumber(data.xp));
        // Kept to two decimals rather than rounded to a whole number: the level bar is the
        // one place the exact figure is useful, and 67.07% says the bar is nearly there in a
        // way 67% does not.
        const progressPercent = Math.min(100, Math.max(0, Math.round(asNumber(data.progressPercent) * 100) / 100));
        profileState.level = level;
        profileState.progressPercent = progressPercent;
        const hasXpToNext = data.xpToNextLevel !== null
            && data.xpToNextLevel !== undefined
            && data.xpToNextLevel !== ''
            && Number.isFinite(Number(data.xpToNextLevel));
        const xpToNext = hasXpToNext ? Math.max(0, Number(data.xpToNextLevel)) : 0;
        const levelsInTier = Math.max(1, Math.round(asNumber(data.levelsInTier, 10)));
        const levelInTier = Math.min(
            levelsInTier,
            Math.max(1, Math.round(asNumber(data.levelInTier, ((level - 1) % levelsInTier) + 1)))
        );
        const atMaxLevel = level >= maxLevel || (hasXpToNext && xpToNext === 0);
        const rewardsShare = Math.max(0, asNumber(data.rewardsShare, asNumber(tierConfig.rakebackMultiplier, 10)));
        const rakebackMultiplier = rewardsShare;
        const progressXp = Math.max(0, asNumber(data.progressXp));
        const progressMax = Math.max(0, asNumber(data.progressMax, 1000));
        const lifetimeXp = Math.max(0, asNumber(data.lifetimeXp, xp));
        const nextTier = data.nextTier && typeof data.nextTier === 'object'
            ? {
                name: String(data.nextTier.name || ''),
                emoji: String(data.nextTier.emoji || ''),
                minLevel: Math.round(asNumber(data.nextTier.minLevel, level + 1)),
                rakebackMultiplier: asNumber(data.nextTier.rakebackMultiplier, rakebackMultiplier),
                xpAway: Math.max(0, Math.round(asNumber(data.nextTier.xpAway))),
                levelsAway: Math.max(0, Math.round(asNumber(data.nextTier.levelsAway)))
            }
            : null;
        const earnGuide = Array.isArray(data.earnGuide) && data.earnGuide.length
            ? data.earnGuide
            : LEVEL_EARN_GUIDE_FALLBACK;

        // --- NEW: Update dropdown trigger level ---
        const triggerLevel = document.getElementById('account-menu-trigger-level');
        if (triggerLevel) {
            triggerLevel.textContent = 'Level ' + level;
            triggerLevel.hidden = false;
        }

        // --- NEW: Update dropdown user row level ---
        const userRowLevel = document.getElementById('account-menu-user-level');
        if (userRowLevel) {
            userRowLevel.textContent = 'Level ' + level;
            userRowLevel.hidden = false;
        }

        // --- NEW: Update dropdown XP progress bar ---
        const xpProgress = document.getElementById('account-menu-xp-progress');
        const xpFill = document.getElementById('account-menu-xp-fill');
        const xpBar = xpFill?.parentElement;
        const xpLabelLeft = document.getElementById('account-menu-xp-label-left');
        const xpLabelCenter = document.getElementById('account-menu-xp-label-center');
        const xpLabelRight = document.getElementById('account-menu-xp-label-right');
        if (xpProgress && xpFill && xpBar && xpLabelLeft && xpLabelCenter && xpLabelRight) {
            const percent = Math.min(100, Math.max(0, Math.round(asNumber(data.progressPercent, 0))));
            xpFill.style.width = percent + '%';
            xpBar.setAttribute('aria-valuenow', String(percent));
            xpBar.setAttribute(
                'aria-valuetext',
                atMaxLevel ? `Level ${level}, maximum level reached` : `Level ${level}, ${percent}% to level ${level + 1}`
            );
            xpProgress.hidden = false;
            xpLabelLeft.textContent = 'Level ' + level;
            xpLabelCenter.textContent = percent + '%';
            xpLabelRight.textContent = 'Level ' + Math.min(maxLevel, level + 1);
        }

        if (tierBadge) {
            tierBadge.textContent = emoji;
            tierBadge.dataset.tier = tier;
            tierBadge.title = tier + ' · Level ' + level;
            tierBadge.hidden = false;
        }

        renderAccountLevelCard({
            tier,
            emoji,
            tierConfig,
            level,
            xp,
            lifetimeXp,
            progressXp,
            progressMax,
            progressPercent,
            maxLevel,
            xpToNext,
            hasXpToNext,
            atMaxLevel,
            levelInTier,
            levelsInTier,
            rakebackMultiplier,
            rewardsShare,
            nextTier,
            earnGuide
        });
    } catch (err) {
        if (handleUnauthorized(err)) return;
        console.debug('Could not load level info:', err.message);
    }
}

// Used only when an older API answer arrives without `earnGuide`. Mirrors the server's
// XP_EARN_GUIDE so the panel still explains how to level up rather than rendering empty.
const LEVEL_EARN_GUIDE_FALLBACK = [
    { label: 'Wager in any game', icon: '🎲', amount: 1, unit: 'per $1 wagered' }
];

/**
 * Paints the account page's level card from the same answer as the header menu. The menu
 * version is a compact strip; this one has room for the next tier, lifetime XP and the list
 * of things that actually award XP, which is what "what do I do to level up?" needs.
 */
/**
 * The tier colours come from the server and include near-neutral light values (Coin Flipper
 * is `#e8e8e8`, VIP Whale `#c3cfe2`). Those read as a pale strip on the light theme's cream
 * surfaces, so a low-saturation light colour is swapped for the site's green. Saturated
 * colours -- gold, coral, red -- are kept because they carry the tier's identity.
 */
function readableTierAccent(hex) {
    const match = /^#?([0-9a-f]{6})$/i.exec(String(hex || '').trim());
    if (!match) return '#22c55e';
    const value = parseInt(match[1], 16);
    const r = (value >> 16) & 255;
    const g = (value >> 8) & 255;
    const b = value & 255;
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const saturation = max === 0 ? 0 : (max - min) / max;
    const lightness = max / 255;
    if (saturation < 0.2 && lightness > 0.7) return '#22c55e';
    return `#${match[1]}`;
}

function renderAccountLevelCard(info) {
    const section = document.getElementById('account-level') || document.getElementById('profile-level');
    if (!section) return;

    const setText = (id, value) => {
        const el = document.getElementById(id);
        if (el) el.textContent = value;
    };
    const number = (value) => Number(value || 0).toLocaleString();
    const maxLevel = Math.max(1, Number(info.maxLevel) || 100);
    // The API names these on `tierConfig` / with the `isMaxLevel` spelling. The card used
    // to read only `emoji`, `atMaxLevel` and `hasXpToNext`, so the medallion rendered empty
    // and the "to Level N" line vanished even though the server had the values.
    const emoji = info.emoji || info.tierConfig?.emoji || '🛡️';
    const atMaxLevel = Boolean(info.atMaxLevel ?? info.isMaxLevel);
    const xpToNext = Number(info.xpToNext ?? info.xpToNextLevel ?? info.wageredToNextLevel ?? 0);
    const hasXpToNext = info.hasXpToNext ?? xpToNext > 0;

    section.hidden = false;
    section.dataset.tier = info.tier;
    const accent = readableTierAccent(info.tierConfig?.color);
    section.style.setProperty('--level-accent', accent);

    setText('account-level-emoji', emoji);
    setText('account-level-number', String(info.level));
    setText('account-level-title', info.tier);
    setText('account-level-sub', `Level ${info.level} · ${info.levelInTier} of ${info.levelsInTier} in this tier`);
    setText('account-level-xp-chip', `${formatCurrency(info.xp)} wagered`);
    setText('account-level-progress-copy', atMaxLevel
        ? `${formatCurrency(info.xp)} wagered · maximum level`
        : `${formatCurrency(info.progressXp)} / ${formatCurrency(info.progressMax)} this level`);
    setText('account-level-progress-percent', `${info.progressPercent}%`);
    setText('account-level-next-level', atMaxLevel
        ? 'You have reached the top level.'
        : hasXpToNext
            ? `${formatCurrency(xpToNext)} to Level ${info.level + 1}`
            : '');
    setText('account-level-lifetime', formatCurrency(info.lifetimeXp));
    setText('account-level-rakeback', `${Number(info.rewardsShare ?? info.rakebackMultiplier).toFixed(1)}%`);
    setText('account-level-level-stat', `${info.level} / ${maxLevel}`);

    const fill = document.getElementById('account-level-fill');
    if (fill) fill.style.width = `${info.progressPercent}%`;

    const bar = document.getElementById('account-level-bar');
    if (bar) {
        bar.setAttribute('aria-valuenow', String(info.progressPercent));
        bar.setAttribute(
            'aria-valuetext',
            atMaxLevel
                ? `Level ${info.level}, maximum level reached`
                : `Level ${info.level}, ${info.progressPercent}% to level ${info.level + 1}, ${formatCurrency(xpToNext)} remaining`
        );
    }

    // Mirror the same level answer into the profile panel's own card.
    const profileSection = document.getElementById('profile-level');
    if (profileSection) {
        profileSection.hidden = false;
        profileSection.dataset.tier = info.tier;
        profileSection.style.setProperty('--level-accent', accent);
        setText('profile-level-emoji', info.emoji || info.tierConfig?.emoji || '🛡️');
        setText('profile-level-number', String(info.level));
        // The heading names the level, the line underneath names the tier. The
        // old order wrote the tier into the heading and never touched it again,
        // which is why the card could still say "Coin Flipper" at level 43.
        setText('profile-level-title', `Level ${info.level}`);
        setText('profile-level-tier', info.tier);
        setText('profile-level-sub', `${info.levelInTier} of ${info.levelsInTier} levels in this tier`);
        setText('profile-level-xp-chip', `${formatCurrency(info.xp)} wagered`);
        const atMaxLevel = Boolean(info.atMaxLevel ?? info.isMaxLevel);
        const xpToNext = Number(info.xpToNext ?? info.xpToNextLevel ?? info.wageredToNextLevel ?? 0);
        const hasXpToNext = info.hasXpToNext ?? xpToNext > 0;
        setText('profile-level-current-label', `Level ${info.level}`);
        setText('profile-level-next-label', atMaxLevel
            ? 'Maximum level'
            : `Level ${Math.min(maxLevel, info.level + 1)}`);
        setText('profile-level-progress-copy', atMaxLevel
            ? `${formatCurrency(info.xp)} wagered total`
            : `${formatCurrency(info.progressXp)} / ${formatCurrency(info.progressMax)} wagered`);
        setText('profile-level-progress-percent', `${info.progressPercent}% completed`);
        setText('profile-level-next-level', atMaxLevel
            ? 'You have reached the top level.'
            : hasXpToNext
                ? `${formatCurrency(xpToNext)} to Level ${info.level + 1}`
                : '');
        setText('profile-level-lifetime', formatCurrency(info.lifetimeXp));
        setText('profile-level-rakeback', `${Number(info.rewardsShare ?? info.rakebackMultiplier).toFixed(1)}%`);
        setText('profile-level-level-stat', `${info.level} / ${maxLevel}`);
        // The reference uses a plain online dot on the photo, not a second
        // tier badge; the level and tier are named in the card below.
        const avatarBadge = document.getElementById('profile-avatar-badge');
        if (avatarBadge) avatarBadge.hidden = false;

        const profileFill = document.getElementById('profile-level-fill');
        if (profileFill) profileFill.style.width = `${info.progressPercent}%`;

        const profileBar = document.getElementById('profile-level-bar');
        if (profileBar) {
            profileBar.setAttribute('aria-valuenow', String(info.progressPercent));
            profileBar.setAttribute(
                'aria-valuetext',
                atMaxLevel
                    ? `Level ${info.level}, maximum level reached`
                    : `Level ${info.level}, ${info.progressPercent}% to level ${info.level + 1}, ${formatCurrency(xpToNext)} remaining`
            );
        }

        const profileNext = document.getElementById('profile-level-next');
        if (profileNext) {
            if (info.nextTier && !atMaxLevel) {
                const tier = info.nextTier;
                profileNext.hidden = false;
                setText('profile-level-next-icon', tier.emoji);
                setText(
                    'profile-level-next-text',
                    `Next up: ${tier.name} at Level ${tier.minLevel} · ${Number(tier.rewardsShare ?? tier.rakebackMultiplier).toFixed(1)}% Rewards Share. ${formatCurrency(tier.wageredAway ?? tier.xpAway)} to go.`
                );
            } else {
                profileNext.hidden = true;
            }
        }
    }

    const next = document.getElementById('account-level-next');
    if (next) {
        if (info.nextTier && !atMaxLevel) {
            const tier = info.nextTier;
            next.hidden = false;
            setText('account-level-next-icon', tier.emoji);
            setText(
                'account-level-next-text',
                                    `Next up: ${tier.name} at Level ${tier.minLevel} · ${Number(tier.rewardsShare ?? tier.rakebackMultiplier).toFixed(1)}% Rewards Share. ${formatCurrency(tier.wageredAway ?? tier.xpAway)} to go.`
            );
        } else {
            next.hidden = true;
        }
    }

    const list = document.getElementById('account-level-earn-list');
    if (!list) return;
    list.replaceChildren();
    for (const entry of info.earnGuide) {
        if (!entry || typeof entry !== 'object') continue;
        const item = document.createElement('li');
        item.className = 'account-level-earn-item';

        const icon = document.createElement('span');
        icon.className = 'account-level-earn-icon';
        icon.setAttribute('aria-hidden', 'true');
        icon.textContent = String(entry.icon || '🎁');

        const copy = document.createElement('span');
        copy.className = 'account-level-earn-copy';
        const label = document.createElement('span');
        label.className = 'account-level-earn-label';
        label.textContent = String(entry.label || 'Earn XP');
        const unit = document.createElement('span');
        unit.className = 'account-level-earn-unit';
        unit.textContent = String(entry.unit || '');
        copy.append(label, unit);

        const amount = document.createElement('span');
        amount.className = 'account-level-earn-amount';
        const xpAmount = entry.amount === null || entry.amount === undefined ? null : Number(entry.amount);
        amount.textContent = Number.isFinite(xpAmount)
            ? `+${xpAmount.toLocaleString()} XP`
            : 'Variable';
        if (!Number.isFinite(xpAmount)) amount.classList.add('is-variable');

        item.append(icon, copy, amount);
        list.appendChild(item);
    }
}

async function fetchRewardTiers() {
    // The tier table is static metadata, but a stalled request used to leave the panel on
    // "Loading tiers…" forever because the failure was swallowed. Bound the request and keep
    // the reason so the panel can always settle into either the strip or a retry state.
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 8000);
    try {
        const data = await requestJson('/api/user/rewards/tiers', {
            headers: authHeaders(),
            cache: 'no-store',
            signal: controller.signal
        });
        if (Array.isArray(data?.tiers) && data.tiers.length) {
            rewardsTiers = data.tiers;
            rewardsTiersError = null;
            return true;
        }
        rewardsTiersError = 'Level benefits returned no tiers.';
    } catch (error) {
        if (!handleUnauthorized(error)) {
            rewardsTiersError = error?.name === 'AbortError'
                ? 'Level benefits took too long to load.'
                : 'Level benefits could not be loaded.';
        }
    } finally {
        window.clearTimeout(timeout);
    }
    return false;
}

async function loadUserRewards(options = {}) {
    // The live-sync refresh runs on every page. Pages without a rewards surface (history,
    // legal pages) should not spend a request on one, so the presence of a target decides.
    if (!document.getElementById('rewards-list') && !document.getElementById('account-rewards-grid')) return;
    if (!getSessionToken()) {
        rewardsState = [];
        rewardsLevel = null;
        rewardsTiers = [];
        rewardsTiersError = null;
        rewardsSelectedTier = null;
        rewardsSelectedLevel = null;
        rewardsLoaded = false;
        rewardsError = null;
        renderRewardsList();
        renderAccountRewards();
        return;
    }
    // Collapse concurrent loads (opening the panel while the live sync is refreshing, or the
    // account section loading at the same moment) into the one request already in flight.
    if (rewardsRefreshInFlight) return rewardsRefreshInFlight;

    rewardsRefreshInFlight = (async () => {
        const controller = new AbortController();
        const timeout = window.setTimeout(() => controller.abort(), 10000);
        try {
            const data = await requestJson('/api/user/rewards', {
                headers: authHeaders(),
                cache: 'no-store',
                signal: controller.signal
            });
            rewardsState = Array.isArray(data?.items) ? data.items : [];
            if (data?.level && typeof data.level === 'object') rewardsLevel = data.level;
            if (Array.isArray(data?.tiers) && data.tiers.length) {
                rewardsTiers = data.tiers;
                rewardsTiersError = null;
            }
            // Older deployments (and a partially failed rewards response) can omit the tier
            // table. The strip has its own endpoint so it never sits on "Loading tiers…"
            // while the balance cards above it have already painted.
            if (!rewardsTiers.length) await fetchRewardTiers();
            if (!rewardsSelectedTier && rewardsLevel) rewardsSelectedTier = String(rewardsLevel.tier || '');
            if (!rewardsSelectedLevel && rewardsLevel) rewardsSelectedLevel = Number(rewardsLevel.level) || null;
            rewardsLoaded = true;
            rewardsError = null;
            rewardsNextExpiryReloadAt = 0;
            startRewardsTicker();
        } catch (err) {
            if (handleUnauthorized(err)) return;
            // Keep whatever was already on screen: a failed refresh must not erase a good
            // reading. Only the very first load has nothing to fall back to, and that is
            // the case the empty state below is written for.
            rewardsError = 'Could not load your rewards.';
            if (!rewardsTiers.length) await fetchRewardTiers();
            if (!options.silent) console.debug('Could not load rewards:', err.message);
        } finally {
            window.clearTimeout(timeout);
            rewardsRefreshInFlight = null;
            renderRewardsList();
            renderAccountRewards();
        }
    })();

    return rewardsRefreshInFlight;
}

/** A row that says "not loaded yet" or "could not load" instead of inventing reward data. */
function rewardsPlaceholderRow(kind) {
    const row = document.createElement('div');
    row.className = 'rewards-row';
    const left = document.createElement('div');
    left.className = 'rewards-row-left';
    const icon = document.createElement('span');
    icon.className = 'rewards-row-icon';
    icon.setAttribute('aria-hidden', 'true');
    icon.textContent = kind === 'error' ? '!' : '⏳';
    const info = document.createElement('div');
    info.className = 'rewards-row-info';
    const title = document.createElement('span');
    title.className = 'rewards-row-title';
    title.textContent = kind === 'error' ? 'Rewards unavailable' : 'Loading rewards…';
    const sub = document.createElement('span');
    sub.className = 'rewards-row-sub';
    sub.textContent = kind === 'error'
        ? 'We could not read your reward balances. We will try again automatically.'
        : 'Fetching your current reward balances.';
    info.append(title, sub);
    left.append(icon, info);
    row.append(left);
    return row;
}

/** Starts the one-second countdown repaint, if the page has anywhere to show rewards. */
function startRewardsTicker() {
    if (rewardsTickTimer) return;
    if (!document.getElementById('rewards-list') && !document.getElementById('account-rewards-grid')) return;
    rewardsTickTimer = window.setInterval(tickRewardsCountdowns, 1000);
}

/**
 * Repaints only the countdown text once a second. Rebuilding the whole list on every tick
 * would replace the button under the pointer and reset focus, so the rows are built when
 * the data changes and this only updates the numbers.
 */
function tickRewardsCountdowns() {
    const now = Date.now();
    let expired = false;
    for (const el of document.querySelectorAll('[data-reward-timer]')) {
        const type = el.getAttribute('data-reward-timer');
        const item = rewardsState.find((entry) => entry.type === type);
        if (!item) continue;
        const ms = rewardsRemainingMs(item, now);
        el.textContent = formatRewardsCountdown(ms);
        if (ms <= 0) expired = true;
    }
    // The cooldown ran out while the panel was open, so the server's `claimable` flag is now
    // stale. Ask once, not on every tick, and not again for a few seconds if it stays expired.
    if (expired && Date.now() >= rewardsNextExpiryReloadAt && !rewardsClaimInFlight) {
        rewardsNextExpiryReloadAt = Date.now() + 5000;
        loadUserRewards({ silent: true });
    }
}

function renderRewardsList() {
    const list = document.getElementById('rewards-list');
    if (!list) return;

    if (!rewardsState.length) {
        list.replaceChildren(rewardsPlaceholderRow(rewardsError ? 'error' : 'loading'));
        return;
    }

    const now = Date.now();
    list.replaceChildren();

    for (const item of rewardsState) {
        const meta = REWARD_ROW_META[item.type] || { icon: '🎁', cls: '', subPrefix: 'Pending:' };
        const label = String(item.label || item.type || 'Reward');
        const pending = Math.max(0, Number(item.pending) || 0);
        const remainingMs = rewardsRemainingMs(item, now);
        const ready = Boolean(item.claimable) && pending > 0;
        const row = document.createElement('div');
        row.className = 'rewards-row';

        let actionHtml = '';
        if (!ready && remainingMs > 0) {
            actionHtml = `<span class="rewards-timer-pill" data-reward-timer="${escapeHtml(item.type)}">${formatRewardsCountdown(remainingMs)}</span>`;
        } else {
            actionHtml = `<button type="button" class="rewards-claim-btn${ready ? ' is-ready' : ''}" data-reward-type="${escapeHtml(item.type)}"${ready ? '' : ' disabled'}>${ready ? 'Claim' : 'Locked'}</button>`;
        }

        row.innerHTML = `
            <div class="rewards-row-left">
                <span class="rewards-row-icon ${meta.cls}" aria-hidden="true">${meta.icon}</span>
                <div class="rewards-row-info">
                    <span class="rewards-row-title">${escapeHtml(label)}</span>
                    <span class="rewards-row-sub">${meta.subPrefix} <strong>${formatBalance(pending)}</strong></span>
                </div>
            </div>
            ${actionHtml}
        `;

        const btn = row.querySelector('.rewards-claim-btn');
        if (btn && !btn.disabled) {
            btn.addEventListener('click', async () => {
                if (rewardsClaimInFlight) return;
                rewardsClaimInFlight = true;
                btn.disabled = true;
                btn.textContent = '...';
                try {
                    const res = await requestJson('/api/user/rewards/claim', {
                        method: 'POST',
                        headers: authHeaders(),
                        body: JSON.stringify({ rewardType: item.type })
                    });
                    if (typeof showToast === 'function') showToast('Reward claimed', res.message || `Claimed ${label}.`, { tone: 'success' });
                    await loadUserRewards();
                    refreshBalance();
                    updateAccountMenuLevel();
                } catch (err) {
                    if (!handleUnauthorized(err) && typeof showToast === 'function') {
                        showToast('Cannot claim', err?.message || 'Could not claim reward yet.', { tone: 'error' });
                    }
                    // A refusal usually means the panel's reading is out of date (another tab
                    // claimed it, or the cooldown is still running). Refresh rather than leave
                    // a Claim button that will refuse again.
                    loadUserRewards({ silent: true });
                } finally {
                    rewardsClaimInFlight = false;
                }
            });
        }

        list.appendChild(row);
    }
}

/**
 * Renders the Rewards & Rakeback section on the account page.
 * This is a persistent display of all reward tiers, separate from the header popover.
 */
const RW_REWARD_META = {
    daily_reload: { title: 'Daily Reload', subtitle: 'Every day, from your level.' },
    level_rewards: { title: 'Level Rewards', subtitle: 'Every level you reach pays.' },
    instant_rakeback: { title: 'Instant Rakeback', subtitle: 'Claim it any time.' },
    daily_rakeback: { title: 'Daily Rakeback', subtitle: 'Claim once every 24 hours.' },
    weekly_rakeback: { title: 'Weekly Rakeback', subtitle: 'Claim once every 7 days.' },
    monthly_rakeback: { title: 'Monthly Rakeback', subtitle: 'Claim once every 30 days.' }
};

function rwCoinBadge(x, y, r) {
    return `<circle cx="${x}" cy="${y}" r="${r}" fill="#f6bf3d" stroke="#9a5b0b" stroke-width="2"/>`
        + `<text x="${x}" y="${y + r * 0.34}" text-anchor="middle" font-size="${r * 1.15}" font-weight="900" fill="#9a5b0b" font-family="Arial, sans-serif">$</text>`;
}

function rwRewardIcon(type) {
    const coin = rwCoinBadge(50, 50, 12);
    if (type === 'daily_reload') {
        return `<svg viewBox="0 0 64 64" aria-hidden="true"><path d="M18 12h23a6 6 0 0 1 6 6v29H12V18a6 6 0 0 1 6-6Z" fill="#1e72c8" stroke="#6fc0ff" stroke-width="2"/><rect x="12" y="20" width="35" height="24" rx="6" fill="#45b4ff" stroke="#b8e5ff" stroke-width="2"/><rect x="16" y="24" width="8" height="16" rx="4" fill="#d7f2ff" opacity=".7"/><path d="M33 22 24 35h7l-2 10 11-15h-7Z" fill="#fff8c7" stroke="#ffd34a" stroke-width="2"/><path d="M17 12V8h6v4M36 12V8h5v4" stroke="#c6e9ff" stroke-width="3" stroke-linecap="round"/>${coin}</svg>`;
    }
    if (type === 'level_rewards') {
        return `<svg viewBox="0 0 64 64" aria-hidden="true"><path d="M32 4 55 12v18c0 15-10 25-23 30C19 55 9 45 9 30V12Z" fill="#7c3aed" stroke="#c4b5fd" stroke-width="2"/><path d="m18 28 14 8 14-8M18 39l14 8 14-8" fill="none" stroke="#fde68a" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/><path d="M24 15h16" stroke="#e9d5ff" stroke-width="3" stroke-linecap="round"/>${coin}</svg>`;
    }
    if (type === 'instant_rakeback') {
        return `<svg viewBox="0 0 64 64" aria-hidden="true"><path d="M50 21A24 24 0 1 0 53 39" fill="none" stroke="#20b56b" stroke-width="8" stroke-linecap="round"/><path d="m49 10 2 13-13-2Z" fill="#7ef2ae" stroke="#168b50" stroke-width="2"/><path d="M31 20a12 12 0 1 0 12 12" fill="none" stroke="#9cf7bf" stroke-width="5" stroke-linecap="round"/>${coin}</svg>`;
    }
    if (type === 'daily_rakeback' || type === 'weekly_rakeback') {
        const pink = type === 'weekly_rakeback';
        const top = pink ? '#ec4899' : '#16a34a';
        const light = pink ? '#f9a8d4' : '#86efac';
        return `<svg viewBox="0 0 64 64" aria-hidden="true"><rect x="8" y="14" width="40" height="38" rx="7" fill="#f8f4ea" stroke="#e0d6c4" stroke-width="2"/><path d="M8 21a7 7 0 0 1 7-7h26a7 7 0 0 1 7 7v7H8Z" fill="${top}"/><path d="M8 30h40" stroke="${light}" stroke-width="3"/><path d="M17 10v8M39 10v8" stroke="${light}" stroke-width="6" stroke-linecap="round"/><text x="28" y="49" text-anchor="middle" font-size="25" font-weight="900" fill="#374151" font-family="Arial, sans-serif">${pink ? '7' : '1'}</text>${coin}</svg>`;
    }
    return `<svg viewBox="0 0 64 64" aria-hidden="true"><rect x="10" y="24" width="38" height="30" rx="5" fill="#d61f69" stroke="#fda4cf" stroke-width="2"/><rect x="7" y="17" width="44" height="12" rx="4" fill="#9d174d"/><path d="M29 17v37" stroke="#fbcfe8" stroke-width="6"/><path d="M29 18C17 18 14 9 21 7c7-2 8 11 8 11Zm0 0c12 0 15-9 8-11-7-2-8 11-8 11Z" fill="#f472b6" stroke="#fce7f3" stroke-width="2"/>${coin}</svg>`;
}

function rwTierCrest(tier) {
    const name = String(tier?.name || 'Rookie');
    const color = String(tier?.color || '#9ca3af');
    const topTier = name === 'Legend' || name === 'Overlord';
    const crown = topTier
        ? `<path d="m18 18 5 5 9-10 9 10 5-5-3 12H21Z" fill="#fbbf24" stroke="#fde68a" stroke-width="1.5"/>`
        : '';
    return `<svg class="rw-crest-svg" viewBox="0 0 64 72" aria-hidden="true"><path d="M32 3 57 12v21c0 17-11 28-25 34C18 61 7 50 7 33V12Z" fill="${color}" fill-opacity=".13" stroke="${color}" stroke-width="2.5"/><path d="M32 9 51 16v17c0 13-8 22-19 27C21 55 13 46 13 33V16Z" fill="none" stroke="${color}" stroke-opacity=".4" stroke-width="1.5"/>${crown}<path d="m18 31 14 8 14-8M18 41l14 8 14-8M18 51l14 8 14-8" fill="none" stroke="${color}" stroke-width="3.4" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
}

function rwLockIcon() {
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/></svg>';
}

function rwClockIcon() {
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>';
}

function rwSetText(id, value) {
    const el = document.getElementById(id);
    if (el) el.textContent = value;
}

function rwMoney(value) {
    const amount = Math.max(0, Number(value) || 0);
    return '$' + amount.toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 2 });
}

function renderRewardsProgress() {
    const info = rewardsLevel;
    if (!info) return;
    const level = Math.max(1, Math.round(Number(info.level) || 1));
    const tier = String(info.tier || info.tierConfig?.name || 'Rookie');
    const maxLevel = Math.max(1, Math.round(Number(info.maxLevel) || 100));
    const atMax = level >= maxLevel;
    const progress = atMax ? 100 : Math.max(0, Math.min(100, Number(info.progressPercent) || 0));
    const total = Math.max(0, Number(info.totalWagered) || 0);
    const nextThreshold = Math.max(total, Number(info.nextLevelWagered) || 0);

    rwSetText('rw-level-title', `Level ${level}`);
    rwSetText('rw-tier-title', tier);
    rwSetText('rw-current-label', `LEVEL ${level}`);
    rwSetText('rw-next-label', atMax ? 'MAX LEVEL' : `LEVEL ${level + 1}`);
    rwSetText('rw-wagered', `${rwMoney(total)} / ${rwMoney(nextThreshold)} wagered`);
    rwSetText('rw-percent', `${progress.toFixed(2)}% completed`);

    const crest = document.getElementById('rw-crest');
    if (crest) crest.innerHTML = rwTierCrest({ name: tier, color: info.tierConfig?.color || '#9ca3af' });
    const fill = document.getElementById('rw-progress-fill');
    if (fill) fill.style.width = `${progress}%`;
    const bar = document.getElementById('rw-progress-bar');
    if (bar) {
        bar.setAttribute('aria-valuenow', progress.toFixed(2));
        bar.setAttribute('aria-valuetext', atMax
            ? `Level ${level}, maximum level reached`
            : `Level ${level}, ${progress.toFixed(2)}% to level ${level + 1}`);
    }
}

function renderRewardCards() {
    const grid = document.getElementById('account-rewards-grid');
    if (!grid) return;
    const now = Date.now();
    const order = Object.keys(RW_REWARD_META);

    if (!rewardsState.length) {
        grid.innerHTML = order.map((type) => {
            const meta = RW_REWARD_META[type];
            if (rewardsError) {
                return `<article class="rw-reward-card is-loading"><div class="rw-card-main">`
                    + `<span class="rw-card-icon">${rwRewardIcon(type)}</span>`
                    + `<div class="rw-card-copy"><h3>${meta.title}</h3><strong class="rw-amount">—</strong><p>${meta.subtitle}</p>`
                    + `<span class="rw-window-note">Rewards could not be loaded.</span></div>`
                    + `</div><div class="rw-card-action"><button type="button" class="rw-claim-btn" data-rw-retry>Retry</button></div></article>`;
            }
            return `<article class="rw-reward-card is-loading"><div class="rw-card-main">`
                + `<span class="rw-card-icon">${rwRewardIcon(type)}</span>`
                + `<div class="rw-card-copy"><h3>${meta.title}</h3><strong class="rw-amount">$0.00</strong><p>${meta.subtitle}</p></div>`
                + `</div><div class="rw-card-action"><span class="rw-timer">Loading&hellip;</span></div></article>`;
        }).join('');
        grid.querySelectorAll('[data-rw-retry]').forEach((button) => {
            button.addEventListener('click', async () => {
                button.disabled = true;
                button.textContent = 'Retrying…';
                await loadUserRewards({ silent: true });
            });
        });
        return;
    }

    const byType = new Map(rewardsState.map((item) => [item.type, item]));
    grid.replaceChildren();
    for (const type of order) {
        const meta = RW_REWARD_META[type];
        const item = byType.get(type) || {};
        const pending = Math.max(0, Number(item.pending) || 0);
        const remaining = rewardsRemainingMs(item, now);
        const ready = Boolean(item.claimable) && pending > 0;
        const locked = !ready && remaining > 0;
        const showLock = locked && (type === 'weekly_rakeback' || type === 'monthly_rakeback');

        let action = '';
        if (ready) {
            action = `<button type="button" class="rw-claim-btn" data-rw-claim="${escapeHtml(type)}">Claim</button>`;
        } else if (remaining > 0) {
            action = `<span class="rw-timer">${rwClockIcon()}<span class="rw-timer-text" data-reward-timer="${escapeHtml(type)}">${formatRewardsCountdown(remaining)}</span></span>`;
        } else {
            action = `<button type="button" class="rw-claim-btn" disabled>Claim</button>`;
        }

        const card = document.createElement('article');
        card.className = 'rw-reward-card' + (showLock ? ' is-cooldown-locked' : '');
        card.innerHTML = `${showLock ? `<span class="rw-lock" title="Available after the countdown">${rwLockIcon()}</span>` : ''}`
            + `<div class="rw-card-main">`
            + `<span class="rw-card-icon">${rwRewardIcon(type)}</span>`
            + `<div class="rw-card-copy"><h3>${meta.title}</h3>`
            + `<strong class="rw-amount">${type === 'daily_reload' && pending === 0 ? '&mdash;' : formatBalance(pending)}</strong>`
            + `<p>${meta.subtitle}</p>`
            + (item.windowLabel
                ? `<span class="rw-window-note">${escapeHtml(item.windowLabel)} · ${formatBalance(Number(item.wageredVolume) || 0)} wagered</span>`
                : '')
            + `</div></div>`
            + `<div class="rw-card-action">${action}</div>`;

        const button = card.querySelector('[data-rw-claim]');
        if (button) button.addEventListener('click', () => claimRewardCard(button, item, meta.title));
        grid.append(card);
    }
}

async function claimRewardCard(button, item, label) {
    if (rewardsClaimInFlight) return;
    rewardsClaimInFlight = true;
    button.disabled = true;
    button.textContent = 'Claiming…';
    try {
        const res = await requestJson('/api/user/rewards/claim', {
            method: 'POST',
            headers: authHeaders(),
            body: JSON.stringify({ rewardType: item.type })
        });
        if (typeof showToast === 'function') {
            showToast('Reward claimed', res.message || `Claimed ${label}.`, { tone: 'success' });
        }
        // A background refresh that started before this claim would paint the pre-claim
        // balance back over the result. Let it finish first, then fetch the post-claim state.
        if (rewardsRefreshInFlight) await rewardsRefreshInFlight.catch(() => {});
        await Promise.all([loadUserRewards({ silent: true }), refreshBalance()]);
        updateAccountMenuLevel();
    } catch (err) {
        if (!handleUnauthorized(err) && typeof showToast === 'function') {
            showToast('Cannot claim', err?.message || 'Could not claim reward yet.', { tone: 'error' });
        }
        loadUserRewards({ silent: true });
    } finally {
        rewardsClaimInFlight = false;
        if (button.isConnected) {
            button.disabled = false;
            button.textContent = 'Claim';
        }
    }
}

async function retryTierLoad(button) {
    if (button) {
        button.disabled = true;
        button.textContent = 'Retrying…';
    }
    await fetchRewardTiers();
    renderTierStrip();
    renderTierDetail();
}

function renderTierStrip() {
    const strip = document.getElementById('rw-tier-strip');
    if (!strip) return;
    const tiers = Array.isArray(rewardsTiers) ? rewardsTiers : [];
    const currentTier = String(rewardsLevel?.tier || '');
    const currentLevel = Math.max(1, Number(rewardsLevel?.level) || 1);

    if (!tiers.length) {
        // Never leave the panel on a loading label that has no request behind it. Once the
        // load can no longer succeed, say so and offer the retry; while it is still running,
        // keep the loading state.
        const failure = rewardsTiersError || (rewardsLoaded ? 'Level benefits could not be loaded.' : '');
        strip.setAttribute('aria-busy', String(!failure));
        strip.innerHTML = failure
            ? `<div class="rw-tier-error"><span>${escapeHtml(failure)}</span><button type="button" class="rw-retry-btn" data-rw-retry>Retry</button></div>`
            : '<span class="rw-tier-loading">Loading tiers…</span>';
        strip.querySelector('[data-rw-retry]')?.addEventListener('click', (event) => retryTierLoad(event.currentTarget));
        return;
    }
    strip.removeAttribute('aria-busy');
    if (!rewardsSelectedTier || !tiers.some((tier) => tier.name === rewardsSelectedTier)) {
        rewardsSelectedTier = currentTier || tiers[0].name;
    }

    strip.replaceChildren();
    for (const tier of tiers) {
        const current = tier.name === currentTier;
        const selected = tier.name === rewardsSelectedTier;
        const locked = Number(tier.minLevel) > currentLevel;
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'rw-tier' + (current ? ' is-current' : '') + (selected ? ' is-selected' : '');
        button.setAttribute('role', 'tab');
        button.setAttribute('aria-selected', String(selected));
        button.dataset.rwTier = tier.name;
        button.innerHTML = `${rwTierCrest(tier)}`
            + `<span class="rw-tier-name">${escapeHtml(tier.name)}</span>`
            + `<span class="rw-tier-range">${tier.minLevel}-${tier.maxLevel}</span>`
            + `<span class="rw-tier-state">${current
                ? '<span class="rw-you">YOU</span>'
                : locked ? `<span class="rw-tier-lock" aria-label="Locked">${rwLockIcon()}</span>` : ''}</span>`;
        button.addEventListener('click', () => {
            rewardsSelectedTier = tier.name;
            rewardsSelectedLevel = tier.name === currentTier ? currentLevel : Number(tier.minLevel);
            renderTierStrip();
            renderTierDetail();
        });
        strip.append(button);
    }
}

function renderTierDetail() {
    const host = document.getElementById('rw-tier-detail');
    if (!host) return;
    const tiers = Array.isArray(rewardsTiers) ? rewardsTiers : [];
    if (!tiers.length) {
        const failure = rewardsTiersError || (rewardsLoaded ? 'Level benefits could not be loaded.' : '');
        host.setAttribute('aria-busy', String(!failure));
        host.innerHTML = failure
            ? `<div class="rw-detail-loading rw-detail-error">${escapeHtml(failure)} <button type="button" class="rw-retry-btn" data-rw-retry>Retry</button></div>`
            : '<div class="rw-detail-loading">Loading level benefits…</div>';
        host.querySelector('[data-rw-retry]')?.addEventListener('click', (event) => retryTierLoad(event.currentTarget));
        return;
    }
    host.removeAttribute('aria-busy');
    const tier = tiers.find((entry) => entry.name === rewardsSelectedTier) || tiers[0];
    const currentLevel = Math.max(1, Number(rewardsLevel?.level) || 1);
    const levels = Array.isArray(tier.levels) ? tier.levels : [];
    let selectedLevel = Number(rewardsSelectedLevel);
    if (!levels.some((entry) => Number(entry.level) === selectedLevel)) {
        selectedLevel = tier.name === rewardsLevel?.tier ? currentLevel : Number(tier.minLevel);
    }
    rewardsSelectedLevel = selectedLevel;
    const benefit = levels.find((entry) => Number(entry.level) === selectedLevel) || levels[0] || {
        level: tier.minLevel, wagered: tier.minWagered, rewardsShare: tier.rewardsShare,
        dailyReload: tier.dailyReload, levelReward: tier.levelReward
    };
    const isYou = Number(benefit.level) === currentLevel;

    host.innerHTML = `<div class="rw-detail-main">
        <div class="rw-detail-crest">${rwTierCrest(tier)}</div>
        <div class="rw-detail-copy">
            <div class="rw-detail-heading"><h3>${escapeHtml(tier.name)} · Level ${Number(benefit.level)}</h3>${isYou ? '<span class="rw-you">YOU</span>' : ''}</div>
            <p class="rw-detail-threshold">From ${rwMoney(benefit.wagered)} wagered</p>
        </div>
    </div>
    <div class="rw-stepper" role="group" aria-label="Levels in ${escapeHtml(tier.name)}">
        ${levels.map((entry) => {
            const on = Number(entry.level) === Number(benefit.level);
            const passed = Number(entry.level) < currentLevel;
            const current = Number(entry.level) === currentLevel;
            return `<button type="button" class="rw-step${on ? ' is-selected' : ''}${passed ? ' is-passed' : ''}${current ? ' is-current' : ''}" data-rw-level="${Number(entry.level)}" aria-pressed="${on}" title="Level ${Number(entry.level)} · ${rwMoney(entry.wagered)} wagered"><span>${Number(entry.level)}</span></button>`;
        }).join('')}
    </div>
    <div class="rw-detail-stats">
        <div class="rw-detail-stat"><span>Rewards share</span><strong>${Number(benefit.rewardsShare || 0).toFixed(1)}%</strong></div>
        <div class="rw-detail-stat"><span>Daily Reload</span><strong>${Number(benefit.dailyReload) > 0 ? formatBalance(benefit.dailyReload) : '&mdash;'}</strong></div>
        <div class="rw-detail-stat"><span>Level Rewards</span><strong>${formatBalance(benefit.levelReward)}</strong></div>
    </div>`;

    for (const step of host.querySelectorAll('[data-rw-level]')) {
        step.addEventListener('click', () => {
            rewardsSelectedLevel = Number(step.dataset.rwLevel);
            renderTierDetail();
        });
    }
}

/**
 * Renders the Rewards page. Every figure comes from /api/user/rewards or /api/user/level;
 * there is no sample tier table and no placeholder balance in this renderer.
 */
function renderAccountRewards() {
    const section = document.getElementById('account-rewards');
    if (!section) return;
    section.hidden = false;
    renderRewardsProgress();
    renderTierStrip();
    renderTierDetail();
    renderRewardCards();
}

/**
 * "Ends in 2d 6h" — the resolution the race needs and nothing finer.
 *
 * Seconds would repaint every tick for a number nobody reads at that precision, and a board
 * that is only ever a week long cannot need a year. Home, the account tab and the board
 * itself share this, so the three cannot disagree about when the race ends.
 */
function formatRaceEndsIn(ms) {
    const total = Math.max(0, Math.floor(Number(ms) / 1000));
    const days = Math.floor(total / 86400);
    const hours = Math.floor((total % 86400) / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    if (days > 0) return `${days}d ${hours}h`;
    if (hours > 0) return `${hours}h ${minutes}m`;
    return `${minutes}m`;
}

/** A dollar figure without trailing cents when the amount is a whole number of dollars. */
function formatRaceMoney(value) {
    const amount = Number(value) || 0;
    return amount % 1 === 0 ? `$${amount.toLocaleString('en-US')}` : `$${amount.toFixed(2)}`;
}

/**
 * The weekly race board, with `me` when there is a session.
 *
 * The public endpoint is the same board minus the reader's own row, so a signed-out visitor
 * sees the race they could join rather than an empty page asking them to sign in for it.
 */
async function fetchWeeklyRace() {
    const token = getSessionToken();
    const headers = { Accept: 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    const response = await fetch(token ? '/api/user/leaderboard' : '/api/leaderboard', {
        headers,
        cache: 'no-store'
    });
    if (!response.ok) throw new Error('The weekly race could not be loaded.');
    return response.json();
}

// Shared with home.js and casino.js, which paint the same race on the lobby card and on its
// own page. One copy of the request and one copy of the countdown formatting, so the card
// cannot advertise a different deadline from the board it links to.
window.hoodbitsWeeklyRace = { fetch: fetchWeeklyRace, formatEndsIn: formatRaceEndsIn, formatMoney: formatRaceMoney };

/**
 * The top five rows inside the Rewards race panel.
 *
 * The account page already fetches the full board for the prize pool and the reader's place;
 * reusing those entries means the summary cannot list five different players from the board
 * it links to. Prizes are included because a top-five list without what each place pays is
 * a list of names rather than a reason to play.
 */
let raceBoardState = { entries: [], me: null, period: {} };

function accountRacePlayerRowHtml(entry, index, myId, extraClass = '') {
    const rank = Number(entry.rank) || index + 1;
    const points = Math.max(0, Number(entry.points) || 0).toLocaleString('en-US');
    const prize = Math.max(0, Number(entry.prize) || 0);
    const name = entry.name || 'Player';
    const playerId = Number(entry.userId) || 0;
    const mine = myId && Number(entry.userId) === myId;
    const interactive = playerId > 0
        ? ` data-player-id="${playerId}" role="button" tabindex="0" aria-label="Open ${escapeHtml(name)} player card"`
        : '';
    return `<li class="account-race-player${mine ? ' is-me' : ''}${rank <= 3 ? ` is-top-${rank}` : ''}${extraClass}"${interactive}>`
        + `<span class="account-race-rank">${rank}</span>`
        + `<span class="account-race-player-copy"><strong>${escapeHtml(name)}</strong>`
        + `<small>${points} pts${prize > 0 ? ` · ${formatRaceMoney(prize)}` : ''}</small></span>`
        + '</li>';
}

function renderAccountRacePlayers(entries, me) {
    const list = document.getElementById('account-race-players');
    if (!list) return;
    const top = (Array.isArray(entries) ? entries : []).slice(0, 5);
    if (!top.length) {
        list.innerHTML = '<li class="account-race-empty">No points on the board yet. Wager $1 to take first place.</li>';
        return;
    }
    const myId = Number(me?.userId) || 0;
    let html = top.map((entry, index) => accountRacePlayerRowHtml(entry, index, myId)).join('');
    // The top five is useful, but a reader ranked 42nd needs to see their own row more than
    // they need a sixth name from the top. Append it once, below a full-width divider row.
    const meInTop = top.some((entry) => Number(entry.userId) === myId);
    if (me?.rank && !meInTop) {
        html += accountRacePlayerRowHtml(me, top.length, myId, ' is-appended');
    }
    list.innerHTML = html;
}

/* --------------------------------------------------------------------------
   Public player cards
   -------------------------------------------------------------------------- */

function ensurePlayerCardDialog() {
    let dialog = document.getElementById('player-card-dialog');
    if (dialog) return dialog;
    dialog = document.createElement('dialog');
    dialog.id = 'player-card-dialog';
    dialog.className = 'dialog st-dialog player-card-dialog';
    dialog.setAttribute('aria-labelledby', 'player-card-title');
    dialog.innerHTML = `
        <div class="dialog-panel">
            <div class="dialog-heading">
                <div><p class="eyebrow">Weekly race</p><h2 id="player-card-title">Player card</h2></div>
                <button class="icon-button" type="button" data-player-card-close aria-label="Close player card">&times;</button>
            </div>
            <div class="player-card-body" id="player-card-body" aria-live="polite"></div>
        </div>`;
    dialog.addEventListener('click', (event) => {
        if (event.target === dialog || event.target.closest('[data-player-card-close]')) dialog.close();
    });
    document.body.append(dialog);
    return dialog;
}

function playerCardStatsHtml(stats) {
    const rows = [
        ['Total bets', Math.max(0, Number(stats.totalBets) || 0).toLocaleString('en-US')],
        ['Wagered', formatRaceMoney(stats.totalWagered)],
        ['Highest win', formatRaceMoney(stats.highestWin)],
        ['Rakeback', formatRaceMoney(stats.rakeback)]
    ];
    return `<div class="player-card-stats">${rows.map(([label, value]) => (
        `<div class="player-card-stat"><span>${label}</span><strong>${value}</strong></div>`
    )).join('')}</div>`;
}

function renderPlayerCard(player) {
    const body = document.getElementById('player-card-body');
    if (!body || !player) return;
    const joined = player.joinedAt ? new Date(player.joinedAt) : null;
    const joinedLabel = joined && !Number.isNaN(joined.getTime())
        ? joined.toLocaleDateString('en-US', { day: 'numeric', month: 'short', year: 'numeric' })
        : '—';
    body.innerHTML = `
        <div class="player-card-identity">
            <div class="player-card-avatar" id="player-card-avatar" aria-hidden="true"></div>
            <div class="player-card-copy">
                <h3 id="player-card-name">${escapeHtml(player.name || 'Player')}</h3>
                <p>Level ${Math.max(1, Number(player.level) || 1)} · ${escapeHtml(player.tier || 'Rookie')}</p>
                <p class="player-card-joined">Joined ${joinedLabel}</p>
            </div>
        </div>
        ${player.statsVisible && player.stats
            ? playerCardStatsHtml(player.stats)
            : '<p class="player-card-note">This player keeps their statistics private.</p>'}`;
    body.removeAttribute('aria-busy');
    renderAvatarInto(document.getElementById('player-card-avatar'), player.avatarData || null, 64);
}

async function openPlayerCard(userId, fallbackName = 'Player card') {
    const id = Number(userId);
    if (!Number.isSafeInteger(id) || id <= 0 || !getSessionToken()) return;
    const dialog = ensurePlayerCardDialog();
    const title = document.getElementById('player-card-title');
    const body = document.getElementById('player-card-body');
    if (title) title.textContent = 'Player card';
    if (body) {
        body.setAttribute('aria-busy', 'true');
        body.innerHTML = '<p class="player-card-loading">Loading player card…</p>';
    }
    if (!dialog.open) dialog.showModal();
    try {
        const player = await requestJson(`/api/user/players/${id}`, {
            headers: authHeaders(),
            cache: 'no-store'
        });
        renderPlayerCard(player);
    } catch (error) {
        if (body) {
            body.removeAttribute('aria-busy');
            body.innerHTML = `<p class="player-card-note">${escapeHtml(error?.message || 'That player card could not be loaded.')}</p>`;
        }
    }
}

/* --------------------------------------------------------------------------
   Full weekly race board
   -------------------------------------------------------------------------- */

function ensureRaceBoardDialog() {
    let dialog = document.getElementById('race-board-dialog');
    if (dialog) return dialog;
    dialog = document.createElement('dialog');
    dialog.id = 'race-board-dialog';
    dialog.className = 'dialog st-dialog race-board-dialog';
    dialog.setAttribute('aria-labelledby', 'race-board-dialog-title');
    dialog.innerHTML = `
        <div class="dialog-panel">
            <div class="dialog-heading">
                <div><p class="eyebrow">Weekly race</p><h2 id="race-board-dialog-title">Full leaderboard</h2></div>
                <button class="icon-button" type="button" data-race-board-close aria-label="Close leaderboard">&times;</button>
            </div>
            <div id="race-board-dialog-body" aria-live="polite"></div>
        </div>`;
    dialog.addEventListener('click', (event) => {
        if (event.target === dialog || event.target.closest('[data-race-board-close]')) dialog.close();
    });
    document.body.append(dialog);
    return dialog;
}

function renderRaceBoardDialog(state) {
    const body = document.getElementById('race-board-dialog-body');
    if (!body) return;
    const entries = Array.isArray(state.entries) ? state.entries : [];
    const period = state.period || {};
    const myId = Number(state.me?.userId) || 0;
    const head = `<div class="race-board-summary"><span>${formatRaceMoney(period.prizePool)} prize pool</span><span>${formatRaceEndsIn(period.endsInMs)} left</span></div>`;
    if (!entries.length) {
        body.innerHTML = `${head}<p class="player-card-note">No one has scored yet this week. Wager $1 to take first place.</p>`;
        return;
    }
    const rows = entries.slice();
    if (state.me?.rank && !rows.some((entry) => Number(entry.userId) === myId)) rows.push(state.me);
    body.innerHTML = `${head}
        <div class="race-board-table" role="table" aria-label="Weekly race standings">
            <div class="race-board-row is-head" role="row"><span>#</span><span>Player</span><span>Points</span><span>Prize</span></div>
            ${rows.map((entry) => {
                const rank = Number(entry.rank) || 0;
                const mine = myId && Number(entry.userId) === myId;
                return `<div class="race-board-row${mine ? ' is-me' : ''}" role="row">`
                    + `<span class="race-board-rank">${rank || '—'}</span>`
                    + `<span class="race-board-name">${escapeHtml(entry.name || 'Player')}</span>`
                    + `<span class="race-board-points">${Math.max(0, Number(entry.points) || 0).toLocaleString('en-US')}</span>`
                    + `<span class="race-board-prize">${Number(entry.prize) > 0 ? formatRaceMoney(entry.prize) : '—'}</span>`
                    + '</div>';
            }).join('')}
        </div>`;
}

async function openRaceBoardDialog() {
    const dialog = ensureRaceBoardDialog();
    if (!dialog.open) dialog.showModal();
    renderRaceBoardDialog(raceBoardState);
    try {
        const data = await fetchWeeklyRace();
        raceBoardState = {
            entries: Array.isArray(data?.entries) ? data.entries : [],
            me: data?.me || null,
            period: data?.period || {}
        };
        if (dialog.open) renderRaceBoardDialog(raceBoardState);
    } catch {
        if (dialog.open) renderRaceBoardDialog(raceBoardState);
    }
}

/** Paints the race summary on the account page's Rewards tab. */
function initAccountRaceSummary() {
    const ends = document.getElementById('account-race-ends');
    if (!ends || typeof window.fetch !== 'function') return;

    const players = document.getElementById('account-race-players');
    if (players && !players.dataset.raceBound) {
        players.dataset.raceBound = 'true';
        const activate = (row) => {
            if (!row || !row.dataset.playerId) return;
            openPlayerCard(Number(row.dataset.playerId), row.querySelector('strong')?.textContent || 'Player');
        };
        players.addEventListener('click', (event) => activate(event.target.closest('[data-player-id]')));
        players.addEventListener('keydown', (event) => {
            if (event.key !== 'Enter' && event.key !== ' ') return;
            const row = event.target.closest('[data-player-id]');
            if (!row) return;
            event.preventDefault();
            activate(row);
        });
    }
    document.getElementById('account-race-view-all')?.addEventListener('click', openRaceBoardDialog, { once: true });

    const paint = (data) => {
        const period = data?.period || {};
        const poolLabel = formatRaceMoney(period.prizePool);
        const title = document.getElementById('account-race-title');
        if (title) title.textContent = `${poolLabel} Weekly Race`;
        const pool = document.getElementById('account-race-pool');
        if (pool) pool.textContent = poolLabel;
        ends.textContent = formatRaceEndsIn(period.endsInMs);
        const rank = document.getElementById('account-race-rank');
        if (rank) rank.textContent = data?.me?.rank ? `#${data.me.rank}` : 'Unranked';
        const points = document.getElementById('account-race-points');
        if (points) points.textContent = String(Math.max(0, Math.floor(Number(data?.me?.points) || 0)));
        raceBoardState = {
            entries: Array.isArray(data?.entries) ? data.entries : [],
            me: data?.me || null,
            period
        };
        renderAccountRacePlayers(data?.entries, data?.me);
    };

    fetchWeeklyRace().then(paint).catch(() => {
        ends.textContent = '—';
        const list = document.getElementById('account-race-players');
        if (list) list.innerHTML = '<li class="account-race-empty">The top players could not be loaded.</li>';
    });
}

/**
 * The wallet settings, and what they default to.
 *
 * One object rather than two loose booleans read from two keys, so "what is stored", "what is
 * read" and "what is painted" are three views of one declaration rather than three places that
 * have to agree. The defaults are stated here and nowhere else.
 *
 * `showFiatValues` is not a currency picker. There is no exchange rate anywhere in this
 * application, so a picker could only reprint a dollar figure in another currency's symbol and
 * announce a conversion that never happened. What it chooses is between two readings of the same
 * holding.
 */
const WALLET_SETTINGS_DEFAULT = {
    showFiatValues: true,
    hideEmptyBalances: false,
    sounds: false,
    requireWithdrawalCode: false
};

/** The stored settings, with anything missing or unreadable falling back to the default. */
function readWalletSettings() {
    let stored = {};
    try {
        stored = JSON.parse(window.localStorage.getItem('hoodbits:wallet-settings') || '{}') || {};
    } catch {
        // Unreadable or full. The defaults are correct for a reader who has never set anything,
        // so there is nothing to report and nothing to repair.
        stored = {};
    }
    return {
        showFiatValues: typeof stored.showFiatValues === 'boolean'
            ? stored.showFiatValues
            : WALLET_SETTINGS_DEFAULT.showFiatValues,
        hideEmptyBalances: typeof stored.hideEmptyBalances === 'boolean'
            ? stored.hideEmptyBalances
            : WALLET_SETTINGS_DEFAULT.hideEmptyBalances,
        sounds: typeof stored.sounds === 'boolean'
            ? stored.sounds
            : WALLET_SETTINGS_DEFAULT.sounds,
        requireWithdrawalCode: typeof stored.requireWithdrawalCode === 'boolean'
            ? stored.requireWithdrawalCode
            : WALLET_SETTINGS_DEFAULT.requireWithdrawalCode
    };
}

/** Writes the settings back, whole, so a half-written object cannot leave a stale key behind. */
function writeWalletSettings(settings) {
    try {
        window.localStorage.setItem('hoodbits:wallet-settings', JSON.stringify(settings));
    } catch {
        // Applied for this visit either way -- the reader sees the change immediately. It just
        // will not survive a reload, which is the honest consequence of storage being unavailable.
    }
}

/** Whether a coin is shown as its USD value or its quantity. */
function isUsdValuePreferred() {
    return readWalletSettings().showFiatValues;
}

/** Whether coins the account holds none of are left out of the list. */
function isZeroBalanceHidden() {
    return readWalletSettings().hideEmptyBalances;
}

function setUsdValuePreferred(on) {
    writeWalletSettings({ ...readWalletSettings(), showFiatValues: on });
}

/**
 * Draws the per-coin list inside the balance panel.
 *
 * Driven from the same `/api/user/balance` answer as the figures above rather than from a second
 * request, so the coins and the total come from one reading of the account and cannot be from two
 * moments in time.
 */
let lastRenderedCoins = null;
let walletSettingsLoadedToken = '';

/*
 * The currency whose balance the header shows.
 *
 * This is a view selection, not an account setting. USD is the default because the site prices
 * everything in dollars. Clicking a coin switches the pill to that coin's balance; it never opens
 * the cashier, so a zero-balance coin can be inspected without being thrown into a deposit form.
 */
const WALLET_CURRENCY_KEY = 'hoodbits:wallet-currency';

/**
 * Which account the saved view belongs to. The session token is already scoped to this tab, and
 * its signature changes on a new login, so a currency left behind by one account cannot become
 * the next account's starting selection.
 */
function walletCurrencyOwner() {
    const token = getSessionToken();
    return token ? token.split('.')[2].slice(-24) : '';
}

function readSavedWalletCurrency() {
    try {
        const saved = JSON.parse(window.localStorage.getItem(WALLET_CURRENCY_KEY) || 'null');
        if (!saved || saved.owner !== walletCurrencyOwner()) return 'USD';
        const code = String(saved.currency || 'USD').toUpperCase();
        return /^[A-Z0-9]{2,10}$/.test(code) ? code : 'USD';
    } catch {
        return 'USD';
    }
}

function saveWalletCurrency(code) {
    const currency = String(code || 'USD').toUpperCase();
    try {
        window.localStorage.setItem(WALLET_CURRENCY_KEY, JSON.stringify({
            owner: walletCurrencyOwner(),
            currency
        }));
    } catch {
        // The selection still applies for this visit; it just will not survive a reload.
    }
}

const walletCoinSelection = { coin: readSavedWalletCurrency() };

// The casino reads this rather than keeping a second copy of the selection. One value means the
// header and the game cannot disagree about which balance is being staked.
window.getWalletCurrency = () => walletCoinSelection.coin;

function closeBalancePanel() {
    document.getElementById('balance-panel')?.setAttribute('hidden', '');
    document.getElementById('balance-trigger')?.setAttribute('aria-expanded', 'false');
}

/** The fiat row is part of the wallet, but it is not one of the API's crypto coins. */
function walletUsdCoin() {
    const cash = Number(accountState.balance);
    return {
        code: 'USD',
        label: 'US Dollar',
        symbol: 'USD',
        amount: Number.isFinite(cash) ? cash : 0,
        fiatAmount: Number.isFinite(cash) ? cash : 0,
        isFiat: true
    };
}

/** Every currency this site accepts: USD plus the catalogue returned by the balance endpoint. */
function walletMenuCoins() {
    const crypto = Array.isArray(accountState.coins) ? accountState.coins : [];
    return [walletUsdCoin(), ...crypto];
}

/** How a balance reads in the header and in the dropdown's right-hand column. */
function walletCoinDisplayValue(coin) {
    const code = String(coin?.symbol || coin?.code || '').toUpperCase();
    if (code === 'USD') return formatBalance(coin?.fiatAmount ?? coin?.amount);

    const fiat = Number(coin?.fiatAmount);
    const amount = Number(coin?.amount);
    // The settings dialog can turn the dollar reading off. When it is on, a zero holding is
    // `$0.00` rather than a dash: zero is a balance, and a dash is what a failed read looks like.
    if (isUsdValuePreferred()) {
        if (Number.isFinite(fiat)) return formatBalance(fiat);
        if (Number.isFinite(amount) && amount > 0) return `${formatCoinAmount(coin.amount)} ${code}`;
        return formatBalance(0);
    }
    if (Number.isFinite(amount)) return `${formatCoinAmount(coin.amount)} ${code}`;
    return '--';
}

/** Writes the selected currency's icon and figure into the header pill. */
function paintBalanceTrigger(coin) {
    const trigger = document.getElementById('balance-trigger');
    const amount = document.getElementById('balance-trigger-amount');
    const mark = document.getElementById('balance-trigger-mark');
    if (!amount) return;

    const code = String(coin?.symbol || coin?.code || 'USD').toUpperCase();
    const value = walletCoinDisplayValue(coin);
    amount.textContent = value;

    if (mark) {
        mark.hidden = false;
        mark.replaceChildren();
        mark.classList.toggle('has-icon', code !== 'USD');
        if (code === 'USD') {
            mark.textContent = '$';
        } else {
            const url = window.CryptoIcons?.getCryptoIconUrl(code);
            if (url) {
                const image = document.createElement('img');
                image.src = url;
                image.alt = '';
                image.decoding = 'async';
                mark.append(image);
            } else {
                mark.textContent = code.slice(0, 3) || '?';
            }
        }
    }

    trigger?.setAttribute('aria-label', `${coin?.label || code} balance, ${value}`);
}

/** Paints the header pill and the selected row from `walletCoinSelection`. */
function paintWalletCoinSelection() {
    const coins = walletMenuCoins();
    const code = String(walletCoinSelection.coin || 'USD').toUpperCase();
    let coin = coins.find((entry) => String(entry.symbol || entry.code || '').toUpperCase() === code) || null;

    if (!coin) {
        // Before the balance answer arrives, paint USD as a placeholder but keep the saved
        // selection. Otherwise the first paint of a reload would erase the currency before the
        // catalogue that proves it exists has loaded.
        if (Array.isArray(accountState.coins) && accountState.coins.length) {
            walletCoinSelection.coin = 'USD';
            saveWalletCurrency('USD');
        }
        coin = coins[0];
    }

    paintBalanceTrigger(coin);
    document.querySelectorAll('#coin-list .coin-list-row').forEach((row) => {
        const active = row.dataset.coin === walletCoinSelection.coin;
        row.classList.toggle('is-selected', active);
        row.setAttribute('aria-pressed', String(active));
    });
}

function selectWalletCoin(code) {
    const next = String(code || '').toUpperCase();
    if (!next) return;
    walletCoinSelection.coin = next;
    saveWalletCurrency(next);
    paintWalletCoinSelection();
    window.dispatchEvent(new CustomEvent('wallet:currency-changed', { detail: { currency: next } }));
    closeBalancePanel();
    document.getElementById('balance-trigger')?.focus();
}

/** Full coin rows are buttons: Enter and Space behave like a click. */
function wireCoinRowSelection(row, coin) {
    const code = String(coin.symbol || coin.code || '').toUpperCase();
    if (!code) return;
    row.dataset.coin = code;

    // A currency the catalogue lists but this deployment cannot currently receive stays in the
    // menu, visibly disabled, instead of disappearing. That is the same honesty the XRP row in
    // the wallet reference gives: the reader can see that the currency exists and that it is not
    // available right now, rather than being left to wonder whether it was ever supported.
    const disabled = coin.available === false || coin.disabled === true;
    if (disabled) {
        row.classList.add('is-disabled');
        row.setAttribute('aria-disabled', 'true');
        row.tabIndex = -1;
        return;
    }

    row.tabIndex = 0;
    row.setAttribute('role', 'button');
    row.setAttribute('aria-pressed', 'false');
    row.addEventListener('click', () => selectWalletCoin(code));
    row.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        selectWalletCoin(code);
    });
}

/*
 * The cashier defaults.
 *
 * Cached in localStorage as well as on the server because the cashier opens from pages that
 * have not loaded the account settings yet: the saved coin has to be the one the picker starts
 * on, not the first coin in the catalogue that happens to come back.
 *
 * `depositCoin`/`withdrawCoin` are upper-case tickers, `network` is the provider's slug, and
 * an empty string means "no preference" -- the cashier then falls back to the first funded
 * coin exactly as it did before these settings existed.
 */
const WALLET_DEFAULTS_KEY = 'hoodbits:wallet-defaults';
const walletDefaults = { depositCoin: '', withdrawCoin: '', network: '', autoCopy: false };

function readWalletDefaults() {
    try {
        const stored = JSON.parse(window.localStorage.getItem(WALLET_DEFAULTS_KEY) || '{}') || {};
        walletDefaults.depositCoin = String(stored.depositCoin || '').toUpperCase();
        walletDefaults.withdrawCoin = String(stored.withdrawCoin || '').toUpperCase();
        walletDefaults.network = String(stored.network || '').toLowerCase();
        walletDefaults.autoCopy = stored.autoCopy === true;
    } catch {
        // Storage can be blocked. The defaults then live for this page load only.
    }
    return walletDefaults;
}

function writeWalletDefaults() {
    try {
        window.localStorage.setItem(WALLET_DEFAULTS_KEY, JSON.stringify(walletDefaults));
    } catch {
        // See above: the settings are still on the server; this is only the fast copy.
    }
}

/** Copies the server's answer into the in-memory defaults and the local cache. */
function applyWalletDefaults(source) {
    if (!source || typeof source !== 'object') return walletDefaults;
    if ('defaultDepositCoin' in source) walletDefaults.depositCoin = String(source.defaultDepositCoin || '').toUpperCase();
    if ('defaultWithdrawCoin' in source) walletDefaults.withdrawCoin = String(source.defaultWithdrawCoin || '').toUpperCase();
    if ('defaultNetwork' in source) walletDefaults.network = String(source.defaultNetwork || '').toLowerCase();
    if ('autoCopyAddress' in source) walletDefaults.autoCopy = source.autoCopyAddress === true;
    writeWalletDefaults();
    return walletDefaults;
}

readWalletDefaults();

/** The networks a coin can be deposited on, from the same catalogue the cashier uses. */
function walletNetworkOptionsFor(code, assets) {
    const upper = String(code || '').toUpperCase();
    if (!upper) return [];
    const asset = Array.isArray(assets)
        ? assets.find((entry) => String(entry.code).toUpperCase() === upper || String(entry.providerCode || '').toUpperCase() === upper)
        : null;
    const networks = asset && Array.isArray(asset.networks) && asset.networks.length
        ? asset.networks
        : (DEPOSIT_FALLBACK_NETWORKS[upper] || [{ value: upper.toLowerCase(), label: getCurrencyMeta(upper).label || upper }]);
    return networks.map((net) => ({ value: net.value, label: net.label || net.value }));
}

/**
 * Fills the wallet-settings pickers and paints what is saved.
 *
 * Every coin the deployment offers is listed, not only the ones funded, because this is a
 * preference about where the cashier should open -- not a statement about a balance. The
 * network picker follows the deposit coin, since a network only means something alongside the
 * chain it belongs to; that dependency is why the dialog showed a permanently empty network
 * before, and why picking a coin has to repaint it.
 */
async function paintWalletDefaults() {
    const depositSelect = document.getElementById('wallet-default-deposit-coin');
    if (!depositSelect) return;
    const withdrawSelect = document.getElementById('wallet-default-withdraw-coin');
    const networkSelect = document.getElementById('wallet-default-network');
    const autoCopy = document.getElementById('wallet-auto-copy');
    const status = document.getElementById('wallet-settings-status');

    if (autoCopy) autoCopy.checked = walletDefaults.autoCopy === true;
    setCashierSelectOptions(depositSelect, [], 'Loading coins\u2026');
    if (withdrawSelect) setCashierSelectOptions(withdrawSelect, [], 'Loading coins\u2026');
    if (networkSelect) {
        setCashierSelectOptions(networkSelect, [], 'Select coin first');
        networkSelect.disabled = true;
    }

    let assets = [];
    let codes = [];
    try {
        const options = await fetchCashierDepositOptions();
        assets = Array.isArray(options.assets) ? options.assets : [];
        codes = [...new Set((options.cryptoCurrencies || []).map((code) => String(code).toUpperCase()))];
    } catch (error) {
        console.warn('Failed to load coins for wallet settings:', error);
        if (status) status.textContent = 'Could not load the coin list. Try again in a moment.';
    }

    // The provider list can be empty when crypto deposits are temporarily unavailable, but a
    // default is a preference about a coin, not about whether a deposit can be made right now.
    if (!codes.length) {
        codes = Object.keys(window.CryptoIcons?.CURRENCY_META || {}).map((code) => String(code).toUpperCase());
    }
    if (!codes.length) return;

    // The card is narrow, so the trigger leads with the ticker and keeps the full name as the
    // secondary line: "BTC / Bitcoin" always fits where "Ethereum" inside an icon, a badge and
    // a chevron did not. The list itself still shows the full name.
    // Name first, ticker second. The old order put the ticker in the trigger's main line and the
    // full name in a clipped second line, so every card read "AVAX / AVALA...". The full name is
    // what identifies the coin to a person; the ticker is the short form they check it against.
    const coinOptions = codes.map((code) => cashierCoinOption(code));
    setCashierSelectOptions(depositSelect, coinOptions, 'Select coin');
    if (withdrawSelect) setCashierSelectOptions(withdrawSelect, coinOptions, 'Select coin');
    depositSelect.value = walletDefaults.depositCoin && codes.includes(walletDefaults.depositCoin) ? walletDefaults.depositCoin : '';
    if (withdrawSelect) {
        withdrawSelect.value = walletDefaults.withdrawCoin && codes.includes(walletDefaults.withdrawCoin) ? walletDefaults.withdrawCoin : '';
    }

    const paintNetworks = (code) => {
        if (!networkSelect) return;
        const upper = String(code || '').toUpperCase();
        const meta = getCurrencyMeta(upper);
        // A network has no brand mark of its own; the coin's mark is what tells the reader which
        // chain the row belongs to, and the label names the network.
        const networks = walletNetworkOptionsFor(code, assets).map((net) => ({
            ...net,
            icon: getCryptoIconUrl(upper) || undefined,
            monogram: meta.symbol || upper,
            color: meta.color
        }));
        setCashierSelectOptions(networkSelect, networks, networks.length ? 'Select network' : 'Select coin first');
        networkSelect.disabled = networks.length === 0;
        const preferred = String(code).toUpperCase() === walletDefaults.depositCoin ? walletDefaults.network : '';
        const chosen = networks.find((net) => net.value === preferred) || networks[0];
        networkSelect.value = chosen ? chosen.value : '';
    };

    if (!depositSelect._walletDefaultsChange) {
        depositSelect._walletDefaultsChange = () => paintNetworks(depositSelect.value);
        depositSelect.addEventListener('change', depositSelect._walletDefaultsChange);
    }
    paintNetworks(depositSelect.value);
}


function renderCoinList(coins) {
    lastRenderedCoins = Array.isArray(coins) ? coins : null;
    const list = document.getElementById('coin-list');
    if (!list) return;
    const empty = document.getElementById('coin-list-empty');

    if (!Array.isArray(coins) || !coins.length) {
        list.replaceChildren();
        if (empty) {
            empty.hidden = false;
            // Names the setting, and says what it does, so a reader who hid everything is told which switch
    // to press rather than left looking at a panel that appears to be broken. The wording is the
    // switch's own sentence, because the confusion this replaces was a switch whose label and
    // whose effect did not agree.
    empty.textContent = 'Nothing to show. Turn off "hide empty balances" to list every coin this account deals in, and show only coins you hold something of.';
        }
        return;
    }
    if (empty) empty.hidden = true;

    // The hide filter drops rows the account holds nothing of.
    //
    // It used to keep the `--` rows while removing the zero ones, on the reasoning that a coin
    // never transacted in is not the same statement as a coin worth nothing. That is true of the
    // *row* and false of the *setting*: the sentence under the switch says "only show coins you
    // hold something of", and a `--` row is a coin held nothing of. That contradiction is what
    // made it read as broken rather than as wrong -- the switch was on, the panel was visibly
    // unchanged, and nothing on screen explained why.
    //
    // `Number(null)` is 0, which is what lets one comparison cover both spellings of nothing.
    const hideZeros = isZeroBalanceHidden();
    const cryptos = hideZeros
        ? coins.filter((coin) => {
            const amt = Number(coin?.amount);
            return Number.isFinite(amt) && amt > 0;
        })
        : coins;
    // USD is always first: it is the balance the reader spends, and the one the page is priced
    // in. The rest are whatever the server's accepted-currency catalogue returned -- the list is
    // not written here, so a coin added to the deployment appears in this menu too.
    const visible = [walletUsdCoin(), ...cryptos];
    // Do not leave the header on a currency the reader has just filtered out of the list.
    if (walletCoinSelection.coin !== 'USD'
        && !cryptos.some((coin) => String(coin.symbol || coin.code || '').toUpperCase() === walletCoinSelection.coin)) {
        walletCoinSelection.coin = 'USD';
        saveWalletCurrency('USD');
    }

    list.replaceChildren(...visible.map((coin) => {
        const row = document.createElement('div');
        row.className = 'coin-list-row';
        const rowAmt = Number(coin?.amount);
        if (!Number.isFinite(rowAmt) || rowAmt <= 0) row.classList.add('is-zero');

        // Crypto icon. The artwork is a real brand mark from `/crypto`, not an inline
        // approximation, so the balance list and the cashier pickers show the same coin.
        const icon = document.createElement('span');
        icon.className = 'coin-list-icon';
        if (coin.isFiat) {
            icon.classList.add('wallet-usd-icon');
            icon.textContent = '$';
        } else {
            const iconUrl = window.CryptoIcons?.getCryptoIconUrl(coin.symbol);
            if (iconUrl) {
                const image = document.createElement('img');
                image.src = iconUrl;
                image.alt = '';
                image.loading = 'lazy';
                image.decoding = 'async';
                icon.appendChild(image);
            } else {
                // Fallback for a currency the icon catalogue does not know yet. The ticker still
                // identifies it, so no image is better than a wrong logo.
                icon.classList.add('coin-list-fallback');
                icon.textContent = coin.symbol?.slice(0, 3).toUpperCase() || '???';
            }
        }

        const name = document.createElement('dt');
        name.className = 'coin-list-name';
        const coinLabel = coin.label || coin.name || coin.symbol || '';
        const tickerEl = document.createElement('span');
        tickerEl.className = 'coin-list-ticker';
        tickerEl.textContent = String(coin.symbol || coin.code || '').toUpperCase();
        name.appendChild(tickerEl);
        row.title = coinLabel && coinLabel !== tickerEl.textContent ? coinLabel : '';

        // One figure per row, as in the reference wallet: the value in dollars. The settings
        // dialog still controls whether a crypto holding is read in USD or in its own units.
        const value = document.createElement('dd');
        value.className = 'coin-list-value';
        value.textContent = walletCoinDisplayValue(coin);

        wireCoinRowSelection(row, coin);
        row.append(icon, name, value);
        return row;
    }));
    paintWalletCoinSelection();
}

/**
 * Formats a coin quantity.
 *
 * Not `formatBalance`: that is dollars, and a coin amount read as currency drops the precision
 * that makes it usable -- `0.15624144` becomes `$0.16`. An address you cannot check a
 * transaction against is the whole point of showing it.
 */
function formatCoinAmount(value) {
    const amount = Number(value);
    if (!Number.isFinite(amount)) return '--';
    // Zero is `0.00`, not `0.00000000`.
    //
    // A dash and a row of zeroes look alike, and they mean opposite things: one is a list that
    // failed to load, the other is a coin the account genuinely holds none of. `0.00000000` also
    // reads as a measurement rather than as a count, and the eight decimals are precision this
    // app does not have -- the coin quantity comes from the ledger as a string.
    if (amount === 0) return (0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    return amount.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 8 });
}

/**
 * Opens the profile editor.
 *
 * The name field is focused, not the close button: the reader pressed "Edit profile" to change
 * their name, so the name field is what they want focused, and a dialog that puts the cursor in the
 * place you go to leave starts them in the wrong one.
 */
function openProfileDialog() {
    const dialog = document.getElementById('profile-dialog');
    if (!dialog || dialog.open) return;
    if (!getSessionToken()) return;
    renderProfileEditor();
    dialog.showModal();
    document.getElementById('profile-display-name')?.focus();
}

/**
 * Closes the profile editor.
 *
 * Shared by the save path and the dismiss controls so there is one way out rather than three that
 * can drift. The save path closes here rather than leaving the dialog for the backdrop: a dialog
 * that does not dismiss itself after its one job is done leaves the reader looking at a form they
 * have already submitted, with the fields filled in and nothing saying what happened.
 */
function closeProfileDialog() {
    const dialog = document.getElementById('profile-dialog');
    if (dialog?.open) dialog.close();
}

/**
 * The account page's tabs, in the order the strip renders them.
 *
 * A list rather than a query of the markup, because the two things that have to agree -- the
 * strip and the panels -- are checked against each other by `initAccountTabs`, and a single
 * declaration is the only place a name is written down.
 */
const ACCOUNT_TABS = [
    { name: 'profile', label: 'Profile', path: '/account/profile' },
    { name: 'settings', label: 'Settings', path: '/account/settings' },
    { name: 'history', label: 'History', path: '/account/history' },
    // Casino tools (stats, house edge, hot games, big wins) used to live at the bottom of the
    // History tab, below a paginated table. It is a destination of its own, so it has a tab and
    // an address that can be linked to.
    { name: 'tools', label: 'Casino tools', path: '/account/tools' },
    { name: 'rewards', label: 'Rewards', path: '/account/rewards' },
    { name: 'limits', label: 'Limits', path: '/account/limits' },
    // Staff only. The button ships hidden and is revealed after the server reports the role;
    // keeping it in this list means the tab/panel agreement check still covers it.
    { name: 'moderation', label: 'Moderation', path: '/account/moderation' }
];

/**
 * The tab a path names, or `profile` when the path names none.
 *
 * The path is the reason the strip exists. A reader sent a link to their transactions should land
 * on their transactions, not on the top of a page with the list hidden underneath.
 *
 * Sub-paths collapse onto their section, because a receipt email or a notification points at
 * `/account/history/deposits` rather than at the bare list, and a link that lands on the Account tab
 * with the list hidden appears to do nothing.
 *
 * `/account/profile` is the Profile tab.
 * `/account/settings` is the Settings tab.
 * `/account/history` and `/account/history/bets` is the History tab (bets sub-tab).
 * `/account/history/deposits`, `/account/history/withdrawals`, `/account/history/tips` are History tab with specific sub-tabs.
 *
 * Anything not named is Profile. A path is not a claim about a section unless it is one of these,
 * and `/account/unknown` has to keep meaning what `/account` has always meant.
 */
function accountTabFromPath(pathname = window.location.pathname, hash = window.location.hash, search = window.location.search) {
    // The hash first, then a `?tab=` query, then the path. The hash and the query are read only
    // so an incoming link written by an older version of this page (a referral notice, a saved
    // bookmark) still lands on the right section; the path is what this page writes, and a load
    // of `/account/profile` has to beat a stale `#settings` left in the address bar.
    const fromHash = String(hash || '').replace(/^#/, '').split(/[/?]/)[0];
    const known = ACCOUNT_TABS.map((tab) => tab.name);

    if (fromHash) {
        if (known.includes(fromHash)) return fromHash;
        // A record hash (`#history-deposit-88`) or a legacy tab hash still names a section.
        const mapped = ACCOUNT_TAB_HASHES[fromHash];
        if (mapped && known.includes(mapped)) return mapped;
        if (fromHash.startsWith('history')) return 'history';
        if (fromHash.startsWith('profile')) return 'profile';
        if (fromHash.startsWith('settings')) return 'settings';
    }

    let fromQuery = '';
    try {
        fromQuery = new URLSearchParams(String(search || '')).get('tab') || '';
    } catch {
        fromQuery = '';
    }
    if (fromQuery && known.includes(fromQuery)) return fromQuery;
    if (fromQuery) {
        const mapped = ACCOUNT_TAB_HASHES[fromQuery];
        if (mapped && known.includes(mapped)) return mapped;
    }

    const segments = String(pathname || '').split('/').filter(Boolean);
    if (segments[0] !== 'account' && segments[0] !== 'transactions') return 'profile';
    // `/transactions/...` is the old address for the list; `/account/transactions` is the tab's.
    // Both are kept because every notification and receipt written before the rename points at
    // them, and `/account/transactions` in particular has to open History rather than Profile.
    if (segments[0] === 'transactions') return 'history';
    if (segments[1] === 'transactions') return 'history';

    if (segments[1] === 'history') return 'history';
    return known.includes(segments[1]) ? segments[1] : 'profile';
}

/**
 * Legacy hash -> new tab mapping.
 */
const ACCOUNT_TAB_HASHES = {
    'profile-settings': 'settings',
    profile: 'profile',
    settings: 'settings',
    history: 'history',
    // The rewards section used to be an anchor at the bottom of the account page. Old links
    // and bookmarks still point at `#rewards`, and they now open the tab instead of scrolling.
    rewards: 'rewards',
    limits: 'limits',
    responsible: 'limits',
    moderation: 'moderation',
    staff: 'moderation',
    support: 'moderation',
    rakeback: 'rewards',
    'history-bets': 'history',
    'history-deposits': 'history',
    'history-withdrawals': 'history',
    'history-tips': 'history',
    'history-rewards': 'history',
    affiliates: 'profile',
    referral: 'profile',
    'promo-codes': 'profile'
};

/** The history sub-tabs, in the order the strip renders them. */
const HISTORY_SUB_TABS = ['all', 'deposits', 'withdrawals', 'bets', 'rewards', 'tips'];

/**
 * Which history sub-tab the address names.
 *
 * `/account/history` is All; the rest are the sub-tab's own path. A legacy record hash
 * (`#history-deposit-88`) selects the list that row belongs to, so an old notification opens
 * the right table even though the row itself is rendered by this page's own tables.
 */
function historySubTabFromPath(pathname = window.location.pathname, hash = window.location.hash) {
    const segments = String(pathname || '').split('/').filter(Boolean);
    if (segments[0] === 'account' && segments[1] === 'history' && HISTORY_SUB_TABS.includes(segments[2])) {
        return segments[2];
    }
    // The pre-rename addresses. `/account/transactions/deposits` and `/transactions/deposits`
    // both name the same list as `/account/history/deposits`.
    if (segments[0] === 'account' && segments[1] === 'transactions' && HISTORY_SUB_TABS.includes(segments[2])) {
        return segments[2];
    }
    if (segments[0] === 'transactions' && HISTORY_SUB_TABS.includes(segments[1])) {
        return segments[1];
    }
    const raw = String(hash || '').replace(/^#/, '');
    if (raw.startsWith('history-deposit')) return 'deposits';
    if (raw.startsWith('history-withdrawal')) return 'withdrawals';
    if (raw.startsWith('history-tip')) return 'rewards';
    return 'all';
}

/**
 * The account page's tab strip.
 *
 * A real tablist, so the keyboard contract is the one a tablist has: one tab in the page's tab
 * order, arrows move between them, Home and End jump to the ends. Three focusable buttons is the
 * pattern that looks right and strands a keyboard user on the Profile tab.
 *
 * A tab change is a history entry rather than a document load, so Back returns to the previous
 * tab instead of leaving the page -- which is the whole reason a tab has an address. The tab is
 * written as a path (`/account/profile`, `/account/settings`, `/account/history`), never as a
 * `?tab=` parameter, so a copied address reads like a place and a reload lands on the same tab.
 */
function initAccountTabs() {
    const tabs = [...document.querySelectorAll('[data-account-tab]')];
    if (!tabs.length) return;

    const strip = tabs[0].closest('[role="tablist"]');
    if (!strip) return;

    const named = ACCOUNT_TABS.map((tab) => tab.name);
    const panels = named
        .map((name) => document.getElementById(`account-panel-${name}`))
        .filter(Boolean);

    const inMarkup = tabs.map((tab) => tab.dataset.accountTab);
    if (
        panels.length !== named.length
        || inMarkup.length !== named.length
        || named.some((name) => !inMarkup.includes(name))
    ) {
        console.error('Account tabs and panels do not match; the strip has been left alone.');
        return;
    }

    const activate = (name, { focus = false } = {}) => {
        for (const tab of tabs) {
            const on = tab.dataset.accountTab === name;
            tab.setAttribute('aria-selected', String(on));
            tab.tabIndex = on ? 0 : -1;
            tab.classList.toggle('is-active', on);
            if (on && focus) tab.focus();
        }
        for (const panel of panels) {
            const show = panel.id === `account-panel-${name}`;
            panel.hidden = !show;
            if (show) panel.scrollTop = 0;
        }
        window.dispatchEvent(new CustomEvent('hoodbits:accountTab', { detail: name }));
    };

    // Shows a tab and writes the matching path. `push` is false when the address has already
    // been changed -- Back/Forward, or the initial activation on load.
    const showTab = (name, { push = true, focus = false } = {}) => {
        const definition = ACCOUNT_TABS.find((tab) => tab.name === name);
        if (!definition) return;
        if (push) {
            try {
                if (window.location.pathname !== definition.path) {
                    window.history.pushState({ tab: name }, '', definition.path);
                }
            } catch {
                // A sandboxed origin with no history to write; the panel still switched.
            }
        }
        activate(name, { focus });
    };

    strip.addEventListener('click', (event) => {
        const button = event.target.closest('[data-account-tab]');
        if (!button) return;
        showTab(button.dataset.accountTab);
    });

    for (const tab of tabs) {
        tab.addEventListener('keydown', (event) => {
            const visible = tabs.filter((item) => !item.hidden);
            const from = visible.indexOf(tab);
            let next = null;
            if (event.key === 'ArrowRight') next = (from + 1) % visible.length;
            else if (event.key === 'ArrowLeft') next = (from - 1 + visible.length) % visible.length;
            else if (event.key === 'Home') next = 0;
            else if (event.key === 'End') next = visible.length - 1;
            if (next === null || from === -1) return;
            event.preventDefault();
            showTab(visible[next].dataset.accountTab, { focus: true });
        });
    }

    // moderation.js uses this after the server says who the account is: the tab cannot be
    // shown before that answer, and a deep link to /account/moderation has to land on it.
    window.HoodbitsAccountTabs = { showTab, activate };

    // The panel that needs data asks for it here, once, so every route into the tab -- click,
    // keyboard, Back/Forward, first load -- loads the same thing. The history sub-tab is read
    // from the address at the moment the panel opens, so `/account/history/deposits` opens the
    // deposits table rather than defaulting to bets.
    window.addEventListener('hoodbits:accountTab', (event) => {
        if (event.detail === 'profile') {
            loadProfileStats();
        } else if (event.detail === 'settings') {
            loadAccountSettings();
        } else if (event.detail === 'rewards') {
            // The panel is behind a tab, so a reader arriving at `/account/rewards` would
            // otherwise see a claim grid of whatever was cached when the page loaded.
            loadUserRewards();
            loadLevelBenefits();
            initAccountRaceSummary();
        } else if (event.detail === 'history') {
            initHistorySubTabs();
            if (typeof activateHistorySubTab === 'function') {
                activateHistorySubTab(historySubTabFromPath(), { updateUrl: false });
            }
        }
    });

    // Back and Forward move between tabs because each one is a history entry. The path is the
    // only source of truth, so a popstate that is not an account path is left alone.
    window.addEventListener('popstate', () => {
        const segments = String(window.location.pathname || '').split('/').filter(Boolean);
        if (segments[0] !== 'account' && segments[0] !== 'transactions') return;
        activate(accountTabFromPath());
    });

    // First load. `/account` itself defaults to Profile, and every other account path names its
    // own tab.
    activate(accountTabFromPath());

    // An older address may carry the tab as `?tab=` or as a bare hash. Both are rewritten to the
    // path form once, so the reader ends up on the canonical address and a reload keeps working.
    try {
        const url = new URL(window.location.href);
        let changed = false;
        const queryTab = url.searchParams.get('tab');
        if (queryTab) {
            const mapped = ACCOUNT_TAB_HASHES[queryTab] || queryTab;
            const definition = ACCOUNT_TABS.find((tab) => tab.name === mapped);
            if (definition) url.pathname = definition.path;
            url.searchParams.delete('tab');
            changed = true;
        }
        const bareHash = url.hash.replace(/^#/, '');
        if (bareHash && !bareHash.startsWith('history-') && (named.includes(bareHash) || ACCOUNT_TAB_HASHES[bareHash])) {
            const mapped = ACCOUNT_TAB_HASHES[bareHash] || bareHash;
            const definition = ACCOUNT_TABS.find((tab) => tab.name === mapped);
            if (definition) url.pathname = definition.path;
            url.hash = '';
            changed = true;
        }
        if (changed) {
            window.history.replaceState({ tab: accountTabFromPath(url.pathname, url.hash, url.search) }, '', url.pathname + url.search + url.hash);
        }
    } catch {
        // A sandboxed origin with no history to rewrite; the panels still switched.
    }
}

/** Sync owner-only UI elements. */
function syncOwnerVisibility() {
    const isOwner = Boolean(profileState.isOwner && getSessionToken());
    const ownerBadge = document.getElementById('account-owner-badge');
    if (ownerBadge) ownerBadge.hidden = !isOwner;
    // The owner never completes a player identity check, so the row that sends players to
    // /verify is not an action the owner needs. Hiding it here also covers markup that was
    // painted before the role arrived.
    // Verified players have finished the check, so the row that sends them to /verify is no
    // longer an action they need. It comes back if the status is ever reset to unverified.
    const verifyItem = document.getElementById('account-menu-verify');
    if (verifyItem) verifyItem.hidden = isOwner || profileState.kycStatus === 'verified';
}

/** The moderation tab is a permission, not a preference: reveal it only for staff. */
function syncStaffVisibility() {
    const tab = document.getElementById('account-tab-moderation');
    if (!tab) return;
    const isStaff = Boolean(profileState.isStaff && getSessionToken());
    tab.hidden = !isStaff;
    if (isStaff && window.location.pathname === '/account/moderation') {
        window.HoodbitsAccountTabs?.activate('moderation');
    }
    if (isStaff) {
        window.dispatchEvent(new CustomEvent('hoodbits:staffAccess', { detail: profileState.role || 'moderator' }));
    }
}

// ========================================================================
// Responsible gambling limits
// ========================================================================

let limitsSnapshot = null;
let limitsSessionTimer = null;

function limitsMoney(value) {
    const n = Number(value);
    return Number.isFinite(n)
        ? `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
        : '$0.00';
}

/** How much of a limit is used, capped at 100, or 0 when no limit is set. */
function limitsPercent(used, limit) {
    if (!Number.isFinite(limit) || limit <= 0) return 0;
    return Math.max(0, Math.min(100, (Number(used) || 0) / limit * 100));
}

function paintLimitsBar(id, used, limit) {
    const bar = document.getElementById(id);
    if (!bar) return;
    const pct = limitsPercent(used, limit);
    const fill = bar.querySelector('span');
    if (fill) fill.style.width = `${pct}%`;
    bar.setAttribute('aria-valuenow', String(Math.round(pct)));
    bar.classList.toggle('is-warning', pct >= 80 && pct < 100);
    bar.classList.toggle('is-full', pct >= 100);
}

function paintLimits(snapshot) {
    limitsSnapshot = snapshot || null;
    const limits = snapshot?.limits || {};
    const usage = snapshot?.usage || {};
    const deposits = usage.deposits || { today: 0, week: 0 };
    const wagers = usage.wagers || { today: 0, week: 0 };

    const set = (id, text) => {
        const el = document.getElementById(id);
        if (el) el.textContent = text;
    };
    const fill = (id, value) => {
        const el = document.getElementById(id);
        if (el) el.value = value == null ? '' : String(value);
    };

    fill('limits-daily-deposit', limits.dailyDeposit);
    fill('limits-weekly-deposit', limits.weeklyDeposit);
    fill('limits-daily-wager', limits.dailyWager);
    fill('limits-weekly-wager', limits.weeklyWager);
    fill('limits-session', limits.sessionMinutes);

    set('limits-deposit-today', `${limitsMoney(deposits.today)}${limits.dailyDeposit ? ` of ${limitsMoney(limits.dailyDeposit)}` : ' today'}`);
    set('limits-deposit-week', `${limitsMoney(deposits.week)}${limits.weeklyDeposit ? ` of ${limitsMoney(limits.weeklyDeposit)}` : ' this week'}`);
    set('limits-wager-today', `${limitsMoney(wagers.today)}${limits.dailyWager ? ` of ${limitsMoney(limits.dailyWager)}` : ' today'}`);
    set('limits-wager-week', `${limitsMoney(wagers.week)}${limits.weeklyWager ? ` of ${limitsMoney(limits.weeklyWager)}` : ' this week'}`);

    paintLimitsBar('limits-deposit-today-bar', deposits.today, limits.dailyDeposit);
    paintLimitsBar('limits-deposit-week-bar', deposits.week, limits.weeklyDeposit);
    paintLimitsBar('limits-wager-today-bar', wagers.today, limits.dailyWager);
    paintLimitsBar('limits-wager-week-bar', wagers.week, limits.weeklyWager);

    const banner = document.getElementById('limits-break-banner');
    if (banner) {
        const exclusion = snapshot?.selfExclusion;
        banner.hidden = !exclusion?.active;
        if (exclusion?.active) {
            const until = new Date(exclusion.until);
            banner.innerHTML = `<strong>Play is paused</strong><span>Deposits and bets stay blocked until ${until.toLocaleString()}. This cannot be shortened.</span>`;
        }
    }

    startLimitsSessionReminder(limits.sessionMinutes);
}

function startLimitsSessionReminder(minutes) {
    if (limitsSessionTimer) {
        window.clearInterval(limitsSessionTimer);
        limitsSessionTimer = null;
    }
    const every = Number(minutes);
    if (!Number.isFinite(every) || every < 1) return;
    limitsSessionTimer = window.setInterval(() => {
        if (document.hidden) return;
        if (typeof window.showToast === 'function') {
            window.showToast('Session reminder', `You have been playing for ${every >= 60 ? `${Math.round(every / 60)} hour(s)` : `${every} minutes`}. Take a break whenever you like.`, { tone: 'info' });
        }
    }, every * 60 * 1000);
}

async function loadLimits() {
    if (!getSessionToken() || !document.getElementById('account-panel-limits')) return;
    try {
        const snapshot = await requestJson('/api/user/limits', { headers: authHeaders(), cache: 'no-store' });
        paintLimits(snapshot);
    } catch (error) {
        if (handleUnauthorized(error)) return;
        setSettingsStatus('limits-status', 'Limits could not be loaded. Try refreshing.', 'error');
    }
}

async function saveLimits() {
    const button = document.getElementById('limits-save');
    const read = (id) => {
        const raw = document.getElementById(id)?.value;
        return raw === '' || raw == null ? null : Number(raw);
    };
    const payload = {
        dailyDeposit: read('limits-daily-deposit'),
        weeklyDeposit: read('limits-weekly-deposit'),
        dailyWager: read('limits-daily-wager'),
        weeklyWager: read('limits-weekly-wager'),
        sessionMinutes: read('limits-session')
    };
    for (const [key, value] of Object.entries(payload)) {
        if (value != null && (!Number.isFinite(value) || value < 1)) {
            setSettingsStatus('limits-status', 'Limits must be a positive number, or empty for no limit.', 'error');
            return;
        }
    }
    if (button) {
        button.disabled = true;
        button.textContent = 'Saving…';
    }
    try {
        const snapshot = await requestJson('/api/user/limits', {
            method: 'PUT',
            headers: settingsHeaders(),
            body: JSON.stringify(payload)
        });
        paintLimits(snapshot);
        setSettingsStatus('limits-status', 'Limits saved. Lower limits apply immediately.', 'success');
    } catch (error) {
        if (handleUnauthorized(error)) return;
        setSettingsStatus('limits-status', error?.message || 'Could not save your limits.', 'error');
    } finally {
        if (button) {
            button.disabled = false;
            button.textContent = 'Save limits';
        }
    }
}

async function pausePlay(hours) {
    try {
        const snapshot = await requestJson('/api/user/limits', {
            method: 'PUT',
            headers: settingsHeaders(),
            body: JSON.stringify({ exclusionHours: hours })
        });
        paintLimits(snapshot);
        setSettingsStatus('limits-status', `Play paused. Deposits and bets are blocked until ${new Date(snapshot.selfExclusion.until).toLocaleString()}.`, 'success');
    } catch (error) {
        if (handleUnauthorized(error)) return;
        setSettingsStatus('limits-status', error?.message || 'Could not start the pause.', 'error');
    }
}

function initLimitsPanel() {
    const panel = document.getElementById('account-panel-limits');
    if (!panel) return;
    document.getElementById('limits-save')?.addEventListener('click', saveLimits);
    panel.addEventListener('click', (event) => {
        const breakButton = event.target.closest('[data-limits-break]');
        if (!breakButton) return;
        const hours = Number(breakButton.dataset.limitsBreak);
        if (!Number.isFinite(hours) || hours < 1) return;
        const days = hours >= 24 ? `${Math.round(hours / 24)} day(s)` : `${hours} hour(s)`;
        if (window.confirm(`Pause deposits and bets for ${days}? This cannot be shortened once it starts.`)) {
            pausePlay(hours);
        }
    });
    loadLimits();
}

// ========================================================================
// Casino tools on the History tab
// ========================================================================

let casinoToolsLoaded = false;

function casinoToolsMoney(value) {
    return limitsMoney(value);
}

async function loadCasinoToolStats() {
    try {
        const stats = await requestJson('/api/user/casino/stats', { headers: authHeaders(), cache: 'no-store' });
        const set = (id, text) => {
            const el = document.getElementById(id);
            if (el) el.textContent = text;
        };
        set('account-stat-bets', Number(stats.bets || 0).toLocaleString('en-US'));
        set('account-stat-wagered', casinoToolsMoney(stats.wagered));
        set('account-stat-rtp', `${Number(stats.rtp || 0).toFixed(2)}%`);
        set('account-stat-biggest', casinoToolsMoney(stats.biggestWin));
        set('account-stat-multiplier', `${Number(stats.bestMultiplier || 0).toFixed(2)}x`);
        set('account-stat-favourite', stats.favouriteGame || '—');
    } catch (error) {
        if (handleUnauthorized(error)) return;
    }
}

async function loadCasinoToolFeed(kind) {
    const host = document.getElementById(kind === 'hot' ? 'account-tools-hot-list' : 'account-tools-wins-list');
    if (!host) return;
    host.innerHTML = '<p class="st-empty">Loading…</p>';
    try {
        if (kind === 'hot') {
            const data = await requestJson('/api/casino/hot-games', { cache: 'no-store' });
            const games = Array.isArray(data.games) ? data.games : [];
            host.innerHTML = games.length
                ? games.slice(0, 5).map((entry) => `<div class="account-tools-feed-row"><span>${escapeHtml(formatGameName(entry.game))}</span><strong>${casinoToolsMoney(entry.volume)}</strong><small>${Number(entry.bets || 0)} bets</small></div>`).join('')
                : '<p class="st-empty">No games have been played yet.</p>';
        } else {
            const data = await requestJson('/api/casino/big-wins', { cache: 'no-store' });
            const wins = Array.isArray(data.wins) ? data.wins : [];
            host.innerHTML = wins.length
                ? wins.slice(0, 5).map((entry) => `<div class="account-tools-feed-row"><span>${escapeHtml(entry.player)} · ${escapeHtml(formatGameName(entry.game))}</span><strong>${casinoToolsMoney(entry.payout)}</strong><small>${Number(entry.multiplier || 0).toFixed(2)}x</small></div>`).join('')
                : '<p class="st-empty">No big wins in the last day.</p>';
        }
    } catch {
        host.innerHTML = '<p class="st-empty">Could not load this feed right now.</p>';
    }
}

async function exportCasinoBets() {
    if (!getSessionToken()) {
        window.location.assign('/identity/u/login');
        return;
    }
    try {
        const response = await fetch('/api/user/casino/export', { headers: authHeaders() });
        if (!response.ok) throw new Error('Export failed.');
        const blob = await response.blob();
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = 'hoodbits-bets.csv';
        document.body.append(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch {
        if (typeof window.showToast === 'function') window.showToast('Export failed', 'Could not build the file right now.', { tone: 'error' });
    }
}

function initCasinoTools() {
    if (casinoToolsLoaded) return;
    const panel = document.getElementById('account-panel-tools');
    if (!panel) return;
    casinoToolsLoaded = true;
    document.getElementById('account-tools-stats-refresh')?.addEventListener('click', loadCasinoToolStats);
    document.getElementById('account-tools-hot')?.addEventListener('click', (event) => {
        event.target.textContent = 'Refresh';
        loadCasinoToolFeed('hot');
    });
    document.getElementById('account-tools-wins')?.addEventListener('click', (event) => {
        event.target.textContent = 'Refresh';
        loadCasinoToolFeed('wins');
    });
    document.getElementById('account-tools-export')?.addEventListener('click', exportCasinoBets);
    loadCasinoToolStats();
}

function initAccountToolsSurface() {
    initLimitsPanel();
    if (!document.getElementById('account-panel-tools')?.hidden) initCasinoTools();
    window.addEventListener('hoodbits:accountTab', (event) => {
        if (event.detail === 'limits') loadLimits();
        if (event.detail === 'tools') initCasinoTools();
    });
}

// ========================================================================
// Profile Stats Loading
// ========================================================================

let profileStatsByGame = [];
let profileGamesSortBy = 'wagered';

function initProfileGamesSort() {
    const group = document.getElementById('profile-games-sort');
    if (!group || group.dataset.sortBound === 'true') return;
    group.dataset.sortBound = 'true';
    group.addEventListener('click', (event) => {
        const button = event.target.closest('[data-games-sort]');
        if (!button || !['wagered', 'bets', 'highestWin'].includes(button.dataset.gamesSort)) return;
        profileGamesSortBy = button.dataset.gamesSort;
        renderProfileGameRows();
    });
}

async function loadProfileStats() {
    if (window._profileStatsLoading) return;
    window._profileStatsLoading = true;
    try {
        const token = getSessionToken();
        if (!token) {
            renderProfileStats({ byGame: [] });
            return;
        }
        const res = await fetch('/api/user/stats', { headers: { 'Authorization': `Bearer ${token}` } });
        if (!res.ok) throw new Error('Failed to load stats');
        const data = await res.json();
        renderProfileStats(data);
    } catch (err) {
        console.error('Failed to load profile stats:', err);
        const tbody = document.getElementById('games-table-body');
        if (tbody) {
            const row = document.createElement('tr');
            row.className = 'games-table-empty';
            const cell = document.createElement('td');
            cell.colSpan = 5;
            cell.textContent = 'Stats could not be loaded. Please try again.';
            row.appendChild(cell);
            tbody.replaceChildren(row);
        }
    } finally {
        window._profileStatsLoading = false;
    }
}

function renderProfileStats(data) {
    data = data && typeof data === 'object' ? data : {};
    const displayNameEl = document.getElementById('profile-display-name-heading');
    const usernameEl = document.getElementById('profile-username');
    const joinedDateEl = document.getElementById('profile-joined-date');

    // Only overwrite the identity when this answer actually carries one. The stats document is
    // refreshed by the live poll, and writing its fallback over the heading is what turned a
    // signed-in player's name back into "Your account" a second after the page loaded.
    const name = data.displayName || data.username;
    if (displayNameEl && name) displayNameEl.textContent = name;
    if (usernameEl && data.username) usernameEl.textContent = `@${data.username}`;

    let joinedDateText = '—';
    let joinedDateTime = '';
    if (data.joinedAt) {
        const date = new Date(data.joinedAt);
        if (Number.isFinite(date.getTime())) {
            joinedDateText = date.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
            joinedDateTime = date.toISOString();
        }
    }
    if (joinedDateEl) {
        joinedDateEl.textContent = joinedDateText;
        if (joinedDateTime) joinedDateEl.dateTime = joinedDateTime;
        else joinedDateEl.removeAttribute('datetime');
    }
    const joinedStat = document.getElementById('stat-joined');
    if (joinedStat) joinedStat.textContent = joinedDateText;
    const joinedLine = document.getElementById('profile-joined');
    if (joinedLine) joinedLine.hidden = !joinedDateTime;

    const statEls = {
        'stat-total-bets': formatNumber(data.totalBets || 0),
        'stat-total-wins': formatNumber(data.wins || 0),
        'stat-total-losses': formatNumber(data.losses || 0),
        'stat-total-wagered': formatCurrency(data.totalWagered || 0),
        'stat-highest-win': formatCurrency(data.highestWin || 0),
        'stat-rakeback-earned': formatCurrency(data.rakebackEarned || 0)
    };
    Object.entries(statEls).forEach(([id, value]) => {
        const el = document.getElementById(id);
        if (el) el.textContent = value;
    });

    profileStatsByGame = Array.isArray(data.byGame) ? data.byGame : [];
    renderProfileGameRows();
}

function renderProfileGameRows() {
    const tbody = document.getElementById('games-table-body');
    const sortGroup = document.getElementById('profile-games-sort');
    if (sortGroup) {
        for (const button of sortGroup.querySelectorAll('[data-games-sort]')) {
            const active = button.dataset.gamesSort === profileGamesSortBy;
            button.classList.toggle('is-active', active);
            button.setAttribute('aria-pressed', String(active));
        }
    }
    if (!tbody) return;
    if (!profileStatsByGame.length) {
        const row = document.createElement('tr');
        row.className = 'games-table-empty';
        const cell = document.createElement('td');
        cell.colSpan = 5;
        cell.textContent = 'No casino activity yet';
        row.appendChild(cell);
        tbody.replaceChildren(row);
        return;
    }

    const rows = [...profileStatsByGame].sort((a, b) => {
        const aValue = Number(a?.[profileGamesSortBy]) || 0;
        const bValue = Number(b?.[profileGamesSortBy]) || 0;
        return bValue - aValue;
    });
    const fragment = document.createDocumentFragment();
    for (const game of rows) {
        const row = document.createElement('tr');
        const gameCell = document.createElement('td');
        const gameIdentity = document.createElement('div');
        gameIdentity.className = 'game-cell';
        const icon = document.createElement('span');
        icon.className = 'game-icon';
        icon.setAttribute('aria-hidden', 'true');
        icon.textContent = getGameIcon(game.game);
        const name = document.createElement('span');
        name.className = 'game-name';
        name.textContent = formatGameName(game.game);
        gameIdentity.append(icon, name);
        gameCell.appendChild(gameIdentity);
        row.appendChild(gameCell);

        const bets = document.createElement('td');
        bets.className = 'stat-number';
        bets.textContent = formatNumber(Number(game.bets) || 0);
        row.appendChild(bets);

        const wagered = document.createElement('td');
        wagered.className = 'stat-number';
        wagered.textContent = formatCurrency(Number(game.wagered) || 0);
        row.appendChild(wagered);

        const shareCell = document.createElement('td');
        const shareBar = document.createElement('div');
        shareBar.className = 'share-bar';
        const shareTrack = document.createElement('div');
        shareTrack.className = 'share-bar-fill';
        const shareFill = document.createElement('div');
        shareFill.className = 'share-bar-fill-inner';
        const rawShare = Number(game.share);
        const share = Number.isFinite(rawShare) ? Math.min(100, Math.max(0, rawShare)) : 0;
        shareFill.style.width = `${share.toFixed(1)}%`;
        shareTrack.appendChild(shareFill);
        const shareText = document.createElement('span');
        shareText.className = 'share-bar-text';
        shareText.textContent = `${share.toFixed(1)}%`;
        shareBar.append(shareTrack, shareText);
        shareCell.appendChild(shareBar);
        row.appendChild(shareCell);

        const highestWin = document.createElement('td');
        highestWin.className = 'stat-number';
        highestWin.textContent = formatCurrency(Number(game.highestWin) || 0);
        row.appendChild(highestWin);
        fragment.appendChild(row);
    }
    tbody.replaceChildren(fragment);
}

function getGameIcon(game) {
    const icons = {
        dice: 'D', coinflip: 'C', limbo: 'L', crash: 'X',
        plinko: 'P', slots: 'S', roulette: 'R', wheel: 'W',
        keno: 'K', dragon_tiger: 'DT', sic_bo: 'SB', baccarat: 'B', rps: 'R'
    };
    return icons[game] || String(game || '?').slice(0, 2).toUpperCase();
}

function formatGameName(game) {
    const names = {
        dice: 'Dice', coinflip: 'CoinFlip', limbo: 'Limbo', crash: 'Crash',
        plinko: 'Plinko', slots: 'Slots', roulette: 'Roulette', wheel: 'Wheel',
        keno: 'Keno', dragon_tiger: 'Dragon Tiger', sic_bo: 'Sic Bo', baccarat: 'Baccarat',
        rps: 'Rock Paper Scissors', cross_road: 'Cross the Road', blackjack: 'Blackjack',
        auto_roulette: 'Auto Roulette', outlaw_hoodies: 'Outlaw Hoodies', candyhood: 'Candyhood',
        slots_outlaw: 'Outlaw Hoodies', slots_candy: 'Candyhood'
    };
    return names[game] || game;
}

function formatNumber(n) {
    if (n >= 1000000) return (n / 1000000).toFixed(1) + 'M';
    if (n >= 1000) return (n / 1000).toFixed(1) + 'K';
    return String(n);
}

function formatCurrency(n) {
    return '$' + Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

// ========================================================================
// History Sub-tabs
// ========================================================================

let historySubTabState = {
    all: { page: 0, loading: false },
    deposits: { page: 0, loading: false },
    withdrawals: { page: 0, loading: false },
    bets: { page: 0, loading: false },
    rewards: { page: 0, loading: false },
    tips: { page: 0, loading: false }
};

let activateHistorySubTab = null;
let currentHistoryTab = 'all';

const HISTORY_PAGE_SIZE = 10;
const HISTORY_COPY = {
    all: ['Transaction history', 'Every bet, deposit, withdrawal, reward, and tip in one place.'],
    deposits: ['Deposit history', 'Confirmed, pending, and failed deposits with their on-chain references.'],
    withdrawals: ['Withdrawal history', 'Every payout request and its current stage.'],
    bets: ['Bet history', 'Settled rounds across all casino games.'],
    rewards: ['Reward history', 'Rakeback, reloads, level rewards, and account credits.'],
    tips: ['Tip history', 'Tips you sent to other players and tips you received.']
};

function activityIcon(type) {
    if (type === 'deposit') return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4v11M7 10l5 5 5-5M5 20h14"/></svg>';
    if (type === 'withdrawal') return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 20V9M7 14l5-5 5 5M5 4h14"/></svg>';
    if (type === 'bet') return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 17 9 9l4 5 3-4 4 7Z"/><circle cx="7" cy="6" r="2"/></svg>';
    return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m12 3 2.6 5.3 5.9.9-4.3 4.1 1 5.8-5.2-2.7-5.2 2.7 1-5.8L3.5 9.2l5.9-.9Z"/></svg>';
}

function activityStatus(status) {
    const normalized = String(status || '').toLowerCase();
    if (['confirmed', 'credited', 'paid', 'won', 'completed', 'confirmed'].includes(normalized)) {
        return { label: normalized === 'won' ? 'Won' : 'Confirmed', tone: 'is-success' };
    }
    if (['failed', 'lost', 'cancelled', 'expired'].includes(normalized)) {
        return { label: normalized === 'lost' ? 'Lost' : normalized.charAt(0).toUpperCase() + normalized.slice(1), tone: 'is-danger' };
    }
    if (normalized === 'push') return { label: 'Push', tone: 'is-neutral' };
    return { label: normalized ? normalized.charAt(0).toUpperCase() + normalized.slice(1) : 'Pending', tone: 'is-pending' };
}

function renderActivityEmpty(tbody, message) {
    const wrapper = tbody.closest('.history-table-wrapper');
    const panel = tbody.closest('.history-panel');
    if (wrapper) wrapper.hidden = true;
    if (!panel) {
        tbody.innerHTML = `<tr class="history-empty-row"><td colspan="6">${escapeHtml(message)}</td></tr>`;
        return;
    }
    let box = panel.querySelector('.history-empty-state');
    if (!box) {
        box = document.createElement('div');
        box.className = 'history-empty-state';
        panel.insertBefore(box, wrapper || panel.firstChild);
    }
    const copy = {
        all: ['Nothing here yet', 'Your bets, deposits, withdrawals, rewards, and tips will appear here once you play.'],
        deposits: ['No deposits yet', 'Your deposits and their confirmation status will appear here once you send crypto.'],
        withdrawals: ['No withdrawals yet', 'Your payout requests and transaction statuses will appear here once you withdraw.'],
        bets: ['No bets yet', 'Your settled game rounds will appear here once you place a bet.'],
        rewards: ['No rewards yet', 'Your rakeback, reloads, level rewards, and account credits will appear here.'],
        tips: ['No tips yet', 'Tips you send and receive will appear here once you tip another player.']
    }[currentHistoryTab] || ['Nothing here yet', 'Your activity will appear here once you play.'];
    const title = document.createElement('strong');
    title.className = 'history-empty-title';
    title.textContent = message || copy[0];
    const text = document.createElement('p');
    text.className = 'history-empty-copy';
    text.textContent = copy[1];
    const action = document.createElement('button');
    action.type = 'button';
    action.className = 'button button-accent history-empty-action';
    action.textContent = currentHistoryTab === 'withdrawals' || currentHistoryTab === 'deposits' ? 'Go to Cashier' : 'Explore Originals';
    action.addEventListener('click', () => {
        if (currentHistoryTab === 'withdrawals' || currentHistoryTab === 'deposits') {
            const cashier = document.getElementById('header-wallet-btn');
            if (cashier && !cashier.disabled) cashier.click();
        } else {
            window.location.href = '/casino/originals';
        }
    });
    box.replaceChildren(title, text, action);
    box.hidden = false;
    tbody.replaceChildren();
}

function renderActivityTable(tbody, rows) {
    if (!tbody) return;
    if (!rows.length) {
        renderActivityEmpty(tbody, '');
        return;
    }
    const wrapper = tbody.closest('.history-table-wrapper');
    if (wrapper) wrapper.hidden = false;
    const panel = tbody.closest('.history-panel');
    const emptyBox = panel ? panel.querySelector('.history-empty-state') : null;
    if (emptyBox) emptyBox.hidden = true;
    tbody.innerHTML = rows.map((row) => {
        const status = activityStatus(row.status);
        const rawStatus = String(row.status || '').toLowerCase();
        const reference = String(row.reference || '');
        const explorerUrl = row.explorer?.transactionUrl || '';
        const explorerName = row.explorer?.explorerName || 'block explorer';
        const cryptoMovement = row.type === 'deposit' || row.type === 'withdrawal';
        // The reference column is a blockchain transaction, not a payment-provider id. It is a
        // real button-shaped link so it reads as "go and check this", and it is only rendered
        // when the server could build an explorer URL for a genuine hash -- a provider reference
        // that is really an internal `payout:`/`batch:` id is shown as nothing rather than as a
        // link to a transaction that never existed.
        let referenceCell;
        if (explorerUrl) {
            referenceCell = `<a class="tx-link" href="${escapeHtml(explorerUrl)}" target="_blank" rel="noopener noreferrer" title="${escapeHtml(reference)}" aria-label="View ${escapeHtml(row.type === 'deposit' ? 'deposit' : 'withdrawal')} transaction on ${escapeHtml(explorerName)}"><span class="tx-link-dot" aria-hidden="true"></span><span class="tx-link-label">View tx</span><span class="tx-link-chain">${escapeHtml(explorerName)}</span><span class="tx-link-arrow" aria-hidden="true">↗</span></a>`;
        } else if (cryptoMovement && (rawStatus === 'pending' || rawStatus === 'confirming' || rawStatus === 'processing')) {
            referenceCell = '<span class="tx-pending">Awaiting transaction</span>';
        } else if (reference && !cryptoMovement) {
            // Bets, rewards and tips are not chain transactions, and their own id is still the
            // useful reference. Only the two crypto movements are restricted to a tx hash.
            const shortReference = reference.length > 18 ? `${reference.slice(0, 10)}…${reference.slice(-6)}` : reference;
            referenceCell = `<span class="tx-hash">${escapeHtml(shortReference)}</span>`;
        } else {
            referenceCell = '<span class="activity-muted">—</span>';
        }
        const amount = Number(row.amount) || 0;
        const amountTone = row.type === 'withdrawal' || row.status === 'sent' ? 'is-negative'
            : row.status === 'lost' ? 'is-muted' : 'is-positive';
        const titleText = row.type === 'bet' ? formatGameName(row.title) : (row.title || row.type);
        return `
            <tr class="activity-row">
                <td class="activity-cell-activity" data-label="Activity">
                    <div class="activity-name">
                        <span class="activity-icon activity-icon-${escapeHtml(row.type)}">${activityIcon(row.type)}</span>
                        <span>${escapeHtml(titleText)}</span>
                    </div>
                </td>
                <td class="activity-cell-detail" data-label="Details"><span class="activity-detail">${escapeHtml(row.detail || '—')}</span></td>
                <td class="activity-cell-amount" data-label="Amount"><span class="activity-amount ${amountTone}">${row.type === 'withdrawal' || row.status === 'sent' ? '−' : ''}${formatCurrency(amount)} <small>${escapeHtml(row.currency || 'USD')}</small></span></td>
                <td class="activity-cell-status" data-label="Status"><span class="tx-status ${status.tone}">${status.label}</span></td>
                <td class="activity-cell-reference" data-label="Reference">${referenceCell}</td>
                <td class="activity-cell-time" data-label="Time"><time class="activity-time" datetime="${escapeHtml(row.createdAt || '')}">${formatDateTime(row.createdAt)}</time></td>
            </tr>
        `;
    }).join('');
}

/**
 * Paints the activity pager for one loaded page.
 *
 * The previous history renderer kept a private pager helper that was removed with the old
 * page-based tabs, which left this call pointing at a function that no longer existed: every
 * history request succeeded and was then replaced by "updatePagination is not defined". The
 * pager is deliberately small and state-free -- the current page is passed in and the total
 * comes from the API -- so it cannot disagree with the rows that were just rendered.
 */
function updatePagination(container, status, prev, next, page, total, pageSize) {
    const safeSize = Math.max(1, Number(pageSize) || 1);
    const safeTotal = Math.max(0, Number(total) || 0);
    const pages = Math.max(1, Math.ceil(safeTotal / safeSize));
    const current = Math.min(Math.max(0, Number(page) || 0), pages - 1);
    if (container) container.hidden = safeTotal <= safeSize;
    if (status) status.textContent = `Page ${current + 1} of ${pages}`;
    if (prev) prev.disabled = current <= 0;
    if (next) next.disabled = current >= pages - 1;
}

async function loadHistoryTab(tab, page = 0) {
    const target = Object.prototype.hasOwnProperty.call(historySubTabState, tab) ? tab : 'all';
    const state = historySubTabState[target];
    if (!state || state.loading) return;
    state.loading = true;
    state.page = Math.max(0, Number(page) || 0);

    const tbody = document.getElementById('activity-table-body');
    if (tbody) tbody.innerHTML = '<tr class="history-empty-row"><td colspan="6">Loading&hellip;</td></tr>';

    const copy = HISTORY_COPY[target] || HISTORY_COPY.all;
    const title = document.getElementById('history-title');
    const intro = document.getElementById('history-intro');
    if (title) title.textContent = copy[0];
    if (intro) intro.textContent = copy[1];

    try {
        const token = getSessionToken();
        if (!token) throw new Error('Sign in to see your activity.');
        const offset = state.page * HISTORY_PAGE_SIZE;
        const response = await fetch(`/api/user/transactions?tab=${encodeURIComponent(target)}&limit=${HISTORY_PAGE_SIZE}&offset=${offset}`, {
            headers: authHeaders(),
            cache: 'no-store'
        });
        if (!response.ok) throw new Error('Could not load your history.');
        const data = await response.json();
        renderActivityTable(tbody, Array.isArray(data.transactions) ? data.transactions : []);
        updatePagination(
            document.getElementById('activity-pagination'),
            document.getElementById('activity-page-status'),
            document.getElementById('activity-page-prev'),
            document.getElementById('activity-page-next'),
            state.page,
            Number(data.total) || 0,
            HISTORY_PAGE_SIZE
        );
    } catch (error) {
        if (tbody) renderActivityEmpty(tbody, error.message || 'Could not load your history.');
    } finally {
        state.loading = false;
    }
}

function initHistorySubTabs() {
    if (window._historySubTabsInitialized) return;
    window._historySubTabsInitialized = true;

    const tabs = [...document.querySelectorAll('[data-history-subtab]')];
    if (!tabs.length) return;
    const strip = tabs[0].closest('[role="tablist"]');
    if (!strip) return;

    const named = HISTORY_SUB_TABS;
    const historySubTabPath = (name) => name === 'all' ? '/account/history' : `/account/history/${name}`;

    const activate = (name, { updateUrl = true } = {}) => {
        const target = named.includes(name) ? name : 'all';
        currentHistoryTab = target;
        for (const tab of tabs) {
            const on = tab.dataset.historySubtab === target;
            tab.setAttribute('aria-selected', String(on));
            tab.tabIndex = on ? 0 : -1;
            tab.classList.toggle('is-active', on);
        }
        // Every filter paints the same table. Keeping one panel visible avoids five copies of
        // the table drifting apart while still letting the tabs behave like real tabs.
        const panel = document.getElementById('history-panel-all');
        if (panel) panel.hidden = false;
        loadHistoryTab(target);
        if (updateUrl) {
            const path = historySubTabPath(target);
            try {
                if (window.location.pathname === path) {
                    window.history.replaceState({ historySubTab: target }, '', path);
                } else {
                    window.history.pushState({ historySubTab: target }, '', path);
                }
            } catch {}
        }
    };

    activateHistorySubTab = activate;
    strip.addEventListener('click', (event) => {
        const button = event.target.closest('[data-history-subtab]');
        if (!button) return;
        activate(button.dataset.historySubtab);
    });
    for (const tab of tabs) {
        tab.addEventListener('keydown', (event) => {
            const from = tabs.indexOf(tab);
            let next = null;
            if (event.key === 'ArrowRight') next = (from + 1) % tabs.length;
            else if (event.key === 'ArrowLeft') next = (from - 1 + tabs.length) % tabs.length;
            else if (event.key === 'Home') next = 0;
            else if (event.key === 'End') next = tabs.length - 1;
            if (next === null) return;
            event.preventDefault();
            activate(tabs[next].dataset.historySubtab);
        });
    }
}

/**
 * Initialize the referral page
 * Loads referral data and sets up event handlers
 */
async function initReferralPage() {
    const token = getSessionToken();
    if (!token) return;

    try {
        const res = await fetch('/api/user/referral-data', {
            headers: { 'Authorization': `Bearer ${token}` }
        });
        if (!res.ok) throw new Error('Failed to load referral data');
        const data = await res.json();
        renderReferralPage(data);
    } catch (err) {
        console.error('Failed to load referral page:', err);
        showToast('Error', 'Failed to load referral data', 'error');
    }
}

function renderReferralPage(data) {
    // Your Link section
    const linkInput = document.getElementById('referral-link-input');
    const codeInput = document.getElementById('referral-code-input');
    const copyLinkBtn = document.getElementById('copy-link-btn');
    const copyCodeBtn = document.getElementById('copy-code-btn');
    const saveCodeBtn = document.getElementById('save-code-btn');

    if (data.referralLink) {
        if (linkInput) {
            linkInput.value = new URL(data.referralLink, window.location.origin).href;
        }
    }
    if (data.referralCode) {
        if (codeInput) {
            codeInput.value = data.referralCode;
        }
    }

    // Copy link button
    if (copyLinkBtn && data.referralLink) {
        copyLinkBtn.dataset.value = new URL(data.referralLink, window.location.origin).href;
        copyLinkBtn.onclick = () => copyToClipboard(copyLinkBtn.dataset.value, copyLinkBtn, 'link');
    }

    // Copy code button
    if (copyCodeBtn && data.referralCode) {
        copyCodeBtn.dataset.value = data.referralCode;
        copyCodeBtn.onclick = () => copyToClipboard(copyCodeBtn.dataset.value, copyCodeBtn, 'code');
    }

    // Save code button
    if (saveCodeBtn && codeInput) {
        saveCodeBtn.hidden = false;
        saveCodeBtn.onclick = async () => {
            const newCode = codeInput.value.trim().toUpperCase();
            if (!newCode) return;
            if (!/^[A-Za-z0-9]{6,16}$/.test(newCode)) {
                showToast('Error', 'Code must be 6-16 alphanumeric characters', 'error');
                return;
            }
            try {
                const res = await fetch('/api/user/referral-code/update', {
                    method: 'POST',
                    headers: {
                        'Authorization': `Bearer ${getSessionToken()}`,
                        'Content-Type': 'application/json'
                    },
                    body: JSON.stringify({ referralCode: newCode })
                });
                if (!res.ok) {
                    const err = await res.json();
                    throw new Error(err.error || 'Failed to update code');
                }
                const result = await res.json();
                if (linkInput) linkInput.value = new URL(result.referralLink, window.location.origin).href;
                if (codeInput) codeInput.value = result.referralCode;
                if (copyLinkBtn) copyLinkBtn.dataset.value = new URL(result.referralLink, window.location.origin).href;
                if (copyCodeBtn) copyCodeBtn.dataset.value = result.referralCode;
                showToast('Success', 'Referral code updated', 'success');
            } catch (err) {
                showToast('Error', err.message, 'error');
            }
        };
    }

    // Stats
    const statFriends = document.getElementById('stat-friends');
    const statTheirBets = document.getElementById('stat-their-bets');
    const statEarnedTotal = document.getElementById('stat-earned-total');
    const earningsValue = document.getElementById('earnings-value');
    const earningsRate = document.getElementById('earnings-rate');
    const claimBtn = document.getElementById('claim-btn');
    const referralsCount = document.getElementById('referrals-count');
    const referralsTableBody = document.getElementById('referrals-table-body');
    const referralsEmpty = document.getElementById('referrals-empty');

    if (statFriends) statFriends.textContent = data.friendsCount || 0;
    if (statTheirBets) statTheirBets.textContent = formatBalance(data.theirBets || 0);
    if (statEarnedTotal) statEarnedTotal.textContent = formatBalance(data.totalEarned || 0);
    if (earningsValue) earningsValue.textContent = formatBalance(data.totalEarned || 0);
    if (earningsRate) earningsRate.textContent = `Every $1 a friend bets earns you $${data.ratePerDollar.toFixed(3)}`;
    if (claimBtn) claimBtn.disabled = true; // Auto-credited, no manual claim needed
    if (referralsCount) referralsCount.textContent = data.friendsCount || 0;

    // Referrals table
    if (referralsTableBody && data.referrals) {
        if (data.referrals.length === 0) {
            if (referralsEmpty) referralsEmpty.hidden = false;
        } else {
            if (referralsEmpty) referralsEmpty.hidden = true;
            referralsTableBody.innerHTML = data.referrals.map(ref => `
                <tr>
                    <td>${ref.username || 'Unknown'}</td>
                    <td>${ref.joinedAt ? formatDateTime(ref.joinedAt) : '—'}</td>
                    <td>
                        <span class="status-${ref.emailVerified ? 'verified' : 'pending'}">
                            ${ref.emailVerified ? 'Verified' : 'Pending'}
                        </span>
                    </td>
                    <td class="numeric">${formatBalance(ref.totalWagered || 0)}</td>
                    <td class="numeric">${formatBalance(ref.totalEarned || 0)}</td>
                </tr>
            `).join('');
        }
    }

    // FAQ accordion
    document.querySelectorAll('.faq-question').forEach(btn => {
        btn.addEventListener('click', () => {
            const expanded = btn.getAttribute('aria-expanded') === 'true';
            btn.setAttribute('aria-expanded', String(!expanded));
            const answer = document.getElementById(btn.getAttribute('aria-controls'));
            if (answer) {
                if (!expanded) {
                    answer.hidden = false;
                } else {
                    answer.hidden = true;
                }
            }
        });
    });
}

let ownerConsoleInitialized = false;
let ownerPromoInFlight = false;
let ownerCreditInFlight = false;
let ownerGamblingInFlight = false;

// Recent balance adjustments, paged so the list stays short and readable.
const ownerAdjustmentsState = { all: [], page: 0, pageSize: 7 };
// The selected user's current status, so "Apply to user" only changes it when it differs.
let ownerSelectedUserStatus = 'active';

function setOwnerMessage(elementId, text, tone) {
    const box = document.getElementById(elementId);
    if (!box) return;
    box.textContent = text || '';
    box.className = `form-feedback${tone === 'error' ? ' is-error' : tone === 'success' ? ' is-success' : ''}`;
    box.hidden = !text;
    if (text && tone === 'error') box.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

function joinWithAnd(parts) {
    if (!parts.length) return '';
    if (parts.length === 1) return parts[0];
    return `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
}

function initOwnerConsole() {
    const panel = document.getElementById('account-panel-owner');
    if (!panel) return;
    if (!ownerConsoleInitialized) {
        ownerConsoleInitialized = true;

        // Refresh button removed - auto-refreshes on all changes

        document.getElementById('owner-gambling-form')?.addEventListener('submit', async (e) => {
            e.preventDefault();
            if (ownerGamblingInFlight) return;
            const minDeposit = document.getElementById('owner-min-deposit');
            const minWithdrawal = document.getElementById('owner-min-withdrawal');
            const maxWithdrawal = document.getElementById('owner-max-withdrawal');
            const dailyLimit = document.getElementById('owner-daily-limit');
            const weeklyLimit = document.getElementById('owner-weekly-limit');
            const cooldown = document.getElementById('owner-cooldown');
            const submitBtn = document.getElementById('owner-gambling-submit');

            const md = Number(minDeposit?.value);
            const mw = Number(minWithdrawal?.value);
            const mxw = Number(maxWithdrawal?.value);
            if (!Number.isFinite(md) || md < 0) {
                setOwnerMessage('owner-gambling-message', 'Enter a valid minimum deposit.', 'error');
                return;
            }
            if (!Number.isFinite(mw) || mw < 0) {
                setOwnerMessage('owner-gambling-message', 'Enter a valid minimum withdrawal.', 'error');
                return;
            }
            if (!Number.isFinite(mxw) || mxw < 0) {
                setOwnerMessage('owner-gambling-message', 'Enter a valid maximum withdrawal.', 'error');
                return;
            }
            if (mxw > 0 && mw > 0 && mxw < mw) {
                setOwnerMessage('owner-gambling-message', 'Maximum withdrawal must be at least the minimum.', 'error');
                return;
            }

            ownerGamblingInFlight = true;
            if (submitBtn) { submitBtn.disabled = true; submitBtn.textContent = 'Saving...'; }
            setOwnerMessage('owner-gambling-message', '');
            try {
                await requestJson('/api/user/owner/gambling-limits', {
                    method: 'POST',
                    headers: authHeaders(),
                    body: JSON.stringify({
                        minDeposit: md,
                        minWithdrawal: mw,
                        maxWithdrawal: mxw,
                        dailyLimit: Number(dailyLimit?.value) || 0,
                        weeklyLimit: Number(weeklyLimit?.value) || 0,
                        cooldownSeconds: Number(cooldown?.value) || 0
                    })
                });
                setOwnerMessage('owner-gambling-message', 'Gambling limits saved.', 'success');
                if (typeof showToast === 'function') showToast('Limits saved', 'Gambling limits updated.', { tone: 'success' });
                await loadOwnerOverview();
            } catch (err) {
                if (handleUnauthorized(err)) return;
                setOwnerMessage('owner-gambling-message', err?.message || 'Could not save gambling limits.', 'error');
            } finally {
                ownerGamblingInFlight = false;
                if (submitBtn) { submitBtn.disabled = false; submitBtn.textContent = 'Save gambling limits'; }
            }
        });
        }

        const featureSwitches = [
            ['owner-feature-deposits', 'deposits'],
            ['owner-feature-withdrawals', 'withdrawals'],
            ['owner-feature-tipping', 'tipping'],
            ['owner-feature-referrals', 'referrals'],
            ['owner-feature-registration', 'registration']
        ];
        for (const [elId, featureName] of featureSwitches) {
            document.getElementById(elId)?.addEventListener('change', async (e) => {
                const checked = e.target.checked;
                const switchLabel = document.querySelector(`label[for="${elId}"] .owner-control-label`);
                if (switchLabel) switchLabel.dataset.saving = 'true';
                try {
                    await requestJson(`/api/user/owner/site-features/${featureName}`, {
                        method: 'PATCH',
                        headers: { ...authHeaders(), 'Content-Type': 'application/json' },
                        body: JSON.stringify({ enabled: checked })
                    });
                    await loadOwnerOverview();
                    if (typeof showToast === 'function') showToast('Feature updated', `${featureName} ${checked ? 'enabled' : 'disabled'}.`, { tone: 'success' });
                    if (switchLabel) switchLabel.dataset.saving = 'false';
                } catch (err) {
                    if (handleUnauthorized(err)) return;
                    e.target.checked = !checked;
                    if (switchLabel) switchLabel.dataset.saving = 'false';
                    if (typeof showToast === 'function') showToast('Error', err?.message || 'Could not update feature.', { tone: 'error' });
                }
            });
        }

        // ---------- Promo Codes tab: create codes with claim requirements ----------

        let promoCreateInFlight = false;

        /** Reads the requirement controls for the Promo Codes tab. Returns null when the switch is off. */
        function readPromoRequirements() {
            const enabled = Boolean(document.getElementById('promo-require')?.checked);
            if (!enabled) return null;
            const num = (id) => {
                const el = document.getElementById(id);
                if (!el || String(el.value).trim() === '') return null;
                const value = Number(el.value);
                return Number.isFinite(value) ? value : null;
            };
            return {
                minDeposit: num('promo-min-deposit') ?? 0,
                minLevel: num('promo-min-level') ?? 1,
                minAccountAgeDays: num('promo-min-age') ?? 0,
                maxAccountAgeDays: num('promo-max-age'),
                requireVerifiedEmail: Boolean(document.getElementById('promo-verified')?.checked)
            };
        }

        /** Lower-case phrases for the live sentence under the requirement controls. */
        function describePromoRequirements(req) {
            if (!req) return [];
            const parts = [];
            if (Number(req.minDeposit) > 0) parts.push(`deposit at least ${formatBalance(req.minDeposit)}`);
            if (Number(req.minLevel) > 1) parts.push(`reach level ${req.minLevel}`);
            if (Number(req.minAccountAgeDays) > 0) parts.push(`have an account at least ${req.minAccountAgeDays} day${Number(req.minAccountAgeDays) === 1 ? '' : 's'} old`);
            if (req.maxAccountAgeDays !== null && req.maxAccountAgeDays !== undefined) parts.push(`have an account no more than ${req.maxAccountAgeDays} day${Number(req.maxAccountAgeDays) === 1 ? '' : 's'} old`);
            if (req.requireVerifiedEmail) parts.push('verify their email address');
            return parts;
        }

        function updatePromoRequirementsUI() {
            const enabled = Boolean(document.getElementById('promo-require')?.checked);
            const grid = document.getElementById('promo-requirements');
            if (grid) grid.hidden = !enabled;
            const help = document.getElementById('promo-req-help');
            if (help) {
                help.textContent = enabled
                    ? 'Only players who meet every rule below can claim the code.'
                    : 'Off: any signed-in player can redeem this code once.';
            }
            const summary = document.getElementById('promo-req-summary');
            if (summary) {
                const parts = describePromoRequirements(readPromoRequirements());
                summary.textContent = parts.length
                    ? `Players must ${joinWithAnd(parts)}.`
                    : 'No requirements — any signed-in player can claim once.';
            }
            updatePromoPreview();
        }

        function updatePromoPreview() {
            const codeEl = document.getElementById('promo-code');
            const amountEl = document.getElementById('promo-amount');
            const previewCode = document.getElementById('promo-preview-code');
            const previewReward = document.getElementById('promo-preview-reward');
            const previewNotes = document.getElementById('promo-preview-notes');
            const previewReqLine = document.getElementById('promo-preview-req-line');

            const code = (codeEl?.value || '').trim().toUpperCase() || 'HOODBIT10';
            const amount = Number(amountEl?.value);
            const rewardText = Number.isFinite(amount) && amount > 0
                ? `$${amount.toFixed(2)}`
                : '$0.00';

            if (previewCode) previewCode.textContent = code;
            if (previewReward) previewReward.textContent = rewardText;

            const req = readPromoRequirements();
            if (!req) {
                if (previewNotes) previewNotes.textContent = 'No requirements — any signed-in player can claim once.';
                if (previewReqLine) previewReqLine.hidden = true;
            } else {
                const parts = describePromoRequirements(req);
                if (previewNotes) previewNotes.textContent = parts.length
                    ? `Players must ${joinWithAnd(parts)}.`
                    : 'No requirements — any signed-in player can claim once.';
                if (previewReqLine) {
                    previewReqLine.hidden = !parts.length;
                    if (parts.length) previewReqLine.textContent = `Requires: ${joinWithAnd(parts)}.`;
                }
            }
        }

        function resetPromoRequirements() {
            for (const id of [
                'promo-min-deposit', 'promo-min-level',
                'promo-min-age', 'promo-max-age'
            ]) {
                const el = document.getElementById(id);
                if (el) el.value = '';
            }
            const requireEl = document.getElementById('promo-require');
            if (requireEl) requireEl.checked = false;
            const verifiedEl = document.getElementById('promo-verified');
            if (verifiedEl) verifiedEl.checked = false;
            updatePromoRequirementsUI();
        }

        document.getElementById('promo-generate')?.addEventListener('click', () => {
            const codeInput = document.getElementById('promo-code');
            if (!codeInput) return;
            const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
            let rand = 'HB-';
            for (let i = 0; i < 6; i++) rand += chars[Math.floor(Math.random() * chars.length)];
            codeInput.value = rand;
            updatePromoPreview();
            codeInput.focus();
        });

        document.getElementById('promo-require')?.addEventListener('change', updatePromoRequirementsUI);
        for (const id of [
            'promo-min-deposit', 'promo-min-level',
            'promo-min-age', 'promo-max-age', 'promo-verified'
        ]) {
            document.getElementById(id)?.addEventListener('input', updatePromoRequirementsUI);
            document.getElementById(id)?.addEventListener('change', updatePromoRequirementsUI);
        }
        document.getElementById('promo-code')?.addEventListener('input', updatePromoPreview);
        document.getElementById('promo-amount')?.addEventListener('input', updatePromoPreview);
        updatePromoRequirementsUI();

        document.getElementById('promo-create-form')?.addEventListener('submit', async (e) => {
            e.preventDefault();
            if (promoCreateInFlight) return;
            const codeEl = document.getElementById('promo-code');
            const amountEl = document.getElementById('promo-amount');
            const maxUsesEl = document.getElementById('promo-max-uses');
            const expiresEl = document.getElementById('promo-expires');
            const activeEl = document.getElementById('promo-active');
            const submitBtn = document.getElementById('promo-create-submit');

            const code = codeEl?.value.trim().toUpperCase() || '';
            const amount = Number(amountEl?.value);
            if (!/^[A-Z0-9_-]{2,64}$/.test(code)) {
                setPromoMessage('Code must be 2–64 characters (A–Z, 0–9, _ or -).', 'error');
                return;
            }
            if (!Number.isFinite(amount) || amount <= 0 || amount > 10000) {
                setPromoMessage('Enter a valid USD reward amount ($0.01–$10,000).', 'error');
                return;
            }

            const requirements = readPromoRequirements();
            if (requirements
                && requirements.maxAccountAgeDays !== null
                && requirements.maxAccountAgeDays < requirements.minAccountAgeDays) {
                setPromoMessage('Maximum account age cannot be lower than the minimum account age.', 'error');
                return;
            }

            promoCreateInFlight = true;
            if (submitBtn) { submitBtn.disabled = true; submitBtn.textContent = 'Creating...'; }
            setPromoMessage('');
            try {
                await requestJson('/api/user/owner/promos', {
                    method: 'POST',
                    headers: authHeaders(),
                    body: JSON.stringify({
                        code,
                        amount,
                        maxUses: maxUsesEl?.value.trim() || null,
                        expiresHours: expiresEl?.value || null,
                        active: Boolean(activeEl?.checked),
                        requirements
                    })
                });
                setPromoMessage(`Promo code ${code} created ($${amount.toFixed(2)}).`, 'success');
                if (typeof showToast === 'function') showToast('Promo created', `${code} ($${amount.toFixed(2)}) is ready.`, { tone: 'success' });
                if (codeEl) codeEl.value = '';
                if (amountEl) amountEl.value = '';
                if (maxUsesEl) maxUsesEl.value = '';
                resetPromoRequirements();
            } catch (err) {
                if (handleUnauthorized(err)) return;
                setPromoMessage(err?.message || 'Could not create promo code.', 'error');
            } finally {
                promoCreateInFlight = false;
                if (submitBtn) { submitBtn.disabled = false; submitBtn.textContent = 'Create promo code'; }
            }
        });

        function setPromoMessage(text, tone) {
            const box = document.getElementById('promo-create-message');
            if (!box) return;
            box.textContent = text || '';
            box.className = `form-feedback${tone === 'error' ? ' is-error' : tone === 'success' ? ' is-success' : ''}`;
            box.hidden = !text;
            if (text && tone === 'error') box.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        }

        document.getElementById('owner-user-search-form')?.addEventListener('submit', (e) => {
            e.preventDefault();
            searchOwnerUsers(document.getElementById('owner-user-query')?.value || '');
        });

        // Toggling the status dropdown only reveals the reason field; nothing is sent
        // until the owner clicks "Apply to user".
        document.getElementById('owner-user-status')?.addEventListener('change', (e) => {
            const reasonField = document.getElementById('owner-status-reason-field');
            if (reasonField) reasonField.hidden = e.target.value === 'active';
            syncOwnerStatusField(e.target.value);
        });

        // Sub-tabs inside the user control card: Balance vs Moderation.
        document.querySelectorAll('.subtab').forEach((btn) => {
            btn.addEventListener('click', () => {
                const name = btn.dataset.subtab;
                document.querySelectorAll('.subtab').forEach((b) => {
                    const on = b.dataset.subtab === name;
                    b.classList.toggle('is-active', on);
                    b.setAttribute('aria-selected', String(on));
                });
                document.querySelectorAll('[data-subtab-panel]').forEach((panel) => {
                    panel.hidden = panel.dataset.subtabPanel !== name;
                });
            });
        });

        // "Sign out all sessions" for the selected user (moderation tab).
        document.getElementById('owner-revoke-sessions')?.addEventListener('click', async (e) => {
            const targetId = document.getElementById('owner-credit-user-id')?.value;
            if (!targetId) return;
            const btn = e.currentTarget;
            const original = btn.textContent;
            btn.disabled = true;
            btn.textContent = 'Signing out...';
            try {
                await requestJson(`/api/user/owner/users/${encodeURIComponent(targetId)}/revoke-sessions`, {
                    method: 'POST',
                    headers: authHeaders()
                });
                if (typeof showToast === 'function') showToast('Sessions revoked', 'The user has been signed out of all devices.', { tone: 'success' });
            } catch (err) {
                if (handleUnauthorized(err)) return;
                if (typeof showToast === 'function') showToast('Error', err?.message || 'Could not revoke sessions.', { tone: 'error' });
            } finally {
                btn.disabled = false;
                btn.textContent = original;
            }
        });

        document.getElementById('owner-credit-form')?.addEventListener('submit', async (e) => {
            e.preventDefault();
            if (ownerCreditInFlight) return;
            const targetId = document.getElementById('owner-credit-user-id')?.value;
            const action = document.getElementById('owner-credit-action')?.value || 'credit';
            const rawAmt = Number(document.getElementById('owner-credit-amount')?.value);
            const reason = document.getElementById('owner-credit-reason')?.value.trim() || '';
            const submitBtn = document.getElementById('owner-credit-submit');
            const activeSubtab = document.querySelector('.subtab.is-active')?.dataset.subtab || 'balance';

            if (!targetId) {
                setOwnerMessage('owner-credit-message', 'Select a user first.', 'error');
                return;
            }
            const hasAmount = Number.isFinite(rawAmt) && rawAmt > 0 && rawAmt <= 10000;
            // The Balance tab needs an amount; the Moderation tab does not (it only
            // changes the account status).
            if (activeSubtab === 'balance' && !hasAmount) {
                setOwnerMessage('owner-credit-message', 'Enter an amount between $0.01 and $10,000.', 'error');
                return;
            }
            if (Number.isFinite(rawAmt) && rawAmt > 10000) {
                setOwnerMessage('owner-credit-message', 'Enter an amount between $0.01 and $10,000.', 'error');
                return;
            }

            ownerCreditInFlight = true;
            if (submitBtn) { submitBtn.disabled = true; submitBtn.textContent = 'Applying...'; }
            setOwnerMessage('owner-credit-message', '');
            try {
                // Credit / deduct only when an amount was entered.
                if (hasAmount) {
                    const signedAmount = action === 'deduct' ? -rawAmt : rawAmt;
                    const res = await requestJson(`/api/user/owner/users/${encodeURIComponent(targetId)}/credit`, {
                        method: 'POST',
                        headers: authHeaders(),
                        body: JSON.stringify({ amount: signedAmount, reason })
                    });
                    setOwnerMessage('owner-credit-message', res.message || 'Balance updated.', 'success');
                    if (typeof showToast === 'function') showToast('Balance updated', res.message || 'User balance updated.', { tone: 'success' });
                    document.getElementById('owner-credit-amount').value = '';
                    document.getElementById('owner-credit-reason').value = '';
                }

                // Apply the account status only if the owner changed it from the user's
                // current status. Staged on the dropdown, committed here with "Apply to user".
                const statusSelect = document.getElementById('owner-user-status');
                const nextStatus = statusSelect?.value || ownerSelectedUserStatus;
                if (nextStatus !== ownerSelectedUserStatus) {
                    const statusReason = document.getElementById('owner-status-reason')?.value?.trim() || '';
                    try {
                        await requestJson(`/api/user/owner/users/${encodeURIComponent(targetId)}/status`, {
                            method: 'PATCH',
                            headers: { ...authHeaders(), 'Content-Type': 'application/json' },
                            body: JSON.stringify({ status: nextStatus, reason: statusReason })
                        });
                        ownerSelectedUserStatus = nextStatus;
                        const reasonInput = document.getElementById('owner-status-reason');
                        if (reasonInput) reasonInput.value = '';
                        if (typeof showToast === 'function') showToast('Status updated', `Account is now ${nextStatus.replace('_', ' ')}.`, { tone: 'success' });
                    } catch (statusErr) {
                        if (handleUnauthorized(statusErr)) return;
                        setOwnerMessage('owner-credit-message', statusErr?.message || 'Balance updated, but the status change failed.', 'error');
                    }
                }

                await searchOwnerUsers(document.getElementById('owner-user-query')?.value || '');
                refreshBalance();
            } catch (err) {
                if (handleUnauthorized(err)) return;
                setOwnerMessage('owner-credit-message', err?.message || 'Could not update user balance.', 'error');
            } finally {
                ownerCreditInFlight = false;
                if (submitBtn) {
                    submitBtn.disabled = !document.getElementById('owner-credit-user-id')?.value;
                    submitBtn.textContent = 'Apply to user';
                }
            }
        });

    loadOwnerOverview();
    searchOwnerUsers('');
}

async function loadOwnerOverview() {
    if (!profileState.isOwner) return;
    try {
        const data = await requestJson('/api/user/owner/overview', { headers: authHeaders(), cache: 'no-store' });
        const stats = data?.stats || {};
        const setTxt = (id, val) => { const el = document.getElementById(id); if (el) el.textContent = String(val ?? '--'); };
        setTxt('owner-stat-users', stats.totalUsers);
        setTxt('owner-stat-promos', stats.activePromos);
        setTxt('owner-stat-wagered', stats.totalWageredUsd ?? stats.totalWagered ?? 0);
        setTxt('owner-stat-withdrawals', stats.pendingWithdrawals);

        const limits = data?.gamblingLimits;
        if (limits) {
            const setVal = (id, val) => { const el = document.getElementById(id); if (el) el.value = val != null ? String(val) : ''; };
            setVal('owner-min-deposit', limits.minDeposit ?? 0);
            setVal('owner-min-withdrawal', limits.minWithdrawal ?? 0);
            setVal('owner-max-withdrawal', limits.maxWithdrawal ?? 0);
            setVal('owner-daily-limit', limits.dailyLimit ?? 0);
            setVal('owner-weekly-limit', limits.weeklyLimit ?? 0);
            setVal('owner-cooldown', limits.cooldownSeconds ?? 0);
        }

        const features = data?.siteFeatures || {};
        const featureMap = {
            'deposits': 'owner-feature-deposits',
            'withdrawals': 'owner-feature-withdrawals',
            'tipping': 'owner-feature-tipping',
            'referrals': 'owner-feature-referrals',
            'registration': 'owner-feature-registration'
        };
        for (const [featureName, elId] of Object.entries(featureMap)) {
            const el = document.getElementById(elId);
            if (el) el.checked = Boolean(features[featureName]);
        }

        // Render existing promo codes.
        const promoList = document.getElementById('promo-list');
        const promos = Array.isArray(data?.promos) ? data.promos : [];
        if (promoList) {
            promoList.replaceChildren();
            if (!promos.length) {
                promoList.innerHTML = '<div class="promo-list-empty">No promo codes yet. Create one above.</div>';
            } else {
                for (const p of promos) {
                    const card = document.createElement('div');
                    card.className = 'promo-list-item';
                    card.innerHTML = `
                        <div class="promo-list-code">
                            <strong>${escapeHtml(p.code)}</strong>
                            ${p.active ? '<span class="promo-badge promo-badge-active">Active</span>' : '<span class="promo-badge promo-badge-inactive">Inactive</span>'}
                        </div>
                        <div class="promo-list-meta">
                            <span>Reward: $${escapeHtml(String(p.amount ?? '0'))}</span>
                            ${p.maxUses != null ? `<span>Uses: ${escapeHtml(String(p.usesCount ?? 0))}/${escapeHtml(String(p.maxUses))}</span>` : ''}
                            <span>${escapeHtml(p.requirementLabels?.join(', ') || '')}</span>
                        </div>
                        <div class="promo-list-actions">
                            <label class="owner-switch" style="margin-right:8px">
                                <input type="checkbox" ${p.active ? 'checked' : ''} data-promo-active="${p.id}">
                                <span class="owner-switch-track" aria-hidden="true"></span>
                            </label>
                            <button type="button" class="button button-ghost" data-promo-delete="${p.id}" title="Delete">Delete</button>
                        </div>
                    `;
                    const activeInput = card.querySelector(`input[data-promo-active="${p.id}"]`);
                    const deleteBtn = card.querySelector(`button[data-promo-delete="${p.id}"]`);
                    activeInput.addEventListener('change', async (e) => {
                        const pid = e.currentTarget.getAttribute('data-promo-active');
                        const active = e.currentTarget.checked;
                        // Optimistic: flip the badge the instant the switch is clicked, so the
                        // status reads correctly without waiting on a network round-trip or a
                        // full overview reload (which also refetched adjustments and felt slow).
                        const badge = card.querySelector('.promo-badge');
                        const paintBadge = (on) => {
                            if (!badge) return;
                            badge.textContent = on ? 'Active' : 'Inactive';
                            badge.classList.toggle('promo-badge-active', on);
                            badge.classList.toggle('promo-badge-inactive', !on);
                        };
                        paintBadge(active);
                        activeInput.disabled = true;
                        try {
                            // `requestJson` throws on any non-2xx, so a resolved promise is
                            // success. The route returns the updated promo object (not
                            // `{ ok }`), so read the authoritative flag from it when present.
                            const res = await requestJson(`/api/user/owner/promos/${encodeURIComponent(pid)}`, {
                                method: 'PATCH',
                                headers: { ...authHeaders(), 'Content-Type': 'application/json' },
                                body: JSON.stringify({ active })
                            });
                            const confirmed = res && typeof res.active === 'boolean' ? res.active : active;
                            paintBadge(confirmed);
                            if (typeof showToast === 'function') showToast('Promo updated', `${confirmed ? 'Active' : 'Inactive'}.`, { tone: 'success' });
                        } catch (err) {
                            // Revert the optimistic flip so the switch and badge match the server.
                            paintBadge(!active);
                            activeInput.checked = !active;
                            if (handleUnauthorized(err)) return;
                            if (typeof showToast === 'function') showToast('Error', err?.message || 'Could not update promo.', { tone: 'error' });
                        } finally {
                            activeInput.disabled = false;
                        }
                    });
                    deleteBtn.addEventListener('click', async () => {
                        if (!confirm(`Delete promo code "${escapeHtml(p.code)}"?`)) return;
                        try {
                            const res = await requestJson(`/api/user/owner/promos/${encodeURIComponent(p.id)}`, {
                                method: 'DELETE',
                                headers: authHeaders()
                            });
                            if (res?.ok) {
                                if (typeof showToast === 'function') showToast('Deleted', `"${escapeHtml(p.code)}" removed.`, { tone: 'success' });
                                // Remove the card in place instead of refetching the whole overview.
                                card.remove();
                                if (promoList && !promoList.children.length) {
                                    promoList.innerHTML = '<div class="promo-list-empty">No promo codes yet. Create one above.</div>';
                                }
                            }
                        } catch (err) {
                            if (handleUnauthorized(err)) return;
                            if (typeof showToast === 'function') showToast('Error', err?.message || 'Could not delete promo.', { tone: 'error' });
                        }
                    });
                    promoList.appendChild(card);
                }
            }
        }

        // Render recent balance adjustments (credit grants / removals), paged.
        try {
            const adjData = await requestJson('/api/user/owner/adjustments', { headers: authHeaders(), cache: 'no-store' });
            ownerAdjustmentsState.all = Array.isArray(adjData?.adjustments) ? adjData.adjustments : [];
            ownerAdjustmentsState.page = 0;
            renderOwnerAdjustments();
        } catch (adjErr) {
            if (!handleUnauthorized(adjErr)) {
                const adjMsg = document.getElementById('owner-adjustments-message');
                if (adjMsg) {
                    adjMsg.hidden = false;
                    adjMsg.textContent = adjErr?.message || 'Could not load adjustments.';
                    adjMsg.className = 'form-feedback is-error';
                }
            }
        }

    } catch (err) {
        if (!handleUnauthorized(err)) {
            setOwnerMessage('owner-gambling-message', err?.message || 'Could not load owner overview.', 'error');
        }
    }
}

/**
 * Paints one page of the recent balance adjustments and its pager.
 *
 * The list is capped at `pageSize` rows; the pager walks through the rest. Called
 * after a load and whenever the reader turns a page.
 */
function renderOwnerAdjustments() {
    const adjList = document.getElementById('owner-adjustments-list');
    if (!adjList) return;
    const all = ownerAdjustmentsState.all;
    const size = ownerAdjustmentsState.pageSize;
    const pageCount = Math.max(1, Math.ceil(all.length / size));
    if (ownerAdjustmentsState.page >= pageCount) ownerAdjustmentsState.page = pageCount - 1;
    if (ownerAdjustmentsState.page < 0) ownerAdjustmentsState.page = 0;
    const start = ownerAdjustmentsState.page * size;
    const pageItems = all.slice(start, start + size);

    adjList.replaceChildren();
    if (!all.length) {
        adjList.innerHTML = '<div class="promo-list-empty">No balance adjustments yet.</div>';
    } else {
        for (const a of pageItems) {
            const item = document.createElement('div');
            item.className = 'promo-list-item';
            const sign = Number(a.amount) < 0 ? '-' : '+';
            const who = a.username || a.displayName || `User #${a.userId}`;
            const reason = a.reason
                ? `<span class="adj-reason">${escapeHtml(a.reason)}</span>`
                : '';
            item.innerHTML = `
                <div class="promo-list-code">
                    <strong>${escapeHtml(who)}</strong>
                    <span class="promo-badge ${Number(a.amount) < 0 ? 'promo-badge-inactive' : 'promo-badge-active'}">${escapeHtml(a.actor)}</span>
                </div>
                <div class="promo-list-meta">
                    <span class="adj-amount ${Number(a.amount) < 0 ? 'is-negative' : 'is-positive'}">${sign}$${escapeHtml(String(Math.abs(Number(a.amount ?? 0)).toFixed(2)))}</span>
                    ${reason}
                    <span class="adj-time">${escapeHtml(formatDateTime(a.createdAt))}</span>
                </div>
            `;
            adjList.appendChild(item);
        }
    }

    // Pager controls.
    const pager = document.getElementById('owner-adjustments-pager');
    if (!pager) return;
    pager.replaceChildren();
    if (pageCount <= 1) {
        pager.hidden = true;
        return;
    }
    pager.hidden = false;
    const prev = document.createElement('button');
    prev.type = 'button';
    prev.className = 'pager-btn';
    prev.textContent = '← Prev';
    prev.disabled = ownerAdjustmentsState.page === 0;
    prev.addEventListener('click', () => {
        ownerAdjustmentsState.page -= 1;
        renderOwnerAdjustments();
    });
    const label = document.createElement('span');
    label.className = 'pager-label';
    label.textContent = `Page ${ownerAdjustmentsState.page + 1} of ${pageCount}`;
    const next = document.createElement('button');
    next.type = 'button';
    next.className = 'pager-btn';
    next.textContent = 'Next →';
    next.disabled = ownerAdjustmentsState.page >= pageCount - 1;
    next.addEventListener('click', () => {
        ownerAdjustmentsState.page += 1;
        renderOwnerAdjustments();
    });
    pager.append(prev, label, next);
}

/** Reflects the selected account status on the status field (dot + tint). */
function syncOwnerStatusField(status) {
    const field = document.getElementById('owner-status-field');
    if (field) field.dataset.status = status || 'active';
}

async function searchOwnerUsers(query) {
    if (!profileState.isOwner) return;
    const list = document.getElementById('owner-users-list');
    if (!list) return;
    try {
        const data = await requestJson(`/api/user/owner/users?q=${encodeURIComponent(String(query || '').trim())}`, {
            headers: authHeaders(),
            cache: 'no-store'
        });
        const users = Array.isArray(data?.users) ? data.users : [];
        list.replaceChildren();
        if (!users.length) {
            list.innerHTML = '<p class="owner-empty">No matching accounts found.</p>';
            return;
        }
        for (const u of users) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'owner-user-item';
            const statusDisplay = u.accountStatus || 'active';
            const statusLabel = statusDisplay.replace('_', ' ');
            const statusBadge = statusDisplay !== 'active'
                ? ` <span class="promo-badge ${statusDisplay === 'banned' ? 'promo-badge-inactive' : 'promo-badge-active'}">${escapeHtml(statusLabel)}</span>`
                : '';
            btn.innerHTML = `
                <span class="owner-user-name">${escapeHtml(u.username || u.displayName || `User #${u.id}`)}${u.isOwner ? ' <em>Owner</em>' : ''}${statusBadge}</span>
                <span class="owner-user-email">${escapeHtml(u.email || '')}</span>
                <strong class="owner-user-bal">${formatBalance(u.balance)}</strong>
            `;
            btn.addEventListener('click', () => {
                list.querySelectorAll('.owner-user-item').forEach((el) => el.classList.remove('is-selected'));
                btn.classList.add('is-selected');
                const idInput = document.getElementById('owner-credit-user-id');
                const label = document.getElementById('owner-selected-user');
                const submit = document.getElementById('owner-credit-submit');
                if (idInput) idInput.value = String(u.id);
                if (label) label.textContent = `Selected: ${u.username || u.email} (${formatBalance(u.balance)})`;
                if (submit) submit.disabled = false;
                const revokeBtn = document.getElementById('owner-revoke-sessions');
                if (revokeBtn) revokeBtn.disabled = false;
                // Update the account status dropdown for the selected user. This only
                // stages the status; it is applied when the owner clicks "Apply to user".
                const statusSelect = document.getElementById('owner-user-status');
                if (statusSelect) {
                    statusSelect.disabled = false;
                    statusSelect.value = u.accountStatus || 'active';
                }
                ownerSelectedUserStatus = u.accountStatus || 'active';
                syncOwnerStatusField(u.accountStatus || 'active');
                const reasonInput = document.getElementById('owner-status-reason');
                if (reasonInput) reasonInput.value = '';
                const reasonField = document.getElementById('owner-status-reason-field');
                if (reasonField) reasonField.hidden = (u.accountStatus || 'active') === 'active';
            });
            list.appendChild(btn);
        }
    } catch (err) {
        if (!handleUnauthorized(err)) {
            list.innerHTML = `<p class="owner-empty">${escapeHtml(err?.message || 'Could not load users.')}</p>`;
        }
    }
}

/**
 * Puts the cursor on the passkey card in the settings section.
 *
 * A card and not a switch, and that is the whole point: two-factor authentication here is done
 * entirely with passkeys, so there is nothing to toggle. A switch in that position that said
 * "Enable" would be a control that could not do what it claimed, and a reader who pressed it would
 * conclude their account was more secure than it was.
 *
 * The account tab is selected first because the card lives on it, so arriving with only the
 * cursor moved would leave the focus on something the reader cannot see.
 */
function focusPasskeyCard() {
    for (const tab of document.querySelectorAll('[data-account-tab]')) {
        const on = tab.dataset.accountTab === 'settings';
        tab.setAttribute('aria-selected', String(on));
        tab.classList.toggle('is-active', on);
        if (on) tab.tabIndex = 0;
        else tab.tabIndex = -1;
    }
    for (const panel of document.querySelectorAll('[data-account-panel]')) {
        panel.hidden = panel.dataset.accountPanel !== 'settings';
    }
    // Checked before it is scrolled to. On a browser with no WebAuthn the card is hidden, and
    // scrolling to a hidden element looks like the page jumped for no reason -- and the reader
    // is left looking at a section that says nothing about the control they pressed.
    const card = document.getElementById('passkey-card');
    if (!card || card.hidden) return;
    card.focus();
    card.scrollIntoView({ block: 'nearest' });
}

/**
 * How many rows the activity panel shows.
 *
 * Three rather than five: the panel sits above the fold on the account page, and the complete
 * record is the history section directly below. Every row beyond three pushes the sections the
 * reader actually came for further down, and a list that grew to forty rows would be a second
 * history with its own pagination problem.
 */
const LIVE_ACTIVITY_ROWS = 3;
const TIP_MINIMUM_USD = 1;

/**
 * Paints the recent-activity panel from the live payload.
 *
 * Takes the two lists the payload already carries rather than asking for them again. A second
 * fetch would be the same data over the wire several times a minute, forever, to render a panel
 * that is on screen for as long as the page is open.
 *
 * Deposits first, then withdrawals, each newest first, because those are the two movements a
 * reader is waiting on -- a deposit that has not landed and a withdrawal that has not arrived.
 * An empty panel is left hidden rather than shown with a dash: "no recent activity" is not a
 * useful thing to put on a page above the fold.
 */
function renderLiveActivity(deposits, withdrawals) {
    const section = document.querySelector('.account-activity');
    const list = document.getElementById('activity-list');
    if (!section || !list) return;

    // Tagged rather than merged blind, because a deposit and a withdrawal arrive from different
    // queries with different columns and only `created_at` is common to both. Newest first across
    // the two together, since a deposit that has not landed and a withdrawal that has not arrived
    // are the two movements a reader is actually waiting on.
    const rows = [...(deposits || []).map((entry) => ({ kind: 'Deposit', ...entry })),
        ...(withdrawals || []).map((entry) => ({ kind: 'Withdrawal', ...entry }))]
        .sort((a, b) => new Date(b.created_at) - new Date(a.created_at));

    // Capped here rather than in the payload. The panel sits above the fold and the complete
    // record is the history section below, so every row past the cap is a transaction pushed
    // further down for a list that has no way to see the rest of it.
    const shown = rows.slice(0, LIVE_ACTIVITY_ROWS);

    // Repainted on every update rather than only when something changed, because the rows carry
    // "x minutes ago" and a list whose timestamps freeze reads as stale.
    section.hidden = shown.length === 0;
    list.replaceChildren();
    for (const entry of shown) {
        const item = document.createElement('li');
        item.className = 'activity-row';

        const text = document.createElement('div');
        text.className = 'activity-text';
        const kind = document.createElement('span');
        kind.className = 'activity-kind';
        kind.textContent = entry.asset_code ? `${entry.kind} · ${entry.asset_code}` : entry.kind;
        text.append(kind);

        const meta = document.createElement('div');
        meta.className = 'activity-meta';
        const amount = Number(entry.amount || 0);
        const sign = entry.kind === 'Deposit' ? '+' : '−';
        const amountEl = document.createElement('span');
        amountEl.className = 'activity-amount';
        amountEl.textContent = `${sign}${formatBalance(amount)} ${entry.currency_code || 'USD'}`;
        amountEl.style.color = entry.kind === 'Deposit' ? 'var(--success)' : 'var(--danger)';
        const when = document.createElement('span');
        when.className = 'activity-when';
        when.textContent = formatTimeAgo(entry.created_at);
        meta.append(amountEl, when);

        item.append(text, meta);
        list.append(item);
    }

    // The way past the cap. It appears once the list is actually capped -- a reader with three
    // transactions should not be invited to a page listing three.
    const more = document.getElementById('activity-more');
    if (more) more.hidden = shown.length < LIVE_ACTIVITY_ROWS;
}

/**
 * Wires the wallet settings dialog: its trigger, its close control, and the two display
 * preferences inside it.
 *
 * `showModal` rather than a class toggle. Two behaviours come free with a real dialog and would
 * each have to be reimplemented otherwise: Escape closes it, and the page behind it is inert to
 * the keyboard and the screen reader, so nothing behind can be tabbed to while the dialog is up.
 *
 * Returns early when the dialog is not on the page, which is most pages -- the panel lives on the
 * account page and the lobby, and not on the home page or the sign-in card. Early rather
 * than throwing, because its absence is a fact about the page rather than a fault.
 */
function walletSettingsToggle(id, label, note, icon) {
    return [
        '        <label class="wallet-toggle-row">',
        '            <span class="wallet-toggle-icon" aria-hidden="true">' + icon + '</span>',
        '            <span class="wallet-toggle-copy">',
        '                <span class="wallet-toggle-name">' + label + '</span>',
        '                <span class="wallet-toggle-note">' + note + '</span>',
        '            </span>',
        '            <span class="toggle-switch wallet-toggle-control">',
        '                <input type="checkbox" id="' + id + '" aria-label="' + label + '">',
        '                <span class="toggle-slider" aria-hidden="true"></span>',
        '            </span>',
        '        </label>'
    ].join('\n');
}

/**
 * One dialog, rebuilt for every page that has money on it.
 *
 * Three groups instead of one flat list: the cashier's defaults, how balances are drawn, and
 * the two switches that change what a withdrawal costs you. The actions are pinned to the
 * bottom of the panel rather than trailing the content, so on a phone they are reachable
 * without scrolling past every setting first.
 */
const WALLET_SETTINGS_MARKUP = [
    '<form class="dialog-panel wallet-settings-panel" id="wallet-settings" novalidate>',
    '    <header class="wallet-settings-head">',
    '        <span class="wallet-settings-mark" aria-hidden="true">',
    '            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="6" width="18" height="13" rx="3"/><path d="M3 10h18"/><path d="M16.5 14.5h1.5"/></svg>',
    '        </span>',
    '        <div class="wallet-settings-heading">',
    '            <p class="wallet-settings-eyebrow">Wallet</p>',
    '            <h2 id="wallet-settings-title">Wallet settings</h2>',
    '        </div>',
    '        <button type="button" class="icon-button wallet-settings-close" id="wallet-settings-close" data-close="wallet-settings-dialog" aria-label="Close wallet settings">',
    '            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>',
    '        </button>',
    '    </header>',
    '    <p class="wallet-settings-lead">What the cashier opens on, and how your balances read. Nothing here moves money.</p>',
    '    <div class="wallet-settings-body">',
    '        <section class="wallet-settings-section" aria-labelledby="wallet-settings-defaults-title">',
    '            <div class="wallet-settings-section-head">',
    '                <h3 class="wallet-settings-section-title" id="wallet-settings-defaults-title">Cashier defaults</h3>',
    '                <span class="wallet-settings-section-note">Pre-filled when you deposit or withdraw</span>',
    '            </div>',
    '            <div class="wallet-settings-grid">',
    '                <div class="wallet-field">',
    '                    <label class="wallet-field-label" for="wallet-default-deposit-coin">Deposit coin</label>',
    '                    <dark-select id="wallet-default-deposit-coin" placeholder="Select coin"></dark-select>',
    '                </div>',
    '                <div class="wallet-field">',
    '                    <label class="wallet-field-label" for="wallet-default-withdraw-coin">Withdrawal coin</label>',
    '                    <dark-select id="wallet-default-withdraw-coin" placeholder="Select coin"></dark-select>',
    '                </div>',
    '                <div class="wallet-field">',
    '                    <label class="wallet-field-label" for="wallet-default-network">Network</label>',
    '                    <dark-select id="wallet-default-network" placeholder="Select coin first" disabled></dark-select>',
    '                </div>',
    '            </div>',
    '            <div class="wallet-settings-rows">',
    walletSettingsToggle('wallet-auto-copy', 'Auto-copy deposit address', 'Put the address on your clipboard as soon as it loads.', '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><rect x="9" y="9" width="12" height="12" rx="2.5"/><path d="M15 5.5A2.5 2.5 0 0 0 12.5 3H5.5A2.5 2.5 0 0 0 3 5.5v7A2.5 2.5 0 0 0 5.5 15"/></svg>'),
    '            </div>',
    '        </section>',
    '        <section class="wallet-settings-section" aria-labelledby="wallet-settings-display-title">',
    '            <div class="wallet-settings-section-head">',
    '                <h3 class="wallet-settings-section-title" id="wallet-settings-display-title">Your balance</h3>',
    '            </div>',
    '            <div class="wallet-settings-rows">',
    walletSettingsToggle('wallet-hide-zero', 'Hide empty balances', 'Only list coins you actually hold.', '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7z"/><path d="M4 4l16 16"/></svg>'),
    walletSettingsToggle('wallet-show-fiat', 'Show USD value', 'Read balances in dollars instead of coin units.', '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 2v20M17 6.5c0-2-2.2-3.5-5-3.5S7 4.5 7 6.5 9.2 10 12 10s5 1.5 5 3.5S14.8 17 12 17s-5-1.5-5-3.5"/></svg>'),
    '            </div>',
    '        </section>',
    '        <section class="wallet-settings-section" aria-labelledby="wallet-settings-safety-title">',
    '            <div class="wallet-settings-section-head">',
    '                <h3 class="wallet-settings-section-title" id="wallet-settings-safety-title">Sound &amp; safety</h3>',
    '            </div>',
    '            <div class="wallet-settings-rows">',
    walletSettingsToggle('wallet-sounds', 'Sounds', 'Play a tone when money arrives or leaves.', '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M11 5 6 9H3v6h3l5 4V5z"/><path d="M15.5 8.5a5 5 0 0 1 0 7M18.5 5.5a9 9 0 0 1 0 13"/></svg>'),
    walletSettingsToggle('wallet-require-withdrawal-code', 'Require a withdrawal code', 'Ask for a 6-digit email code before every withdrawal.', '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><rect x="4" y="10" width="16" height="11" rx="2.5"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/></svg>'),
    '            </div>',
    '        </section>',
    '    </div>',
    '    <footer class="wallet-settings-foot">',
    '        <p class="wallet-setting-status" id="wallet-settings-status" role="status" aria-live="polite"></p>',
    '        <div class="wallet-settings-actions">',
    '            <button type="button" class="button button-light" data-close="wallet-settings-dialog">Cancel</button>',
    '            <button class="button button-accent" type="submit" id="wallet-settings-save">Save settings</button>',
    '        </div>',
    '    </footer>',
    '</form>'
].join('\n');

/**
 * Makes sure every page has the same wallet-settings dialog.
 *
 * The dialog used to be hand-written on six pages and they drifted: only the account page had the
 * coin defaults, the referral page had no Save target, and the fairness page had a Wallet settings
 * button pointing at a dialog that did not exist. Writing it once here means a page cannot offer a
 * control it does not have, and a new page gets the whole dialog by including app.js.
 */
function walletUiAllowed() {
    const body = document.body;
    if (!body) return false;
    // Money lives on the account page, the casino and the landing page. A legal document, a
    // receipt or the sign-in card has no balance to show, so it has no balance controls and
    // no wallet dialog either -- the dialog used to be injected on any page with an account
    // menu, which meant Terms offered a wallet that the page could not act on.
    return body.dataset.page === 'casino' || body.classList.contains('account-page');
}

function ensureWalletSettingsDialog() {
    if (!walletUiAllowed()) return null;
    const existing = document.getElementById('wallet-settings-dialog');
    if (existing?.dataset.walletSettingsReady === '1') return existing;
    let dialog = existing;
    if (!dialog) {
        // The sign-in page is its own document with no account menu and no balance panel. It has
        // nothing to open this dialog, and adding one there would put a second close control on
        // the page the whole sign-in design exists to keep free of dismissible chrome.
        if (!document.getElementById('account-menu-panel') && !document.getElementById('wallet-settings-open')) {
            return null;
        }
        dialog = document.createElement('dialog');
        dialog.id = 'wallet-settings-dialog';
        document.body.append(dialog);
    }
    dialog.className = 'dialog dialog-settings';
    dialog.setAttribute('aria-labelledby', 'wallet-settings-title');
    dialog.innerHTML = WALLET_SETTINGS_MARKUP;
    dialog.dataset.walletSettingsReady = '1';
    return dialog;
}

/** Opens the one dialog, from whichever entry point the page has. */
function openWalletSettingsDialog() {
    const dialog = ensureWalletSettingsDialog();
    if (!dialog) return;
    closeBalancePanel();
    closeAccountMenu();
    paintWalletSettings();
    paintWalletDefaults();
    if (!dialog.open) dialog.showModal();
}

function initWalletSettings() {
    if (!walletUiAllowed()) return;
    const dialog = ensureWalletSettingsDialog();
    if (getSessionToken()) loadWalletSettingsFromServer();

    // The balance-panel button is static and gets a direct listener, which also keeps the
    // static frontend check able to see that something answers it.
    const trigger = document.getElementById('wallet-settings-open');
    if (trigger && !trigger.dataset.walletSettingsBound) {
        trigger.dataset.walletSettingsBound = '1';
        trigger.addEventListener('click', openWalletSettingsDialog);
    }

    // Delegated for the account menu: it rebuilds its own rows by id, so a listener attached to
    // the row that shipped in the markup is lost the first time that menu is normalised.
    if (!document.documentElement.dataset.walletSettingsDelegated) {
        document.documentElement.dataset.walletSettingsDelegated = '1';
        document.addEventListener('click', (event) => {
            const hit = event.target instanceof Element
                ? event.target.closest('#account-menu-wallet-settings')
                : null;
            if (!hit) return;
            openWalletSettingsDialog();
        });
    }

    if (!dialog || dialog.dataset.walletSettingsBound === '1') return;
    dialog.dataset.walletSettingsBound = '1';

    dialog.querySelector('#wallet-settings-close')?.addEventListener('click', () => dialog.close());

    // The backdrop. \`event.target === dialog\` is the standard test for "the scrim, not the
    // content" -- a click inside the panel never has the dialog as its target, because the panel
    // is its own child and the event retargets to whatever was actually hit.
    dialog.addEventListener('click', (event) => {
        if (event.target === dialog) dialog.close();
    });

    // Submitted through the form rather than the button, so Enter in a switch saves as well as
    // clicking the button.
    dialog.querySelector('#wallet-settings')?.addEventListener('submit', (event) => {
        event.preventDefault();
        saveWalletSettings();
    });
}

/**
 * The confirmation used when turning off the withdrawal code. Kept as a dialog rather than a
 * \`confirm()\` call so it is styled like the rest of the wallet and can be dismissed with Escape.
 */
function showConfirmDialog(title, message, { confirmLabel = 'Disable', cancelLabel = 'Keep enabled' } = {}) {
    return new Promise((resolve) => {
        const dialog = document.createElement('dialog');
        dialog.className = 'dialog dialog-info';
        dialog.innerHTML = [
            '<div class="dialog-panel">',
            '    <div class="dialog-heading">',
            '        <h2>' + escapeHtml(title) + '</h2>',
            '        <button type="button" class="icon-button" aria-label="Close">&times;</button>',
            '    </div>',
            '    <div class="dialog-body">',
            '        <p>' + escapeHtml(message) + '</p>',
            '    </div>',
            '    <div class="dialog-actions">',
            '        <button type="button" class="button button-light" data-action="cancel">' + escapeHtml(cancelLabel) + '</button>',
            '        <button type="button" class="button button-accent" data-action="ok">' + escapeHtml(confirmLabel) + '</button>',
            '    </div>',
            '</div>'
        ].join('');
        document.body.appendChild(dialog);
        dialog.showModal();
        let settled = false;
        const finish = (accepted) => {
            if (settled) return;
            settled = true;
            if (dialog.open) dialog.close();
            dialog.remove();
            resolve(accepted);
        };
        dialog.querySelector('.icon-button')?.addEventListener('click', () => finish(false));
        dialog.querySelector('[data-action="cancel"]')?.addEventListener('click', () => finish(false));
        dialog.querySelector('[data-action="ok"]')?.addEventListener('click', () => finish(true));
        dialog.addEventListener('close', () => finish(false));
    });
}

// Expose necessary functions and state globally for other scripts
if (typeof window !== 'undefined') {
    window.AppUtils = {
        requestJson,
        authHeaders,
        formatBalance,
        getSessionToken,
    };
    window.accountState = accountState;
    window.refreshBalance = refreshBalance;
}

/**
 * Puts the settings switches where the stored preferences say they should be.
 *
 * Named `paintWalletSettings` because it is called on open rather than once at load: a preference
 * changed in another tab, or by a write that failed here, left the switches showing something that
 * was not true, and the whole point of an open dialog is that it shows the current state.
 */
function paintWalletSettings() {
    // Paint the cached values first so the dialog never opens on invented defaults while the
    // request is in flight, then let the server answer replace them below.
    const cached = readWalletSettings();
    const showFiat = document.getElementById('wallet-show-fiat');
    if (showFiat) showFiat.checked = cached.showFiatValues;
    const hideZero = document.getElementById('wallet-hide-zero');
    if (hideZero) hideZero.checked = cached.hideEmptyBalances;
    const requireWithdrawalCode = document.getElementById('wallet-require-withdrawal-code');
    if (requireWithdrawalCode) {
        requireWithdrawalCode.checked = cached.requireWithdrawalCode;
        requireWithdrawalCode.dataset.savedChecked = String(cached.requireWithdrawalCode);
    }
    const sounds = document.getElementById('wallet-sounds');
    if (sounds) sounds.checked = cached.sounds;
    const status = document.getElementById('wallet-settings-status');
    if (status) {
        status.textContent = '';
        status.classList.remove('is-error', 'is-warning');
    }

    // Then read the account so a preference changed in another tab, or a write that failed
    // here, cannot leave the controls showing something that is not true.
    loadWalletSettingsFromServer();
}

async function loadWalletSettingsFromServer() {
    const token = getSessionToken();
    if (!token) return;

    const showFiat = document.getElementById('wallet-show-fiat');
    const hideZero = document.getElementById('wallet-hide-zero');
    const requireWithdrawalCode = document.getElementById('wallet-require-withdrawal-code');
    const sounds = document.getElementById('wallet-sounds');

    try {
        const response = await requestJson('/api/user/wallet-settings', {
            headers: authHeaders()
        });
        if (showFiat && typeof response.showFiatValues === 'boolean') showFiat.checked = response.showFiatValues;
        if (hideZero && typeof response.hideEmptyBalances === 'boolean') hideZero.checked = response.hideEmptyBalances;
        if (requireWithdrawalCode && typeof response.requireWithdrawalCode === 'boolean') {
            requireWithdrawalCode.checked = response.requireWithdrawalCode;
            requireWithdrawalCode.dataset.savedChecked = String(response.requireWithdrawalCode);
        }
        if (sounds && typeof response.sounds === 'boolean') sounds.checked = response.sounds;
        applyWalletDefaults(response);

        const existing = readWalletSettings();
        const settings = {
            showFiatValues: typeof response.showFiatValues === 'boolean' ? response.showFiatValues : existing.showFiatValues,
            hideEmptyBalances: typeof response.hideEmptyBalances === 'boolean' ? response.hideEmptyBalances : existing.hideEmptyBalances,
            sounds: typeof response.sounds === 'boolean' ? response.sounds : existing.sounds,
            requireWithdrawalCode: typeof response.requireWithdrawalCode === 'boolean' ? response.requireWithdrawalCode : existing.requireWithdrawalCode
        };
        writeWalletSettings(settings);
        walletSettingsLoadedToken = token;

        if (Array.isArray(lastRenderedCoins) && document.getElementById('coin-list')) {
            renderCoinList(lastRenderedCoins);
        }
    } catch (err) {
        console.warn('Failed to load wallet settings from server:', err);
        // Fall back to localStorage defaults
        const settings = readWalletSettings();
        if (showFiat) showFiat.checked = settings.showFiatValues;
        if (hideZero) hideZero.checked = settings.hideEmptyBalances;
        if (requireWithdrawalCode) {
            requireWithdrawalCode.checked = settings.requireWithdrawalCode !== false;
            requireWithdrawalCode.dataset.savedChecked = String(requireWithdrawalCode.checked);
        }
        if (sounds) sounds.checked = settings.sounds;
    }
}

/**
 * Saves the settings and closes the dialog.
 *
 * The dialog has a Save button rather than saving on change, because a preference that applies the
 * instant it is pressed cannot be pressed and then looked at: the list repaints underneath while
 * the control is still under the pointer. With a Save, the reader changes both switches, sees
 * both, and commits once.
 */
async function saveWalletSettings() {
    const status = document.getElementById('wallet-settings-status');
    if (!getSessionToken()) {
        if (status) status.textContent = 'Sign in to save wallet settings.';
        return;
    }

    const showFiat = document.getElementById('wallet-show-fiat');
    const hideZero = document.getElementById('wallet-hide-zero');
    const requireWithdrawalCode = document.getElementById('wallet-require-withdrawal-code');
    const sounds = document.getElementById('wallet-sounds');
    const depositSelect = document.getElementById('wallet-default-deposit-coin');
    const withdrawSelect = document.getElementById('wallet-default-withdraw-coin');
    const networkSelect = document.getElementById('wallet-default-network');
    const autoCopy = document.getElementById('wallet-auto-copy');
    const hasDefaults = Boolean(depositSelect);
    const previous = readWalletSettings();
    const previousDefaults = { ...walletDefaults };

    const next = {
        showFiatValues: showFiat ? showFiat.checked : previous.showFiatValues,
        hideEmptyBalances: hideZero ? hideZero.checked : previous.hideEmptyBalances,
        sounds: sounds ? sounds.checked : previous.sounds,
        requireWithdrawalCode: requireWithdrawalCode ? requireWithdrawalCode.checked : previous.requireWithdrawalCode
    };

    // Turning the withdrawal code off is a security change, so it is confirmed before anything is
    // written. Cancelling leaves the switch on and the rest of the form untouched -- a Save that
    // silently saves half the form after a cancelled confirmation is worse than not saving.
    if (!next.requireWithdrawalCode && previous.requireWithdrawalCode) {
        const confirmed = await showConfirmDialog(
            'Disable Withdrawal Code',
            'Turning off the withdrawal code means you can withdraw without a 6-digit email code. ' +
            'Are you sure you want to disable this security feature?'
        );
        if (!confirmed) {
            if (requireWithdrawalCode) requireWithdrawalCode.checked = true;
            if (status) {
                status.textContent = 'Not saved. The withdrawal code stays on.';
                status.classList.remove('is-error');
                status.classList.add('is-warning');
            }
            return;
        }
    }

    const nextDefaults = hasDefaults
        ? {
            depositCoin: depositSelect.value || '',
            withdrawCoin: withdrawSelect ? (withdrawSelect.value || '') : '',
            network: networkSelect && depositSelect.value ? (networkSelect.value || '') : '',
            autoCopy: autoCopy ? autoCopy.checked === true : false
        }
        : null;

    const parts = [];
    if (next.showFiatValues !== previous.showFiatValues) {
        parts.push(next.showFiatValues
            ? 'each coin beside its USD value'
            : 'each coin beside its own quantity, coin amounts only');
    }
    if (next.hideEmptyBalances !== previous.hideEmptyBalances) {
        parts.push(next.hideEmptyBalances
            ? 'only coins you hold something of'
            : 'every coin this account deals in');
    }
    if (next.requireWithdrawalCode !== previous.requireWithdrawalCode) {
        parts.push(next.requireWithdrawalCode
            ? 'require a 6-digit code for every withdrawal'
            : 'withdraw without a confirmation code');
    }
    if (next.sounds !== previous.sounds) {
        parts.push(next.sounds ? 'sounds on for money moves' : 'sounds off for money moves');
    }
    if (nextDefaults) {
        const coinLabel = (code) => (code ? (getCurrencyMeta(code).label || code) : 'no default');
        if (nextDefaults.depositCoin !== previousDefaults.depositCoin) {
            parts.push('deposits open on ' + coinLabel(nextDefaults.depositCoin));
        }
        if (nextDefaults.withdrawCoin !== previousDefaults.withdrawCoin) {
            parts.push('withdrawals open on ' + coinLabel(nextDefaults.withdrawCoin));
        }
        if (nextDefaults.network !== previousDefaults.network && nextDefaults.network) {
            parts.push('the ' + nextDefaults.network + ' network');
        }
        if (nextDefaults.autoCopy !== previousDefaults.autoCopy) {
            parts.push(nextDefaults.autoCopy ? 'deposit addresses copied automatically' : 'deposit addresses not copied automatically');
        }
    }

    const saveButton = document.getElementById('wallet-settings-save');
    const savedLabel = saveButton ? saveButton.textContent : '';
    if (saveButton) { saveButton.disabled = true; saveButton.textContent = 'Saving\\u2026'; }
    if (status) {
        status.classList.remove('is-error', 'is-warning');
        status.textContent = 'Saving\\u2026';
    }

    try {
        const response = await requestJson('/api/user/wallet-settings', {
            method: 'PATCH',
            headers: authHeaders(),
            body: JSON.stringify({
                showFiatValues: next.showFiatValues,
                hideEmptyBalances: next.hideEmptyBalances,
                sounds: next.sounds,
                requireWithdrawalCode: next.requireWithdrawalCode,
                ...(hasDefaults ? {
                    defaultDepositCoin: nextDefaults.depositCoin || null,
                    defaultWithdrawCoin: nextDefaults.withdrawCoin || null,
                    defaultNetwork: nextDefaults.network || null,
                    autoCopyAddress: nextDefaults.autoCopy
                } : {})
            })
        });

        // The server's answer is the truth the controls are repainted from. Applying only what
        // was sent would leave a control showing a value the database rejected.
        const stored = {
            showFiatValues: typeof response.showFiatValues === 'boolean' ? response.showFiatValues : next.showFiatValues,
            hideEmptyBalances: typeof response.hideEmptyBalances === 'boolean' ? response.hideEmptyBalances : next.hideEmptyBalances,
            sounds: typeof response.sounds === 'boolean' ? response.sounds : next.sounds,
            requireWithdrawalCode: typeof response.requireWithdrawalCode === 'boolean' ? response.requireWithdrawalCode : next.requireWithdrawalCode
        };
        writeWalletSettings(stored);
        if (showFiat) showFiat.checked = stored.showFiatValues;
        if (hideZero) hideZero.checked = stored.hideEmptyBalances;
        if (sounds) sounds.checked = stored.sounds;
        if (requireWithdrawalCode) {
            requireWithdrawalCode.checked = stored.requireWithdrawalCode;
            requireWithdrawalCode.dataset.savedChecked = String(stored.requireWithdrawalCode);
        }
        applyWalletDefaults(response);
        if (hasDefaults) paintWalletDefaults();

        if (status) {
            status.classList.remove('is-error', 'is-warning');
            status.textContent = parts.length ? 'Saved. ' + parts.join(', ') + '.' : 'Saved. Nothing changed.';
        }
        refreshBalance();
    } catch (err) {
        // Restore every control to the last stored value. A dialog that keeps a switch the server
        // rejected looks like it saved, and the next open would silently disagree with it.
        if (showFiat) showFiat.checked = previous.showFiatValues;
        if (hideZero) hideZero.checked = previous.hideEmptyBalances;
        if (sounds) sounds.checked = previous.sounds;
        if (requireWithdrawalCode) {
            requireWithdrawalCode.checked = previous.requireWithdrawalCode;
            requireWithdrawalCode.dataset.savedChecked = String(previous.requireWithdrawalCode);
        }
        Object.assign(walletDefaults, previousDefaults);
        writeWalletDefaults();
        if (hasDefaults) paintWalletDefaults();
        if (status) {
            status.classList.add('is-error');
            status.textContent = 'Could not save. Check your connection and try again.';
        }
        console.warn('Failed to save wallet settings to server:', err);
    } finally {
        if (saveButton) { saveButton.disabled = false; saveButton.textContent = savedLabel || 'Save settings'; }
    }
}

/**
 * Opens and closes the balance popover.
 *
 * The panel is a dialog rather than a menu because it holds a heading, a table and a settings
 * button -- a menu is for a list of commands, and treating this as one gets the arrow-key
 * behaviour wrong for content that is not a list of commands.
 */
/**
 * Turns the balance panel into the wallet menu, keeping the nodes the rest of the app holds on
 * to. The freshness paragraph and the coin list are moved rather than rebuilt, because their
 * references were cached when the script loaded and replacing them would silently kill the
 * "updated just now" line and the next balance paint.
 */
function ensureWalletPanelLayout() {
    const panel = document.getElementById('balance-panel');
    if (!panel || panel.dataset.walletMenuReady === '1') return;
    const list = document.getElementById('coin-list');
    const settings = document.getElementById('wallet-settings-open');
    if (!list || !settings) return;

    const title = document.createElement('h3');
    title.className = 'visually-hidden';
    title.id = 'balance-panel-title';
    title.textContent = 'Wallet balances';
    panel.setAttribute('aria-labelledby', title.id);

    const listTitle = document.getElementById('coin-list-title');
    if (listTitle) listTitle.className = 'visually-hidden';

    const freshness = document.getElementById('account-freshness');
    if (freshness) freshness.classList.add('visually-hidden');

    settings.className = 'wallet-menu-settings';
    settings.replaceChildren('Wallet settings');

    panel.replaceChildren(title);
    if (listTitle) panel.append(listTitle);
    panel.append(list);
    if (freshness) panel.append(freshness);
    panel.append(settings);
    panel.dataset.walletMenuReady = '1';
}

function wireBalanceCluster() {
    ensureWalletPanelLayout();
    const trigger = document.getElementById('balance-trigger');
    const panel = document.getElementById('balance-panel');
    const popover = document.getElementById('balance-popover');
    if (!trigger || !panel || !popover) return;

    const open = () => {
        announceHeaderPopover('balance');
        cancelAnimateHide(panel);
        panel.hidden = false;
        trigger.setAttribute('aria-expanded', 'true');
        document.addEventListener('pointerdown', onOutside, true);
        document.addEventListener('keydown', onKey);
        refreshBalance();
    };
    const close = () => {
        if (panel.hidden && !panel.classList.contains('is-closing')) return;
        trigger.setAttribute('aria-expanded', 'false');
        document.removeEventListener('pointerdown', onOutside, true);
        document.removeEventListener('keydown', onKey);
        animateHide(panel);
    };
    const onOutside = (event) => {
        if (!popover.contains(event.target)) close();
    };
    // Escape, because a dialog that cannot be dismissed from the keyboard is not a dialog.
    const onKey = (event) => {
        if (event.key !== 'Escape') return;
        close();
        trigger.focus();
    };

    closeOnOtherHeaderPopover('balance', close);

    // The pill opens the balance panel it names, not the cashier. The header's Wallet
    // button is the deposit shortcut; sending this control there as well left the panel
    // unreachable from the only control that points at it (`aria-controls="balance-panel"`),
    // so the coin list, the settings button and the deposit list inside it were dead UI.
    trigger.addEventListener('click', () => {
        panel.hidden ? open() : close();
    });

    // The two preferences, both client-side and both about how the list above reads rather than
    // about money. A preference you cannot see the effect of is a preference you cannot set, which
    // is why they sit here rather than in a settings page.
    //
    // "Show fiat value" is not a currency picker. There is no exchange rate anywhere in this
    // application, so a picker could only reprint a dollar figure in another currency's symbol and
    // announce the conversion as though it had happened. What this switch does is choose between
    // two readings of the same holding.
    const fiatToggle = document.getElementById('wallet-show-fiat');
    if (fiatToggle) {
        fiatToggle.checked = isUsdValuePreferred();
        fiatToggle.addEventListener('change', () => {
            setUsdValuePreferred(fiatToggle.checked);
            // Repainted through a fresh read rather than by re-rendering the cached rows, because
            // the coin amounts themselves do not change and only their labels do.
            refreshBalance();
        });
    }
    const zerosToggle = document.getElementById('wallet-hide-zero');
    if (zerosToggle) {
        zerosToggle.checked = isZeroBalanceHidden();
        zerosToggle.addEventListener('change', () => {
            try {
                window.localStorage.setItem('hoodbits:hide-zeros', zerosToggle.checked ? '1' : '0');
            } catch {
                // Applied for this visit either way; nothing to report.
            }
            refreshBalance();
        });
    }

}

async function refreshBalance(options = {}) {
    const token = getSessionToken();
    if (!token) return;

    try {
        const balancePromise = requestJson('/api/user/balance', {
            headers: { Authorization: `Bearer ${token}` }
        });
        if (walletSettingsLoadedToken !== token) {
            await loadWalletSettingsFromServer();
        }
        const data = await balancePromise;
        accountState.coins = Array.isArray(data.coins) ? data.coins : [];
        applyBalance(data.balance, data.demoBalance);
        balanceChangedAt = Date.now();
        paintBalanceFreshness(true);
        if (typeof updateCashierBalance === 'function') updateCashierBalance();
        if (typeof refreshCashierWithdrawSources === 'function') refreshCashierWithdrawSources();
        // The coins come from the same answer, so the list and the figures are one reading of the
        // account rather than two moments in time.
        renderCoinList(accountState.coins);
        // The casino page reads the selection and the playable balance from the header state.
        // Announcing the completed read lets an open game repaint without a reload.
        window.dispatchEvent(new CustomEvent('wallet:balance-changed', {
            detail: { currency: walletCoinSelection.coin }
        }));
        if (typeof fetchCashierDepositOptions === 'function') {
            fetchCashierDepositOptions().catch(() => {});
        }
    } catch (error) {
        if (handleUnauthorized(error)) return;
        if (!options.silent) showPageMessage(error.message);
    }
}

/** Shows the withdrawable balance and keeps the "withdraw all" button honest. */
function syncWithdrawBalance() {
    const balance = accountState.balance;
    const button = document.getElementById('withdraw-max');
    if (!button) return;

    if (!Number.isFinite(balance)) {
        button.disabled = true;
    } else {
        // Nothing to withdraw, or not enough to clear the provider's floor.
        const minimum = withdrawState.options?.minimumUsd ?? 0;
        button.disabled = balance < minimum || balance <= 0;
    }

    const amount = document.getElementById('withdraw-amount');
    // The balance is the real ceiling; the provider's cap applies on top of it. Whichever
    // is lower is what the box will actually accept, so it is the one shown as max. Bounded
    // from the provider's cap alone when the balance is still unknown, so a failed balance
    // request cannot leave the input with no upper limit at all.
    const providerMaximum = withdrawState.options?.maximumUsd;
    const ceiling = Number.isFinite(providerMaximum)
        ? (Number.isFinite(balance) ? Math.min(balance, providerMaximum) : providerMaximum)
        : balance;
    if (Number.isFinite(ceiling)) amount.max = String(ceiling);
    updateWithdrawAmountHint();

    // Update the new balance display in the header
    const balanceDisplay = document.getElementById('withdraw-balance-display');
    if (balanceDisplay) {
        balanceDisplay.textContent = Number.isFinite(balance) ? formatBalance(balance) : '$0.00';
    }

    const inlineAvailable = document.getElementById('withdraw-available-inline');
    if (inlineAvailable) {
        inlineAvailable.textContent = Number.isFinite(balance) ? formatBalance(balance) : '$0.00';
    }

    // Update cashier modal's withdraw available amount
    const cashierAvailable = document.getElementById('cashier-withdraw-available');
    if (cashierAvailable) {
        cashierAvailable.textContent = Number.isFinite(balance) ? `Available: ${formatBalance(balance)}` : 'Available: $0.00';
    }
}

/** States the range that actually applies, including what is left in the balance. */
function updateWithdrawAmountHint() {
    const options = withdrawState.options;
    if (!options) return;
    const balance = accountState.balance;
    const providerMaximum = options.maximumUsd;
    const ceiling = Number.isFinite(balance) ? Math.min(balance, providerMaximum) : providerMaximum;

    const parts = [`Minimum ${formatBalance(options.minimumUsd)}`];
    if (Number.isFinite(providerMaximum)) {
        // A balance below the provider's own cap is the limit that actually bites, so
        // saying "maximum $5,000" to someone holding $12 would just be misleading.
        parts.push(Number.isFinite(balance) && balance < providerMaximum
            ? `Maximum ${formatBalance(ceiling)}, your available balance`
            : `Maximum ${formatBalance(providerMaximum)}`);
    }
    setHint('withdraw-amount-hint', `${parts.join('. ')}.`);

    // When the provider refused to report its per-network floors, that $1.00 is this app's own
    // rule and not something the provider has agreed to accept. A crypto request under the
    // provider's real floor would then be refused after the user committed to it, so the
    // unconfirmed state is stated next to the number rather than left to be discovered.
    const notice = document.getElementById('withdraw-minimum-unconfirmed');
    if (!notice) return;
    const confirmed = options.limitsSource?.minimumsConfirmed;
    const relevant = withdrawState.method === 'crypto' && confirmed === false;
    notice.hidden = !relevant;
    if (relevant) {
        notice.textContent = 'This is our own minimum. Crypto payouts are normally limited to a ' +
            'higher amount by the payment provider, and we cannot read that limit right now, so ' +
            'a small crypto request may be refused.';
    }
}

/* --------------------------------------------------------------- deposits */

/**
 * Runs the money action a hash asks for, once, on arrival.
 *
 * The header's account menu is on every page but the money dialogs are not, so a page without
 * them sends the visitor here to run the action (`openDeposits` and `openWithdrawal`). Landing
 * on the account page with the dialog still shut would ask for one more tap to finish what the
 * button they pressed already said, so the hash carries which one it was.
 *
 * The hash is dropped with `replaceState` before the dialog opens, so a refresh reopens the
 * page rather than the dialog, and the browser's back button still goes back where it came
 * from. A hash that is not one of these two is left alone: `#profile-settings` and `#history`
 * are real anchors on this page and the browser handles them.
 */
function openMoneyActionFromHash() {
    const action = window.location.hash.slice(1);
    if (action !== 'add-funds' && action !== 'withdraw') return;
    if (!getSessionToken()) return;
    window.history.replaceState(null, '', window.location.pathname + window.location.search);
    if (action === 'add-funds') openDeposits();
    else openWithdrawal();
}

/**
 * Opens one of the three wallet ends.
 *
 * Each is its own modal. The Tip case used to fall through to the deposit branch, which meant the
 * third tab opened the first dialog: the strip said Tip, the panel said Wallet, and the form
 * underneath was the deposit one. A tab that opens the wrong panel is worse than a tab that does
 * nothing, because it looks like it worked.
 */
function openWallet(target, options = {}) {
    if (target === 'withdraw') openWithdrawal();
    else if (target === 'tip') openTipDialog();
    else openDeposits(options);
}

/* ------------------------------------------------------------------- cashier */

/**
 * The cashier is the first place a deposit address or withdrawal destination could be
 * painted. The server already refuses the money movement, but the page should never show
 * an address to an unverified player and then explain the refusal afterwards. This check
 * runs before the dialog is revealed or any address request is made.
 */
async function ensureVerifiedForCashier() {
    const token = getSessionToken();
    if (!token) return false;
    try {
        const response = await fetch('/api/user/kyc', {
            headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
            credentials: 'same-origin',
            cache: 'no-store'
        });
        if (!response.ok) return true; // Let the normal session/error paths explain a failed read.
        const data = await response.json();
        if (data.status === 'verified') return true;
        if (window.HoodbitsKyc?.prompt) {
            window.HoodbitsKyc.prompt(data.status || 'unverified');
        } else {
            window.location.assign('/verify');
        }
        if (typeof showToast === 'function') {
            showToast('Verification required', 'Verify your identity before using the cashier.', { tone: 'info' });
        }
        return false;
    } catch {
        // A network error must not hide a legitimate cashier forever; the server still gates it.
        return true;
    }
}

/** Opens the unified cashier dialog with the specified tab. */
async function openCashier(target, options = {}) {
    if (!getSessionToken()) {
        // The cashier needs a session; sending them to the sign-in page is the whole answer.
        // Opening the account dialog here was the other half of the old pop-up behaviour.
        if (window.HoodbitsSession) {
            window.HoodbitsSession.goToLogin(window.HoodbitsSession.currentReturnPath());
        } else {
            window.location.replace('/identity/u/login');
        }
        return;
    }
    // Refresh feature flags live so disabled features are detected without a page reload.
    await refreshSiteFeatureGating();
    // Refresh account status live so a frozen/banned account is gated without a reload.
    await initAccountStatus();
    applyAccountStatusGating();
    if (target === 'deposit' || target === 'withdraw') {
        if (!(await ensureVerifiedForCashier())) return;
    }
    const cashierDialog = document.getElementById('cashier-dialog');
    if (!cashierDialog) return;
    ensureWalletDepositUI();
    const accountStatus = accountStatusState.status || 'active';
    if (accountStatus === 'banned') {
        if (typeof showToast === 'function') {
            showToast('Account disabled', 'This account is banned and cannot use the wallet.', { tone: 'error' });
        }
        return;
    }
    // If the requested tab is hidden (feature disabled or restricted account),
    // still open the dialog but notify the user and fall back to the first
    // available tab.
    let effectiveTarget = target;
    const feature = cashierTabFeatures[target];
    const targetTab = cashierDialog.querySelector(`.cashier-tab[data-cashier-tab="${target}"]`);
    if (!targetTab || targetTab.hidden) {
        if (feature && !isFeatureEnabled(feature) && typeof showToast === 'function') {
            const label = target.charAt(0).toUpperCase() + target.slice(1);
            showToast(`${label} disabled`, `${label} is currently disabled by the site operator.`, { tone: 'info' });
        }
        const firstAvailable = [...cashierDialog.querySelectorAll('.cashier-tab')].find((b) => !b.hidden);
        if (!firstAvailable) {
            if (typeof showToast === 'function') {
                showToast('Wallet unavailable', 'No wallet actions are currently available on this account.', { tone: 'info' });
            }
            return;
        }
        effectiveTarget = firstAvailable.dataset.cashierTab;
    }
    const wasOpen = cashierDialog.open;
    if (typeof cancelAnimateHide === 'function') cancelAnimateHide(cashierDialog);
    // Reset all panels first
    resetCashierForms();
    // Show the target tab and reveal the dialog immediately so opening feels instant
    switchCashierTab(effectiveTarget);
    if (!cashierDialog.open) cashierDialog.showModal();
    if (!wasOpen) {
        // The panel is a scroll container on a phone. Reopening it after the last visit used to
        // keep that scroll position, and focusing the first field then scrolled the coin and
        // network selectors up under the sticky tabs before the user ever saw them.
        for (const panel of cashierDialog.querySelectorAll('.cashier-tabpanel')) panel.scrollTop = 0;
        switchCashierTab(effectiveTarget, { focus: true });
    }
    await loadCashierTab(effectiveTarget);
}

/** Loads whatever the given tab needs to be usable. */
/* ------------------------------------------------------- deposit pause gate */

/*
 * A paused deposit is a notice, not a form.
 *
 * Responsible-gaming self-exclusion refuses the deposit on the server, but the panel used
 * to keep rendering the coin picker, the permanent address and the incoming-deposit list,
 * so a paused player could read a deposit address as though sending to it would credit.
 * The state is fetched whenever the deposit tab loads, which is also what made the notice
 * vanish on a tab switch or a re-open: it lived only in the last error message.
 */
const cashierDepositPause = { active: false, until: null };

function ensureCashierDepositPauseNotice() {
    const panel = document.getElementById('cashier-panel-deposit');
    if (!panel) return null;
    let notice = document.getElementById('cashier-deposit-paused');
    if (notice) return notice;
    notice = document.createElement('div');
    notice.id = 'cashier-deposit-paused';
    notice.className = 'cashier-deposit-paused';
    notice.hidden = true;
    notice.innerHTML = `
        <span class="cashier-deposit-paused-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
                <circle cx="12" cy="12" r="9"></circle><path d="M12 7v5l3 2"></path>
            </svg>
        </span>
        <div class="cashier-deposit-paused-copy">
            <strong>Deposits are paused</strong>
            <p id="cashier-deposit-paused-text"></p>
            <p class="cashier-deposit-paused-note">Placing a bet is paused for the same period. Your balance and withdrawals are unaffected.</p>
            <a class="button button-quiet cashier-deposit-paused-link" href="/account/limits">Account &rarr; Limits</a>
        </div>`;
    panel.prepend(notice);
    return notice;
}

function applyCashierDepositPause() {
    const panel = document.getElementById('cashier-panel-deposit');
    if (!panel) return;
    const paused = cashierDepositPause.active === true;
    panel.classList.toggle('is-deposit-paused', paused);
    const notice = ensureCashierDepositPauseNotice();
    if (!notice) return;
    notice.hidden = !paused;
    if (!paused) return;
    const until = cashierDepositPause.until ? new Date(cashierDepositPause.until) : null;
    const when = until && Number.isFinite(until.getTime()) ? until.toLocaleString() : 'the end of your pause';
    const text = document.getElementById('cashier-deposit-paused-text');
    if (text) {
        text.textContent = `Deposits are paused until ${when}. You can lift it from Account \u2192 Limits once that time has passed.`;
    }
}

async function loadCashierDepositGate() {
    if (!getSessionToken()) {
        cashierDepositPause.active = false;
        applyCashierDepositPause();
        return;
    }
    try {
        const snapshot = await requestJson('/api/user/limits', { headers: authHeaders(), cache: 'no-store' });
        const exclusion = snapshot && snapshot.selfExclusion;
        cashierDepositPause.active = Boolean(exclusion && exclusion.active && exclusion.until);
        cashierDepositPause.until = exclusion && exclusion.until ? exclusion.until : null;
    } catch (err) {
        // The server refuses the deposit either way; keep the last known state rather than
        // flashing the form back on for a blip in a read-only request.
        console.warn('Could not read responsible-gaming limits:', err);
    }
    applyCashierDepositPause();
}

async function loadCashierTab(target) {
    if (target === 'deposit') {
        await loadCashierDepositGate();
        if (cashierDepositPause.active) {
            updateCashierBalance();
            return;
        }
        await Promise.all([loadCashierDepositOptions(), syncCashierLinkedWallet()]);
        showExistingCashierAddressIfAny();
        loadCashierDepositHistory();
    } else if (target === 'withdraw') {
        await loadCashierWithdrawalOptions();
        loadCashierWithdrawalHistory();
        refreshBalance();
    } else if (target === 'tip') {
        syncCashierTipBalance();
    } else if (target === 'redeem') {
        // Redeem reads no catalogue; refresh the balance so the code can be judged against funds.
        refreshBalance();
        setupCashierRedeem();
    }
    // Update balance display
    updateCashierBalance();
}

/** Switches the active tab in the cashier dialog. */
function switchCashierTab(target, { focus = false } = {}) {
    const cashierDialog = document.getElementById('cashier-dialog');
    if (!cashierDialog) return;
    // Update tab buttons
    cashierDialog.querySelectorAll('.cashier-tab').forEach((btn) => {
        const isActive = btn.dataset.cashierTab === target;
        btn.classList.toggle('is-active', isActive);
        btn.setAttribute('aria-selected', String(isActive));
        // Roving tabindex: only the active tab is in the page's tab order, and the arrow keys
        // move between the rest. Without this every tab is a separate stop.
        btn.tabIndex = isActive ? 0 : -1;
    });
    // Update tab panels
    cashierDialog.querySelectorAll('.cashier-tabpanel').forEach((panel) => {
        const isActive = panel.id === `cashier-panel-${target}`;
        panel.hidden = !isActive;
        if (isActive) panel.classList.add('is-active');
        else panel.classList.remove('is-active');
    });
    // When the dialog is first opened, land the cursor on the first control in the panel.
    // Switching tabs by click or arrow key leaves focus on the tab itself.
    if (focus) {
        const activePanel = cashierDialog.querySelector(`#cashier-panel-${target}`);
        const firstInput = activePanel?.querySelector('input:not([type="hidden"]), select, dark-select');
        // Keep the field in the tab order without letting the browser scroll the panel to it;
        // the panel is reset to the top when the cashier opens.
        if (firstInput) firstInput.focus({ preventScroll: true });
    }
}

/**
 * Hides the tab buttons and panels of disabled features, so disabled feature
 * UI is not accessible at all: no tab, no form, no entry point.
 */
function applySiteFeatureGating() {
    const cashierDialog = document.getElementById('cashier-dialog');
    if (cashierDialog) {
        for (const btn of cashierDialog.querySelectorAll('.cashier-tab')) {
            const feature = cashierTabFeatures[btn.dataset.cashierTab];
            if (feature && !isFeatureEnabled(feature)) {
                btn.hidden = true;
                btn.setAttribute('aria-hidden', 'true');
            } else {
                btn.hidden = false;
            }
        }
        for (const panel of cashierDialog.querySelectorAll('.cashier-tabpanel')) {
            const name = panel.id.replace(/^cashier-panel-/, '');
            const feature = cashierTabFeatures[name];
            if (feature && !isFeatureEnabled(feature)) {
                panel.hidden = true;
            }
        }
        // If the currently active tab belongs to a disabled feature, switch to the first visible tab.
        const activeBtn = cashierDialog.querySelector('.cashier-tab.is-active');
        if (activeBtn && activeBtn.hidden) {
            const firstVisible = [...cashierDialog.querySelectorAll('.cashier-tab')].find((b) => !b.hidden);
            if (firstVisible) {
                switchCashierTab(firstVisible.dataset.cashierTab);
            }
        }
    }
    // Account-status gating runs after feature gating so a restricted account's
    // hidden tabs are not re-shown by the feature pass above.
    applyAccountStatusGating();
}

/**
 * Hides the deposit/tip/redeem tabs while the account is frozen or under
 * investigation, and hides every tab when the account is banned.
 *
 * A restricted user may still withdraw a positive balance, so the Withdraw tab
 * is the one that stays. Runs after `applySiteFeatureGating` so it has the final
 * say on which tabs are visible.
 */
function applyAccountStatusGating() {
    const cashierDialog = document.getElementById('cashier-dialog');
    if (!cashierDialog) return;
    const status = accountStatusState.status || 'active';
    const restricted = status === 'frozen' || status === 'under_investigation';
    const banned = status === 'banned';

    for (const btn of cashierDialog.querySelectorAll('.cashier-tab')) {
        const name = btn.dataset.cashierTab;
        const hide = banned || (restricted && name !== 'withdraw');
        if (hide) {
            btn.hidden = true;
            btn.setAttribute('aria-hidden', 'true');
        }
    }
    for (const panel of cashierDialog.querySelectorAll('.cashier-tabpanel')) {
        const name = panel.id.replace(/^cashier-panel-/, '');
        const hide = banned || (restricted && name !== 'withdraw');
        if (hide) panel.hidden = true;
    }

    // If the active tab just became hidden, move to the first one still visible.
    const activeBtn = cashierDialog.querySelector('.cashier-tab.is-active');
    if (activeBtn && activeBtn.hidden) {
        const firstVisible = [...cashierDialog.querySelectorAll('.cashier-tab')].find((b) => !b.hidden);
        if (firstVisible) switchCashierTab(firstVisible.dataset.cashierTab);
    }
}

/**
 * Fetches the live site feature flags and applies the gating. Safe to call
 * on every page load; it is a no-op while signed out.
 */
async function initSiteFeatureGating() {
    if (!getSessionToken()) return;
    try {
        const data = await requestJson('/api/user/site-features', {
            headers: authHeaders(),
            cache: 'no-store'
        });
        const features = (data && typeof data === 'object' && !Array.isArray(data))
            ? data
            : (data && typeof data === 'object' && Array.isArray(data.features) ? data.features : null);
        if (features) {
            for (const [name, enabled] of Object.entries(features)) {
                if (Object.prototype.hasOwnProperty.call(siteFeatureState, name)) {
                    siteFeatureState[name] = Boolean(enabled);
                }
            }
        }
    } catch (err) {
        console.warn('Could not load site features:', err);
    }
    applySiteFeatureGating();
}

/**
 * Re-fetches site feature flags from the server and applies gating immediately.
 * Called from openCashier so disabled features are detected in real time
 * without requiring a page reload.
 */
async function refreshSiteFeatureGating() {
    if (!getSessionToken()) return;
    try {
        const data = await requestJson('/api/user/site-features', {
            headers: authHeaders(),
            cache: 'no-store'
        });
        const features = (data && typeof data === 'object' && !Array.isArray(data))
            ? data
            : (data && typeof data === 'object' && Array.isArray(data.features) ? data.features : null);
        if (features) {
            for (const [name, enabled] of Object.entries(features)) {
                if (Object.prototype.hasOwnProperty.call(siteFeatureState, name)) {
                    siteFeatureState[name] = Boolean(enabled);
                }
            }
        }
    } catch (err) {
        console.warn('Could not refresh site features:', err);
    }
    applySiteFeatureGating();
}

/** Resets all cashier forms to their initial state. */
function resetCashierForms() {
    ensureWalletDepositUI();
    // Reset deposit form
    const depositForm = document.getElementById('cashier-deposit-form');
    if (depositForm) depositForm.reset();
    // Reset withdraw form
    const withdrawForm = document.getElementById('cashier-withdraw-form');
    if (withdrawForm) withdrawForm.reset();
    // Reset tip form
    const tipForm = document.getElementById('cashier-tip-form');
    if (tipForm) tipForm.reset();
    // Reset redeem form
    const redeemForm = document.getElementById('cashier-redeem-form');
    if (redeemForm) redeemForm.reset();
    // Clear messages
    for (const id of [
        'cashier-deposit-message',
        'cashier-withdraw-message',
        'cashier-tip-message',
        'cashier-redeem-message'
    ]) {
        const el = document.getElementById(id);
        if (el) { el.textContent = ''; el.hidden = true; el.classList.remove('is-error', 'is-success'); }
    }
    // Hide address sections
    const addrSection = document.getElementById('cashier-deposit-address-section');
    if (addrSection) addrSection.hidden = true;
    const qrSection = document.getElementById('cashier-deposit-qr');
    if (qrSection) qrSection.hidden = true;
    // Reset submit buttons
    const withdrawSubmit = document.getElementById('cashier-withdraw-submit');
    if (withdrawSubmit) withdrawSubmit.disabled = false;
    const tipSubmit = document.getElementById('cashier-tip-submit');
    if (tipSubmit) tipSubmit.disabled = false;
    // Hide confirm sections
    const withdrawConfirm = document.getElementById('cashier-withdraw-confirm');
    if (withdrawConfirm) withdrawConfirm.hidden = true;
    const withdrawEntry = document.getElementById('cashier-withdraw-entry');
    if (withdrawEntry) withdrawEntry.hidden = false;
    const withdrawSummary = document.getElementById('cashier-withdraw-summary');
    if (withdrawSummary) { withdrawSummary.hidden = true; withdrawSummary.replaceChildren(); }
    // Hide fine print
    const finePrint = document.getElementById('cashier-deposit-fine-print');
    if (finePrint) { finePrint.hidden = true; finePrint.textContent = ''; }
    resetWalletDepositUi();
}

/** Updates every balance display on the page: the cashier dialog header, the deposit panel,
 *  the withdraw available figure, and the header cluster. Call after any balance change so the
 *  figures cannot drift out of step. */
function updateCashierBalance() {
    const balance = accountState.balance;
    const shown = Number.isFinite(balance) ? formatBalance(balance) : '$0.00';

    const headerEl = document.getElementById('cashier-balance-amount');
    if (headerEl) headerEl.textContent = shown;

    const withdrawAvailable = document.getElementById('cashier-withdraw-available');
    if (withdrawAvailable) {
        const srcAsset = cashierWithdrawState?.sourceAsset || 'USD';
        if (srcAsset !== 'USD' && Array.isArray(accountState.coins)) {
            const held = accountState.coins.find((c) => String(c.symbol || '').toUpperCase() === srcAsset);
            if (held) {
                const fiatStr = Number.isFinite(Number(held.fiatAmount)) ? ` (${formatBalance(Number(held.fiatAmount))})` : '';
                withdrawAvailable.textContent = `Available: ${formatCoinAmount(held.amount)} ${srcAsset}${fiatStr}`;
            } else {
                withdrawAvailable.textContent = `Available: ${shown}`;
            }
        } else {
            withdrawAvailable.textContent = `Available: ${shown}`;
        }
    }

    const tipAvailable = document.getElementById('cashier-tip-available');
    if (tipAvailable) tipAvailable.textContent = `Available: ${shown}`;
}

/* ------------------------------------------------------------------- cashier deposit */

const cashierDepositState = {
    currency: '',
    network: '',
    address: '',
    qrDataUrl: '',
    existingAddresses: null,
    assets: [],
    ownerToken: '',
    hasQr: false,
    requiresMemo: false,
    minimums: {},
    appMinimumUsd: 1,
    maximumUsd: 10000,
    /** The last address auto-copied, so a repaint does not copy it again. */
    lastAutoCopied: ''
};

const PERMANENT_DEPOSIT_NOTICE = 'Permanent address for your account — never expires. Minimum deposit: $1.00 USD (any amount at or above minimum is credited automatically).';

/* --------------------------------------------------- browser-wallet deposits */

/**
 * EVM chains a browser wallet can sign for, with the token contracts the cashier
 * knows. Only chains the provider lists as a single network are offered: a
 * permanent address belongs to one chain, so signing against a guessed network is
 * how a deposit gets sent to the wrong place. Native coins and single-chain tokens
 * are safe; multi-network tokens stay on the address/QR path.
 */
const WALLET_CHAINS = {
    ethereum: {
        chainId: '0x1',
        name: 'Ethereum',
        nativeSymbols: ['ETH'],
        nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
        rpcUrls: ['https://ethereum-rpc.publicnode.com'],
        explorer: 'https://etherscan.io',
        tokens: {
            USDC: { address: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', decimals: 6 },
            USDT: { address: '0xdAC17F958D2ee523a2206206994597C13D831ec7', decimals: 6 }
        }
    },
    bsc: {
        chainId: '0x38',
        name: 'BNB Smart Chain',
        nativeSymbols: ['BNB'],
        nativeCurrency: { name: 'BNB', symbol: 'BNB', decimals: 18 },
        rpcUrls: ['https://bsc-dataseed.binance.org'],
        explorer: 'https://bscscan.com',
        tokens: {
            USDC: { address: '0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d', decimals: 18 },
            USDT: { address: '0x55d398326f99059fF775485246999027B3197955', decimals: 18 }
        }
    },
    polygon: {
        chainId: '0x89',
        name: 'Polygon',
        nativeSymbols: ['POL', 'MATIC'],
        nativeCurrency: { name: 'POL', symbol: 'POL', decimals: 18 },
        rpcUrls: ['https://polygon-rpc.com'],
        explorer: 'https://polygonscan.com',
        tokens: {
            USDC: { address: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359', decimals: 6 },
            USDT: { address: '0xc2132D05D31c914a87C6611C10748AEb04B58e8F', decimals: 6 }
        }
    },
    avalanche: {
        chainId: '0xa86a',
        name: 'Avalanche C-Chain',
        nativeSymbols: ['AVAX'],
        nativeCurrency: { name: 'AVAX', symbol: 'AVAX', decimals: 18 },
        rpcUrls: ['https://api.avax.network/ext/bc/C/rpc'],
        explorer: 'https://snowtrace.io',
        tokens: {}
    }
};

const cashierWalletState = {
    method: 'address',
    address: '',
    chainId: '',
    balanceRaw: 0n,
    quote: null,
    quoteSeq: 0,
    sending: false,
    preparing: false,
    review: null,
    lastTxHash: '',
    linked: false,
    // The address saved in Account → Settings. It is shown in the cashier immediately
    // after linking, independently of whether a browser extension is connected in this tab.
    linkedAddress: '',
    // The extension this dialog is actually talking to. `window.ethereum` is whichever wallet
    // won the injection race, which is not necessarily the one the player connected on the
    // Settings page; resolving once and remembering it keeps every later call -- chain id,
    // sending, account and chain events -- on the same wallet.
    provider: null,
    listenersBound: false,
    listenerProvider: null
};

const EVM_ADDRESS_PATTERN = /^0x[a-fA-F0-9]{40}$/;

/**
 * The browser wallet the deposit dialog should talk to.
 *
 * Settings discovers wallets through EIP-6963, and a wallet can be connected there without
 * owning `window.ethereum` at all (or with a different extension owning it). The cashier used
 * to test `window.ethereum` alone, so a wallet that was connected on the account page read as
 * disconnected here and the wallet deposit UI never opened. This resolves the same set of
 * providers Settings uses, preferring an explicit choice, then the legacy global, then the
 * first announced wallet.
 */
function cashierWalletProvider() {
    const remembered = cashierWalletState.provider;
    if (remembered && typeof remembered.request === 'function') return remembered;
    const legacy = window.ethereum;
    if (legacy && typeof legacy.request === 'function') return legacy;
    const announced = evmWalletProviders();
    return announced.length > 0 ? announced[0].provider : null;
}

/**
 * The linked wallet address, but only when an EVM wallet can actually sign for it.
 *
 * Account → Settings accepts Solana addresses too, and one linked there is a perfectly valid
 * account link. It is not a signer for this panel, which builds EVM transactions; treating it
 * as a connected wallet promised a flow that could never complete.
 */
function linkedEvmWalletAddress() {
    const address = String(cashierWalletState.linkedAddress || '');
    return EVM_ADDRESS_PATTERN.test(address) ? address : '';
}

function ensureWalletDepositUI() {
    const form = document.getElementById('cashier-deposit-form');
    if (!form || document.getElementById('cashier-deposit-methods')) return;
    const anchor = document.getElementById('cashier-deposit-qr')
        || document.getElementById('cashier-deposit-address-section');

    const methods = document.createElement('div');
    methods.id = 'cashier-deposit-methods';
    methods.className = 'cashier-deposit-methods';
    methods.innerHTML = `
        <button type="button" class="cashier-deposit-method is-active" data-deposit-method="address" aria-pressed="true">
            <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><path d="M14 14h3v3h-3zM19 19h2v2h-2zM14 20h2v1h-2z"/></svg>
            <span><strong>Address or QR</strong><small>Send from any wallet or exchange</small></span>
        </button>
        <button type="button" class="cashier-deposit-method" data-deposit-method="wallet" aria-pressed="false">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7.5A2.5 2.5 0 0 1 6.5 5H18a2 2 0 0 1 2 2v1h-7.5a3.5 3.5 0 0 0 0 7H20v2a2 2 0 0 1-2 2H6.5A2.5 2.5 0 0 1 4 16.5v-9Z"/><path d="M21 10v4h-6.5a2 2 0 0 1 0-4H21Z"/></svg>
            <span><strong>Pay from wallet</strong><small>Connect, sign, and send in one step</small></span>
        </button>`;

    const panel = document.createElement('div');
    panel.id = 'cashier-wallet-panel';
    panel.className = 'cashier-wallet-panel';
    panel.hidden = true;
    panel.innerHTML = `
        <div class="cashier-wallet-hero">
            <span class="cashier-wallet-mark" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M4 7.5A2.5 2.5 0 0 1 6.5 5H18a2 2 0 0 1 2 2v1h-7.5a3.5 3.5 0 0 0 0 7H20v2a2 2 0 0 1-2 2H6.5A2.5 2.5 0 0 1 4 16.5v-9Z"/><path d="M21 10v4h-6.5a2 2 0 0 1 0-4H21Z"/></svg></span>
            <div class="cashier-wallet-hero-copy">
                <strong>Pay from your connected wallet</strong>
                <p id="cashier-wallet-lead">Choose a coin to see wallet payments.</p>
            </div>
            <span class="cashier-wallet-chain" id="cashier-wallet-chain">—</span>
        </div>
        <div class="cashier-wallet-unsupported" id="cashier-wallet-unsupported" hidden></div>
        <div id="cashier-wallet-body">
            <div class="cashier-wallet-install" id="cashier-wallet-install" hidden>
                <p>No browser wallet detected. Install one, then refresh this page to pay from it.</p>
                <div class="cashier-wallet-install-links">
                    <a class="cashier-wallet-install-link" href="https://metamask.io/download/" target="_blank" rel="noopener noreferrer">MetaMask</a>
                    <a class="cashier-wallet-install-link" href="https://rabby.io/" target="_blank" rel="noopener noreferrer">Rabby</a>
                    <a class="cashier-wallet-install-link" href="https://www.coinbase.com/wallet/downloads" target="_blank" rel="noopener noreferrer">Coinbase Wallet</a>
                </div>
            </div>
            <button type="button" class="cashier-wallet-connect" id="cashier-wallet-connect">
                <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7.5A2.5 2.5 0 0 1 6.5 5H18a2 2 0 0 1 2 2v1h-7.5a3.5 3.5 0 0 0 0 7H20v2a2 2 0 0 1-2 2H6.5A2.5 2.5 0 0 1 4 16.5v-9Z"/><path d="M21 10v4h-6.5a2 2 0 0 1 0-4H21Z"/></svg>
                <span>Connect browser wallet</span>
            </button>
            <div id="cashier-wallet-connected" hidden>
                <div class="cashier-wallet-account">
                    <span class="cashier-wallet-avatar" aria-hidden="true">0x</span>
                    <div><strong id="cashier-wallet-address">—</strong><small id="cashier-wallet-balance">Balance unavailable</small></div>
                    <span class="cashier-wallet-live"><i></i> Connected</span>
                </div>
                <div class="cashier-wallet-field">
                    <label for="cashier-wallet-usd">Deposit amount <span>USD</span></label>
                    <div class="cashier-wallet-amount">
                        <span>$</span>
                        <input id="cashier-wallet-usd" type="number" min="1" step="0.01" inputmode="decimal" placeholder="25.00" autocomplete="off" />
                        <button type="button" id="cashier-wallet-max">Max</button>
                    </div>
                </div>
                <div class="cashier-wallet-quick" id="cashier-wallet-quick" role="group" aria-label="Quick deposit amounts">
                    <button type="button" class="cashier-wallet-chip" data-wallet-quick="25">$25</button>
                    <button type="button" class="cashier-wallet-chip" data-wallet-quick="50">$50</button>
                    <button type="button" class="cashier-wallet-chip" data-wallet-quick="100">$100</button>
                    <button type="button" class="cashier-wallet-chip" data-wallet-quick="250">$250</button>
                </div>
                <div class="cashier-wallet-quote" id="cashier-wallet-quote">
                    <span>You send</span><strong>—</strong><small>Enter an amount to see the live conversion.</small>
                </div>
                <div class="cashier-wallet-fee" id="cashier-wallet-fee" hidden>
                    <span class="cashier-wallet-fee-label">Estimated network fee</span>
                    <strong class="cashier-wallet-fee-value" id="cashier-wallet-fee-value">—</strong>
                    <small class="cashier-wallet-fee-note">Estimated before your wallet opens. The final fee is set by the network.</small>
                </div>
                <button type="button" class="cashier-wallet-send" id="cashier-wallet-send" disabled>Review &amp; send deposit</button>
                <p class="cashier-wallet-status" id="cashier-wallet-status" role="status" aria-live="polite" hidden></p>
                <div class="cashier-wallet-actions">
                    <button type="button" class="cashier-wallet-link" id="cashier-wallet-link">Link this wallet to my account</button>
                    <span>Payments are credited after network confirmation.</span>
                </div>
            </div>
            <p class="cashier-wallet-status" id="cashier-wallet-idle">Connect MetaMask, Rabby, Coinbase Wallet, or any browser wallet that supports Ethereum-style networks.</p>
        </div>
        <ol class="cashier-wallet-steps" id="cashier-wallet-steps">
            <li data-wallet-step="connect"><i>1</i><span>Connect wallet</span></li>
            <li data-wallet-step="sign"><i>2</i><span>Sign transaction</span></li>
            <li data-wallet-step="credit"><i>3</i><span>Credited after confirmation</span></li>
        </ol>`;

    if (anchor) {
        anchor.before(methods);
        anchor.before(panel);
    } else {
        form.append(methods, panel);
    }

    methods.addEventListener('click', (event) => {
        const button = event.target.closest('[data-deposit-method]');
        if (!button || button.disabled) return;
        setWalletDepositMethod(button.dataset.depositMethod);
    });
    document.getElementById('cashier-wallet-connect')?.addEventListener('click', connectCashierWallet);
    document.getElementById('cashier-wallet-send')?.addEventListener('click', sendWalletDeposit);
    document.getElementById('cashier-wallet-max')?.addEventListener('click', () => {
        const input = document.getElementById('cashier-wallet-usd');
        if (!input) return;
        input.value = Number(cashierDepositState.maximumUsd || 10000).toFixed(2);
        updateWalletQuote();
    });
    document.getElementById('cashier-wallet-usd')?.addEventListener('input', updateWalletQuote);
    document.getElementById('cashier-wallet-quick')?.addEventListener('click', (event) => {
        const chip = event.target.closest('[data-wallet-quick]');
        if (!chip) return;
        const input = document.getElementById('cashier-wallet-usd');
        if (!input) return;
        input.value = Number(chip.dataset.walletQuick).toFixed(2);
        updateWalletQuote();
    });
    document.getElementById('cashier-wallet-link')?.addEventListener('click', linkCashierWalletToAccount);
    window.addEventListener('hoodbits:linkedAccountsChanged', () => {
        syncCashierLinkedWallet();
    });
    ensureWithdrawalWalletShortcut();
}

/**
 * Reads the wallet in Account → Settings into the cashier.
 *
 * A linked wallet is not the same thing as a wallet extension connected in this tab: the
 * first is stored on the account, the second is what can actually sign. Showing the linked
 * address here is what makes the two states meet -- the deposit panel can name the wallet
 * the player saved, and ask them to connect it only when it is time to sign.
 */
async function syncCashierLinkedWallet() {
    if (!getSessionToken()) return;
    let settings = accountSettingsState;
    if (!settings || !Array.isArray(settings.linkedAccounts)) {
        try {
            settings = await requestJson('/api/user/account-settings', {
                headers: authHeaders(),
                cache: 'no-store'
            });
            // Publish the read before painting from it. The withdrawal picker reads
            // `accountSettingsState`, and a local copy that never landed there is why the
            // chips could stay empty until the Settings tab was opened.
            accountSettingsState = { ...(accountSettingsState || {}), ...settings };
        } catch {
            return;
        }
    }
    const wallets = (settings.linkedAccounts || []).filter((account) => account.provider === 'wallet');
    const wallet = wallets.find((account) => account.label
        && (!cashierWalletState.address
            || String(account.label).toLowerCase() === cashierWalletState.address.toLowerCase()))
        || wallets[0];
    const address = String(wallet?.label || '').trim();
    cashierWalletState.linkedAddress = isWalletAddress(address) ? address : '';
    cashierWalletState.linked = Boolean(cashierWalletState.linkedAddress)
        && (!cashierWalletState.address
            || cashierWalletState.address.toLowerCase() === cashierWalletState.linkedAddress.toLowerCase());
    syncWalletDepositUi();
    // The withdrawal picker reads the same account list. Repainting it here is what makes a
    // wallet linked in Settings appear -- and a removed one disappear -- without reopening the
    // cashier, and it is what lets an empty destination be prefilled once the list arrives.
    paintWithdrawalWalletChips();
    autoFillWithdrawalAddress();
}

function cashierLinkedWallets() {
    const accounts = Array.isArray(accountSettingsState?.linkedAccounts) ? accountSettingsState.linkedAccounts : [];
    return accounts
        .filter((account) => account.provider === 'wallet' && String(account.label || '').trim())
        .map((account) => ({
            address: String(account.label).trim(),
            chain: String(account.chain || 'evm').toLowerCase() === 'solana' ? 'solana' : 'evm'
        }));
}

function isLinkedWalletAddress(address) {
    const value = String(address || '').toLowerCase();
    return Boolean(value) && cashierLinkedWallets().some((wallet) => wallet.address.toLowerCase() === value);
}

/** The chain a withdrawal destination needs, or null when neither linked chain fits. */
function withdrawalWalletChain() {
    const network = String(cashierWithdrawState?.network || '').toLowerCase();
    const asset = String(cashierWithdrawState?.asset || '').toUpperCase();
    if (network.includes('sol') || asset === 'SOL') return 'solana';
    if (asset === 'BTC' || asset === 'LTC' || asset === 'BCH' || asset === 'DOGE'
        || asset === 'XRP' || asset === 'TRX' || asset === 'TON' || asset === 'XLM'
        || network.includes('trc')) {
        return null;
    }
    if (network.includes('erc') || network.includes('bep') || network.includes('bsc')
        || network.includes('polygon') || network.includes('matic') || network.includes('base')
        || network.includes('arb') || network.includes('optimism') || network.includes('avax')
        || ['ETH', 'BNB', 'POL', 'MATIC', 'AVAX', 'USDT', 'USDC'].includes(asset)) {
        return 'evm';
    }
    return null;
}

function ensureWithdrawalWalletShortcut() {
    const form = document.getElementById('cashier-withdraw-form');
    if (!form || document.getElementById('cashier-withdraw-wallet')) return;
    const anchor = document.getElementById('cashier-withdraw-address-hint')
        || document.getElementById('cashier-withdraw-address')?.closest('.cashier-section');
    const row = document.createElement('div');
    row.id = 'cashier-withdraw-wallet';
    row.className = 'cashier-withdraw-wallet';
    row.innerHTML = `
        <div class="cashier-withdraw-wallets" id="cashier-withdraw-wallets" hidden>
            <span class="cashier-withdraw-wallets-label">Linked wallets</span>
            <div class="cashier-withdraw-wallet-chips" id="cashier-withdraw-wallet-chips"></div>
        </div>
        <button type="button" class="cashier-withdraw-wallet-btn" id="cashier-withdraw-use-wallet">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7.5A2.5 2.5 0 0 1 6.5 5H18a2 2 0 0 1 2 2v1h-7.5a3.5 3.5 0 0 0 0 7H20v2a2 2 0 0 1-2 2H6.5A2.5 2.5 0 0 1 4 16.5v-9Z"/><path d="M21 10v4h-6.5a2 2 0 0 1 0-4H21Z"/></svg>
            <span data-wallet-shortcut-label>Use connected wallet</span>
        </button>
        <p class="cashier-withdraw-wallet-status" id="cashier-withdraw-wallet-status" role="status" aria-live="polite" hidden></p>`;
    if (anchor) anchor.after(row);
    else form.append(row);
    document.getElementById('cashier-withdraw-use-wallet')?.addEventListener('click', useConnectedWalletForWithdrawal);
    document.getElementById('cashier-withdraw-wallet-chips')?.addEventListener('click', (event) => {
        const chip = event.target.closest('[data-wallet-address]');
        if (!chip) return;
        fillWithdrawalAddress(chip.dataset.walletAddress, chip.dataset.walletChain);
    });
    // A network change can change which linked chain applies, so the prefilled destination is
    // recalculated. A typed address is left alone (`autoFillWithdrawalAddress` checks that).
    document.getElementById('cashier-withdraw-network')?.addEventListener('change', () => {
        window.setTimeout(autoFillWithdrawalAddress, 0);
    });
    document.getElementById('cashier-withdraw-address')?.addEventListener('input', (event) => {
        const field = event.target;
        if (field.dataset.autofilled === 'true' && field.value !== field.dataset.autofilledAddress) {
            field.dataset.autofilled = 'false';
        }
    });
    syncWithdrawalWalletShortcut();
}

/** Fills the destination field from a linked wallet and repaints the field's validation. */
function fillWithdrawalAddress(address, chain) {
    const input = document.getElementById('cashier-withdraw-address');
    if (!input || !address) return;
    input.value = address;
    input.dataset.autofilled = 'true';
    input.dataset.autofilledAddress = address;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    for (const chip of document.querySelectorAll('#cashier-withdraw-wallet-chips [data-wallet-address]')) {
        chip.classList.toggle('is-active', chip.dataset.walletAddress === address);
    }
    setWithdrawalWalletStatus(`Filled from your linked ${chain === 'solana' ? 'Solana' : 'EVM'} wallet.`, 'success');
}

/**
 * Paints every linked wallet, not just the first one.
 *
 * The old picker read one address off the connected browser wallet, so an account with an EVM
 * and a Solana address saw one of them and a destination that was not on the account at all.
 * The chips are the account's own list; the connected-wallet button stays as a separate action
 * and only claims an address it can see on the account.
 */
function paintWithdrawalWalletChips() {
    const wrap = document.getElementById('cashier-withdraw-wallets');
    const host = document.getElementById('cashier-withdraw-wallet-chips');
    if (!wrap || !host) return;
    const wallets = cashierLinkedWallets();
    wrap.hidden = wallets.length === 0;
    if (!wallets.length) { host.replaceChildren(); return; }
    const current = String(document.getElementById('cashier-withdraw-address')?.value || '').trim();
    host.innerHTML = wallets.map((wallet) => `
        <button type="button" class="cashier-withdraw-wallet-chip${wallet.address === current ? ' is-active' : ''}"
                data-wallet-address="${escapeHtml(wallet.address)}" data-wallet-chain="${wallet.chain}"
                title="${escapeHtml(wallet.address)}">
            <small>${wallet.chain === 'solana' ? 'Solana' : 'EVM'}</small>
            <span>${escapeHtml(wallet.address.length > 18 ? `${wallet.address.slice(0, 8)}…${wallet.address.slice(-6)}` : wallet.address)}</span>
        </button>`).join('');
}

/**
 * The first linked wallet for the selected network, used to prefill an empty destination.
 * Only runs on an empty field or one this code filled before, so a typed address is never
 * overwritten.
 */
function autoFillWithdrawalAddress() {
    const input = document.getElementById('cashier-withdraw-address');
    if (!input) return;
    const chain = withdrawalWalletChain();
    const wallets = cashierLinkedWallets();
    paintWithdrawalWalletChips();
    if (!chain) return;
    const typed = String(input.value || '').trim();
    const wasAutofilled = input.dataset.autofilled === 'true';
    if (typed && !wasAutofilled) return;
    const match = wallets.find((wallet) => wallet.chain === chain);
    if (!match) {
        // An address this code filled for another network must not stay behind after a
        // network change: an EVM address in a Solana field is a guaranteed failed payout.
        if (wasAutofilled) {
            input.value = '';
            input.dataset.autofilled = 'false';
            input.dataset.autofilledAddress = '';
            input.dispatchEvent(new Event('input', { bubbles: true }));
        }
        return;
    }
    if (typed === match.address) return;
    fillWithdrawalAddress(match.address, match.chain);
}

function setWithdrawalWalletStatus(text, tone = '', withLinks = false) {
    const status = document.getElementById('cashier-withdraw-wallet-status');
    if (!status) return;
    status.hidden = !text;
    status.classList.toggle('is-error', tone === 'error');
    status.classList.toggle('is-success', tone === 'success');
    status.replaceChildren();
    if (!text) return;
    status.append(document.createTextNode(text));
    if (!withLinks) return;
    const links = [
        ['MetaMask', 'https://metamask.io/download/'],
        ['Rabby', 'https://rabby.io/'],
        ['Coinbase Wallet', 'https://www.coinbase.com/wallet/downloads']
    ];
    for (const [label, href] of links) {
        const anchor = document.createElement('a');
        anchor.href = href;
        anchor.target = '_blank';
        anchor.rel = 'noopener noreferrer';
        anchor.textContent = label;
        status.append(' ', anchor);
    }
}

function syncWithdrawalWalletShortcut() {
    paintWithdrawalWalletChips();
    const button = document.getElementById('cashier-withdraw-use-wallet');
    if (!button) return;
    const network = String(cashierWithdrawState.network || '').toLowerCase();
    const supported = Boolean(WALLET_CHAINS[network]);
    button.hidden = !supported;
    if (!supported) {
        setWithdrawalWalletStatus('');
        return;
    }
    const label = button.querySelector('[data-wallet-shortcut-label]');
    const hasProvider = Boolean(cashierWalletProvider());
    if (!hasProvider) {
        button.disabled = true;
        if (label) label.textContent = 'No browser wallet detected';
        setWithdrawalWalletStatus('Install a browser wallet to autofill this address:', 'error', true);
        return;
    }
    button.disabled = false;
    if (label) {
                    // Only name an address that is actually on the account. A browser extension can be
            // connected to any wallet at all, and printing "Use 0x…" for one the account never
            // linked is how an unlinked destination looked like a saved one.
            label.textContent = cashierWalletState.address && isLinkedWalletAddress(cashierWalletState.address)
                ? `Use linked ${walletAddressLabel(cashierWalletState.address)}`
                : 'Use connected wallet';
    }
    const status = document.getElementById('cashier-withdraw-wallet-status');
    if (status && status.classList.contains('is-error')) setWithdrawalWalletStatus('');
}

async function useConnectedWalletForWithdrawal() {
    const provider = cashierWalletProvider();
    if (!provider) {
        setWithdrawalWalletStatus('No browser wallet detected. Install MetaMask, Rabby, or Coinbase Wallet, then refresh.', 'error');
        return;
    }
    const input = document.getElementById('cashier-withdraw-address');
    if (!input) return;
    const button = document.getElementById('cashier-withdraw-use-wallet');
    const label = button?.querySelector('[data-wallet-shortcut-label]');
    const previous = label?.textContent;
    if (button) button.disabled = true;
    // The button below the chips is a connected-wallet action, but a connected address that
    // is not linked must not be written into a withdrawal field as if it were saved.
    if (cashierWalletState.address && cashierLinkedWallets().length > 0
        && !isLinkedWalletAddress(cashierWalletState.address)) {
        setWithdrawalWalletStatus('That wallet is connected to this browser but is not linked to your account. Pick one of the linked wallets above, or link it in Settings first.', 'error');
        if (button) button.disabled = false;
        return;
    }
    if (label) label.textContent = 'Connecting…';
    try {
        let address = cashierWalletState.address;
        if (!address) {
            const accounts = await provider.request({ method: 'eth_requestAccounts' });
            address = Array.isArray(accounts) ? accounts[0] : '';
        }
        if (!address) throw new Error('The wallet did not return an account.');
        if (cashierLinkedWallets().length > 0 && !isLinkedWalletAddress(address)) {
            throw new Error('That wallet is not linked to your account. Pick a linked wallet above, or link it in Settings first.');
        }
        cashierWalletState.provider = provider;
        cashierWalletState.address = address;
        cashierWalletState.chainId = await provider.request({ method: 'eth_chainId' }).catch(() => cashierWalletState.chainId);
        bindWalletListeners();
        paintWalletAccount();
        input.value = address;
        input.dataset.autofilled = 'false';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        if (label) label.textContent = `Use ${walletAddressLabel(address)}`;
        setWithdrawalWalletStatus('Address filled from your connected wallet.', 'success');
    } catch (error) {
        const rejected = error?.code === 4001;
        setWithdrawalWalletStatus(rejected ? 'Connection cancelled in your wallet.' : (error?.message || 'Could not read the connected wallet.'), 'error');
        if (label) label.textContent = previous || 'Use connected wallet';
    } finally {
        if (button) button.disabled = false;
    }
}

function walletChainForSelection() {
    const coin = String(cashierDepositState.currency || '').toUpperCase();
    const network = String(cashierDepositState.network || '').toLowerCase();
    const chain = WALLET_CHAINS[network];
    if (!coin || !chain) {
        return { error: 'Browser-wallet payments are available for ETH, BNB, POL, AVAX, and single-network USDC/USDT deposits.' };
    }
    if (cashierDepositState.requiresMemo) {
        return { error: 'This deposit address needs a destination tag or memo. Use the address/QR tab so the tag is included.' };
    }
    const asset = (cashierDepositState.assets || []).find(
        (entry) => String(entry.code || '').toUpperCase() === coin || String(entry.providerCode || '').toUpperCase() === coin
    );
    const networks = Array.isArray(asset?.networks) ? asset.networks : [];
    if (networks.length > 1) {
        return { error: `${coin} is offered on several networks. Choose a single-network coin for wallet signing, or use the address/QR tab.` };
    }
    const token = chain.tokens?.[coin] || null;
    const native = chain.nativeSymbols.includes(coin);
    if (!native && !token) {
        return { error: `${coin} cannot be signed by an Ethereum-style browser wallet. Use the address/QR tab instead.` };
    }
    return { chain, token, native, coin };
}

function setWalletDepositMethod(method) {
    ensureWalletDepositUI();
    const nextMethod = method === 'wallet' ? 'wallet' : 'address';
    if (cashierWalletState.method !== nextMethod) resetWalletReview();
    cashierWalletState.method = nextMethod;
    const methods = document.querySelectorAll('[data-deposit-method]');
    methods.forEach((button) => {
        const active = button.dataset.depositMethod === cashierWalletState.method;
        button.classList.toggle('is-active', active);
        button.setAttribute('aria-pressed', String(active));
    });
    const panel = document.getElementById('cashier-wallet-panel');
    if (panel) panel.hidden = cashierWalletState.method !== 'wallet';
    const addressSection = document.getElementById('cashier-deposit-address-section');
    if (addressSection) {
        addressSection.hidden = cashierWalletState.method === 'wallet' || !cashierDepositState.address;
    }
    const qrSection = document.getElementById('cashier-deposit-qr');
    if (qrSection) qrSection.hidden = cashierWalletState.method === 'wallet' || !cashierDepositState.hasQr;
    const finePrint = document.getElementById('cashier-deposit-fine-print');
    if (finePrint) finePrint.hidden = cashierWalletState.method === 'wallet' || !cashierDepositState.address;
    if (cashierWalletState.method === 'wallet') {
        syncWalletDepositUi();
        if (!cashierWalletState.address) maybeRestoreWalletConnection();
        window.setTimeout(() => document.getElementById('cashier-wallet-usd')?.focus(), 80);
    }
}

function syncWalletDepositUi() {
    if (cashierWalletState.review
        && (cashierWalletState.review.currency !== cashierDepositState.currency
            || cashierWalletState.review.network !== cashierDepositState.network)) {
        resetWalletReview();
    }
    const target = walletChainForSelection();
    const lead = document.getElementById('cashier-wallet-lead');
    const chainBadge = document.getElementById('cashier-wallet-chain');
    const unsupported = document.getElementById('cashier-wallet-unsupported');
    const body = document.getElementById('cashier-wallet-body');
    const connectBtn = document.getElementById('cashier-wallet-connect');
    const connected = document.getElementById('cashier-wallet-connected');
    const walletButton = document.querySelector('[data-deposit-method="wallet"]');
    const available = !target.error;

    // The reason the wallet tab is unavailable used to live only in the button's `title` and in
    // a block inside the panel -- and the panel cannot be opened while the button is disabled,
    // so the explanation was unreachable. It is shown next to the methods instead, where the
    // disabled button is.
    let methodNote = document.getElementById('cashier-deposit-method-note');
    if (!methodNote) {
        methodNote = document.createElement('p');
        methodNote.id = 'cashier-deposit-method-note';
        methodNote.className = 'cashier-wallet-unsupported';
        document.getElementById('cashier-deposit-methods')?.after(methodNote);
    }
    methodNote.hidden = available;
    methodNote.textContent = available
        ? ''
        : `${target.error}${cashierWalletState.linkedAddress && !linkedEvmWalletAddress()
            ? ' Your account is linked to a Solana wallet, which this panel cannot sign for.'
            : ''}`;

    if (walletButton) {
        walletButton.disabled = !available;
        walletButton.classList.toggle('is-disabled', !available);
        walletButton.title = target.error || '';
    }
    if (lead) {
        lead.textContent = available
            ? `Send ${target.coin} on ${target.chain.name} straight from the wallet you already use.`
            : 'This coin can be deposited by address or QR. Wallet signing needs an EVM coin on one network.';
    }
    if (chainBadge) chainBadge.textContent = available ? target.chain.name : 'Unsupported';
    if (unsupported) {
        unsupported.hidden = available;
        unsupported.textContent = target.error || '';
    }
    if (body) body.hidden = !available;
    if (!available) {
        if (cashierWalletState.method === 'wallet') setWalletDepositMethod('address');
        return;
    }
    const activeAddress = cashierWalletState.address || linkedEvmWalletAddress();
    const isConnected = Boolean(activeAddress);
    const hasProvider = Boolean(cashierWalletProvider());
    if (connectBtn) {
        // A linked address shows the amount UI, but the extension still has to be connected
        // before a transaction can be signed. Hide the button only when there is a live
        // provider address; otherwise label it for the job it has left to do.
        connectBtn.hidden = Boolean(cashierWalletState.address) || !hasProvider;
        const label = connectBtn.querySelector('span');
        if (label) {
            label.textContent = cashierWalletState.address
                ? 'Connect another wallet'
                : cashierWalletState.linkedAddress
                    ? 'Connect wallet to sign'
                    : 'Connect browser wallet';
        }
    }
    if (connected) connected.hidden = !isConnected;
    const install = document.getElementById('cashier-wallet-install');
    if (install) install.hidden = hasProvider;
    const idle = document.getElementById('cashier-wallet-idle');
    if (idle) {
        idle.hidden = isConnected || !hasProvider;
        // A Solana address linked on the account is real, but it cannot sign here. Saying so
        // is the difference between "this wallet is connected" and "this wallet is the wrong
        // kind of wallet for this panel": the first is what the old copy implied and the second
        // is what the player needs to know.
        idle.textContent = cashierWalletState.linkedAddress && !linkedEvmWalletAddress()
            ? `Your account is linked to a Solana wallet (${walletAddressLabel(cashierWalletState.linkedAddress)}). This panel signs EVM coins, so connect MetaMask, Rabby, or Coinbase Wallet to deposit here — or use the Address or QR tab.`
            : 'Connect MetaMask, Rabby, Coinbase Wallet, or any browser wallet that supports Ethereum-style networks.';
    }
    if (isConnected) {
        paintWalletAccount();
        refreshWalletBalance();
    }
    updateWalletQuote();
}

function walletAddressLabel(address) {
    return address ? `${address.slice(0, 6)}…${address.slice(-4)}` : '—';
}

function paintWalletAccount() {
    const linkedEvm = linkedEvmWalletAddress();
    const activeAddress = cashierWalletState.address || linkedEvm;
    const addressEl = document.getElementById('cashier-wallet-address');
    if (addressEl) addressEl.textContent = activeAddress ? walletAddressLabel(activeAddress) : '—';
    const balanceEl = document.getElementById('cashier-wallet-balance');
    if (balanceEl && !cashierWalletState.address && linkedEvm) {
        balanceEl.textContent = 'Linked on your account — connect it to sign';
    } else if (balanceEl && !cashierWalletState.address && cashierWalletState.linkedAddress) {
        balanceEl.textContent = 'Linked Solana wallet — this panel signs EVM coins';
    }
    const connectBtn = document.getElementById('cashier-wallet-connect');
    if (connectBtn && cashierWalletState.address) connectBtn.hidden = true;
    const connected = document.getElementById('cashier-wallet-connected');
    if (connected) connected.hidden = false;
    const idle = document.getElementById('cashier-wallet-idle');
    if (idle) idle.hidden = true;
    const linkBtn = document.getElementById('cashier-wallet-link');
    if (linkBtn) {
        linkBtn.disabled = cashierWalletState.linked;
        linkBtn.textContent = cashierWalletState.linked ? 'Linked to your account' : 'Link this wallet to my account';
    }
    paintWalletSteps();
}

function paintWalletSteps() {
    const connectStep = document.querySelector('[data-wallet-step="connect"]');
    const signStep = document.querySelector('[data-wallet-step="sign"]');
    const creditStep = document.querySelector('[data-wallet-step="credit"]');
    if (connectStep) connectStep.classList.toggle('is-done', Boolean(cashierWalletState.address || linkedEvmWalletAddress()));
    if (signStep) signStep.classList.toggle('is-active', Boolean(cashierWalletState.address));
    if (creditStep) creditStep.classList.toggle('is-done', Boolean(cashierWalletState.lastTxHash));
    if (creditStep) creditStep.classList.toggle('is-active', Boolean(cashierWalletState.lastTxHash));
}

function setWalletStatus(text, tone = '', link = null) {
    const status = document.getElementById('cashier-wallet-status');
    if (!status) return;
    // Before a wallet is connected, this line is inside the hidden connected block, so a
    // refused connection, a missing extension, or an unsupported coin produced no message a
    // player could see. The idle line is visible in exactly that state, so it takes the text.
    const connectedBlock = document.getElementById('cashier-wallet-connected');
    if (text && connectedBlock?.hidden) {
        const idle = document.getElementById('cashier-wallet-idle');
        if (idle) {
            idle.hidden = false;
            idle.classList.toggle('is-error', tone === 'error');
            idle.classList.toggle('is-success', tone === 'success');
            idle.textContent = text;
            return;
        }
    }
    status.hidden = !text;
    status.classList.toggle('is-error', tone === 'error');
    status.classList.toggle('is-success', tone === 'success');
    status.replaceChildren();
    if (!text) return;
    status.append(document.createTextNode(text));
    if (link) {
        const anchor = document.createElement('a');
        anchor.href = link.href;
        anchor.target = '_blank';
        anchor.rel = 'noopener noreferrer';
        anchor.textContent = link.label;
        status.append(' ', anchor);
    }
}

async function maybeRestoreWalletConnection() {
    if (cashierWalletState.address) return;

    // Every installed EVM wallet is asked, not just `window.ethereum`. A wallet that is
    // already authorised for this site answers `eth_accounts` without a prompt, and a wallet
    // that announced itself through EIP-6963 but does not own the global is exactly the one
    // that used to look disconnected here while Settings showed it connected.
    const candidates = [];
    const resolved = cashierWalletProvider();
    if (resolved) candidates.push(resolved);
    for (const entry of evmWalletProviders()) {
        if (!candidates.includes(entry.provider)) candidates.push(entry.provider);
    }

    for (const provider of candidates) {
        try {
            const accounts = await provider.request({ method: 'eth_accounts' });
            const address = Array.isArray(accounts) ? accounts[0] : '';
            if (!address) continue;
            cashierWalletState.provider = provider;
            cashierWalletState.address = address;
            cashierWalletState.chainId = await provider.request({ method: 'eth_chainId' }).catch(() => '');
            bindWalletListeners();
            paintWalletAccount();
            await refreshWalletBalance();
            updateWalletQuote();
            return;
        } catch { /* A wallet that refuses eth_accounts is simply not the one connected. */ }
    }
}

function bindWalletListeners() {
    const provider = cashierWalletProvider();
    if (!provider || typeof provider.on !== 'function') return;
    // Bound per provider, not once per page: switching to another extension and keeping the
    // old listeners would leave the panel updating from the wallet it is no longer using.
    if (cashierWalletState.listenersBound && cashierWalletState.listenerProvider === provider) return;
    cashierWalletState.listenersBound = true;
    cashierWalletState.listenerProvider = provider;
    provider.on('accountsChanged', (accounts) => {
        const address = Array.isArray(accounts) ? accounts[0] : '';
        cashierWalletState.address = address || '';
        cashierWalletState.balanceRaw = 0n;
        cashierWalletState.linked = Boolean(address && cashierWalletState.linkedAddress)
            && address.toLowerCase() === cashierWalletState.linkedAddress.toLowerCase();
        cashierWalletState.lastTxHash = '';
        resetWalletReview();
        if (!address) {
            setWalletStatus('Wallet disconnected. Connect again to send a deposit.', 'error');
            const connectBtn = document.getElementById('cashier-wallet-connect');
            if (connectBtn) connectBtn.hidden = false;
            const connected = document.getElementById('cashier-wallet-connected');
            if (connected) connected.hidden = true;
            return;
        }
        setWalletStatus('Wallet account changed.', '', null);
        paintWalletAccount();
        refreshWalletBalance();
        updateWalletQuote();
        syncWithdrawalWalletShortcut();
    });
    provider.on('chainChanged', (chainId) => {
        cashierWalletState.chainId = chainId;
        resetWalletReview();
        syncWithdrawalWalletShortcut();
        const target = walletChainForSelection();
        if (!target.error && Number.parseInt(chainId, 16) !== Number.parseInt(target.chain.chainId, 16)) {
            setWalletStatus(`Switch your wallet to ${target.chain.name} to continue.`, 'error');
            const send = document.getElementById('cashier-wallet-send');
            if (send) send.disabled = true;
        } else {
            setWalletStatus('');
            refreshWalletBalance();
            updateWalletQuote();
        }
    });
}

async function connectCashierWallet() {
    // The same discovery Settings uses. `window.ethereum` alone missed every wallet that
    // injects through EIP-6963, and when several are installed it is whichever won the race.
    const providers = evmWalletProviders();
    if (providers.length === 0) {
        setWalletStatus('No browser wallet found. Install MetaMask, Rabby, or Coinbase Wallet, then try again.', 'error');
        return;
    }
    const target = walletChainForSelection();
    if (target.error) {
        setWalletStatus(target.error, 'error');
        return;
    }
    const picked = providers.length === 1 ? providers[0] : await pickWalletProvider(providers);
    if (!picked) return;
    const provider = picked.provider;
    const connectBtn = document.getElementById('cashier-wallet-connect');
    // The label is a child span, not the whole button: writing `textContent` on the button
    // deleted the wallet glyph, so a second attempt showed a bare sentence where the icon had
    // been. Only the words change.
    const connectLabel = connectBtn?.querySelector('span');
    const originalLabel = connectLabel?.textContent || 'Connect browser wallet';
    if (connectBtn) connectBtn.disabled = true;
    if (connectLabel) connectLabel.textContent = 'Opening wallet…';
    setWalletStatus('Approve the connection in your wallet.', '');
    try {
        const accounts = await provider.request({ method: 'eth_requestAccounts' });
        const address = Array.isArray(accounts) ? accounts[0] : '';
        if (!address) throw new Error('The wallet did not return an account.');
        cashierWalletState.provider = provider;
        cashierWalletState.address = address;
        cashierWalletState.chainId = await provider.request({ method: 'eth_chainId' });
        cashierWalletState.linked = Boolean(cashierWalletState.linkedAddress)
            && address.toLowerCase() === cashierWalletState.linkedAddress.toLowerCase();
        bindWalletListeners();
        await ensureWalletChain(target.chain);
        paintWalletAccount();
        await refreshWalletBalance();
        updateWalletQuote();
        setWalletStatus(`Wallet connected on ${target.chain.name}.`, 'success');
    } catch (error) {
        const rejected = error?.code === 4001;
        setWalletStatus(rejected ? 'Connection cancelled in your wallet.' : (error?.message || 'Could not connect the wallet.'), 'error');
    } finally {
        if (connectBtn) connectBtn.disabled = false;
        if (connectLabel) connectLabel.textContent = originalLabel;
    }
}

async function ensureWalletChain(chain) {
    const provider = cashierWalletProvider();
    if (!provider) throw new Error('No browser wallet found.');
    const current = await provider.request({ method: 'eth_chainId' });
    cashierWalletState.chainId = current;
    if (Number.parseInt(current, 16) === Number.parseInt(chain.chainId, 16)) return;
    try {
        await provider.request({
            method: 'wallet_switchEthereumChain',
            params: [{ chainId: chain.chainId }]
        });
    } catch (error) {
        if (error?.code !== 4902 && error?.code !== -32603) throw new Error(`Switch your wallet to ${chain.name} and try again.`);
        await provider.request({
            method: 'wallet_addEthereumChain',
            params: [{
                chainId: chain.chainId,
                chainName: chain.name,
                nativeCurrency: chain.nativeCurrency,
                rpcUrls: chain.rpcUrls,
                blockExplorerUrls: [chain.explorer]
            }]
        });
    }
    const confirmed = await provider.request({ method: 'eth_chainId' });
    cashierWalletState.chainId = confirmed;
    if (Number.parseInt(confirmed, 16) !== Number.parseInt(chain.chainId, 16)) {
        throw new Error(`Your wallet is still on the wrong network. Switch to ${chain.name} and try again.`);
    }
}

function formatWalletUnits(raw, decimals) {
    const value = BigInt(raw || 0);
    const base = 10n ** BigInt(decimals);
    const whole = value / base;
    const fraction = (value % base).toString().padStart(decimals, '0').replace(/0+$/, '').slice(0, 8);
    return fraction ? `${whole}.${fraction}` : `${whole}`;
}

async function refreshWalletBalance() {
    const target = walletChainForSelection();
    const provider = cashierWalletProvider();
    if (target.error || !cashierWalletState.address || !provider) return;
    const balanceEl = document.getElementById('cashier-wallet-balance');
    try {
        let raw;
        if (target.token) {
            const data = '0x70a08231' + cashierWalletState.address.replace(/^0x/, '').padStart(64, '0');
            const result = await provider.request({
                method: 'eth_call',
                params: [{ to: target.token.address, data }, 'latest']
            });
            raw = BigInt(result || '0x0');
            const formatted = formatWalletUnits(raw, target.token.decimals);
            cashierWalletState.balanceRaw = raw;
            if (balanceEl) balanceEl.textContent = `${formatted} ${target.coin} available`;
        } else {
            const result = await provider.request({
                method: 'eth_getBalance',
                params: [cashierWalletState.address, 'latest']
            });
            raw = BigInt(result || '0x0');
            const formatted = formatWalletUnits(raw, 18);
            cashierWalletState.balanceRaw = raw;
            if (balanceEl) balanceEl.textContent = `${formatted} ${target.chain.nativeCurrency.symbol} available`;
        }
    } catch {
        if (balanceEl) balanceEl.textContent = 'Balance unavailable from this wallet';
    }
}

function decimalToBaseUnits(value, decimals) {
    const text = String(value || '0').trim();
    if (!/^\d+(\.\d+)?$/.test(text)) throw new Error('Enter a valid amount.');
    const [whole, fraction = ''] = text.split('.');
    const padded = (fraction + '0'.repeat(decimals)).slice(0, decimals);
    return BigInt(whole + padded).toString();
}

function walletMinimumUsd() {
    const lower = String(cashierDepositState.currency || '').toLowerCase();
    const provider = Number(cashierDepositState.minimums?.[lower]);
    const quoteMin = Number(cashierWalletState.quote?.networkMinUsd);
    const appMin = Number(cashierDepositState.appMinimumUsd) || 1;
    return Math.max(appMin, Number.isFinite(provider) ? provider : 1, Number.isFinite(quoteMin) ? quoteMin : 1);
}

async function updateWalletQuote() {
    const input = document.getElementById('cashier-wallet-usd');
    const quoteEl = document.getElementById('cashier-wallet-quote');
    const sendBtn = document.getElementById('cashier-wallet-send');
    const target = walletChainForSelection();
    if (!input || target.error) return;
    const usd = Number(input.value);
    if (cashierWalletState.review && Number(cashierWalletState.review.amountUsd) !== usd) {
        resetWalletReview();
    }
    const quoteCurrency = cashierDepositState.currency;
    const quoteNetwork = cashierDepositState.network;
    const seq = ++cashierWalletState.quoteSeq;
    if (!Number.isFinite(usd) || usd < 1) {
        cashierWalletState.quote = null;
        if (quoteEl) quoteEl.innerHTML = '<span>You send</span><strong>—</strong><small>Enter an amount to see the live conversion.</small>';
        if (sendBtn) sendBtn.disabled = true;
        return;
    }
    if (quoteEl) quoteEl.innerHTML = '<span>You send</span><strong>Calculating…</strong><small>Fetching the live rate.</small>';
    try {
        const estimate = await requestJson(`/api/user/deposit-estimate?currency=${encodeURIComponent(cashierDepositState.currency.toLowerCase())}`, { headers: authHeaders() });
        if (seq !== cashierWalletState.quoteSeq
            || quoteCurrency !== cashierDepositState.currency
            || quoteNetwork !== cashierDepositState.network) return;
        const rate = Number(estimate?.oneUsdInCrypto);
        if (!Number.isFinite(rate) || rate <= 0) throw new Error('The live rate is unavailable right now. Try again in a moment.');
        const networkMinUsd = Number(estimate?.networkMinUsd) || 0;
        const minimum = Math.max(
            Number(cashierDepositState.appMinimumUsd) || 1,
            Number(cashierDepositState.minimums?.[cashierDepositState.currency.toLowerCase()]) || 1,
            networkMinUsd
        );
        const decimals = target.token ? target.token.decimals : 18;
        const coinAmount = (usd * rate).toFixed(Math.min(decimals, 8));
        cashierWalletState.quote = { usd, rate, coinAmount, networkMinUsd, minimum, currency: quoteCurrency, network: quoteNetwork };
        if (quoteEl) {
            quoteEl.innerHTML = `<span>You send</span><strong>≈ ${coinAmount} ${target.coin}</strong><small>For $${usd.toFixed(2)} USD at the live rate · ${target.chain.name}</small>`;
        }
        if (sendBtn) {
            const belowMin = usd < minimum;
            const aboveMax = usd > Number(cashierDepositState.maximumUsd || 10000);
            sendBtn.disabled = belowMin || aboveMax || cashierWalletState.sending || cashierWalletState.preparing;
            sendBtn.textContent = cashierWalletState.review
                ? 'Confirm in wallet'
                : belowMin ? `Minimum $${minimum.toFixed(2)}` : aboveMax ? 'Amount above limit' : 'Review & send deposit';
        }
    } catch (error) {
        if (seq !== cashierWalletState.quoteSeq) return;
        cashierWalletState.quote = null;
        if (quoteEl) quoteEl.innerHTML = `<span>You send</span><strong>—</strong><small>${escapeHtml(error.message || 'Live rate unavailable.')}</small>`;
        if (sendBtn) { sendBtn.disabled = true; sendBtn.textContent = 'Review & send deposit'; }
    }
}

function showWalletFee(text) {
    const fee = document.getElementById('cashier-wallet-fee');
    const value = document.getElementById('cashier-wallet-fee-value');
    if (fee) fee.hidden = !text;
    if (value) value.textContent = text || '—';
}

function resetWalletReview() {
    cashierWalletState.review = null;
    showWalletFee('');
    const send = document.getElementById('cashier-wallet-send');
    if (send && !cashierWalletState.sending) send.textContent = 'Review & send deposit';
}

async function ensureWalletDepositAddress() {
    if (cashierDepositState.address) return cashierDepositState.address;
    await autoLoadOrCreateDepositAddress();
    return cashierDepositState.address;
}

function buildWalletTransaction(target, address, units) {
    if (target.token) {
        const paddedAddress = address.replace(/^0x/, '').padStart(64, '0');
        const paddedAmount = BigInt(units).toString(16).padStart(64, '0');
        return {
            from: cashierWalletState.address,
            to: target.token.address,
            value: '0x0',
            data: `0xa9059cbb${paddedAddress}${paddedAmount}`
        };
    }
    return {
        from: cashierWalletState.address,
        to: address,
        value: `0x${BigInt(units).toString(16)}`
    };
}

async function estimateWalletFee(tx, target) {
    const provider = cashierWalletProvider();
    if (!provider) return 'Unavailable';
    try {
        const [gasHex, gasPriceHex] = await Promise.all([
            provider.request({ method: 'eth_estimateGas', params: [tx] }),
            provider.request({ method: 'eth_gasPrice' })
        ]);
        const fee = BigInt(gasHex || 0) * BigInt(gasPriceHex || 0);
        return `${formatWalletUnits(fee, 18)} ${target.chain.nativeCurrency.symbol}`;
    } catch {
        return 'Unavailable';
    }
}

async function prepareWalletDeposit(target, address, amount) {
    const sendBtn = document.getElementById('cashier-wallet-send');
    cashierWalletState.preparing = true;
    if (sendBtn) { sendBtn.disabled = true; sendBtn.textContent = 'Estimating fee…'; }
    setWalletStatus('Estimating the network fee before your wallet opens…', '');
    try {
        await ensureWalletChain(target.chain);
        const decimals = target.token ? target.token.decimals : 18;
        const units = decimalToBaseUnits(cashierWalletState.quote.coinAmount, decimals);
        if (BigInt(units) <= 0n) throw new Error('The quoted amount rounds to zero. Increase the deposit amount.');
        const tx = buildWalletTransaction(target, address, units);
        const feeText = await estimateWalletFee(tx, target);
        cashierWalletState.review = {
            tx,
            amountUsd: amount,
            currency: cashierDepositState.currency,
            network: cashierDepositState.network,
            coinAmount: cashierWalletState.quote.coinAmount,
            feeText
        };
        showWalletFee(feeText);
        if (sendBtn) { sendBtn.disabled = false; sendBtn.textContent = 'Confirm in wallet'; }
        const feeSentence = feeText === 'Unavailable'
            ? 'The network fee could not be estimated in advance; your wallet will show it before you approve.'
            : 'Review the estimated fee above.';
        setWalletStatus(`${feeSentence} Nothing has been sent yet. Confirm in your wallet to send.`, '');
    } catch (error) {
        const rejected = error?.code === 4001;
        setWalletStatus(rejected ? 'Network switch cancelled in your wallet.' : (error?.message || 'Could not prepare the transaction.'), 'error');
        if (sendBtn) { sendBtn.disabled = false; sendBtn.textContent = 'Review & send deposit'; }
    } finally {
        cashierWalletState.preparing = false;
    }
}

async function submitWalletReview(target) {
    const review = cashierWalletState.review;
    if (!review) return;
    const sendBtn = document.getElementById('cashier-wallet-send');
    const amount = Number(document.getElementById('cashier-wallet-usd')?.value);
    if (amount !== review.amountUsd
        || cashierDepositState.currency !== review.currency
        || cashierDepositState.network !== review.network) {
        resetWalletReview();
        setWalletStatus('The amount or network changed. Review the deposit again before sending.', 'error');
        return;
    }
    cashierWalletState.sending = true;
    if (sendBtn) { sendBtn.disabled = true; sendBtn.textContent = 'Waiting for wallet…'; }
    setWalletStatus('Confirm the transaction in your wallet.', '');
    try {
        const provider = cashierWalletProvider();
        if (!provider) throw new Error('No browser wallet found. Connect one and try again.');
        const currentChain = await provider.request({ method: 'eth_chainId' });
        if (Number.parseInt(currentChain, 16) !== Number.parseInt(target.chain.chainId, 16)) {
            resetWalletReview();
            throw new Error(`Your wallet switched networks. Switch to ${target.chain.name} and review the deposit again.`);
        }
        const txHash = await provider.request({ method: 'eth_sendTransaction', params: [review.tx] });
        if (!txHash) throw new Error('The wallet did not return a transaction hash.');
        cashierWalletState.lastTxHash = txHash;
        cashierWalletState.review = null;
        showWalletFee('');
        if (sendBtn) { sendBtn.disabled = false; sendBtn.textContent = 'Review & send deposit'; }
        paintWalletSteps();
        setWalletStatus(`Deposit sent for ${review.coinAmount} ${target.coin}. It will appear in your balance after network confirmation.`, 'success', {
            href: `${target.chain.explorer}/tx/${txHash}`,
            label: 'View transaction'
        });
        if (typeof showToast === 'function') {
            showToast('Deposit sent', 'Your wallet payment is confirming. The balance updates automatically once it is credited.', { tone: 'success' });
        }
        if (typeof liveState !== 'undefined') liveState.awaitingDeposit = true;
        if (typeof scheduleLiveSync === 'function') scheduleLiveSync();
    } catch (error) {
        const rejected = error?.code === 4001;
        setWalletStatus(rejected ? 'Transaction cancelled in your wallet. Nothing was sent.' : (error?.message || 'The wallet could not send the transaction.'), 'error');
    } finally {
        cashierWalletState.sending = false;
        if (cashierWalletState.review) {
            if (sendBtn) { sendBtn.disabled = false; sendBtn.textContent = 'Confirm in wallet'; }
        } else {
            updateWalletQuote();
        }
    }
}

async function sendWalletDeposit() {
    const target = walletChainForSelection();
    if (target.error) { setWalletStatus(target.error, 'error'); return; }
    if (!cashierWalletState.address) {
        const provider = cashierWalletProvider();
        if (!provider) {
            setWalletStatus(cashierWalletState.linkedAddress
                ? 'Your wallet is linked to your account, but no browser wallet is available in this browser to sign. Open this page in the browser where that wallet is installed.'
                : 'Connect a wallet first.', 'error');
            return;
        }
        setWalletStatus('Connect the wallet linked to your account to sign this deposit.', '');
        await connectCashierWallet();
        return;
    }
    if (cashierWalletState.sending || cashierWalletState.preparing) return;
    if (cashierDepositState.callbacksReachable === false) {
        setWalletStatus('Payments cannot be credited automatically right now because the callback URL is unreachable. Do not send funds.', 'error');
        return;
    }
    if (!cashierDepositState.address) {
        setWalletStatus('Preparing your permanent deposit address…', '');
        await ensureWalletDepositAddress();
    }
    const address = cashierDepositState.address;
    if (!address) { setWalletStatus('Could not prepare the deposit address. Try again in a moment.', 'error'); return; }
    if (!EVM_ADDRESS_PATTERN.test(address)) {
        setWalletStatus('The deposit address is not an EVM address. Use the address/QR tab for this coin.', 'error');
        return;
    }
    if (!cashierWalletState.quote) { setWalletStatus('Enter a deposit amount and wait for the live quote.', 'error'); return; }
    if (cashierWalletState.quote.currency !== cashierDepositState.currency
        || cashierWalletState.quote.network !== cashierDepositState.network) {
        await updateWalletQuote();
        setWalletStatus('The coin or network changed. Check the new quote and tap again.', 'error');
        return;
    }
    const amount = Number(document.getElementById('cashier-wallet-usd')?.value);
    if (amount !== cashierWalletState.quote.usd) { await updateWalletQuote(); setWalletStatus('Refreshing the quote. Tap again.', ''); return; }
    const minimum = walletMinimumUsd();
    if (amount < minimum) { setWalletStatus(`Minimum deposit is $${minimum.toFixed(2)} USD.`, 'error'); return; }
    if (amount > Number(cashierDepositState.maximumUsd || 10000)) { setWalletStatus(`Maximum deposit is $${Number(cashierDepositState.maximumUsd || 10000).toFixed(2)} USD.`, 'error'); return; }

    if (cashierWalletState.review) {
        await submitWalletReview(target);
        return;
    }
    await prepareWalletDeposit(target, address, amount);
}

async function linkCashierWalletToAccount() {
    const button = document.getElementById('cashier-wallet-link');
    if (!button || !cashierWalletState.address) return;
    const original = button.textContent;
    button.disabled = true;
    button.textContent = 'Linking…';
    try {
        await requestJson('/api/user/account-settings/linked-accounts', {
            method: 'POST',
            headers: { ...authHeaders(), 'Content-Type': 'application/json' },
            body: JSON.stringify({ provider: 'wallet', accountLabel: cashierWalletState.address })
        });
        cashierWalletState.linked = true;
        cashierWalletState.linkedAddress = cashierWalletState.address;
        button.textContent = 'Linked to your account';
        paintWalletAccount();
        // Settings and the cashier read the same stored account; refresh both so the linked
        // row appears in Settings without a reload and the cashier keeps the address.
        loadAccountSettings();
        window.dispatchEvent(new CustomEvent('hoodbits:linkedAccountsChanged'));
        if (typeof showToast === 'function') showToast('Wallet linked', 'This address is now the wallet on your account.', { tone: 'success' });
    } catch (error) {
        if (handleUnauthorized(error)) return;
        button.disabled = false;
        button.textContent = original;
        setWalletStatus(error.message || 'Could not link this wallet to your account.', 'error');
    }
}

function resetWalletDepositUi() {
    cashierWalletState.quote = null;
    cashierWalletState.sending = false;
    cashierWalletState.preparing = false;
    cashierWalletState.lastTxHash = '';
    resetWalletReview();
    setWalletDepositMethod('address');
    const input = document.getElementById('cashier-wallet-usd');
    if (input) input.value = '';
    const quoteEl = document.getElementById('cashier-wallet-quote');
    if (quoteEl) quoteEl.innerHTML = '<span>You send</span><strong>—</strong><small>Enter an amount to see the live conversion.</small>';
    const send = document.getElementById('cashier-wallet-send');
    if (send) { send.disabled = true; send.textContent = 'Review & send deposit'; }
    setWalletStatus('');
    setWithdrawalWalletStatus('');
    syncWithdrawalWalletShortcut();
}


/** Site feature flags loaded from the server so disabled features vanish from the UI. */
const siteFeatureState = {
    deposits: true,
    withdrawals: true,
    tipping: true,
    referrals: true,
    registration: true
};

/** Tab -> feature name mapping for the cashier dialog. */
const cashierTabFeatures = {
    deposit: 'deposits',
    withdraw: 'withdrawals',
    tip: 'tipping'
};

/** Current user's account status (active | frozen | under_investigation | banned). */
const accountStatusState = {
    status: 'active',
    balance: null,
    reason: ''
};

/*
 * Account status is a state, not an event.
 *
 * `initAccountStatus` runs on page load and again whenever the cashier opens, and the
 * casino's own status check runs when a game is entered. Each of them announced the same
 * restriction, so a restricted player who opened a game could get two stacked "Account
 * restricted" toasts from two scripts, then another pair after the redirect. The notice is
 * shown once per page and then at most every five minutes, which is often enough to be
 * read and rare enough to stay out of the way.
 */
const ACCOUNT_STATUS_NOTICE_KEY = 'hoodbitsAccountStatusNoticeAt';
const ACCOUNT_STATUS_NOTICE_GAP = 5 * 60 * 1000;
let accountStatusNoticeAt = 0;

function showAccountStatusNoticeOnce(status, message) {
    if (!status || status === 'active' || typeof showToast !== 'function') return false;
    const now = Date.now();
    if (now - accountStatusNoticeAt < ACCOUNT_STATUS_NOTICE_GAP) return false;
    try {
        const previous = Number(sessionStorage.getItem(ACCOUNT_STATUS_NOTICE_KEY)) || 0;
        if (previous && now - previous < ACCOUNT_STATUS_NOTICE_GAP) {
            // Remember when the next one becomes due, so the in-memory guard keeps
            // suppressing calls on this page without reading storage each time.
            accountStatusNoticeAt = previous + ACCOUNT_STATUS_NOTICE_GAP;
            return false;
        }
        sessionStorage.setItem(ACCOUNT_STATUS_NOTICE_KEY, String(now));
    } catch {
        // Storage can be disabled; the in-memory guard still applies.
    }
    accountStatusNoticeAt = now;
    showToast(
        status === 'banned' ? 'Account disabled' : 'Account restricted',
        message || (status === 'banned'
            ? 'This account is banned and cannot access the site.'
            : 'This account is restricted. Withdrawals remain available only if you have a balance.'),
        { tone: status === 'banned' ? 'error' : 'warning' }
    );
    return true;
}
// Shared with casino.js, which checks the same status before painting a game.
window.showAccountStatusNoticeOnce = showAccountStatusNoticeOnce;

/** Returns true when the named feature's UI should be visible. */
function isFeatureEnabled(featureName) {
    return Boolean(siteFeatureState[featureName] ?? true);
}

/**
 * Fetches and caches the current user's account status.
 * Displays a warning toast if the account is restricted or banned.
 */
async function initAccountStatus() {
    if (!getSessionToken()) return;
    try {
        const data = await requestJson('/api/user/account-status', {
            headers: authHeaders(),
            cache: 'no-store'
        });
        accountStatusState.status = data?.accountStatus || 'active';
        accountStatusState.balance = data?.balance != null ? Number(data.balance) : null;
        if (accountStatusState.status !== 'active') {
            showAccountStatusNoticeOnce(accountStatusState.status,
                accountStatusState.status === 'banned'
                    ? 'This account is banned and cannot access the site.'
                    : 'This account is restricted. Withdrawals remain available only if you have a balance.');
        }
    } catch (err) {
        // ignore
    }
}

function resetCashierDepositState() {
    cashierDepositState.currency = '';
    cashierDepositState.network = '';
    cashierDepositState.address = '';
    cashierDepositState.qrDataUrl = '';
    cashierDepositState.existingAddresses = null;
    cashierDepositState.ownerToken = '';
    cashierDepositState.minimums = {};
    cashierDepositState.callbacksReachable = true;
}

function ensureCashierDepositSessionIsolation() {
    const currentToken = getSessionToken() || '';
    if (cashierDepositState.ownerToken && cashierDepositState.ownerToken !== currentToken) {
        resetCashierDepositState();
    }
    cashierDepositState.ownerToken = currentToken;
}

/**
 * Fills a `<dark-select>` from a list of option objects.
 *
 * The custom element is not a `<select>`: it reads `options` as data and renders its own
 * listbox in a shadow root. Writing `<option>` children (the obvious thing, and what this
 * code used to do) leaves the control visually empty because the element never looks at its
 * light DOM. Every cashier picker goes through here so the two representations cannot drift.
 */
function setCashierSelectOptions(select, options, placeholder) {
    if (!select) return;
    if (typeof placeholder === 'string') select.placeholder = placeholder;
    select.options = Array.isArray(options) ? options : [];
}

/** The option object a `<dark-select>` is currently showing, if any. */
function selectedCashierOption(select) {
    if (!select) return null;
    const value = select.value;
    return (select.options || []).find((option) => option.value === value) || null;
}

/**
 * One coin row for a cashier picker.
 *
 * `label` is the name a person recognises and `description` is the ticker, so the control reads
 * "Bitcoin" over "BTC" rather than showing a bare symbol. The icon is the real brand mark; the
 * coloured monogram is only a fallback for a ticker the catalogue has never seen.
 */
function cashierCoinOption(code, { disabled = false, badge = '' } = {}) {
    const upper = String(code || '').trim().toUpperCase();
    const meta = getCurrencyMeta(upper);
    return {
        value: upper,
        label: meta.label || upper,
        description: meta.label === upper ? 'Cryptocurrency' : upper,
        badge: badge || '',
        icon: getCryptoIconUrl(upper) || undefined,
        iconFallback: true,
        color: meta.color,
        monogram: meta.symbol || upper,
        disabled: disabled === true
    };
}

/**
 * One chain row for a cashier picker.
 *
 * The catalogue writes a chain as `Ethereum (ERC-20)`. Splitting that into a name and a network
 * tag gives the picker two readable lines and a badge, instead of one long string that has to be
 * truncated on a phone.
 */
function cashierNetworkOption(net, assetCode) {
    const value = net.value || net.code;
    const fullLabel = net.label || value;
    const tagMatch = fullLabel.match(/^(.*?)\s*\(([^)]+)\)\s*$/);
    const chainName = (tagMatch ? tagMatch[1] : fullLabel).trim();
    const tag = tagMatch ? tagMatch[2].trim() : '';
    return {
        value,
        label: chainName,
        description: tag ? `${tag} network` : `${assetCode || chainName} network`,
        badge: tag || '',
        icon: getNetworkIconUrl(value) || undefined,
        iconFallback: true,
        color: '#6B7280',
        monogram: String(value).slice(0, 3).toUpperCase(),
        addressHint: net.addressHint || '',
        requiresDestinationTag: net.requiresDestinationTag === true,
        estimatedFeeCoin: net.estimatedFeeCoin,
        minimumCoin: net.minimumCoin
    };
}

/** "4 networks" for a coin that exists on more than one chain, otherwise nothing. */
function cashierNetworkBadge(count) {
    return count > 1 ? `${count} networks` : '';
}

// Shared cache for cashier options. Each endpoint is fetched once and reused by every tab, so
// opening Deposit then Withdraw never hits the network twice for the same catalogue. Nothing
// here is hardcoded: coins, networks, fees and limits all come from the API responses.
const cashierOptionsCache = {
    deposit: null,
    withdrawal: null,
    depositPromise: null,
    withdrawalPromise: null,
};

async function fetchCashierDepositOptions() {
    if (!cashierOptionsCache.depositPromise) {
        cashierOptionsCache.depositPromise = (async () => {
            const response = await requestJson('/api/user/payment-options', { headers: authHeaders() });
            return {
                cryptoCurrencies: Array.isArray(response.cryptoCurrencies) ? response.cryptoCurrencies : [],
                assets: Array.isArray(response.assets) ? response.assets : [],
                minimums: response.minimums || {},
                maximums: response.maximums || {},
                cryptoAvailable: response.cryptoAvailable !== false,
                callbacksReachable: response.callbacksReachable !== false,
                appMinimumUsd: Number(response.appMinimumUsd ?? response.minimumUsd ?? 1) || 1,
                appMaximumUsd: Number(response.appMaximumUsd ?? response.maximumUsd ?? 5000) || 5000,
            };
        })();
    }
    return cashierOptionsCache.depositPromise;
}

async function fetchCashierWithdrawalOptions() {
    if (!cashierOptionsCache.withdrawalPromise) {
        cashierOptionsCache.withdrawalPromise = (async () => {
            const response = await requestJson('/api/user/withdrawal-options', { headers: authHeaders() });
            return {
                assets: Array.isArray(response.assets) ? response.assets : [],
                minimumUsd: Number(response.minimumUsd) || 1,
                maximumUsd: Number(response.maximumUsd) || 10000,
                minimums: response.minimums || {},
                maximums: response.maximums || {},
                fees: response.fees || {},
            };
        })();
    }
    return cashierOptionsCache.withdrawalPromise;
}

const DEPOSIT_FALLBACK_NETWORKS = {
    BTC: [{ value: 'bitcoin', label: 'Bitcoin' }],
    ETH: [{ value: 'ethereum', label: 'Ethereum (ERC-20)' }],
    LTC: [{ value: 'litecoin', label: 'Litecoin' }],
    BCH: [{ value: 'bitcoin-cash', label: 'Bitcoin Cash' }],
    SOL: [{ value: 'solana', label: 'Solana' }],
    DOGE: [{ value: 'dogecoin', label: 'Dogecoin' }],
    XRP: [{ value: 'ripple', label: 'XRP Ledger' }],
    ADA: [{ value: 'cardano', label: 'Cardano' }],
    AVAX: [{ value: 'avalanche', label: 'Avalanche' }],
    BNB: [{ value: 'bsc', label: 'BNB Smart Chain (BEP-20)' }],
    DOT: [{ value: 'polkadot', label: 'Polkadot' }],
    POL: [{ value: 'polygon', label: 'Polygon' }],
    MATIC: [{ value: 'polygon', label: 'Polygon' }],
    TON: [{ value: 'ton', label: 'Toncoin' }],
    TRX: [{ value: 'tron', label: 'TRON (TRC-20)' }],
    USDC: [{ value: 'ethereum', label: 'Ethereum (ERC-20)' }],
    USDT: [{ value: 'ethereum', label: 'Ethereum (ERC-20)' }]
};

function clearCashierDepositAddressDisplay() {
    cashierDepositState.address = '';
    cashierDepositState.hasQr = false;
    cashierDepositState.requiresMemo = false;
    cashierWalletState.quote = null;
    cashierWalletState.lastTxHash = '';
    resetWalletReview();
    const addressSection = document.getElementById('cashier-deposit-address-section');
    const qrSection = document.getElementById('cashier-deposit-qr');
    const qrImageEl = document.getElementById('cashier-deposit-qr-image');
    const notesEl = document.getElementById('cashier-deposit-notes');
    const finePrint = document.getElementById('cashier-deposit-fine-print');
    if (addressSection) addressSection.hidden = true;
    if (qrSection) qrSection.hidden = true;
    if (qrImageEl) qrImageEl.replaceChildren();
    if (notesEl) notesEl.replaceChildren();
    if (finePrint) { finePrint.hidden = true; finePrint.textContent = ''; }
}

async function loadCashierDepositOptions() {
    const currencySelect = document.getElementById('cashier-deposit-currency');
    const networkSelect = document.getElementById('cashier-deposit-network');
    if (!currencySelect || !networkSelect) return;

    // On a cold open the catalogue can take a moment. "Select coin" in that window reads as
    // an empty list rather than as work in progress, so say what is actually happening.
    if (!Array.isArray(currencySelect.options) || currencySelect.options.length === 0) {
        currencySelect.placeholder = 'Loading coins\u2026';
        currencySelect.disabled = true;
    }

    try {
        ensureCashierDepositSessionIsolation();
        const depositOptions = await fetchCashierDepositOptions();
        cashierDepositState.minimums = depositOptions.minimums || {};
        cashierDepositState.assets = Array.isArray(depositOptions.assets) ? depositOptions.assets : [];
        cashierDepositState.appMinimumUsd = Number(depositOptions.appMinimumUsd) || 1;
        cashierDepositState.maximumUsd = Number(depositOptions.appMaximumUsd) || 10000;

        const providerCurrencies = [...new Set(depositOptions.cryptoCurrencies.map((code) => String(code).toUpperCase()))];
        const cryptoAvailable = depositOptions.cryptoAvailable !== false;
        // Tracked separately from availability: an address can be minted (cryptoAvailable) while the
        // callback URL is still unreachable, which is the "I paid but nothing credited" trap. The
        // address is shown either way, so the warning has to survive the network re-render below.
        const callbacksReachable = depositOptions.callbacksReachable !== false;
        cashierDepositState.callbacksReachable = callbacksReachable;

        // Networks come from the deposit asset catalogue (every deposit coin has its own chain),
        // falling back to DEPOSIT_FALLBACK_NETWORKS if an older response omits `assets`.
        const networksFor = (code) => {
            const upper = String(code).toUpperCase();
            const asset = depositOptions.assets.find(
                (entry) => String(entry.code).toUpperCase() === upper || String(entry.providerCode || '').toUpperCase() === upper
            );
            if (asset && Array.isArray(asset.networks) && asset.networks.length) return asset.networks;
            return DEPOSIT_FALLBACK_NETWORKS[upper] || [{ value: upper.toLowerCase(), label: getCurrencyMeta(upper).label || upper }];
        };

        const currencyOptions = providerCurrencies.map((code) => cashierCoinOption(code, {
            disabled: !cryptoAvailable,
            badge: cashierNetworkBadge(networksFor(code).length)
        }));

        setCashierSelectOptions(currencySelect, currencyOptions, 'Select coin');
        currencySelect.disabled = currencyOptions.length === 0;
        currencySelect.value = cashierDepositState.currency || '';

        if (!cryptoAvailable) {
            const reason = depositOptions.callbacksReachable === false
                ? 'Crypto deposits require a publicly reachable APP_BASE_URL for payment callbacks.'
                : 'Crypto deposits are temporarily unavailable. Please try again later.';
            setCashierDepositMessage(reason, 'error');
        }

        const syncNetworks = (code) => {
            cashierDepositState.currency = code ? String(code).toUpperCase() : '';
            cashierDepositState.network = '';
            clearCashierDepositAddressDisplay();
            if (cryptoAvailable) {
                if (cashierDepositState.callbacksReachable === false) {
                    // Available but the callback can never reach us: a real payment would sit
                    // uncredited forever. Say so before the address is shown, not after funds are gone.
                    setCashierDepositMessage(
                        'Warning: deposits cannot be credited automatically because the payment callback URL is not publicly reachable. Do not send funds until this is fixed.',
                        'error'
                    );
                } else {
                    setCashierDepositMessage('');
                }
            }

            if (!cashierDepositState.currency) {
                setCashierSelectOptions(networkSelect, [], 'Select coin first');
                networkSelect.disabled = true;
                syncWalletDepositUi();
                return;
            }

            const networks = networksFor(cashierDepositState.currency);
            const networkOptions = networks.map((net) => cashierNetworkOption(net, cashierDepositState.currency));

            setCashierSelectOptions(
                networkSelect,
                networkOptions,
                networks.length === 1 ? (networks[0].label || networks[0].value) : 'Select network'
            );
            networkSelect.disabled = networkOptions.length === 0;

            if (networkOptions.length >= 1) {
                // A saved default network applies only to the coin it was saved with; on any
                // other coin the first network is the sane choice, as before.
                const preferredNetwork = cashierDepositState.currency === walletDefaults.depositCoin
                    ? walletDefaults.network
                    : '';
                const chosenNetwork = networkOptions.find((option) => option.value === preferredNetwork)
                    || networkOptions[0];
                networkSelect.value = chosenNetwork.value;
                cashierDepositState.network = chosenNetwork.value;
                if (cryptoAvailable) autoLoadOrCreateDepositAddress();
            }
            syncWalletDepositUi();
        };

        if (currencySelect._cashierDepositChange) {
            currencySelect.removeEventListener('change', currencySelect._cashierDepositChange);
        }
        currencySelect._cashierDepositChange = (event) => {
            syncNetworks(event.detail?.value ?? currencySelect.value);
        };
        currencySelect.addEventListener('change', currencySelect._cashierDepositChange);

        if (networkSelect._cashierDepositNetworkChange) {
            networkSelect.removeEventListener('change', networkSelect._cashierDepositNetworkChange);
        }
        networkSelect._cashierDepositNetworkChange = (event) => {
            cashierDepositState.network = event.detail?.value ?? networkSelect.value;
            resetWalletReview();
            autoLoadOrCreateDepositAddress();
            syncWalletDepositUi();
            refreshWalletBalance();
        };
        networkSelect.addEventListener('change', networkSelect._cashierDepositNetworkChange);

        // Auto-select the saved default coin, or the first available one, when opening the wallet
        // with nothing selected yet.
        if (!cashierDepositState.currency && currencyOptions.length > 0 && cryptoAvailable) {
            const savedCoin = currencyOptions.find(
                (opt) => !opt.disabled && String(opt.value).toUpperCase() === walletDefaults.depositCoin
            );
            // Solana is the cashier's headline asset and the one the deposit screen is designed
        // around, so it wins over an arbitrary catalogue order when the user has no saved coin.
        const solana = currencyOptions.find(
            (opt) => !opt.disabled && String(opt.value).toUpperCase() === 'SOL'
        );
        const firstEnabled = savedCoin || solana || currencyOptions.find((opt) => !opt.disabled) || currencyOptions[0];
            if (firstEnabled) {
                cashierDepositState.currency = String(firstEnabled.value).toUpperCase();
                currencySelect.value = firstEnabled.value;
            }
        }

        // Restore or apply the selection so the network, address, and QR code render immediately.
        syncNetworks(cashierDepositState.currency);
        syncWalletDepositUi();
        maybeRestoreWalletConnection();

    } catch (err) {
        console.error('Failed to load deposit options:', err);
        currencySelect.placeholder = 'Select coin';
        currencySelect.disabled = true;
        setCashierDepositMessage(err?.message || 'We couldn\'t load deposit options. Please try again.', 'error');
    }
}


async function createCashierDepositAddress() {
    const finePrint = document.getElementById('cashier-deposit-fine-print');

    if (!cashierDepositState.currency || !cashierDepositState.network) return;

    setCashierDepositMessage('Loading deposit address...', null, true);

    try {
        const response = await requestJson('/api/user/deposits', {
            method: 'POST',
            headers: authHeaders(),
            body: JSON.stringify({
                method: 'crypto',
                currency: cashierDepositState.currency.toLowerCase(),
                amount: null
            })
        });

        const address = response.payAddress || response.address;
        if (address) {
            const netSelect = document.getElementById('cashier-deposit-network');
            const netLabel = selectedCashierOption(netSelect)?.label || response.network || cashierDepositState.network;
            const note = response.networkNote || (netLabel ? `Send only ${cashierDepositState.currency} on the ${netLabel} network. Other assets or networks may be permanently lost.` : '');
            cashierDepositState.address = address;
            setCashierDepositMessage('');
            renderDepositAddress(address, response.qrCodeSvg, note, response.payinExtraId || null);

            if (finePrint) {
                let text = response.finePrint || PERMANENT_DEPOSIT_NOTICE;
                if (cashierDepositState.callbacksReachable === false) {
                    text = '⚠ ' + text + ' WARNING: automatic crediting is not available because the payment callback URL is not publicly reachable. Do not send funds.';
                }
                finePrint.textContent = text;
                finePrint.hidden = false;
            }

            if (!response.resumed && typeof showToast === 'function') {
                showToast('Deposit address generated', `Your permanent ${cashierDepositState.currency} deposit address is ready.`, { tone: 'success' });
            }

            // Add to cache so subsequent selections are instant.
            if (!cashierDepositState.existingAddresses) cashierDepositState.existingAddresses = [];
            if (!cashierDepositState.existingAddresses.find((a) => String(a.assetCode).toUpperCase() === cashierDepositState.currency)) {
                cashierDepositState.existingAddresses.push({
                    assetCode: cashierDepositState.currency,
                    payAddress: address,
                    qrCodeSvg: response.qrCodeSvg,
                    network: response.network || note,
                    payinExtraId: response.payinExtraId || null
                });
            }

            const addressSection = document.getElementById('cashier-deposit-address-section');
            // On a phone the cashier is a bottom sheet with its own scroll area. Scrolling the
            // freshly-rendered address into view pushed the coin, network and method controls
            // out of sight before the user had seen them. The address is right below the fold
            // there; on a desktop dialog it is already visible, so this is only a no-op there.
            if (addressSection && cashierWalletState.method !== 'wallet'
                && window.matchMedia('(min-width: 721px)').matches) {
                addressSection.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
            }
        } else {
            setCashierDepositMessage(response.error || 'We couldn\'t generate a deposit address. Please try again.', 'error');
        }
    } catch (err) {
        if (handleUnauthorized(err)) return;
        console.error('Failed to create deposit address:', err);
        setCashierDepositMessage(err?.message || 'We couldn\'t generate a deposit address. Please try again.', 'error');
    }
}

async function showExistingCashierAddressIfAny() {
    const currencySelect = document.getElementById('cashier-deposit-currency');
    if (!currencySelect) return;

    ensureCashierDepositSessionIsolation();

    // Fetch the list of permanent addresses the user already has (cached after first call).
    if (!cashierDepositState.existingAddresses) {
        try {
            const response = await requestJson('/api/user/deposits/addresses', { headers: authHeaders() });
            cashierDepositState.existingAddresses = Array.isArray(response.addresses) ? response.addresses : [];
        } catch (err) {
            console.warn('Could not load existing deposit addresses:', err);
            cashierDepositState.existingAddresses = [];
        }
    }

    // If a coin is already selected and has a saved address, show it immediately.
    if (cashierDepositState.currency) {
        const existing = cashierDepositState.existingAddresses.find(
            (a) => String(a.assetCode).toUpperCase() === cashierDepositState.currency
        );
        if (existing) {
            const note = existing.network ? `Send only on the ${existing.network} network.` : '';
            renderDepositAddress(existing.payAddress, existing.qrCodeSvg, note, existing.payinExtraId || null);
        }
    }
}

async function refreshCashierDepositEstimate(currencyCode) {
    const notesEl = document.getElementById('cashier-deposit-notes');
    if (!notesEl || !currencyCode) return;
    const lower = String(currencyCode).toLowerCase();
    const upper = String(currencyCode).toUpperCase();

    try {
        const estimate = await requestJson(`/api/user/deposit-estimate?currency=${encodeURIComponent(lower)}`, {
            headers: authHeaders()
        });
        // Guard against stale response if user switched coin while request was in flight
        if (cashierDepositState.currency !== upper) return;

        notesEl.querySelectorAll('[data-estimate-note="true"]').forEach((el) => el.remove());

        if (Number.isFinite(Number(estimate?.oneUsdInCrypto)) && Number(estimate.oneUsdInCrypto) > 0) {
            const estEl = document.createElement('p');
            estEl.className = 'cashier-address-note';
            estEl.dataset.estimateNote = 'true';
            estEl.textContent = `Live rate: $1.00 USD ≈ ${Number(estimate.oneUsdInCrypto).toPrecision(6)} ${upper}`;
            notesEl.appendChild(estEl);
        }

        const minUsd = Number(estimate?.networkMinUsd ?? cashierDepositState.minimums?.[lower]);
        const finePrint = document.getElementById('cashier-deposit-fine-print');
        if (Number.isFinite(minUsd) && minUsd > 1) {
            const warnEl = document.createElement('p');
            warnEl.className = 'cashier-address-minimum';
            warnEl.dataset.estimateNote = 'true';
            warnEl.textContent = `Provider network minimum: ${minUsd.toFixed(2)} USD (deposits below this network minimum cannot be processed).`;
            notesEl.appendChild(warnEl);
            if (finePrint) {
                finePrint.textContent = `Permanent address for your account — never expires. Any deposit at or above the ${minUsd.toFixed(2)} USD network minimum is credited automatically.`;
                finePrint.hidden = false;
            }
        } else if (finePrint) {
            finePrint.textContent = PERMANENT_DEPOSIT_NOTICE;
            finePrint.hidden = false;
        }
    } catch {
        // Non-fatal: fallback to cached minimums if estimate endpoint is unreachable
        if (cashierDepositState.currency !== upper) return;
        const minUsd = Number(cashierDepositState.minimums?.[lower]);
        const finePrint = document.getElementById('cashier-deposit-fine-print');
        if (Number.isFinite(minUsd) && minUsd > 1 && !notesEl.querySelector('[data-estimate-note="true"]')) {
            const warnEl = document.createElement('p');
            warnEl.className = 'cashier-address-minimum';
            warnEl.dataset.estimateNote = 'true';
            warnEl.textContent = `Provider network minimum: ${minUsd.toFixed(2)} USD (deposits below this network minimum cannot be processed).`;
            notesEl.appendChild(warnEl);
            if (finePrint) {
                finePrint.textContent = `Permanent address for your account — never expires. Any deposit at or above the ${minUsd.toFixed(2)} USD network minimum is credited automatically.`;
                finePrint.hidden = false;
            }
        }
    }
}

function renderDepositAddress(address, qrSvg, networkNote, payinExtraId = null) {
    cashierDepositState.requiresMemo = Boolean(payinExtraId);
    const addressSection = document.getElementById('cashier-deposit-address-section');
    const qrSection = document.getElementById('cashier-deposit-qr');
    const addressEl = document.getElementById('cashier-deposit-address');
    const qrImageEl = document.getElementById('cashier-deposit-qr-image');
    const notesEl = document.getElementById('cashier-deposit-notes');

    if (addressEl) addressEl.textContent = address;
    cashierDepositState.address = address || '';
    if (addressSection) addressSection.hidden = cashierWalletState.method === 'wallet' || !address;

    cashierDepositState.hasQr = Boolean(qrSvg);
    if (qrImageEl) {
        if (qrSvg) {
            qrImageEl.innerHTML = qrSvg;
            if (qrSection) qrSection.hidden = cashierWalletState.method === 'wallet';
        } else {
            qrImageEl.replaceChildren();
            if (qrSection) qrSection.hidden = true;
        }
    }

    if (notesEl) {
        notesEl.replaceChildren();
        if (payinExtraId) {
            const tagNote = document.createElement('p');
            tagNote.className = 'cashier-address-minimum';
            tagNote.textContent = `Destination tag / Memo (required): ${payinExtraId}`;
            notesEl.appendChild(tagNote);
        }
        if (networkNote) {
            const note = document.createElement('p');
            note.className = 'cashier-address-note';
            note.textContent = networkNote;
            notesEl.appendChild(note);
        }
    }

    const finePrint = document.getElementById('cashier-deposit-fine-print');
    if (finePrint) {
        finePrint.textContent = PERMANENT_DEPOSIT_NOTICE;
        finePrint.hidden = false;
    }

    if (cashierDepositState.currency) {
        refreshCashierDepositEstimate(cashierDepositState.currency);
    }
    syncWalletDepositUi();

    // Auto-copy, if the reader asked for it. A blocked clipboard (no permission, no secure
    // context) is silent: the Copy button above is the fallback and it still works.
    if (walletDefaults.autoCopy && address && address !== cashierDepositState.lastAutoCopied) {
        cashierDepositState.lastAutoCopied = address;
        navigator.clipboard?.writeText(address).then(() => {
            if (typeof showToast === 'function') {
                showToast('Address copied', 'The deposit address is on your clipboard.', { tone: 'success' });
            }
        }).catch(() => { /* the Copy button is the fallback */ });
    }

    // Wire copy button
    const copyBtn = document.getElementById('cashier-deposit-copy');
    if (copyBtn) {
        copyBtn.onclick = () => {
            navigator.clipboard.writeText(address).then(() => {
                copyBtn.classList.add('copied');
                const text = copyBtn.querySelector('.cashier-copy-text');
                if (text) text.textContent = 'Copied!';
                setTimeout(() => {
                    copyBtn.classList.remove('copied');
                    if (text) text.textContent = 'Copy';
                }, 2000);
            });
        };
    }
}

async function autoLoadOrCreateDepositAddress() {
    ensureCashierDepositSessionIsolation();
    if (!cashierDepositState.currency || !cashierDepositState.network) return;

    // Check if we already have a cached address for this coin.
    const existing = (cashierDepositState.existingAddresses || []).find(
        (a) => String(a.assetCode).toUpperCase() === cashierDepositState.currency
    );

    if (existing) {
        const netSelect = document.getElementById('cashier-deposit-network');
        const netLabel = selectedCashierOption(netSelect)?.label || existing.network || cashierDepositState.network;
        const note = netLabel ? `Send only ${cashierDepositState.currency} on the ${netLabel} network. Other assets or networks may be permanently lost.` : '';
        setCashierDepositMessage('');
        renderDepositAddress(existing.payAddress, existing.qrCodeSvg, note, existing.payinExtraId || null);
        return;
    }

    // No existing address — generate one automatically.
    await createCashierDepositAddress();
}

function loadCashierDepositHistory() {
    // Placeholder for deposit history in cashier
    // Could show recent deposits in the deposit panel
}

function setCashierDepositMessage(text, tone, loading) {
    const box = document.getElementById('cashier-deposit-message');
    if (!box) return;
    if (text) {
        box.textContent = text || '';
        box.classList.toggle('is-error', tone === 'error');
        box.classList.toggle('is-success', tone === 'success');
        box.classList.toggle('loading', loading === true);
    } else {
        box.textContent = '';
        box.classList.remove('is-error', 'is-success', 'loading');
    }
    box.hidden = !text;
    if (text && tone === 'error') box.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

/* ------------------------------------------------------------------- cashier withdrawal */

const cashierWithdrawState = { asset: '', network: '', sourceAsset: 'USD', minimumUsd: 1, maximumUsd: 10000 };

/**
 * Repaints the withdrawal minimum/maximum from `cashierWithdrawState` and keeps
 * the amount input's bounds in step, without rebuilding the coin/network pickers.
 *
 * Used both when the options first load and when the live poll reports that an
 * owner changed the limits, so an open cashier shows the current range instead of
 * the one that was true when it was opened.
 */
function paintCashierWithdrawLimits() {
    const minimumUsd = Number(cashierWithdrawState.minimumUsd);
    const maximumUsd = Number(cashierWithdrawState.maximumUsd);
    const amountHint = document.getElementById('cashier-withdraw-amount-hint');
    if (amountHint && Number.isFinite(minimumUsd) && Number.isFinite(maximumUsd)) {
        amountHint.textContent = `Minimum $${minimumUsd.toFixed(2)}. Maximum $${maximumUsd.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}.`;
    }
    const amountInput = document.getElementById('cashier-withdraw-amount');
    if (amountInput) {
        if (Number.isFinite(minimumUsd)) amountInput.min = String(minimumUsd);
        if (Number.isFinite(maximumUsd)) amountInput.max = String(maximumUsd);
    }
    if (typeof updateCashierWithdrawFields === 'function') updateCashierWithdrawFields();
}

function refreshCashierWithdrawSources() {
    const sourceSelect = document.getElementById('cashier-withdraw-source');
    if (!sourceSelect) return;

    const cashBal = Number.isFinite(accountState.balance) ? accountState.balance : 0;
    const options = [
        {
            value: 'USD',
            label: 'Cash (USD)',
            sublabel: 'USD',
            badge: formatBalance(cashBal)
        }
    ];

    const heldCoins = (Array.isArray(accountState.coins) ? accountState.coins : []).filter((c) => {
        const amt = Number(c?.amount);
        return Number.isFinite(amt) && amt > 0;
    });

    for (const coin of heldCoins) {
        const sym = String(coin.symbol || '').toUpperCase();
        const fiatVal = Number.isFinite(Number(coin.fiatAmount)) ? ` (${formatBalance(Number(coin.fiatAmount))})` : '';
        options.push({
            value: sym,
            label: coin.label || coin.name || sym,
            sublabel: sym,
            badge: `${formatCoinAmount(coin.amount)} ${sym}${fiatVal}`,
            icon: getCryptoIconUrl(sym)
        });
    }

    setCashierSelectOptions(sourceSelect, options, 'Cash (USD)');
    const valid = options.some((o) => o.value === cashierWithdrawState.sourceAsset);
    if (!valid) cashierWithdrawState.sourceAsset = 'USD';
    sourceSelect.value = cashierWithdrawState.sourceAsset;

    if (sourceSelect._cashierSourceChange) {
        sourceSelect.removeEventListener('change', sourceSelect._cashierSourceChange);
    }
    sourceSelect._cashierSourceChange = (event) => {
        const nextSource = String(event.detail?.value ?? sourceSelect.value ?? 'USD').toUpperCase();
        cashierWithdrawState.sourceAsset = nextSource || 'USD';
        const badgeEl = document.getElementById('cashier-withdraw-badge');
        if (badgeEl) badgeEl.textContent = cashierWithdrawState.sourceAsset;

        // If user switched to a held crypto balance, auto-select that coin as destination if present
        if (cashierWithdrawState.sourceAsset !== 'USD') {
            const currencySelect = document.getElementById('cashier-withdraw-currency');
            if (currencySelect && Array.isArray(currencySelect.options) && currencySelect.options.some((o) => o.value === cashierWithdrawState.sourceAsset)) {
                currencySelect.value = cashierWithdrawState.sourceAsset;
                currencySelect.dispatchEvent(new CustomEvent('change', { detail: { value: cashierWithdrawState.sourceAsset } }));
            }
        }
        updateCashierBalance();
        if (typeof updateCashierWithdrawFields === 'function') updateCashierWithdrawFields();
    };
    sourceSelect.addEventListener('change', sourceSelect._cashierSourceChange);

    const badgeEl = document.getElementById('cashier-withdraw-badge');
    if (badgeEl) badgeEl.textContent = cashierWithdrawState.sourceAsset || 'USD';
}

async function loadCashierWithdrawalOptions() {
    const currencySelect = document.getElementById('cashier-withdraw-currency');
    const networkSelect = document.getElementById('cashier-withdraw-network');
    if (!currencySelect || !networkSelect) return;

    // Clear a previous failure before trying again. A stale red line under a picker that has
    // since loaded reads as "still broken" even when everything below it is current.
    setCashierWithdrawMessage('');

    try {
        const response = await requestJson('/api/user/withdrawal-options', { headers: authHeaders() });

        // Server returns: { assets: [...], cryptoOnly: true, minimumUsd, maximumUsd, limitsSource }
        const assets = Array.isArray(response.assets) ? response.assets : [];
        const minimumUsd = Number(response.minimumUsd) || 1;
        const maximumUsd = Number(response.maximumUsd) || 10000;
        cashierWithdrawState.minimumUsd = minimumUsd;
        cashierWithdrawState.maximumUsd = maximumUsd;

        refreshCashierWithdrawSources();

        const currencyOptions = assets.map((asset) => {
            const networks = Array.isArray(asset.networks) ? asset.networks : [];
            return cashierCoinOption(asset.code, { badge: cashierNetworkBadge(networks.length) });
        });

        setCashierSelectOptions(currencySelect, currencyOptions, currencyOptions.length ? 'Select coin' : 'No funded coins');
        currencySelect.disabled = currencyOptions.length === 0;
        if (cashierWithdrawState.asset && !currencyOptions.some((o) => o.value === cashierWithdrawState.asset)) {
            cashierWithdrawState.asset = '';
        }
        currencySelect.value = cashierWithdrawState.asset || '';

        if (currencyOptions.length === 0) {
            setCashierWithdrawMessage('No crypto currencies are currently funded in the payout wallet. Please try again later.', 'error');
        }

        const syncNetworks = (assetCode) => {
            cashierWithdrawState.asset = assetCode || '';
            cashierWithdrawState.network = '';

            const asset = assets.find((entry) => entry.code === cashierWithdrawState.asset);
            const networks = asset && Array.isArray(asset.networks) ? asset.networks : [];
            const networkOptions = networks.map((net) => {
                const option = cashierNetworkOption(net, asset.code);
                return {
                    ...option,
                    // Kept on the option object, not in `dataset`: the custom element serialises
                    // its options to JSON and only ever reads this object.
                    addressHint: net.addressHint || asset.addressHint || '',
                    requiresDestinationTag: net.requiresDestinationTag === true || asset.requiresDestinationTag === true,
                    minimumCoin: net.minimumCoin,
                    estimatedFeeCoin: net.estimatedFeeCoin
                };
            });

            setCashierSelectOptions(
                networkSelect,
                networkOptions,
                networks.length === 1 ? networks[0].label : 'Select network'
            );
            networkSelect.disabled = networkOptions.length === 0;

            // One network means there is nothing to choose, so choose it. The control stays
            // disabled: a picker with a single answer is a label, not a question.
            if (networkOptions.length >= 1) {
                const preferredNetwork = cashierWithdrawState.asset === walletDefaults.withdrawCoin
                    ? walletDefaults.network
                    : '';
                const chosenNetwork = networkOptions.find((option) => option.value === preferredNetwork)
                    || networkOptions[0];
                networkSelect.value = chosenNetwork.value;
                cashierWithdrawState.network = chosenNetwork.value;
            }
            updateCashierWithdrawFields();
            updateCashierWithdrawButtonLabel();
        };

        if (currencySelect._cashierWithdrawChange) {
            currencySelect.removeEventListener('change', currencySelect._cashierWithdrawChange);
        }
        currencySelect._cashierWithdrawChange = (event) => {
            syncNetworks(event.detail?.value ?? currencySelect.value);
        };
        currencySelect.addEventListener('change', currencySelect._cashierWithdrawChange);

        if (networkSelect._cashierWithdrawNetworkChange) {
            networkSelect.removeEventListener('change', networkSelect._cashierWithdrawNetworkChange);
        }
        networkSelect._cashierWithdrawNetworkChange = (event) => {
            cashierWithdrawState.network = event.detail?.value ?? networkSelect.value;
            updateCashierWithdrawFields();
        };
        networkSelect.addEventListener('change', networkSelect._cashierWithdrawNetworkChange);

        // The saved withdrawal coin is the opening choice; otherwise the picker keeps what the
        // reader last chose in this dialog, or nothing.
        if (!cashierWithdrawState.asset && walletDefaults.withdrawCoin
            && currencyOptions.some((option) => option.value === walletDefaults.withdrawCoin)) {
            cashierWithdrawState.asset = walletDefaults.withdrawCoin;
            currencySelect.value = walletDefaults.withdrawCoin;
        }

        // Restore the selection after a tab switch, if one was already made.
        syncNetworks(cashierWithdrawState.asset);

        paintCashierWithdrawLimits();
        autoFillWithdrawalAddress();

        // Form submit
        const form = document.getElementById('cashier-withdraw-form');
        if (form) {
            form.onsubmit = async (e) => {
                e.preventDefault();
                await submitCashierWithdrawal();
            };
        }

        // Max button
        const maxBtn = document.getElementById('cashier-withdraw-max');
        if (maxBtn) {
            maxBtn.onclick = () => {
                // "Max" means the most this request can send, which is the selected source's
                // value, not always the cash balance. Pasting the cash figure while a coin is
                // selected asked for more than that holding was worth, and the form refused.
                const sourceAsset = String(cashierWithdrawState.sourceAsset || 'USD').toUpperCase();
                let available = Number(accountState.balance);
                if (sourceAsset !== 'USD') {
                    const held = (Array.isArray(accountState.coins) ? accountState.coins : [])
                        .find((coin) => String(coin.symbol || '').toUpperCase() === sourceAsset);
                    available = Number(held?.fiatAmount);
                }
                const maximum = Number(cashierWithdrawState.maximumUsd) || available;
                const ceiling = Number.isFinite(available) ? Math.min(available, maximum) : maximum;
                if (Number.isFinite(ceiling) && amountInput) {
                    amountInput.value = ceiling.toFixed(2);
                    amountInput.dispatchEvent(new Event('input'));
                }
            };
        }

        // Paste into the withdraw address field, and copy it back out.
        const pasteBtn = document.getElementById('cashier-withdraw-paste');
        const copyBtn = document.getElementById('cashier-withdraw-copy');
        const withdrawAddressInput = document.getElementById('cashier-withdraw-address');
        if (pasteBtn && withdrawAddressInput) {
            pasteBtn.onclick = async () => {
                try {
                    const text = await navigator.clipboard.readText();
                    withdrawAddressInput.value = text;
                    withdrawAddressInput.dispatchEvent(new Event('input'));
                } catch (err) {
                    console.warn('Failed to paste from clipboard:', err);
                }
            };
        }
        if (copyBtn && withdrawAddressInput) {
            copyBtn.onclick = async () => {
                const value = withdrawAddressInput.value.trim();
                if (!value) return;
                try {
                    await navigator.clipboard.writeText(value);
                    const original = copyBtn.querySelector('.cashier-copy-text');
                    if (original) original.textContent = 'Copied!';
                    copyBtn.classList.add('copied');
                    setTimeout(() => {
                        if (original) original.textContent = 'Copy';
                        copyBtn.classList.remove('copied');
                    }, 2000);
                } catch (err) {
                    console.warn('Failed to copy to clipboard:', err);
                }
            };
        }

        // The submit state depends on the address and amount as well as the two pickers, so
        // every field that feeds it gets a listener. Without these the button stayed disabled
        // while the user typed and only a network change re-ran the check.
        const amountInput = document.getElementById('cashier-withdraw-amount');
        const addressInput = document.getElementById('cashier-withdraw-address');
        const tagInput = document.getElementById('cashier-withdraw-tag');
        const refreshSubmit = () => updateCashierWithdrawFields();
        for (const el of [amountInput, addressInput, tagInput]) {
            if (!el) continue;
            if (el._cashierWithdrawRefresh) el.removeEventListener('input', el._cashierWithdrawRefresh);
            el._cashierWithdrawRefresh = refreshSubmit;
            el.addEventListener('input', refreshSubmit);
        }

    } catch (err) {
        console.error('Failed to load withdrawal options:', err);
        setCashierWithdrawMessage('Failed to load withdrawal options. Please try again.', 'error');
    }
}

function updateCashierWithdrawButtonLabel() {
    const coinEl = document.getElementById('cashier-withdraw-coin');
    if (!coinEl) return;
    const asset = cashierWithdrawState.asset || 'COIN';
    coinEl.textContent = asset;
}

function updateCashierWithdrawConversionIcon() {
    const icon = document.getElementById('cashier-withdraw-crypto-icon');
    const conversion = document.getElementById('cashier-withdraw-conversion');
    const asset = cashierWithdrawState.asset;
    if (!icon || !conversion) return;
    if (asset && !conversion.hidden) {
        const src = getCryptoIconUrl(asset);
        if (src) {
            icon.src = src;
            icon.hidden = false;
        } else {
            icon.hidden = true;
        }
    } else {
        icon.hidden = true;
    }
}

function validateWithdrawAddressFormat(asset, network, rawAddress) {
    const address = String(rawAddress || '').trim();
    if (!address) return { valid: true, message: '' };
    if (/\s/.test(address)) {
        return { valid: false, message: 'Address cannot contain spaces.' };
    }
    const coin = String(asset || '').toUpperCase();
    const net = String(network || '').toLowerCase();

    if (net.includes('erc20') || net.includes('bep20') || net.includes('bsc') || net.includes('polygon') || net.includes('matic') || net.includes('base') || net.includes('arb') || net.includes('optimism') || net.includes('avaxc') || ['ETH', 'BNB', 'POL', 'MATIC', 'AVAX'].includes(coin) && !net.includes('sol') && !net.includes('trc') && !net.includes('ton')) {
        if (!/^0x[a-fA-F0-9]{40}$/.test(address)) {
            return { valid: false, message: `Invalid ${coin} address — expected 0x followed by 40 hex characters.` };
        }
        return { valid: true, message: `Valid ${coin} address format.` };
    }
    if (net.includes('trc20') || coin === 'TRX') {
        if (!/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(address)) {
            return { valid: false, message: 'Invalid TRON address — expected T followed by 33 base58 characters.' };
        }
        return { valid: true, message: 'Valid TRON (TRC20) address format.' };
    }
    if (net.includes('sol') || coin === 'SOL') {
        if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address)) {
            return { valid: false, message: 'Invalid Solana address format (32–44 base58 characters).' };
        }
        return { valid: true, message: 'Valid Solana address format.' };
    }
    if (coin === 'BTC') {
        if (!/^(bc1[ac-hj-np-z02-9]{11,71}|[13][a-km-zA-HJ-NP-Z1-9]{25,34})$/.test(address)) {
            return { valid: false, message: 'Invalid Bitcoin address (expected bc1..., 1..., or 3...).' };
        }
        return { valid: true, message: 'Valid Bitcoin address format.' };
    }
    if (coin === 'LTC') {
        if (!/^(ltc1[ac-hj-np-z02-9]{11,71}|[LM3][a-km-zA-HJ-NP-Z1-9]{25,34})$/.test(address)) {
            return { valid: false, message: 'Invalid Litecoin address (expected ltc1..., L..., or M...).' };
        }
        return { valid: true, message: 'Valid Litecoin address format.' };
    }
    if (coin === 'XRP') {
        if (!/^r[1-9A-HJ-NP-Za-km-z]{24,34}$/.test(address)) {
            return { valid: false, message: 'Invalid XRP address (expected r... address).' };
        }
        return { valid: true, message: 'Valid XRP address format.' };
    }
    if (coin === 'DOGE') {
        if (!/^[DA9][1-9A-HJ-NP-Za-km-z]{25,34}$/.test(address)) {
            return { valid: false, message: 'Invalid Dogecoin address format.' };
        }
        return { valid: true, message: 'Valid Dogecoin address format.' };
    }
    if (coin === 'BCH') {
        if (!/^((bitcoincash:)?[qp][a-z0-9]{41}|[13][a-km-zA-HJ-NP-Z1-9]{25,34})$/.test(address)) {
            return { valid: false, message: 'Invalid Bitcoin Cash address (expected q.../p... or bitcoincash:...).' };
        }
        return { valid: true, message: 'Valid Bitcoin Cash address format.' };
    }
    if (coin === 'TON') {
        if (!/^(EQ|UQ)[A-Za-z0-9_-]{46}$/.test(address)) {
            return { valid: false, message: 'Invalid TON address (expected EQ... or UQ...).' };
        }
        return { valid: true, message: 'Valid TON address format.' };
    }
    if (coin === 'XLM') {
        if (!/^G[A-Z2-7]{55}$/.test(address)) {
            return { valid: false, message: 'Invalid Stellar address (expected G... 56 characters).' };
        }
        return { valid: true, message: 'Valid Stellar address format.' };
    }
    if (address.length < 16) {
        return { valid: false, message: 'Address looks too short — double check before withdrawing.' };
    }
    return { valid: true, message: 'Address format looks valid.' };
}

function updateCashierWithdrawFields() {
    const networkSelect = document.getElementById('cashier-withdraw-network');
    const tagField = document.getElementById('cashier-withdraw-tag-field');
    const tagInput = document.getElementById('cashier-withdraw-tag');
    const amountInput = document.getElementById('cashier-withdraw-amount');
    const submitBtn = document.getElementById('cashier-withdraw-submit');
    const addressHint = document.getElementById('cashier-withdraw-address-hint');
    const feeHint = document.getElementById('cashier-withdraw-fee-hint');

    const hasAsset = !!cashierWithdrawState.asset;
    const hasNetwork = !!cashierWithdrawState.network;

    if (tagField) tagField.hidden = true;
    if (tagInput) tagInput.required = false;
    if (addressHint) addressHint.textContent = '';

    // Get selected network option data
    const selectedOption = selectedCashierOption(networkSelect);
    const requiresTag = selectedOption?.requiresDestinationTag === true;
    const addressHintText = selectedOption?.addressHint;
    const estimatedFee = selectedOption?.estimatedFeeCoin;

    const addressInputEl = document.getElementById('cashier-withdraw-address');
    if (addressInputEl) addressInputEl.placeholder = 'Your wallet address';

    // Tag field for networks that need it (XRP, etc.)
    if (requiresTag) {
        if (tagField) tagField.hidden = false;
        if (tagInput) tagInput.required = true;
        if (addressHint) addressHint.textContent = addressHintText || 'This network requires a destination tag/memo.';
    }

    // Update fee hint
    const minCoin = selectedOption?.minimumCoin;
    if (feeHint && estimatedFee) {
        feeHint.textContent = minCoin
            ? `Network fee: ~${estimatedFee} · Provider min: ${minCoin} ${cashierWithdrawState.asset}`
            : `Network fee: ~${estimatedFee}`;
    } else if (feeHint) {
        feeHint.textContent = minCoin
            ? `Network fee: varies by network · Provider min: ${minCoin} ${cashierWithdrawState.asset}`
            : 'Network fee: varies by network';
    }

    // Enable/disable submit and explain any blocking constraint clearly
    // The amount is denominated in USD, but the ledger it is taken from depends on the source
    // picker: cash, or one coin holding. Checking only the cash balance blocked a coin-funded
    // withdrawal outright, which is the state every account is in right after a crypto deposit
    // is credited into its coin wallet.
    const sourceAsset = String(cashierWithdrawState.sourceAsset || 'USD').toUpperCase();
    const heldSource = sourceAsset === 'USD'
        ? null
        : (Array.isArray(accountState.coins) ? accountState.coins : [])
            .find((coin) => String(coin.symbol || '').toUpperCase() === sourceAsset);
    const availableUsd = sourceAsset === 'USD'
        ? Number(accountState.balance)
        : Number(heldSource?.fiatAmount);
    const availableText = sourceAsset === 'USD'
        ? (Number.isFinite(availableUsd) ? `$${availableUsd.toFixed(2)}` : 'your cash balance')
        : (heldSource
            ? `${formatCoinAmount(heldSource.amount)} ${sourceAsset}`
            : `0 ${sourceAsset}`);
    const minimum = cashierWithdrawState.minimumUsd || 1;
    const maximum = cashierWithdrawState.maximumUsd || 10000;
    const hasBalance = Number.isFinite(availableUsd) && availableUsd >= minimum;
    const addressInput = document.getElementById('cashier-withdraw-address');
    const rawAddress = addressInput ? addressInput.value.trim() : '';
    const hasAddress = rawAddress.length > 0;
    const addrCheck = validateWithdrawAddressFormat(cashierWithdrawState.asset, cashierWithdrawState.network, rawAddress);
    const addressValid = !hasAddress || addrCheck.valid;

    if (addressHint) {
        addressHint.classList.remove('is-valid', 'is-invalid');
        if (hasAddress && addrCheck.message) {
            addressHint.textContent = addrCheck.valid ? `✓ ${addrCheck.message}` : `⚠ ${addrCheck.message}`;
            addressHint.classList.add(addrCheck.valid ? 'is-valid' : 'is-invalid');
        } else if (requiresTag) {
            addressHint.textContent = addressHintText || 'This network requires a destination tag/memo.';
        }
    }
    const rawAmount = amountInput ? amountInput.value.trim() : '';
    const parsedAmount = Number(rawAmount);
    const amountWithinBounds = Number.isFinite(parsedAmount) && parsedAmount >= minimum && parsedAmount <= maximum && (!Number.isFinite(availableUsd) || parsedAmount <= availableUsd);
    const hasTag = !requiresTag || (tagInput && tagInput.value.trim().length > 0);

    const amountHint = document.getElementById('cashier-withdraw-amount-hint');
    if (amountHint) {
        if (!hasBalance && Number.isFinite(availableUsd)) {
            amountHint.textContent = `Available ${sourceAsset === 'USD' ? 'cash' : sourceAsset} (${availableText}${sourceAsset !== 'USD' && Number.isFinite(availableUsd) ? `, worth $${availableUsd.toFixed(2)}` : ''}) is below the $${minimum.toFixed(2)} minimum withdrawal.`;
        } else if (rawAmount && Number.isFinite(parsedAmount)) {
            if (parsedAmount < minimum) {
                amountHint.textContent = `Minimum withdrawal is ${minimum.toFixed(2)} USD.`;
            } else if (parsedAmount > maximum) {
                amountHint.textContent = `Maximum withdrawal is ${maximum.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} USD.`;
            } else if (Number.isFinite(availableUsd) && parsedAmount > availableUsd) {
                amountHint.textContent = `Amount exceeds your available ${sourceAsset === 'USD' ? 'balance' : `${sourceAsset} holdings`} (${availableText}).`;
            } else {
                amountHint.textContent = `Minimum ${minimum.toFixed(2)}. Maximum ${maximum.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}.`;
            }
        } else {
            amountHint.textContent = `Minimum ${minimum.toFixed(2)}. Maximum ${maximum.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}.`;
        }
    }

    if (submitBtn) {
        submitBtn.disabled = !(hasAsset && hasNetwork && hasAddress && addressValid && amountWithinBounds && hasBalance && hasTag);
    }

    updateCashierWithdrawConversion();
    updateCashierWithdrawConversionIcon();
    syncWithdrawalWalletShortcut();
}

function updateCashierWithdrawConversion() {
    const amountInput = document.getElementById('cashier-withdraw-amount');
    const conversion = document.getElementById('cashier-withdraw-conversion');
    const conversionValue = document.getElementById('cashier-withdraw-conversion-value');
    const symbolEl = document.getElementById('cashier-withdraw-symbol');

    if (!amountInput || !conversion || !conversionValue) return;

    const amount = Number(amountInput.value);
    const asset = cashierWithdrawState.asset;

    if (Number.isFinite(amount) && amount > 0 && asset) {
        conversion.hidden = false;
        const ticker = asset.toUpperCase();
        // For USD-pegged stablecoins the figure is exact at 1:1.
        if (['USDT', 'USDC', 'BUSD', 'DAI'].includes(ticker)) {
            conversionValue.textContent = `${amount.toFixed(2)} ${ticker}`;
        } else {
            // Any other coin is converted at the live rate when the payout is created, so the
            // form must not print the USD figure as if it were a coin amount. `50.00000000 BTC`
            // for a $50 request was wrong by four orders of magnitude. When this account holds
            // the same coin, its own average rate gives a useful estimate; otherwise the line
            // says plainly that the coin amount is set at payout time.
            const held = (Array.isArray(accountState.coins) ? accountState.coins : [])
                .find((coin) => String(coin.symbol || '').toUpperCase() === ticker);
            const heldCoin = Number(held?.amount);
            const heldFiat = Number(held?.fiatAmount);
            if (heldCoin > 0 && heldFiat > 0) {
                conversionValue.textContent = `≈ ${formatCoinAmount(amount * (heldCoin / heldFiat))} ${ticker}`;
            } else {
                conversionValue.textContent = `≈ $${amount.toFixed(2)} of ${ticker}`;
            }
        }
        if (symbolEl) symbolEl.textContent = '$';
    } else {
        conversion.hidden = true;
    }
}

function loadCashierWithdrawalHistory() {
    // Placeholder for withdrawal history in cashier
}

let cashierWithdrawInFlight = false;
let cashierWithdrawLastSentAt = 0;

async function submitCashierWithdrawal() {
    if (cashierWithdrawInFlight || Date.now() - cashierWithdrawLastSentAt < 1200) return;
    const submitBtn = document.getElementById('cashier-withdraw-submit');
    const messageEl = document.getElementById('cashier-withdraw-message');
    const addressInput = document.getElementById('cashier-withdraw-address');
    const amountInput = document.getElementById('cashier-withdraw-amount');
    const tagInput = document.getElementById('cashier-withdraw-tag');

    const address = addressInput?.value.trim();
    const amount = Number(amountInput?.value);
    const tag = tagInput?.value.trim();
    const minimum = cashierWithdrawState.minimumUsd || 1;
    const maximum = cashierWithdrawState.maximumUsd || 10000;
    const balance = accountState.balance;
    const networkSelect = document.getElementById('cashier-withdraw-network');
    const selectedOption = selectedCashierOption(networkSelect);
    const requiresTag = selectedOption?.requiresDestinationTag === true;

    if (!cashierWithdrawState.asset || !cashierWithdrawState.network) {
        setCashierWithdrawMessage('Please choose a coin and network before withdrawing.', 'error');
        return;
    }
    if (!address) {
        setCashierWithdrawMessage('Please enter your destination wallet address.', 'error');
        return;
    }
    if (requiresTag && !tag) {
        setCashierWithdrawMessage('This network needs a destination tag or memo to route your funds correctly.', 'error');
        return;
    }
    if (!Number.isFinite(amount) || amount < minimum) {
        setCashierWithdrawMessage(`The minimum withdrawal is $${minimum.toFixed(2)} USD.`, 'error');
        return;
    }
    if (amount > maximum) {
        setCashierWithdrawMessage(`The maximum withdrawal is $${maximum.toFixed(2)} USD.`, 'error');
        return;
    }
    // Same source-aware ceiling as the form: a coin-funded payout is limited by that holding,
    // not by the cash balance it never touches.
    const sourceAsset = String(cashierWithdrawState.sourceAsset || 'USD').toUpperCase();
    const heldSource = sourceAsset === 'USD'
        ? null
        : (Array.isArray(accountState.coins) ? accountState.coins : [])
            .find((coin) => String(coin.symbol || '').toUpperCase() === sourceAsset);
    const availableUsd = sourceAsset === 'USD' ? Number(accountState.balance) : Number(heldSource?.fiatAmount);
    if (Number.isFinite(availableUsd) && amount > availableUsd) {
        setCashierWithdrawMessage(
            `Insufficient balance. You have ${sourceAsset === 'USD'
                ? `$${availableUsd.toFixed(2)} USD`
                : `${formatCoinAmount(heldSource?.amount)} ${sourceAsset}`} available.`,
            'error'
        );
        return;
    }

    cashierWithdrawInFlight = true;
    submitBtn.disabled = true;
    submitBtn.textContent = 'Processing...';
    setCashierWithdrawMessage('');

    try {
        const response = await requestJson('/api/user/withdraw', {
            method: 'POST',
            headers: authHeaders(),
            body: JSON.stringify({
                paymentMethod: 'crypto',
                sourceAsset: cashierWithdrawState.sourceAsset || 'USD',
                paymentAddress: address,
                assetCode: cashierWithdrawState.asset,
                network: cashierWithdrawState.network,
                amount,
                destinationTag: tag || undefined
            })
        });

        // The server decides whether a confirmation code is needed based on the user's saved
        // withdrawal_code_required preference. The client never second-guesses it: if the server
        // says confirmed, we're done; if it says requiresConfirmation, show the code panel.
        if (response.requiresConfirmation) {
            showCashierWithdrawConfirmation({
                ...response,
                amount,
                address,
                tag,
                assetCode: cashierWithdrawState.asset,
                network: cashierWithdrawState.network
            });
        } else if (response.withdrawalId || response.message || response.success) {
            const successMsg = response.message || 'Withdrawal submitted successfully.';
            setCashierWithdrawMessage(successMsg, 'success');
            if (typeof showToast === 'function') {
                showToast('Withdrawal submitted', successMsg, { tone: 'success' });
            }
            cashierWithdrawLastSentAt = Date.now();
            await refreshBalance();
            showWithdrawalSuccessDialog({
                amount,
                assetCode: cashierWithdrawState.asset,
                network: cashierWithdrawState.network,
                address,
                withdrawalId: response.withdrawalId ?? null,
                sent: Boolean(response.payout?.sent || response.success)
            });
            setTimeout(() => {
                resetCashierForms();
                switchCashierTab('withdraw');
                updateCashierWithdrawFields();
            }, 2000);
        } else {
            setCashierWithdrawMessage(response.error || 'We couldn\'t process your withdrawal. Please try again.', 'error');
        }
    } catch (err) {
        if (handleUnauthorized(err)) return;
        console.error('Withdrawal failed:', err);
        setCashierWithdrawMessage(err?.message || 'We couldn\'t process your withdrawal. Please try again.', 'error');
    } finally {
        cashierWithdrawInFlight = false;
        if (submitBtn) {
            submitBtn.innerHTML = 'Withdraw <span id="cashier-withdraw-coin">COIN</span>';
            updateCashierWithdrawButtonLabel();
            updateCashierWithdrawFields();
        }
    }
}

/**
 * The "your withdrawal was sent" receipt.
 *
 * The markup for this dialog has existed on the account page with nothing that ever opened it,
 * so a successful withdrawal only produced a line inside the cashier. A payout is the moment a
 * reader most needs a record of what left, where it went and how to check it, and the dialog is
 * the one surface already built for that.
 *
 * Returns false when the dialog is not on this page, so the caller keeps its in-panel message.
 */
function showWithdrawalSuccessDialog({ amount, assetCode, network, address, withdrawalId, sent }) {
    const dialog = document.getElementById('withdrawal-success-dialog');
    if (!dialog) return false;

    const amountEl = document.getElementById('withdrawal-success-amount');
    if (amountEl) amountEl.textContent = formatBalance(amount);
    const leadEl = document.getElementById('withdrawal-success-lead');
    if (leadEl) {
        leadEl.textContent = sent
            ? 'Your payout has been sent and will confirm on the network shortly.'
            : 'Your request is queued for review. Nothing has been sent yet.';
    }

    const rows = [['Amount', formatBalance(amount)]];
    const method = [assetCode, network ? `on ${network}` : ''].filter(Boolean).join(' ');
    if (method) rows.push(['Method', method]);
    if (address) rows.push(['Sent to', shortenAddress(address)]);
    if (withdrawalId) rows.push(['Reference', `#${withdrawalId}`]);
    renderReceiptFacts(document.getElementById('withdrawal-success-facts'), rows);

    const balanceEl = document.getElementById('withdrawal-success-balance');
    if (balanceEl) balanceEl.textContent = Number.isFinite(accountState.balance)
        ? formatBalance(accountState.balance)
        : '--';

    const receiptLink = document.getElementById('withdrawal-success-receipt');
    if (receiptLink && withdrawalId) receiptLink.href = `/receipt/withdrawal/${encodeURIComponent(withdrawalId)}`;
    if (receiptLink && !withdrawalId) receiptLink.hidden = true;

    if (!dialog.open) dialog.showModal();
    return true;
}

function showCashierWithdrawConfirmation(data) {
    const confirmSection = document.getElementById('cashier-withdraw-confirm');
    const factsEl = document.getElementById('cashier-withdraw-confirm-facts');
    const entry = document.getElementById('cashier-withdraw-entry');

    if (entry) entry.hidden = true;
    if (confirmSection) confirmSection.hidden = false;

    // Server may return either camelCase or snake_case property names
    const currency = data.currency || data.assetCode || cashierWithdrawState.asset;
    const network = data.network || cashierWithdrawState.network;
    const address = data.address || data.paymentAddress || document.getElementById('cashier-withdraw-address')?.value;
    const amount = data.amount || '';
    const tag = data.tag || data.destinationTag || '';
    const fee = data.fee || data.estimatedFee || '$0.01';
    const total = data.total || data.amount || amount;

    if (factsEl) {
        // The address and tag are whatever the user typed, so they are escaped before they
        // go anywhere near innerHTML.
        factsEl.innerHTML = `
            <dt>Coin</dt><dd>${escapeHtml(String(currency || ''))}</dd>
            <dt>Network</dt><dd>${escapeHtml(String(network || ''))}</dd>
            <dt>Address</dt><dd>${escapeHtml(String(address || ''))}</dd>
            <dt>Amount</dt><dd>${escapeHtml(String(amount))}</dd>
            ${tag ? `<dt>Tag/Memo</dt><dd>${escapeHtml(String(tag))}</dd>` : ''}
            <dt>Network fee</dt><dd>${escapeHtml(String(fee))}</dd>
            <dt>Total</dt><dd>${escapeHtml(String(total))}</dd>
        `;
    }

    // Code send button
    const sendBtn = document.getElementById('cashier-withdraw-code-send');
    const resendBtnEl = document.getElementById('cashier-withdraw-code-resend');
    const codeHintEl = document.getElementById('cashier-withdraw-code-hint');
    if (sendBtn) {
        sendBtn.hidden = false;
        if (resendBtnEl) resendBtnEl.hidden = true;
        if (codeHintEl) { codeHintEl.hidden = true; codeHintEl.textContent = ''; }
        sendBtn.onclick = async () => {
            const activeBtn = !sendBtn.hidden ? sendBtn : resendBtnEl;
            if (activeBtn) {
                activeBtn.disabled = true;
                activeBtn.textContent = 'Sending...';
            }
            setCashierWithdrawMessage('');
            try {
                const payload = {
                    paymentMethod: 'crypto',
                    // The source decides which balance the code is issued against. Without it the
                    // code request validated the cash balance for a coin-funded payout and told
                    // the user they were short when they were not.
                    sourceAsset: cashierWithdrawState.sourceAsset || 'USD',
                    paymentAddress: String(address || '').trim(),
                    assetCode: currency,
                    network,
                    amount: Number(amount),
                    destinationTag: tag ? String(tag).trim() : undefined
                };
                const sent = await requestJson('/api/user/withdrawals/code', {
                    method: 'POST',
                    headers: authHeaders(),
                    body: JSON.stringify(payload)
                });
                sendBtn.hidden = true;
                if (resendBtnEl) resendBtnEl.hidden = false;
                if (codeHintEl) {
                    codeHintEl.textContent = sent.expiresInMinutes
                        ? `Code sent. It expires in ${sent.expiresInMinutes} minutes.`
                        : 'Code sent to your email.';
                    codeHintEl.hidden = false;
                }
                setCashierWithdrawMessage('Verification code sent to your email.', 'success');
            } catch (err) {
                if (handleUnauthorized(err)) return;
                setCashierWithdrawMessage(err?.message || 'Failed to send code. Please try again.', 'error');
            } finally {
                sendBtn.disabled = false;
                sendBtn.textContent = 'Email me a code';
                if (resendBtnEl) {
                    resendBtnEl.disabled = false;
                    resendBtnEl.textContent = 'Send another';
                }
            }
        };
    }

    // Resend button
    const resendBtn = document.getElementById('cashier-withdraw-code-resend');
    if (resendBtn) {
        resendBtn.onclick = () => sendBtn?.click();
    }

    // Back out of the confirmation step without submitting anything.
    const cancelBtn = document.getElementById('cashier-withdraw-cancel');
    if (cancelBtn) {
        cancelBtn.onclick = () => {
            if (confirmSection) confirmSection.hidden = true;
            if (entry) entry.hidden = false;
            setCashierWithdrawMessage('');
            document.getElementById('cashier-withdraw-submit')?.focus();
        };
    }

    const confirmBtn = document.getElementById('cashier-withdraw-confirm-btn');
    if (confirmBtn) {
        confirmBtn.onclick = () => confirmCashierWithdrawal();
    }

    // Confirm form submit
    const codeInput = document.getElementById('cashier-withdraw-code');
    if (codeInput) {
        codeInput.value = '';
        codeInput.focus();
        codeInput.onkeydown = (e) => {
            if (e.key === 'Enter') confirmCashierWithdrawal();
        };
    }
}

async function confirmCashierWithdrawal() {
    const codeInput = document.getElementById('cashier-withdraw-code');
    const messageEl = document.getElementById('cashier-withdraw-message');

    const code = codeInput?.value.trim();
    if (!code || code.length !== 6) {
        setCashierWithdrawMessage('Enter the 6-digit code.', 'error');
        return;
    }

    const confirmSection = document.getElementById('cashier-withdraw-confirm');
    const entry = document.getElementById('cashier-withdraw-entry');
    const confirmBtn = document.getElementById('cashier-withdraw-confirm-btn');

    if (confirmBtn) {
        confirmBtn.disabled = true;
        confirmBtn.textContent = 'Confirming...';
    }
    setCashierWithdrawMessage('');

    try {
        const response = await requestJson('/api/user/withdraw', {
            method: 'POST',
            headers: authHeaders(),
            body: JSON.stringify({
                paymentMethod: 'crypto',
                sourceAsset: cashierWithdrawState.sourceAsset || 'USD',
                paymentAddress: document.getElementById('cashier-withdraw-address')?.value.trim(),
                assetCode: cashierWithdrawState.asset,
                network: cashierWithdrawState.network,
                amount: Number(document.getElementById('cashier-withdraw-amount')?.value),
                destinationTag: document.getElementById('cashier-withdraw-tag')?.value.trim() || undefined,
                code
            })
        });

        if (response.withdrawalId || response.message || response.success) {
            const successMsg = response.message || 'Withdrawal confirmed and submitted.';
            const confirmedAmount = Number(document.getElementById('cashier-withdraw-amount')?.value);
            const confirmedAddress = document.getElementById('cashier-withdraw-address')?.value.trim();
            if (confirmSection) confirmSection.hidden = true;
            if (entry) entry.hidden = false;
            await refreshBalance();
            showWithdrawalSuccessDialog({
                amount: confirmedAmount,
                assetCode: cashierWithdrawState.asset,
                network: cashierWithdrawState.network,
                address: confirmedAddress,
                withdrawalId: response.withdrawalId ?? null,
                sent: Boolean(response.payout?.sent || response.success)
            });
            resetCashierForms();
            switchCashierTab('withdraw');
            updateCashierWithdrawFields();
            if (typeof showToast === 'function') {
                showToast('Withdrawal confirmed', successMsg, { tone: 'success' });
            }
            setCashierWithdrawMessage(successMsg, 'success');
        } else {
            setCashierWithdrawMessage(response.error || 'Confirmation failed.', 'error');
        }
    } catch (err) {
        if (handleUnauthorized(err)) return;
        console.error('Confirmation failed:', err);
        setCashierWithdrawMessage(err?.message || 'Confirmation failed. Please try again.', 'error');
    } finally {
        if (confirmBtn) {
            confirmBtn.disabled = false;
            confirmBtn.textContent = 'Confirm withdrawal';
        }
    }
}

function setCashierWithdrawMessage(text, tone) {
    const box = document.getElementById('cashier-withdraw-message');
    if (!box) return;
    box.textContent = text || '';
    box.classList.toggle('is-error', tone === 'error');
    box.classList.toggle('is-success', tone === 'success');
    box.hidden = !text;
    if (text && tone === 'error') box.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

/* ------------------------------------------------------------------- cashier tip */

function syncCashierTipBalance() {
    const available = accountState.balance;
    const shown = Number.isFinite(available) ? formatBalance(available) : '--';
    const availEl = document.getElementById('cashier-tip-available');
    if (availEl) availEl.textContent = `Available: ${shown}`;

    const amountInput = document.getElementById('cashier-tip-amount');
    const submitBtn = document.getElementById('cashier-tip-submit');
    if (amountInput) amountInput.min = String(TIP_MINIMUM_USD);
    if (submitBtn) submitBtn.disabled = !Number.isFinite(available) || available < TIP_MINIMUM_USD;

    // The form had no submit handler at all: pressing "Send tip" did nothing. Wire it here,
    // where the tip tab is set up, rather than relying on a click listener in the markup.
    const tipForm = document.getElementById('cashier-tip-form');
    if (tipForm) {
        tipForm.onsubmit = (event) => {
            event.preventDefault();
            submitCashierTip();
        };
    }

    const hint = document.getElementById('cashier-tip-amount-hint');
    if (hint) hint.textContent = `Minimum ${formatBalance(TIP_MINIMUM_USD)}. No maximum.`;

    const tipMaxBtn = document.getElementById('cashier-tip-max');
    if (tipMaxBtn) {
        tipMaxBtn.onclick = () => {
            if (Number.isFinite(available) && amountInput) {
                amountInput.value = available.toFixed(2);
                amountInput.dispatchEvent(new Event('input'));
            }
        };
    }

    // Quick amount buttons
    document.querySelectorAll('.cashier-quick-amount-btn').forEach((btn) => {
        btn.onclick = () => {
            const amount = Number(btn.dataset.amount);
            if (amountInput) {
                amountInput.value = amount;
                amountInput.dispatchEvent(new Event('input'));
            }
            document.querySelectorAll('.cashier-quick-amount-btn').forEach(b => b.classList.remove('is-active'));
            btn.classList.add('is-active');
        };
    });
}

function setCashierRedeemMessage(text, tone) {
    const box = document.getElementById('cashier-redeem-message');
    if (!box) return;
    box.textContent = text || '';
    box.classList.toggle('is-error', tone === 'error');
    box.classList.toggle('is-success', tone === 'success');
    box.hidden = !text;
    if (text && tone === 'error') box.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

let cashierRedeemInFlight = false;
let cashierRedeemLastSentAt = 0;

function setupCashierRedeem() {
    const form = document.getElementById('cashier-redeem-form');
    if (!form || form._cashierRedeemReady) return;
    form._cashierRedeemReady = true;
    const submitBtn = document.getElementById('cashier-redeem-submit');
    const codeInput = document.getElementById('cashier-redeem-code');

    form.onsubmit = async (e) => {
        e.preventDefault();
        if (cashierRedeemInFlight || Date.now() - cashierRedeemLastSentAt < 1200) return;
        const code = codeInput ? codeInput.value.trim() : '';
        if (!code) {
            setCashierRedeemMessage('Please enter a gift or reward code.', 'error');
            return;
        }
        cashierRedeemInFlight = true;
        if (submitBtn) { submitBtn.disabled = true; submitBtn.textContent = 'Redeeming...'; }
        setCashierRedeemMessage('');
        try {
            const response = await requestJson('/api/user/redeem', {
                method: 'POST',
                headers: authHeaders(),
                body: JSON.stringify({ code })
            });
            if (response && (response.ok || response.success || response.amount != null)) {
                cashierRedeemLastSentAt = Date.now();
                const msg = response.message || 'Code redeemed successfully.';
                setCashierRedeemMessage(msg, 'success');
                if (typeof showToast === 'function') {
                    showToast('Promo code redeemed', msg, { tone: 'success' });
                }
                if (codeInput) codeInput.value = '';
                refreshBalance();
            } else {
                setCashierRedeemMessage(response?.error || 'We couldn\'t redeem that code. Please check it and try again.', 'error');
            }
        } catch (err) {
            if (handleUnauthorized(err)) return;
            console.error('Redeem failed:', err);
            setCashierRedeemMessage(err?.message || 'We couldn\'t redeem that code. Please try again.', 'error');
        } finally {
            cashierRedeemInFlight = false;
            if (submitBtn) { submitBtn.disabled = false; submitBtn.textContent = 'Redeem'; }
        }
    };
}

let cashierTipInFlight = false;
let cashierTipLastSentAt = 0;

async function submitCashierTip() {
    if (cashierTipInFlight || Date.now() - cashierTipLastSentAt < 1200) return;
    const usernameInput = document.getElementById('cashier-tip-username');
    const amountInput = document.getElementById('cashier-tip-amount');
    const submitBtn = document.getElementById('cashier-tip-submit');
    const messageEl = document.getElementById('cashier-tip-message');

    const username = usernameInput?.value.trim();
    const amount = Number(amountInput?.value);
    const available = accountState.balance;

    if (!username) {
        setCashierTipMessage('Please enter the username you\'d like to tip.', 'error');
        usernameInput?.focus();
        return;
    }
    if (!/^[A-Za-z0-9_-]{3,32}$/.test(username)) {
        setCashierTipMessage('Usernames should be 3-32 characters: letters, numbers, underscores or hyphens.', 'error');
        usernameInput?.focus();
        return;
    }
    if (!Number.isFinite(amount) || amount < TIP_MINIMUM_USD) {
        setCashierTipMessage(`The minimum tip is $${TIP_MINIMUM_USD.toFixed(2)} USD.`, 'error');
        amountInput?.focus();
        return;
    }
    if (Number.isFinite(available) && amount > available) {
        setCashierTipMessage(`Insufficient balance. You have $${available.toFixed(2)} USD available.`, 'error');
        amountInput?.focus();
        return;
    }

    cashierTipInFlight = true;
    submitBtn.disabled = true;
    submitBtn.textContent = 'Sending...';
    setCashierTipMessage('');

    try {
        const response = await requestJson('/api/user/tips', {
            method: 'POST',
            headers: authHeaders(),
            body: JSON.stringify({ username, amount })
        });

        if (response && (response.id || response.amount != null || response.success)) {
            cashierTipLastSentAt = Date.now();
            const successMsg = `Sent $${amount.toFixed(2)} tip to ${response.recipientUsername || username}.`;
            setCashierTipMessage(successMsg, 'success');
            if (typeof showToast === 'function') {
                showToast('Tip sent', successMsg, { tone: 'success' });
            }
            usernameInput.value = '';
            amountInput.value = '';
            document.querySelectorAll('.cashier-quick-amount-btn').forEach(b => b.classList.remove('is-active'));
            refreshBalance();
        } else {
            setCashierTipMessage(response?.error || 'We couldn\'t send your tip. Please try again.', 'error');
        }
    } catch (err) {
        if (handleUnauthorized(err)) return;
        console.error('Tip failed:', err);
        setCashierTipMessage(err?.message || 'We couldn\'t send your tip. Please try again.', 'error');
    } finally {
        cashierTipInFlight = false;
        if (submitBtn) {
            const available = accountState.balance;
            submitBtn.disabled = !Number.isFinite(available) || available < TIP_MINIMUM_USD;
            submitBtn.textContent = 'Send tip';
        }
    }
}

function setCashierTipMessage(text, tone) {
    const box = document.getElementById('cashier-tip-message');
    if (!box) return;
    box.textContent = text || '';
    box.classList.toggle('is-error', tone === 'error');
    box.classList.toggle('is-success', tone === 'success');
    box.hidden = !text;
    if (text && tone === 'error') box.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

/* ------------------------------------------------------------------- tip (legacy redirect) */

function syncTipBalance() {
    syncCashierTipBalance();
}

function setTipMessage(text, tone) {
    setCashierTipMessage(text, tone);
}

function openTipDialog() {
    openCashier('tip');
}

/**
 * Checks the tip form before any request goes out.
 *
 * Everything knowable on this side is checked here, so a form that cannot succeed does not get to
 * spend a request. What cannot be checked -- whether the balance has moved since it was painted,
 * whether the name exists -- is the server's to answer, and it is the only party that knows.
 */
function validateTip() {
    const usernameEl = document.getElementById('tip-username');
    const amountEl = document.getElementById('tip-amount');
    const username = usernameEl ? usernameEl.value.trim() : '';
    const amount = Number(amountEl ? amountEl.value : NaN);

    if (!username) {
        setTipMessage('Enter the username you are tipping.', 'error');
        usernameEl?.focus();
        return null;
    }
    if (!/^[A-Za-z0-9_-]{3,32}$/.test(username)) {
        setTipMessage('Usernames are 3-32 characters: letters, numbers, underscores or hyphens.', 'error');
        usernameEl?.focus();
        return null;
    }
    if (!Number.isFinite(amount) || amount <= 0) {
        setTipMessage('Enter an amount.', 'error');
        amountEl?.focus();
        return null;
    }
    if (amount < TIP_MINIMUM_USD) {
        setTipMessage(`The minimum tip is ${formatBalance(TIP_MINIMUM_USD)}.`, 'error');
        amountEl?.focus();
        return null;
    }
    const balance = accountState.balance;
    if (Number.isFinite(balance) && amount > balance) {
        setTipMessage('That is more than your balance.', 'error');
        amountEl?.focus();
        return null;
    }
    return { username, amount };
}

/**
 * Sends the tip.
 *
 * One request, with no confirmation step between the form and it. That is the difference from a
 * withdrawal and it is deliberate: a withdrawal's destination is an address the reader typed, and a
 * wrong one is unrecoverable, so it earns a code. A tip's destination is a username the reader
 * chose on purpose, and nothing leaves this site, so the code would cost a round trip and an
 * inbox to guard against a typo that cannot send money to a stranger.
 */
async function submitTip() {
    if (tipState.sending) return;
    const details = validateTip();
    if (!details) return;

    tipState.sending = true;
    const button = document.getElementById('tip-submit');
    const original = button ? button.textContent : 'Send tip';
    if (button) { button.disabled = true; button.textContent = 'Sending...'; }
    setTipMessage('');

    try {
        const tip = await requestJson('/api/user/tips', {
            method: 'POST',
            headers: { ...authHeaders(), 'Content-Type': 'application/json' },
            body: JSON.stringify(details)
        });

        for (const id of ['tip-username', 'tip-amount']) {
            const element = document.getElementById(id);
            if (element) element.value = '';
        }
        await refreshBalance();
        syncTipBalance();
        loadTipHistory();
        showToast('Tip sent', `${formatBalance(tip.amount)} sent to ${tip.recipientUsername}.`, { tone: 'success' });
    } catch (error) {
        if (handleUnauthorized(error)) return;
        setTipMessage(error.message || 'Could not send the tip.', 'error');
    } finally {
        tipState.sending = false;
        if (button) { button.textContent = original; button.disabled = false; }
        syncTipBalance();
    }
}

async function loadTipHistory() {
    const container = document.getElementById('tip-history');
    if (!container) return;
    if (!getSessionToken()) { container.textContent = 'Sign in to see your tips.'; return; }
    try {
        const result = await requestJson('/api/user/tips', {
            headers: authHeaders(),
            cache: 'no-store'
        });
        container.replaceChildren();
        if (!result.rows.length) {
            container.textContent = 'No tips yet.';
            return;
        }
        for (const row of result.rows) container.append(buildTipRow(row));
    } catch (error) {
        if (handleUnauthorized(error)) return;
        container.textContent = error.message || 'Could not load your tips.';
    }
}

/** One row in the tip history. The direction is stated, because a signed number is not one. */
function buildTipRow(row) {
    const element = document.createElement('div');
    element.className = 'history-row';

    const main = document.createElement('div');
    main.className = 'history-main';
    const label = document.createElement('strong');
    label.textContent = row.direction === 'sent' ? `To ${row.counterparty}` : `From ${row.counterparty}`;
    const when = document.createElement('span');
    when.className = 'history-subtitle';
    when.textContent = formatDateTime(row.createdAt);
    main.append(label, when);

    const badge = document.createElement('span');
    badge.className = `payment-status ${row.direction === 'sent' ? 'processing' : 'confirmed'}`;
    badge.textContent = `${row.direction === 'sent' ? '−' : '+'}${formatBalance(row.amount)}`;

    element.append(main, badge);
    return element;
}

/**
 * Whether the deposit panel is currently showing a live address someone still has to pay.
 *
 * Read off the panel rather than off any tracked state, because the question is "is there
 * something on screen right now that the wallet's own navigation would destroy" -- and the panel
 * is the only thing that knows.
 */
function hasLiveDepositPanel() {
    const instructions = document.getElementById('deposit-instructions');
    return Boolean(instructions) && !instructions.hidden && instructions.childElementCount > 0;
}

function openDeposits(options = {}) {
    // Redirect to cashier dialog
    openCashier('deposit', options);
}





/**
 * The one place the deposit button is turned back on.
 *
 * It is never turned off for the amount. The provider's quoted minimum is an advisory figure
 * that moves between reads, and gating submission on it made deposits impossible to create for
 * amounts the provider would in fact have taken: the form simply refused to submit, with no
 * way for the user to find out why. The provider is asked instead, and the server's
 * `isProviderMinimumRefusal` path turns a real refusal into a message with a number in it.
 *
 * What remains here is the genuinely blocking case -- no payment method available at all, or a
 * chosen coin that is disabled. No amount fixes those, and a live button that goes nowhere is
 * worse than a dead one.
 */
function setDepositSubmitEnabled() {
    const submit = document.getElementById('deposit-submit');
    if (submit) submit.disabled = Boolean(depositBlockedForAvailability());
}

/**
 * Whether a deposit cannot be created at all right now, as opposed to merely being risky.
 *
 * Split from the amount so the option-painting and the end-of-submission paths can ask this
 * without also asking the floor question, which no longer gates anything.
 *
 * Crypto only. The card path is gone from this app -- there is no card markup to submit it from
 * and no hosted checkout to send anyone to -- so availability is one question rather than two,
 * and a coin the server has marked unavailable is the only thing that blocks the button.
 */
function depositBlockedForAvailability() {
    const chosen = depositState.options?.currencies?.find((c) => c.code === depositState.currency);
    if (chosen?.disabled) return true;
    return !depositState.options?.cryptoAvailable;
}



async function loadDepositOptions() {
    const submit = document.getElementById('deposit-submit');
    const title = document.getElementById('deposit-provider-title');
    const copy = document.getElementById('deposit-provider-copy');
    const notice = document.getElementById('provider-notice');
    const providerFinePrint = document.getElementById('deposit-provider-fine-print');
    if (submit) submit.disabled = true;
    if (notice) notice.classList.remove('is-ready', 'is-offline', 'is-compact');
    // The fine print belongs to the "ready" state only, so it is cleared with the rest of
    // the notice rather than being left behind if a later load reports an outage.
    if (providerFinePrint) providerFinePrint.hidden = true;
    if (title) title.textContent = 'Checking payment providers';
    if (copy) copy.textContent = 'Contacting the configured payment services...';

    try {
        const options = await requestJson('/api/user/payment-options', {
            headers: authHeaders()
        });
        depositState.options = options;

        // Crypto only. There is no card option in the markup, and no hosted checkout to send anyone to,
        // so the card path is not read here: a control that is not on the page is a control that
        // costs a lookup and tells the reader nothing.

        const currencySelect = document.getElementById('deposit-currency');
        if (currencySelect && Array.isArray(options.cryptoCurrencies)) {
            const previous = currencySelect.value;
            currencySelect.replaceChildren(...options.cryptoCurrencies.map((currency) => {
                const option = document.createElement('option');
                option.value = currency;
                // The provider's own floor is shown in the list itself, phrased as a starting
                // The picker names the coin and nothing else.
                //
                // The provider's quoted range used to be printed against every option, as a
                // lower and an upper figure. Three reasons it is not: the figure moves between
                // reads, it is not the number that decides acceptance (the provider is asked at
                // payment creation and its refusal comes back as a sentence carrying the
                // figure), and a permanent figure beside the coin reads as this site's minimum
                // when it is the provider's. So the option is the coin's name, which is what
                // the reader is choosing between.
                option.textContent = cryptoCurrencyNames[currency];
                return option;
            }));
            // The coin that has already been chosen is kept, rather than re-picking on every load.
            if (previous && currencySelect.querySelector(`option[value="${CSS.escape(previous)}"]`)) {
                currencySelect.value = previous;
            } else {
                // Opens on the coin the provider will accept the least of. The app imposes no
                // minimum of its own, so this is purely about the first impression: the provider's
                // order opens on a coin with a floor near $18.80, which reads as "nothing small is
                // possible here" before the reader has sent anything.
                const cheapest = [...(options.cryptoCurrencies || [])].sort((a, b) => {
                    const floor = (code) => {
                        const value = Number(options.minimums?.[code]);
                        return Number.isFinite(value) && value > 0 ? value : Number.MAX_SAFE_INTEGER;
                    };
                    return floor(a) - floor(b);
                })[0];
                if (cheapest) currencySelect.value = cheapest;
            }
        }

        // Repaint after the method may have moved. The selection is settled above, before the
        // coin list and the amount bounds are read, because both of those depend on it -- the
        // old fallback sat after them, so the bounds were computed for a method the user was
        // no longer on, and it never repainted the buttons, leaving the active highlight on
        // the card that had just been ruled out.
        updateDepositFields();

        // Nothing is said when the provider works.
        //
        // This used to read "Provider available" and "Pay by crypto." on every healthy
        // deployment. That is a confirmation of something the reader did not ask about and cannot
        // act on, and it sat between them and the form. A panel that only speaks up when there is
        // a problem is a panel worth reading when it does.
        //
        // The reassurance that used to ride along with it is not lost: it is the fine print
        // under the form, where a reader who wants it will find it.
        if (options.cryptoAvailable) {
            if (notice) {
                notice.classList.remove('is-ready', 'is-offline', 'is-compact');
                notice.hidden = true;
            }
            if (title) title.textContent = '';
            if (copy) copy.textContent = '';
            if (providerFinePrint) {
                providerFinePrint.textContent = 'Your balance is credited only after the provider confirms the payment.';
                providerFinePrint.hidden = false;
            }
        } else {
            if (notice) notice.classList.add('is-offline');
            if (title) title.textContent = 'Deposits are not available';
            if (copy) copy.textContent = 'This deployment has no crypto payment provider configured.';
        }

        // A locally hosted build cannot receive confirmations: the provider posts to
        // APP_BASE_URL from the public internet and cannot resolve localhost. Without saying so
        // the deposit is created, the address is shown, the money is sent, and the balance
        // simply never moves -- which reads as a broken provider rather than a callback that could
        // not be delivered.
        //
        // Said here rather than under the form. It was its own block above the submit button, and
        // that block was permanent on a local build: a warning that never goes away and never
        // changes stops being read as a warning and starts being part of the page.
        if (options.callbacksReachable === false) {
            if (notice) notice.classList.add('is-offline');
            if (title) title.textContent = 'Payments will not be credited automatically';
            if (copy) {
                copy.textContent = options.publicBaseUrl
                    ? `This build is hosted at ${options.publicBaseUrl}, which payment providers cannot reach. `
                      + 'Deposits will not be credited until APP_BASE_URL points at a public HTTPS address.'
                    : 'This build cannot receive payment confirmations, so deposits will not be credited automatically.';
            }
            if (submit) submit.disabled = true;
        }
        updateDepositFields();
    } catch (error) {
        if (notice) notice.classList.add('is-offline');
        if (title) title.textContent = 'Payment providers unavailable';
        if (copy) copy.textContent = error.message;
        if (submit) submit.disabled = true;
    }
}

/**
 * Sets the second line of a payment-method card.
 *
 * The card's own `<span>` is reused rather than a new element created per load, so the
 * descriptor is not rebuilt on every options refresh -- which matters because the refresh
 * happens every time the dialog opens, and rebuilding a node the user may be reading is how
 * a label ends up flickering.
 */
function describeDepositMethod(button, text) {
    if (!button) return;
    const target = button.querySelector('[data-method-detail]') || button.querySelector('span');
    if (target) target.textContent = text;
}

/**
 * Why a payment method is unavailable, as the customer reads it.
 *
 * The server distinguishes a deployment that was never set up from one where the provider
 * itself is refusing right now, because the two have opposite meanings: the first will stay
 * broken until someone configures it, the second usually clears on its own. Collapsing them
 * into one "unavailable" string is what made a Stripe account-level refusal look like a
 * missing environment variable.
 */
function unavailableDescriptor(reason) {
    return reason === 'temporarily unavailable'
        ? 'Temporarily unavailable, try again later'
        : 'Not configured on this deployment';
}

function updateDepositFields() {
    // There is no method picker and no card path. The group and its label were removed rather
    // than hidden, so what is on screen is the one thing that works and the button always says
    // what pressing it does.
    const cryptoFields = document.getElementById('crypto-deposit-fields');
    if (cryptoFields) cryptoFields.hidden = false;
    const submit = document.getElementById('deposit-submit');
    if (submit) submit.textContent = 'Generate crypto payment address';

    if (submit) {
        // Three reasons the button can be off, and all three are real: the selected method is
        // unavailable, nothing on this deployment can take a payment, or the amount is below the
        // floor for the chosen coin. The floor is re-checked here rather than only while typing,
        // Only availability gates this, not the amount -- see `depositBlockedForAvailability`. The
        // floor is advisory and is allowed to be wrong without blocking a payment.
        submit.disabled = depositBlockedForAvailability();
    }
}



async function createDeposit(event) {
    event.preventDefault();
    const submit = document.getElementById('deposit-submit');
    if (!submit) return;
    const currencyEl = document.getElementById('deposit-currency');
    const originalLabel = submit.textContent;

    // No amount on the wire, and this is load-bearing rather than tidiness.
    //
    // The form has no amount field: a permanent address serves whatever is sent to it. Sending
    // one anyway would store that figure as the value the deposit is credited for, and a user who
    // sent something different would have their deposit refused by the webhook with no way to
    // recover it. So the request names the currency and nothing else.
    submit.disabled = true;
    submit.textContent = 'Generating address...';
    setFormMessage('deposit-message', '');

    try {
        const result = await requestJson('/api/user/deposits', {
            method: 'POST',
            headers: {
                ...authHeaders(),
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                method: 'crypto',
                currency: currencyEl?.value
            })
        });

        if (result.checkoutUrl) {
            window.location.assign(result.checkoutUrl);
            return;
        }

        renderDepositInstructions(result);
        // Written into the cache as well as painted, so switching back to this coin shows its
        // address immediately instead of asking the server for something this page already knows.
        if (result.payAddress && result.assetCode) {
            depositState.savedAddresses[String(result.assetCode).toUpperCase()] = {
                payAddress: result.payAddress,
                payinExtraId: result.payinExtraId,
                assetCode: result.assetCode,
                network: result.network,
                qrCodeSvg: result.qrCodeSvg || null
            };
            depositState.savedAddressesLoaded = true;
        }
        const depositForm = document.getElementById('deposit-form');
        if (depositForm) depositForm.hidden = true;
        await loadDepositHistory();
        // No interval is started here any more. The page-wide live sync already covers this
        // case and does it better: it keeps the balance, both history lists, the header, and
        // any other open dialog in step, it backs off when the server is unhealthy, and it
        // stops while the tab is hidden. A second timer polling the same data on a different
        // schedule was the reason the deposit panel could be up to ten seconds behind
        // everything else on the page.
        // The deposit is outstanding, so the sync should look again promptly rather than
        // settling into the idle beat.
        liveState.awaitingDeposit = true;
        paintDepositStatus();
        paintLiveIndicator();
        scheduleLiveSync();
    } catch (error) {
        setFormMessage('deposit-message', error.message, 'error');
        // A provider-level refusal changes what this deployment can offer, not just this
        // submission: the server has already stopped advertising the method. Reloading the
        // options is what moves the card button to greyed-out with the reason on it, so the
        // user's next action is visible on the form instead of being another attempt at the
        // same dead end.
        if (error.status === 503) {
            await loadDepositOptions().catch(() => {});
        }
        updateDepositFields();
    } finally {
        const depositForm = document.getElementById('deposit-form');
        if (depositForm && !depositForm.hidden) {
            // Not `= false`: the amount may still be under the coin's floor, and re-enabling
            // the button would undo the reason it was disabled.
            setDepositSubmitEnabled();
            submit.textContent = originalLabel;
        }
    }
}

function renderDepositInstructions(result) {
    const instructions = document.getElementById('deposit-instructions');
    if (!instructions) return;
    instructions.replaceChildren();

    const heading = document.createElement('h3');
    heading.textContent = 'Send your deposit';

    const lead = document.createElement('p');
    lead.className = 'receipt-lead';

    const stage = document.createElement('div');
    stage.className = 'receipt-stage';

    // The permanent-address banner, and the single most important sentence on this panel.
    //
    // Everything else here is ambiguous by default. A deposit address with a countdown reads as
    // "use this now or lose it", which is exactly the wrong instruction for an address that never
    // expires -- and wrong in the expensive direction, because someone who believes the address is
    // about to die either hurries a payment they should have taken their time over, or abandons a
    // deposit they had already started.
    //
    // Said plainly, in the accent colour, above the address rather than in a footnote under it:
    // this is the fact that changes what the reader does next.
    if (result.permanent || result.resumed || !result.expiresAt) {
        const banner = document.createElement('p');
        banner.className = 'deposit-permanent';
        // "No minimum" used to be in this sentence and it was not true: the provider enforces a
        // per-coin minimum and this app does not credit anything worth under a dollar. Promising
        // no minimum and then not crediting the send is the worst version of the copy.
        banner.textContent =
            'This address is yours permanently. Send to it whenever you like, as many times as you '
            + 'like, and each deposit is credited separately. There is no countdown.';
        stage.append(banner);
    }

    if (result.qrCodeSvg) {
        const qr = document.createElement('div');
        qr.className = 'receipt-qr';
        // The SVG arrives already rendered and scannable, so it is inserted as markup
        // rather than as an image source. It is produced by our own server from the
        // address the provider gave us, not by anything the page fetched.
        qr.innerHTML = result.qrCodeSvg;
        stage.append(qr);
    }

    const details = document.createElement('div');
    details.className = 'receipt-details';

    const countdown = buildCountdown(result.expiresAt);
    if (countdown) {
        details.append(countdown);
    }

    const isExpired = countdown && (() => {
        const deadline = Number(countdown.dataset.deadline);
        return Number.isFinite(deadline) && Date.now() >= deadline;
    })();

    if (isExpired) {
        lead.textContent = 'This deposit address has expired. Start a new deposit to get a fresh address and countdown.';
        lead.style.color = 'var(--warning)';
    } else {
        // "Any amount", never a figure. A permanent address serves every payment sent to it, so
        // printing a number beside it tells the reader to send something the deposit is not
        // credited for -- and the figure quoted would be the one this app last read, not a
        // promise about what the next payment will be accepted for.
        lead.textContent = `Send any amount of ${result.assetCode} on the ${result.network} network.`
            + ' It is credited as soon as the payment is confirmed.';
    }

    const network = document.createElement('p');
    network.className = 'receipt-meta';
    network.textContent = `Network: ${result.network}`;

    const warning = document.createElement('p');
    warning.className = 'deposit-warning';
    warning.textContent = `Send only ${result.assetCode} on the ${result.network} network. Sending another asset, or the same asset on a different network, loses the funds and cannot be recovered.`;

    const addressLabel = document.createElement('p');
    addressLabel.className = 'receipt-label';
    addressLabel.textContent = 'Your deposit address';

    // The address, in a bordered box with the copy control inside it.
    //
    // Boxed rather than bare text because it is the one string on the panel a person has to read
    // character by character before comparing it against their wallet, and a line of monospace
    // with a button floating next to it gives that string nowhere to sit. The copy button goes
    // *inside* for the same reason: a control beside the value invites reading it as a label,
    // and one inside reads as part of the value it belongs to.
    const addressRow = document.createElement('div');
    addressRow.className = 'deposit-address-row';

    const address = document.createElement('code');
    address.className = 'deposit-address';
    address.textContent = result.payAddress;

    const copy = document.createElement('button');
    copy.className = 'copy-address';
    copy.type = 'button';
    copy.setAttribute('aria-label', 'Copy your deposit address');
    copy.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" '
        + 'viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" '
        + 'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
        + '<rect x="9" y="9" width="12" height="12" rx="2"></rect>'
        + '<path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg>';
    copy.addEventListener('click', async () => {
        try {
            await navigator.clipboard.writeText(result.payAddress);
            // Swapped for a tick rather than a word. The button is an icon inside the address
            // box, and "Copied" written there would sit over the value it is meant to confirm
            // copying -- and would make the box jump as its width changed.
            copy.classList.add('is-copied');
            copy.setAttribute('aria-label', 'Address copied');
        } catch {
            // Clipboard access can be refused (no permission, insecure context). Selecting
            // the address is the useful fallback, so the user can still copy manually.
            copy.classList.add('is-failed');
            const selection = window.getSelection();
            const range = document.createRange();
            range.selectNodeContents(address);
            selection.removeAllRanges();
            selection.addRange(range);
        }
        // Back to the icon after a moment, so the box is left as it was found.
        window.setTimeout(() => {
            copy.classList.remove('is-copied', 'is-failed');
            copy.setAttribute('aria-label', 'Copy your deposit address');
        }, 1600);
    });
    addressRow.append(address, copy);

    // Chains that route by a destination tag cannot receive from the address alone, so it
    // is called out here rather than only in the withdrawal form.
    if (result.payinExtraId) {
        const extra = document.createElement('p');
        extra.className = 'receipt-meta is-strong';
        extra.textContent = `Also send this destination tag: ${result.payinExtraId}`;
        details.append(extra);
    }

    details.append(network, warning, addressLabel, addressRow);

    const note = document.createElement('p');
    note.className = 'receipt-note';
    // Replaced by the live status as soon as one arrives, so the two are never both on
    // screen saying different things about the same deposit.
    note.id = 'deposit-status-note';
    note.textContent = 'Your balance updates automatically once the provider confirms the payment.';

    const again = document.createElement('button');
    again.className = 'button button-light button-wide';
    again.type = 'button';
    again.textContent = 'Make another deposit';
    again.addEventListener('click', resetDepositForAnother);

    // Only show the QR and payment details when the address is still live. An expired
    // address that the user scans or copies is money in the wind.
    if (!isExpired) {
        stage.append(details);
    }

    instructions.append(heading, lead, stage, note, again);
    // Tracked so the live sync can find this panel's note without another id lookup, and so
    // it knows which deposit the status belongs to. A permanent address has no deposit row until
    // money arrives, so it carries no id and the sync watches for an arrival instead.
    activeDeposit = {
        id: result.depositId || null,
        note,
        permanent: Boolean(result.permanent || result.isPermanent),
    };
    paintDepositProgress('waiting');
    instructions.hidden = false;

    if (countdown) startCountdown();
}

/**
 * Builds the "expires in" readout, or null when the provider quoted no deadline.
 *
 * A QR and an address with no deadline is the exact state that produces a user sending
 * funds to an address the provider has already retired. The countdown is only shown when
 * there is a real timestamp to count to -- an invented default would be worse than none.
 */
function buildCountdown(expiresAt) {
    if (!expiresAt) return null;
    const deadline = new Date(expiresAt).getTime();
    if (!Number.isFinite(deadline)) return null;

    const element = document.createElement('p');
    element.className = 'receipt-countdown';
    element.dataset.deadline = String(deadline);
    element.textContent = 'Checking how long this address stays valid...';
    return element;
}

let depositCountdownTimer;

/** Paints the expiry readout once, then on a timer until the deadline passes. */
function startCountdown() {
    window.clearInterval(depositCountdownTimer);
    depositCountdownTimer = undefined;

    const paint = () => {
        const element = document.querySelector('.receipt-countdown');
        if (!element) {
            window.clearInterval(depositCountdownTimer);
            depositCountdownTimer = undefined;
            return;
        }
        const remaining = Math.floor((Number(element.dataset.deadline) - Date.now()) / 1000);
        if (remaining <= 0) {
            element.textContent = 'This address has expired. Start a new deposit to get a fresh one.';
            element.classList.add('is-expired');
            window.clearInterval(depositCountdownTimer);
            depositCountdownTimer = undefined;
            return;
        }
        const minutes = Math.floor(remaining / 60);
        const seconds = String(remaining % 60).padStart(2, '0');
        element.textContent = `This address expires in ${minutes}:${seconds}. Send before then.`;
    };

    // Painted immediately so the readout never shows placeholder text for a second.
    paint();
    depositCountdownTimer = window.setInterval(paint, 1000);
}

/**
 * Returns the dialog to the entry form so a second deposit can be started.
 *
 * Without this the form stayed hidden behind the instructions panel, so making another
 * deposit meant closing and reopening the dialog -- and re-reading the provider status.
 */
/**
 * Paints the saved permanent address for the selected coin, if this account has one.
 *
 * Synchronous, because "instantly" is the requirement. A saved address is fixed for the life of
 * the account, so there is nothing to re-check: once the list has been fetched, switching coins
 * is a lookup and a repaint. The network is consulted only to fill a cold cache, and its answer
 * repaints whatever is selected at the time -- so an address that arrives after the reader has
 * already moved on still appears, rather than being dropped as stale.
 *
 * A panel that cannot show a remembered address is still a working panel: the form is untouched
 * and the button mints one. Nothing here is worth an error message.
 */
function showExistingAddressIfAny() {
    const select = document.getElementById('deposit-currency');
    if (!select || !select.value) return;
    if (document.getElementById('deposit-instructions')?.childElementCount) return;

    const wanted = String(select.value).toUpperCase();
    const cached = depositState.savedAddresses[wanted];
    if (cached) paintSavedAddress(cached, wanted);
    if (!depositState.savedAddressesLoaded) loadSavedAddresses();
}

/** Draws a cached address, having first confirmed the reader still wants that coin. */
function paintSavedAddress(existing, wanted) {
    const select = document.getElementById('deposit-currency');
    // The cache lookup is synchronous, but a render callback may not be: repainting a coin the
    // reader has already switched away from would be worse than showing nothing.
    if (!select || String(select.value).toUpperCase() !== wanted) return;

    const panel = document.getElementById('deposit-instructions');
    if (panel && panel.childElementCount) return;

    renderDepositInstructions({
        payAddress: existing.payAddress,
        payAmount: null,
        payinExtraId: existing.payinExtraId,
        assetCode: existing.assetCode,
        network: existing.network,
        qrCodeSvg: existing.qrCodeSvg || null,
        // A permanent address has no deadline. Null here is what stops the panel printing a
        // countdown against an address that does not expire -- which reads as "use this now or
        // lose it", the wrong instruction in the expensive direction.
        expiresAt: null,
        // Marks this as the account's own address rather than one just minted for a single
        // payment, so the panel says so in words rather than by the absence of a timer.
        permanent: true
    });

    const form = document.getElementById('deposit-form');
    if (form) form.hidden = true;
    liveState.awaitingDeposit = true;
    paintDepositStatus();
}

/**
 * Fills the saved-address cache, once.
 *
 * Guarded against re-entry because the deposit dialog is opened from several places on the page
 * and each of them calls this. The answer is the same every time until a new address is minted,
 * which is also when the caller that minted it writes the cache directly.
 */
async function loadSavedAddresses() {
    if (depositState.savedAddressesLoading) return;
    depositState.savedAddressesLoading = true;
    try {
        const result = await requestJson('/api/user/deposits/addresses', { headers: authHeaders() });
        const next = {};
        for (const entry of result.addresses || []) {
            const code = String(entry.assetCode).toUpperCase();
            if (code) next[code] = entry;
        }
        depositState.savedAddresses = next;
        depositState.savedAddressesLoaded = true;
        // Repaint against whatever is selected now, not against whatever was selected when the
        // request went out.
        showExistingAddressIfAny();
    } catch {
        // A cache that could not be filled is not a failure: the form still mints an address, and
        // the next open tries again. Nothing here is worth an error message.
    } finally {
        depositState.savedAddressesLoading = false;
    }
}

function resetDepositForAnother() {
    window.clearInterval(depositCountdownTimer);
    depositCountdownTimer = undefined;
    paintDepositProgress('idle');

    const instructions = document.getElementById('deposit-instructions');
    if (instructions) {
        instructions.replaceChildren();
        instructions.hidden = true;
    }

    const form = document.getElementById('deposit-form');
    if (form) form.hidden = false;
    const submit = document.getElementById('deposit-submit');
    if (submit) {
        // Through the helper, for the same reason as the end of a submission: the amount that
        // was in the box a moment ago may be under the coin's floor, and a second deposit starts
        // with the box disabled until the user types something payable.
        setDepositSubmitEnabled();
        // One label, always. There is no card path to branch to, so a button offering a hosted
        // checkout page for some method is a promise about a page this app has no route to.
        submit.textContent = 'Generate crypto payment address';
    }

    clearDepositMessage();
    updateDepositFields();
    document.getElementById('deposit-currency')?.focus();
}

/* ------------------------------------------------------------ withdrawals */

function openWithdrawal() {
    // Redirect to cashier dialog
    openCashier('withdraw');
}

/**
 * Loads the supported destinations once and builds the pickers from them.
 *
 * The asset and network lists used to be duplicated in this file and in the payout
 * controller. They now come from the server, so adding a destination there is enough.
 */
async function loadWithdrawalOptions() {
    const assetContainer = document.getElementById('withdraw-asset-options');
    if (!assetContainer) return;

    // Built once and kept on the state, so it is not torn down and rebuilt underneath the
    // reader every time the options are re-read -- which is what happens each time the panel is
    // opened, and would close an open listbox under the pointer.
    if (!withdrawState.assetSelect && window.CurrencySelect) {
        withdrawState.assetSelect = window.CurrencySelect.create({
            onChange: (value) => {
                withdrawState.asset = value;
                withdrawState.network = '';
                renderNetworkChoices();
                updateWithdrawFields();
            }
        });
        assetContainer.append(withdrawState.assetSelect);
    }

    try {
        if (!withdrawState.options) {
            // The "Loading" text goes into a *sibling*, not into the container. Setting
            // `textContent` on the container replaced whatever was in it -- including the picker
            // that had just been appended above -- so the control vanished and was replaced by a
            // line of text that then never went away, because nothing was left to paint over it.
            // The panel read "Loading currencies..." permanently.
            const pending = document.getElementById('withdraw-assets-loading');
            if (pending) pending.hidden = false;
            withdrawState.options = await requestJson('/api/user/withdrawal-options', {
                headers: authHeaders()
            });
        }
        // Declared out here rather than inside the branch: it has to be reachable whether the
        // options were already loaded -- in which case nothing above ran and the name below would
        // be reading a variable that was never declared.
        const loading = document.getElementById('withdraw-assets-loading');
        if (loading) loading.hidden = true;
        const options = withdrawState.options;

        // The floor and ceiling are the provider's, but the balance is the real limit, so
        // both are reconciled here rather than leaving the box to a stale pair of bounds.
        const amount = document.getElementById('withdraw-amount');
        if (amount) amount.min = String(options.minimumUsd);
        syncWithdrawBalance();
        updateWithdrawAmountHint();

        // The currencies, drawn as a listbox rather than a `<select>`.
        //
        // A native select cannot show what this control has to show: a coin glyph, the name and
        // its ticker together, and the spendable figure for that coin on the right. The browser's
        // own control puts every option on one line in one style, so the figure either is missing
        // or has to be jammed into the label as text -- and a ticker repeated in a label read by
        // a screen reader on every option is worse than not having one.
        //
        // Each entry carries the balance, because the question this control answers is "which of
        // these can I actually pay out in", and an answer needing a second field is an answer the
        // reader has to hold two numbers in their head to use.
        if (withdrawState.assetSelect && window.CurrencySelect) {
            withdrawState.assetSelect.setOptions(
                options.assets.map((asset) => ({
                    value: asset.code,
                    label: `${asset.symbol} ${asset.label}`,
                    symbol: asset.symbol,
                    // Don't show cash balance per asset - it's the same cash pool for all.
                    // The cash balance is shown once in the dialog header instead.
                    available: undefined
                })),
                withdrawState.asset || options.assets[0]?.code || ''
            );
        } else {
            renderChoiceGroup(assetContainer, 'withdrawAsset',
                options.assets.map((asset) => ({
                    value: asset.code,
                    label: `${asset.symbol} ${asset.label}`,
                    symbol: asset.symbol
                })),
                withdrawState.asset || options.assets[0]?.code || '',
                (value) => {
                    withdrawState.asset = value;
                    withdrawState.network = '';
                    renderNetworkChoices();
                    updateWithdrawFields();
                });
        }

        if (!withdrawState.network) renderNetworkChoices();
        updateWithdrawFields();
    } catch (error) {
        // The error goes in a sibling too. Clearing the container would remove the picker
        // permanently, and the next successful load would have nothing to paint into.
        const loading = document.getElementById('withdraw-assets-loading');
        if (loading) {
            loading.hidden = false;
            loading.textContent = error.message || 'Could not load your currencies.';
        }
        if (handleUnauthorized(error)) {
            // `handleUnauthorized` has already started the redirect to sign in. Closing the
            // cashier is all that is left; re-opening the old account dialog here would paint
            // the sign-in form back over the page on the way out.
            const cashierDialog = document.getElementById('cashier-dialog');
            if (cashierDialog) cashierDialog.close();
            return;
        }
        setCashierWithdrawMessage(error.message, 'error');
    }
}

/**
 * Builds a group of card-style radio buttons.
 *
 * Radios rather than buttons so the form still submits natively, keyboard arrow keys
 * move between options, and `:has(input:checked)` does the visual selection.
 */
function renderChoiceGroup(container, name, options, selected, onChange) {
    container.replaceChildren(...options.map((option) => {
        const label = document.createElement('label');
        label.className = 'choice';

        const input = document.createElement('input');
        input.type = 'radio';
        input.name = name;
        input.value = option.value;
        input.checked = option.value === selected;

        if (option.symbol) {
            const badge = document.createElement('span');
            badge.className = 'asset-symbol';
            badge.textContent = option.symbol;
            badge.setAttribute('aria-hidden', 'true');
            label.append(badge);
        }

        const text = document.createElement('span');
        text.textContent = option.label;
        label.append(input, text);

        input.addEventListener('change', () => {
            if (input.checked) onChange(option.value);
        });
        return label;
    }));
}

function selectedAsset() {
    return withdrawState.options?.assets.find((asset) => asset.code === withdrawState.asset) || null;
}

function renderNetworkChoices() {
    const select = document.getElementById('withdraw-network');
    const row = document.getElementById('withdraw-network-row');
    if (!select) return;
    const asset = selectedAsset();
    const networks = asset?.networks || [];
    const previous = withdrawState.network;

    if (networks.length <= 1) {
        // Hidden outright for the assets with one network. For those the control asked a question
        // with only one possible answer and spent a full row on it, which is the row the reader
        // actually wanted for the address. The coin names the chain -- BTC is Bitcoin, SOL is
        // Solana -- so nothing is lost.
        if (row) row.hidden = true;
        // Hidden is not unset: the form still submits a network, and the asset names the only
        // one there is. Leaving it empty would make the server refuse a request the reader filled
        // in correctly.
        withdrawState.network = networks[0]?.value || '';
        return;
    }

    // USDT and USDC keep it. They live on four and three chains, and three of those are EVM
    // chains whose addresses are byte-for-byte the same `0x` string -- an address cannot say
    // which one the reader means, so the control is the only thing standing between a typo and a
    // payout that never arrives.
    if (row) row.hidden = false;
    select.replaceChildren(...networks.map((network) => {
        const option = document.createElement('option');
        option.value = network.value;
        option.textContent = network.label;
        return option;
    }));
    if (networks.some((network) => network.value === previous)) {
        select.value = previous;
    } else {
        withdrawState.network = select.value;
    }
}

/**
 * Guesses the network from the address, where the address is unambiguous.
 *
 * Only ever called for assets with more than one network, and only ever sets a value the address
 * actually rules out. TRON's `T...` addresses cannot exist on Ethereum or Bitcoin, so a match
 * there is a fact rather than a preference. Everything else is left to the reader, because the
 * three EVM chains share one address format and guessing between them would be a coin flip
 * presented as a convenience.
 */
function guessNetworkFromAddress(address) {
    const value = String(address || '').trim();
    if (!value) return '';
    const asset = selectedAsset();
    if (!asset || (asset.networks || []).length <= 1) return '';
    return /^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(value) ? 'tron' : '';
}

function selectedNetwork() {
    const asset = selectedAsset();
    return asset?.networks.find((network) => network.value === withdrawState.network) || null;
}

/** Shows the destination, network, and resulting balance for the current selection. */
function updateWithdrawFields() {
    const isCrypto = withdrawState.method === 'crypto';
    const cryptoFields = document.getElementById('crypto-withdraw-fields');
    if (cryptoFields) cryptoFields.hidden = !isCrypto;

    const addressLabel = document.getElementById('withdraw-address-label');
    const address = document.getElementById('withdraw-address');
    if (!addressLabel || !address) return;
    if (isCrypto) {
        addressLabel.textContent = 'Wallet address';
        address.placeholder = 'Your wallet address';
        address.autocomplete = 'off';
        address.spellcheck = false;
    } else {
        addressLabel.textContent = withdrawState.method === 'venmo' ? 'Venmo username' : 'PayPal email address';
        address.placeholder = withdrawState.method === 'venmo' ? 'Your Venmo username' : 'you@example.com';
        address.autocomplete = withdrawState.method === 'venmo' ? 'off' : 'email';
        address.spellcheck = false;
    }

    const hintId = 'withdraw-address-hint';
    if (isCrypto) {
        const network = selectedNetwork();
        setHint(hintId, network?.addressHint || 'Check that the network matches the address you are sending to.');
    } else {
        const method = withdrawState.options?.methods.find((entry) => entry.value === withdrawState.method);
        setHint(hintId, method?.hint || '');
    }

    // Some chains route by a destination tag or memo as well as the address. A correct
    // XRP address with no tag cannot receive anything, and nothing in the address format
    // reveals that, so the field appears for exactly the assets that need it.
    const asset = selectedAsset();
    const tagField = document.getElementById('withdraw-tag-field');
    const needsTag = isCrypto && asset?.requiresDestinationTag === true;
    if (tagField) {
        tagField.hidden = !needsTag;
        const tagInput = document.getElementById('withdraw-tag');
        if (tagInput) tagInput.required = needsTag;
    }

    // The network picker is the authoritative list for the chosen asset, so it is only
    // required while a crypto destination is being described.
    const networkEl = document.getElementById('withdraw-network');
    if (networkEl) networkEl.required = isCrypto;
    updateWithdrawSummary();
}

function updateWithdrawSummary() {
    renderWithdrawalConfirm();
    const summary = document.getElementById('withdraw-summary');
    const amountEl = document.getElementById('withdraw-amount');
    const destinationEl = document.getElementById('withdraw-address');
    const amount = amountEl ? Number(amountEl.value) : 0;
    const destination = destinationEl ? destinationEl.value.trim() : '';
    const isCrypto = withdrawState.method === 'crypto';

    const rows = [];
    if (Number.isFinite(amount) && amount > 0) rows.push(['Amount', formatBalance(amount)]);
    if (isCrypto) {
        const asset = selectedAsset();
        const network = selectedNetwork();
        if (asset) rows.push(['Asset', `${asset.symbol} (${asset.label})`]);
        if (network) rows.push(['Network', network.label]);
        // Both of these come from the provider and were being fetched on every open of
        // this form, then never shown. A withdrawal quote that omits the network fee is the
        // kind of surprise that turns into a support ticket, so they are stated explicitly.
        if (Number.isFinite(network?.estimatedFeeCoin) && network.estimatedFeeCoin > 0) {
            rows.push(['Network fee', `~${network.estimatedFeeCoin} ${asset?.symbol || ''}`.trim()]);
        }
        if (Number.isFinite(network?.minimumCoin) && network.minimumCoin > 0) {
            rows.push(['Provider minimum', `${network.minimumCoin} ${asset?.symbol || ''}`.trim()]);
        }
    } else {
        const method = withdrawState.options?.methods.find((entry) => entry.value === withdrawState.method);
        if (method) rows.push(['Method', method.label]);
    }
    if (destination) rows.push(['Sending to', destination]);

    if (Number.isFinite(amount) && amount > 0 && Number.isFinite(accountState.balance)) {
        rows.push(['Balance after', formatBalance(Math.max(0, accountState.balance - amount))]);
    }

    if (rows.length === 0) {
        if (summary) summary.hidden = true;
        return;
    }

    if (!summary) return;

    const list = document.createElement('dl');
    for (const [term, value] of rows) {
        const dt = document.createElement('dt');
        dt.textContent = term;
        const dd = document.createElement('dd');
        dd.textContent = value;
        list.append(dt, dd);
    }
    summary.replaceChildren(list);
    summary.hidden = false;
}

/**
 * Checks the destination before the request is sent.
 *
 * The server already validates the address and rejects a bad one, so this is not a
 * security control -- it is there so an obviously wrong entry is caught while the user is
 * still looking at the field, instead of after a round trip and a rejection. The message
 * is specific, because "invalid address" is the least helpful thing to tell someone whose
 * address is one character long.
 */
function validateWithdrawalDestination() {
    const addressEl = document.getElementById('withdraw-address');
    const address = addressEl ? addressEl.value.trim() : '';
    const method = withdrawState.method;

    if (!address) {
        setHint('withdraw-address-hint', 'Enter where the funds should go.', true);
        return false;
    }

    if (method === 'paypal' && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(address)) {
        setHint('withdraw-address-hint', 'PayPal needs a valid email address.', true);
        return false;
    }
    if (method === 'venmo' && !/^[A-Za-z0-9._-]{3,25}$/.test(address)) {
        setHint('withdraw-address-hint', 'Venmo usernames are 3-25 letters, numbers, dots, dashes or underscores.', true);
        return false;
    }
    if (method === 'crypto') {
        // Whitespace inside an address is never valid, and pasting one is the usual cause
        // of a transfer that silently disappears.
        if (/\s/.test(address)) {
            setHint('withdraw-address-hint', 'A wallet address cannot contain spaces. Check for a stray space or line break.', true);
            return false;
        }
        if (address.length < 16) {
            setHint('withdraw-address-hint', 'That address looks too short to be a real wallet address.', true);
            return false;
        }
        const tagField = document.getElementById('withdraw-tag-field');
        const tagInput = document.getElementById('withdraw-tag');
        if (tagField && !tagField.hidden && !(tagInput?.value.trim())) {
            setHint('withdraw-address-hint', 'This network routes by destination tag as well as address, so the tag is required.', true);
            return false;
        }
    }

    return true;
}

/**
 * Everything the server needs to describe this withdrawal, in one place.
 *
 * Both the code request and the final submit build their body from this, and the server binds
 * the code to the same values. Two separate literals here would be how the two could drift
 * apart, and the symptom would be a code that is rejected for reasons the user cannot see.
 */
function withdrawalRequestBody() {
    const isCrypto = withdrawState.method === 'crypto';
    const amountEl = document.getElementById('withdraw-amount');
    const addressEl = document.getElementById('withdraw-address');
    const tagEl = document.getElementById('withdraw-tag');
    return {
        amount: Number(amountEl?.value),
        paymentMethod: withdrawState.method,
        paymentAddress: addressEl ? addressEl.value.trim() : '',
        assetCode: isCrypto ? withdrawState.asset : null,
        network: isCrypto ? withdrawState.network : null,
        destinationTag: isCrypto
            ? (tagEl ? tagEl.value.trim() || null : null)
            : null
    };
}

/** Shows what a code is about to authorise, and hides the step again. */
function renderWithdrawalConfirm() {
    const panel = document.getElementById('withdraw-confirm');
    const facts = document.getElementById('withdraw-confirm-facts');
    if (!panel || !facts) return;

    const body = withdrawalRequestBody();
    if (!body.paymentAddress) {
        panel.hidden = true;
        return;
    }

    const list = document.createElement('div');
    const rows = [['Amount', formatBalance(body.amount)]];
    if (body.paymentMethod === 'crypto' && body.assetCode) {
        rows.push(['Coin', [body.assetCode, body.network].filter(Boolean).join(' on ')]);
    } else {
        rows.push(['Method', body.paymentMethod === 'paypal' ? 'PayPal' : 'Bank transfer']);
    }
    rows.push(['To', body.destinationTag ? `${body.paymentAddress} (${body.destinationTag})` : body.paymentAddress]);

    for (const [term, value] of rows) {
        const dt = document.createElement('dt');
        dt.textContent = term;
        const dd = document.createElement('dd');
        dd.textContent = value;
        list.append(dt, dd);
    }
    facts.replaceChildren(list);
    panel.hidden = false;

    // The code is bound to the amount and destination it was sent for. Editing either after the
    // fact leaves a code the server will reject, so the step is re-armed here instead of letting
    // the user type six digits at a dead code and spend one of five attempts finding out.
    if (withdrawState.codeFor && withdrawalCodeTarget(body) !== withdrawState.codeFor) {
        withdrawState.codeFor = null;
        const codeInput = document.getElementById('withdraw-code');
        if (codeInput) codeInput.value = '';
        const send = document.getElementById('withdraw-code-send');
        if (send) {
            send.disabled = false;
            send.textContent = 'Email me a new code';
        }
        const resend = document.getElementById('withdraw-code-resend');
        if (resend) resend.hidden = false;
        const hint = document.getElementById('withdraw-code-hint');
        if (hint) {
            hint.hidden = false;
            hint.textContent = 'You changed the amount or destination, so the previous code no longer applies. Request a new one.';
        }
    }
}

/** The exact values the code is bound to, as one comparable string. */
function withdrawalCodeTarget(body) {
    return [body.amount, body.paymentMethod, body.assetCode, body.network, body.paymentAddress, body.destinationTag].join('|');
}

/** Disables confirmation once a code has been sent, and reports the window it is good for. */
function markWithdrawalCodeSent(minutes) {
    const send = document.getElementById('withdraw-code-send');
    const resend = document.getElementById('withdraw-code-resend');
    const hint = document.getElementById('withdraw-code-hint');
    if (send) {
        send.disabled = true;
        send.textContent = 'Code sent';
    }
    if (resend) resend.hidden = false;
    if (hint) {
        hint.hidden = false;
        hint.textContent = `Check your inbox. The code is good for ${minutes} minutes and only works for this amount and destination.`;
    }
    document.getElementById('withdraw-code')?.focus();
}

/** Asks the server for a code for exactly the withdrawal described on screen. */
async function sendWithdrawalCode() {
    const button = document.getElementById('withdraw-code-send');
    const resend = document.getElementById('withdraw-code-resend');
    const hint = document.getElementById('withdraw-code-hint');
    const original = button?.textContent;
    const body = withdrawalRequestBody();

    if (button) {
        button.disabled = true;
        button.textContent = 'Sending...';
    }
    if (resend) resend.disabled = true;
    if (hint) hint.hidden = true;

    try {
        const result = await requestJson('/api/user/withdrawals/code', {
            method: 'POST',
            headers: {
                ...authHeaders(),
                'Content-Type': 'application/json'
            },
            body: JSON.stringify(body)
        });
        // Remembered only after the server confirms it sent one, so a failed request does not
        // leave a code that was never issued being treated as valid.
        withdrawState.codeFor = withdrawalCodeTarget(body);
        markWithdrawalCodeSent(result.expiresInMinutes ?? 10);
    } catch (error) {
        if (hint) {
            hint.hidden = false;
            hint.textContent = error.message;
        }
        if (button) {
            button.disabled = false;
            button.textContent = original;
        }
        if (resend) resend.disabled = false;
    }
}

async function submitWithdrawal(event) {
    event.preventDefault();
    const button = document.getElementById('withdraw-submit');

    // Checked before the request rather than after, so a typo does not cost a round trip.
    if (!validateWithdrawalDestination()) {
        const addressEl = document.getElementById('withdraw-address');
        if (addressEl) addressEl.focus();
        return;
    }

    // The server will refuse a withdrawal without a matching code, and it is bound to the
    // amount and destination. Caught here so the user is sent to the code step rather than
    // shown a rejection they have not been given a way to fix.
    const code = String(document.getElementById('withdraw-code')?.value || '').trim();
    if (!/^\d{6}$/.test(code)) {
        renderWithdrawalConfirm();
        document.getElementById('withdraw-code')?.focus();
        setFormMessage('withdraw-message', 'Enter the 6-digit code we emailed you.', 'error');
        return;
    }

    if (!button) return;
    button.disabled = true;
    button.textContent = 'Submitting...';
    setFormMessage('withdraw-message', '');

    try {
        const result = await requestJson('/api/user/withdraw', {
            method: 'POST',
            headers: {
                ...authHeaders(),
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({ ...withdrawalRequestBody(), code })
        });

        showWithdrawalConfirmation(result);
        notifyWithdrawalSubmitted(result);
        const amountEl = document.getElementById('withdraw-amount');
        if (amountEl) amountEl.value = '';
        const addressEl = document.getElementById('withdraw-address');
        if (addressEl) addressEl.value = '';
        const tagEl = document.getElementById('withdraw-tag');
        if (tagEl) tagEl.value = '';
        // The code is single-use and already spent server-side. Clearing it stops the next
        // withdrawal from being submitted with a dead one, and stops it being read over a
        // shoulder in the meantime.
        const codeEl = document.getElementById('withdraw-code');
        if (codeEl) codeEl.value = '';
        const panel = document.getElementById('withdraw-confirm');
        if (panel) panel.hidden = true;
        withdrawState.codeFor = null;
        const send = document.getElementById('withdraw-code-send');
        if (send) {
            send.disabled = false;
            send.textContent = 'Email me a code';
        }
        const resend = document.getElementById('withdraw-code-resend');
        if (resend) resend.hidden = true;
        const hint = document.getElementById('withdraw-code-hint');
        if (hint) hint.hidden = true;
        updateWithdrawSummary();
        await refreshBalance();
        await loadWithdrawalHistory();
    } catch (error) {
        setFormMessage('withdraw-message', error.message, 'error');
        // A refused code is spent or stale, so the step goes back to asking for a new one
        // rather than leaving a user typing the same six digits at a dead code.
        if (/code/i.test(error.message || '')) {
            const codeEl = document.getElementById('withdraw-code');
            if (codeEl) codeEl.value = '';
            const send = document.getElementById('withdraw-code-send');
            if (send) {
                send.disabled = false;
                send.textContent = 'Email me a new code';
            }
        }
        handleUnauthorized(error);
    } finally {
        button.disabled = false;
        button.textContent = 'Submit request';
    }
}

/**
 * Swaps the form for a confirmation the user can actually read.
 *
 * This used to set a success message and close the dialog after 1.8 seconds. That is
 * barely long enough to register, and it happened whether or not anyone had read it --
 * so the one screen that tells someone their money is now held pending manual review was
 * also the one screen nobody saw. The dialog now stays open on an explicit receipt, and
 * the user dismisses it themselves.
 */
function showWithdrawalConfirmation(result) {
    const form = document.getElementById('withdraw-form');
    if (form) form.hidden = true;

    const panel = document.getElementById('withdraw-confirmation');
    if (!panel) return;
    panel.replaceChildren();

    const mark = document.createElement('span');
    mark.className = 'confirmation-mark';
    mark.setAttribute('aria-hidden', 'true');

    const heading = document.createElement('h3');
    heading.textContent = 'Request received';

    const lead = document.createElement('p');
    lead.className = 'receipt-lead';
    lead.textContent = result?.message || 'Your request is saved as pending. Funds have not been sent yet.';

    const steps = document.createElement('ol');
    steps.className = 'confirmation-steps';
    for (const step of [
        'The amount is held from your balance now.',
        'An operator reviews the request.',
        'Funds leave after the request is paid.'
    ]) {
        const item = document.createElement('li');
        item.textContent = step;
        steps.append(item);
    }

    const close = document.createElement('button');
    close.className = 'button button-accent button-wide';
    close.type = 'button';
    close.textContent = 'Done';
    close.addEventListener('click', () => {
        const cashierDialog = document.getElementById('cashier-dialog');
        if (cashierDialog) cashierDialog.close();
    });

    const another = document.createElement('button');
    another.className = 'button button-light button-wide';
    another.type = 'button';
    another.textContent = 'Make another request';
    another.addEventListener('click', resetWithdrawalForAnother);

    panel.append(mark, heading, lead, steps, close, another);
    panel.hidden = false;
    close.focus();
}

/** Returns the withdrawal dialog to the entry form after a confirmed request. */
function resetWithdrawalForAnother() {
    const panel = document.getElementById('withdraw-confirmation');
    if (panel) {
        panel.replaceChildren();
        panel.hidden = true;
    }

    const form = document.getElementById('withdraw-form');
    if (form) form.hidden = false;
    clearWithdrawMessage();
    updateWithdrawFields();
    const amountEl = document.getElementById('withdraw-amount');
    if (amountEl) amountEl.focus();
}

/* ---------------------------------------------------------------- history */

async function loadWithdrawalHistory() {
    await loadPaymentHistory('/api/user/withdrawals', 'withdrawal-history', 'withdrawal');
}

async function loadDepositHistory() {
    await loadPaymentHistory('/api/user/deposits', 'deposit-history', 'deposit');
}

/** Shortens a long identifier for display, keeping both ends so it stays recognisable. */
function shortenAddress(value) {
    const text = String(value || '');
    if (text.length <= 24) return text;
    return `${text.slice(0, 12)}…${text.slice(-8)}`;
}

function describeHistoryItem(item, kind) {
    if (kind === 'withdrawal') {
        const method = item.payment_method === 'crypto'
            ? `${item.asset_code || ''} ${item.network ? `on ${item.network}` : ''}`.trim()
            : item.payment_method;
        return `${formatBalance(item.amount)} to ${method || 'destination'}`;
    }
    return `${formatBalance(item.amount)} ${item.currency_code || 'USD'} deposit`;
}

function describeHistorySubtitle(item, kind) {
    if (kind === 'withdrawal') {
        // A rejected withdrawal is the one history row where the outcome is not in the
        // amount, and "Failed" next to a debited balance reads as money lost. The ledger is
        // what says the money came back, so the wording follows it rather than the status:
        // a row that says failed with no refund behind it gets the honest reading.
        if (item.status === 'failed' || item.status === 'cancelled') {
            const outcome = item.refunded_at
                ? `Returned to your balance on ${new Date(item.refunded_at).toLocaleDateString()}`
                : 'No refund was recorded for this request';
            // The refund is the fact that matters here and it is already said. Appending
            // `failure_reason` added the provider's error to it, so the row read "Returned to your
            // balance on Sep 30 — NOWPayments /v1/payout returned 400.: Insufficient balance" --
            // a completed, settled outcome trailed by a third party's HTTP error.
            return outcome;
        }
        return item.payment_address
            ? `${item.payment_address} · ${new Date(item.created_at).toLocaleDateString()}`
            : new Date(item.created_at).toLocaleDateString();
    }
    if (item.status === 'confirming' || item.status === 'pending') {
        // A partial payment is the case this branch was written for and the case it got
        // wrong. The provider reported an arrival that is smaller than the invoice, and the
        // row said only "Waiting for the payment provider to confirm" -- so a customer who had
        // sent 0.0076 of an expected 0.0083 SOL, and who could see the money in their wallet,
        // was told the system had not seen anything at all. The two amounts are what let them
        // work out whether the shortfall is the fee or a wrong transfer, which is the only
        // reason to look at the row.
        const received = String(item.actually_paid ?? '').trim();
        const expected = String(item.pay_amount ?? item.amount ?? '').trim();
        if (received && Number(received) > 0) {
            const ticker = String(item.pay_currency || item.asset_code || '').toUpperCase();
            const receivedText = coinAmount(received, ticker);
            const expectedText = coinAmount(expected, ticker);
            return expectedText && expectedText !== receivedText
                ? `${receivedText} of ${expectedText} received — still waiting for the rest`
                : `${receivedText} received — waiting for the payment provider to confirm`;
        }
        return 'Waiting for the payment provider to confirm';
    }
    return item.network
        ? `${item.asset_code} on ${item.network}`
        : new Date(item.created_at).toLocaleDateString();
}

/**
 * The Cancel control on a cancellable withdrawal row.
 *
 * Confirmation is not optional here. Cancelling returns real money to the balance, and it is
 * irreversible in the way that matters: a user who cancels a request they meant to keep has to
 * ask for it again, wait again, and pay any fee twice. `confirm` is used rather than a custom
 * dialog because it is the one prompt that cannot be styled into looking non-destructive, which
 * is the point.
 */
function buildCancelWithdrawalButton(item) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'button button-ghost history-cancel';
    button.textContent = 'Cancel';
    // The accessible name carries the amount, because "Cancel" alone is ambiguous when the
    // dialog lists several withdrawals and a screen reader user has just heard "Cancel" with
    // no indication of what it applies to.
    button.setAttribute(
        'aria-label',
        `Cancel withdrawal #${item.id} of ${formatBalance(item.amount)} and return it to your balance`
    );

    button.addEventListener('click', () => {
        cancelWithdrawal(item, button);
    });

    return button;
}

/**
 * The Cancel control on a cancellable deposit row.
 *
 * Separate from the withdrawal one rather than a shared builder taking a kind, because the
 * accessible names differ in what they name -- a withdrawal is "of $40.00", a deposit is "$40.00
 * of Bitcoin" -- and a shared string with a blank in the middle announces as a half sentence.
 */
function buildCancelDepositButton(item) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'button button-ghost history-cancel';
    button.textContent = 'Cancel';

    // The accessible name carries the coin and the amount, because "Cancel" alone is ambiguous
    // when the list holds several deposits and a screen reader user has just heard it with no
    // indication of what it applies to.
    const coin = item.asset_code || 'crypto';
    const amount = formatCoinAmount(item.pay_amount ?? item.amount);
    button.setAttribute(
        'aria-label',
        `Cancel deposit #${item.id} of ${amount} ${coin} and close that address`
    );

    button.addEventListener('click', () => {
        cancelDeposit(item, button);
    });

    return button;
}

/**
 * Cancels a deposit and reflects the result.
 *
 * Cancelling a deposit closes the address it was made against and returns anything already sent
 * to the balance, so the refund is the provider's to settle rather than this app's. The row is
 * re-read from the server afterwards rather than painted optimistically: a cancelled deposit is
 * a claim about money that has not moved, and saying "refunded" before the provider says so is
 * the exact thing this avoids for withdrawals.
 */
async function cancelDeposit(item, button) {
    if (button.disabled) return;
    button.disabled = true;
    setHistoryMessage('', '');

    try {
        await requestJson(`/api/user/deposits/${encodeURIComponent(item.id)}/cancel`, {
            method: 'POST',
            headers: authHeaders()
        });
        await loadHistory();
        showToast(
            'Deposit cancelled',
            'Anything sent to that address is returned to your balance.',
            { tone: 'success' }
        );
    } catch (error) {
        button.disabled = false;
        setHistoryMessage(error.message || 'Could not cancel this deposit.', 'error');
    }
}

/**
 * Cancels a withdrawal and reflects the result.
 *
 * The button is disabled for the duration so a second click cannot race the first into two
 * requests. The server is idempotent about the money -- the second attempt finds a `cancelled`
 * row and refuses -- but two in-flight requests would produce one success and one confusing
 * 409, and the user would see an error on an action that worked.
 */
async function cancelWithdrawal(item, button) {
    const token = getSessionToken();
    if (!token) return;

    const amount = formatBalance(item.amount);
    const confirmed = window.confirm(
        `Cancel this withdrawal of ${amount}? `
        + `${amount} goes straight back to your balance. `
        + 'This cannot be undone, and sending it again means starting over.'
    );
    if (!confirmed) return;

    if (button) button.disabled = true;
    try {
        const result = await requestJson(`/api/user/withdrawals/${encodeURIComponent(item.id)}/cancel`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${token}` }
        });

        if (result && result.balance !== undefined && result.balance !== null) {
            applyBalance(result.balance, accountState.demoBalance ?? '0');
        }
        showToast('Withdrawal cancelled', `${amount} is back in your balance.`, {
            tone: 'success',
            // The account page is where the refund is visible in the list; without this the
            // notice reported a balance change the user then had to go and find.
            category: 'withdrawal',
            // And the id, so the same event the server records as `withdrawal_failed` when it
            // refunds the row collapses into one bell entry. A bare category here is a link to
            // the account page with nothing to scroll to, and -- because the write-back needs a
            // record id -- a notification that is never persisted at all.
            withdrawalId: item.id ?? null
        });
        refreshWithdrawalViews();
    } catch (error) {
        if (handleUnauthorized(error)) return;
        showToast(
            'Could not cancel this withdrawal',
            error.message || 'Please try again, or contact support.',
            { tone: 'error' }
        );
        // Re-enabled so a refusal the user can act on -- a payout that has already been sent --
        // does not leave a dead control on the row.
        if (button) button.disabled = false;
    }
}

/**
 * Reloads the withdrawal list wherever it is on screen.
 *
 * Both the dialog's own list and the live-sync copy come from the same data, and the row that
 * was just cancelled should read "Refunded" in both. Repainted through the existing loaders
 * rather than patched in place so a cancelled row cannot linger with a Cancel button on it.
 */
function refreshWithdrawalViews() {
    const cashierDialog = document.getElementById('cashier-dialog');
    if (cashierDialog?.open && cashierDialog.querySelector('#cashier-panel-withdraw:not([hidden])')) {
        loadPaymentHistory('/api/user/withdrawals', 'withdrawal-history', 'withdrawal');
    }
    syncNow();
}

/**
 * The status badge for a withdrawal, which is not the same question as the status for a
 * deposit.
 *
 * A withdrawal row has two independent lives: ours (`pending` -> `processing` -> `paid`) and
 * the provider's payout. They disagree in the ordinary case, because the payout reaches
 * `FINISHED` before our reconciler has run, and reading only the first gave "Processing" under
 * a transfer that had already landed. Where the provider has spoken, its stage wins -- it is
 * the finer and more recent fact -- and the refund ledger still wins over both, because
 * "Refunded" is a claim about the user's balance and nothing else overrides it.
 */
function withdrawalBadgeLabel(item, payoutState) {
    if (item.refunded_at) return 'Refunded';
    if (payoutState === 'FINISHED') return 'Sent';
    if (payoutState && ['FAILED', 'CANCELLED', 'CANCELED', 'REJECTED', 'REJECTED_NOT_CHECKED'].includes(payoutState)) {
        return 'Not sent';
    }
    // Our own `processing` is only worth showing when the provider has not reported anything
    // yet; otherwise it understates a transfer that is already queued or on the network.
    if (String(item.status || '').toLowerCase() === 'processing' && payoutState) return 'In progress';
    return statusLabels[String(item.status || '').toLowerCase()] || String(item.status || '');
}

/**
 * Formats a coin amount with its ticker, tolerating a missing value.
 *
 * `payout_coin_amount` and `payout_fee_coin` are strings from the provider held as text, so
 * they are shown exactly as recorded rather than run through a currency formatter that would
 * round a 0.000612 SOL fee to $0.00 and make the user think they were charged nothing.
 */
function coinAmount(value, currency) {
    const amount = String(value ?? '').trim();
    if (!amount) return '';
    const ticker = String(currency || '').trim().toUpperCase();
    return ticker ? `${amount} ${ticker}` : amount;
}

/**
 * A timestamp for the details list, or an empty string when it never happened.
 *
 * Absent rather than "Pending": a row that has not been sent yet has no submission time, and
 * printing a dash for a fact that does not exist reads as a missing record.
 */
/**
 * A timestamp, in words, on a twelve-hour clock.
 *
 * `hour12` is set explicitly rather than left to the browser's locale. Left alone it follows
 * whatever the operating system is set to, so the same withdrawal read "4:16 PM" for one reader
 * and "16:16" for the next -- and a 24-hour clock is one a lot of people read as military time
 * rather than as a time. A transaction record is kept and compared, so it should not change
 * shape with the reader's machine settings.
 *
 * The date stays in the reader's own locale; only the clock format is pinned. That is the
 * narrowest change that fixes the complaint: somebody who prefers 24 hours can still change the
 * number by changing their locale, and nobody gets a date in a format they cannot read.
 */
function detailTime(value) {
    if (!value) return '';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return '';
    return date.toLocaleString(undefined, { hour: 'numeric', minute: '2-digit', hour12: true });
}

/**
 * A timestamp with its date, on a twelve-hour clock. Same reasoning as `detailTime`.
 */
function formatDateTime(value) {
    if (!value) return '';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return '';
    return date.toLocaleString(undefined, {
        month: 'short',
        day: 'numeric',
        year: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
        hour12: true
    });
}

/**
 * The per-withdrawal detail disclosure.
 *
 * This is the answer to "I want to see all the status on a withdrawal". The history row has
 * to stay one compact line in a list of twenty, and it is also the only place the amount sent
 * on-chain, the network fee, the destination address and the transaction reference all exist --
 * four numbers and two addresses that used to be visible nowhere in the product, so a user
 * reconciling against their exchange wallet had nothing to compare.
 *
 * A native `<details>`/`<summary>` rather than a button and a div: it is already keyboard
 * operable, already announced as a disclosure with its expanded state, and it needs no
 * JavaScript to stay operable. The expanded state does have to be carried across a repaint,
 * because `renderHistoryInto` rebuilds these rows on every live update -- see
 * `openDetailIdsFor` -- so a hand-rolled toggle is not the alternative being avoided here, it
 * is the same amount of state in a place with no accessibility built in.
 */
function buildWithdrawalDetails(item) {
    const payoutCurrency = item.payout_currency || item.asset_code || '';
    const rows = [
        ['Amount requested', formatBalance(item.amount)],
        ['Method', item.payment_method === 'crypto'
            ? `${item.asset_code || ''}${item.network ? ` on ${item.network}` : ''}`.trim()
            : (item.payment_method || 'Card')],
        ['Sent', coinAmount(item.payoutCoinAmount ?? item.payout_coin_amount, payoutCurrency)],
        ['Network fee', coinAmount(item.payout_fee_coin, payoutCurrency)],
        ['Destination', item.payoutAddress || item.payout_address || item.payment_address || ''],
        // The on-chain hash, when the provider has published one. The provider's own payout / batch
        // id is not a transaction and is never shown here in its place.
        ['Transaction hash', item.txHash || ''],
        ['Requested', detailTime(item.created_at)],
        ['Sent to provider', detailTime(item.payout_submitted_at)],
['Payout stage', payoutStageLabel(item)],
            ['Confirmed', detailTime(item.paid_at)],
            ['Refunded', detailTime(item.refunded_at)],
            ['Reason', withdrawalFailureText(item)]
        ].filter(([, value]) => value);
    // Nothing but the amount is known until the user asks for it: a withdrawal that has not
    // been claimed has no payout stage, no reference and no timestamps, and a disclosure that
    // opened onto three near-empty lines is worse than no disclosure.
    if (rows.length <= 2) return null;

    const details = document.createElement('details');
    details.className = 'history-detail';
    // The id the render paths key the restored open state on. `id` is enough to key it, but
    // `data-` says plainly that this is a hook and not a lookup, and it keeps the value out
    // of the `id`/`for` pairing the label checks look at.
    details.dataset.withdrawalId = String(item.id);

    const summary = document.createElement('summary');
    summary.className = 'history-detail-summary';
    summary.textContent = 'Details';
    details.append(summary);

    const list = document.createElement('dl');
    list.className = 'history-detail-list';
    // The hash itself is the link, not a plain run of text sitting above a separate button.
    const explorer = item.explorer || {};
    for (const [name, value] of rows) {
        const term = document.createElement('dt');
        term.className = 'history-detail-label';
        term.textContent = name;
        const definition = document.createElement('dd');
        definition.className = 'history-detail-value';
        const mono = name === 'Destination' || name === 'Transaction hash';
        if (mono) definition.classList.add('history-detail-mono');
        if (name === 'Transaction hash' && explorer.transactionUrl) {
            const link = document.createElement('a');
            link.className = 'history-detail-link is-inline';
            link.href = explorer.transactionUrl;
            link.target = '_blank';
            link.rel = 'noopener noreferrer';
            link.textContent = value;
            link.title = value;
            definition.append(link);
        } else {
            // A destination address and a transaction reference are both unbreakable runs of
            // 40-90 characters. Left as plain text they overflow the row and push the badge out
            // of alignment, so they wrap; the full value is still in the DOM for copying.
            definition.textContent = value;
        }
        list.append(term, definition);
    }

    // The links out of the row: the receipt, and the blockchain.
    //
    // A settled withdrawal is the one row on this page that refers to money on a chain, and the
    // transaction hash was previously visible only as a wall of monospace text with nothing to
    // do with it. The whole point of having the hash is to be able to check it, so the ability
    // to check it belongs next to the hash rather than in a second tab the user has to find.
    //
    // The urls are the server's, not built here: the chain table lives in one place, and a
    // client-side copy is a second one to get wrong -- and a wrong one links to a transaction
    // that was never on any chain.
    const actions = document.createElement('div');
    actions.className = 'history-detail-links';
    let hasAction = false;

    if (item.receipt_url) {
        const receipt = document.createElement('a');
        receipt.className = 'history-detail-link';
        receipt.href = item.receipt_url;
        receipt.textContent = 'View receipt';
        actions.append(receipt);
        hasAction = true;
    }

    // The explorer link, transaction first.
    //
    // Only the transaction is offered when there is one. A wallet address is a different page on
    // the same site, answering "has anything arrived here" rather than "did my payment go
    // through", and putting the two side by side under one label is how a reader ends up checking
    // an address and concluding their money is missing when it is sitting in a transaction they
    // never opened. The address link is offered only when there is no transaction to show.
    // The transaction, and only the transaction. The destination address is already on the
    // withdrawal's own field, and offering it as a peer to a transaction link is how a reader
    // checks an address, does not find it, and concludes the payout is missing.
    // Only when the reference row above could not carry the link itself, so the same
    // transaction is never offered twice.
    if (explorer.transactionUrl && !item.txHash) {
        const tx = document.createElement('a');
        tx.className = 'history-detail-link';
        tx.href = explorer.transactionUrl;
        tx.textContent = `View transaction on ${explorer.explorerName || 'blockchain'}`;
        // A new tab, and no opener. The explorer is a third party and this is the one link on
        // the page that leaves the site entirely.
        tx.target = '_blank';
        tx.rel = 'noopener noreferrer';
        actions.append(tx);
        hasAction = true;
    }
    if (hasAction) {
        list.append(actions);
    }

    details.append(list);
    return details;
}

/**
 * Renders one history row.
 *
 * Extracted from the loader so the live sync and the initial load draw the same thing. Two
 * copies of this markup is how a row ends up showing "Refunded" in one place and "Failed"
 * in the other.
 */
/**
 * The full record for a deposit, and the explorer link out of it.
 *
 * A deposit row had no disclosure at all, so the only way to see a blockchain link for one was to
 * open the receipt -- which is a second page, from a second click, for the one fact a person is
 * looking for when they look at a deposit row: did this arrive, and can I check it myself. A
 * withdrawal got exactly this treatment; a deposit, which is the row people check far more often,
 * did not.
 *
 * Shaped like `buildWithdrawalDetails` and keyed on `data-deposit-id`, so the two disclosures
 * restore their open state independently. A single `data-record-id` would collide: a withdrawal of
 * id 12 and a deposit of id 12 are different records in different tables, and a shared key would
 * open both when the reader opened one.
 */
function buildDepositDetails(item) {
    const status = String(item.status || '').toLowerCase();
    // An unpaid deposit is a live instruction, not a record, and the row already says "waiting"
    // with the address on it. What is not known yet is everything the disclosure would show, so
    // opening onto a near-empty list is the same dead end the withdrawal one avoids.
    const rows = [
        ['Amount', formatBalance(item.amount)],
        item.pay_amount ? ['Sent', `${item.pay_amount} ${item.pay_currency || item.asset_code || ''}`.trim()] : null,
        // Recorded when the provider reported less than the quote. The difference between what was
        // sent and what was credited is the question a short payment raises, and without the two
        // side by side the answer has to be worked out by hand from the receipt.
        item.actually_paid !== null && item.actually_paid !== undefined
            ? ['Actually received', `${item.actually_paid} ${item.pay_currency || item.asset_code || ''}`.trim()]
            : null,
        ['Network', item.network || ''],
        // The deposit reference is the on-chain hash, the same fact a withdrawal exposes, and
        // the row below turns it into the explorer link itself.
        ['Transaction hash', item.txHash || item.reference || ''],
        ['Address', item.deposit_address || ''],
        ['Created', detailTime(item.created_at)],
        status === 'confirmed' || status === 'paid' ? ['Credited', detailTime(item.credited_at)] : null
    ].filter((row) => row && row[1]);

    // An unpaid deposit is skipped entirely: the row already carries the address and the "waiting"
    // status, and there is no record to disclose.
    if (item.deposit_address && (status === 'pending' || status === 'confirming')) return null;
    if (rows.length <= 2) return null;

    const details = document.createElement('details');
    details.className = 'history-detail';
    details.dataset.depositId = String(item.id);

    const summary = document.createElement('summary');
    summary.className = 'history-detail-summary';
    summary.textContent = 'Details';
    details.append(summary);

    const list = document.createElement('dl');
    list.className = 'history-detail-list';
    const explorer = item.explorer || {};
    for (const [name, value] of rows) {
        const term = document.createElement('dt');
        term.className = 'history-detail-label';
        term.textContent = name;
        const definition = document.createElement('dd');
        definition.className = 'history-detail-value';
        const mono = name === 'Address' || name === 'Transaction hash';
        if (mono) definition.classList.add('history-detail-mono');
        if (name === 'Transaction hash' && explorer.transactionUrl) {
            const link = document.createElement('a');
            link.className = 'history-detail-link is-inline';
            link.href = explorer.transactionUrl;
            link.target = '_blank';
            link.rel = 'noopener noreferrer';
            link.textContent = value;
            link.title = value;
            definition.append(link);
        } else {
            // A wallet address or a transaction hash is one unbreakable run of 40-90 characters.
            // Left as plain text they overflow the row, so they wrap; the full value is still in
            // the DOM for copying.
            definition.textContent = value;
        }
        list.append(term, definition);
    }
    details.append(list);

    // The transaction, and only the transaction.
    //
    // There is deliberately no fallback to the address. The address is already on the row and in
    // the field above, and offering it as a peer to a transaction link is how a reader ends up
    // checking an address on an explorer, not finding it, and concluding the payment is missing
    // while it sits in a transaction they never opened. "Did my payment go through" is answered
    // by the transaction and nothing else.
    //
    // The urls are the server's, not built here: the chain table lives in one place and a
    // client-side copy is a second one to get wrong.
    const hasReferenceRow = rows.some(([name, value]) => name === 'Transaction hash' && value);
    if (explorer.transactionUrl && !hasReferenceRow) {
        const actions = document.createElement('div');
        actions.className = 'history-detail-links';
        const link = document.createElement('a');
        link.className = 'history-detail-link';
        link.href = explorer.transactionUrl;
        link.textContent = `View transaction on ${explorer.explorerName || 'blockchain'}`;
        // A new tab, and no opener: the explorer is a third party, and this is the one link on the
        // page that leaves the site entirely.
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        actions.append(link);
        details.append(actions);
    } else if (!explorer.transactionUrl && explorer.addressUrl) {
        // Some providers (NOWPayments among them) never publish an incoming transaction hash.
        // There is nothing to link the reference to, so the deposit address is the button
        // instead of pretending an id is a hash -- and the note says which one it is.
        const actions = document.createElement('div');
        actions.className = 'history-detail-links';
        const link = document.createElement('a');
        link.className = 'history-detail-link';
        link.href = explorer.addressUrl;
        link.textContent = `View deposit address on ${explorer.explorerName || 'blockchain'}`;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        const note = document.createElement('p');
        note.className = 'history-detail-note';
        note.textContent = 'The payment provider has not published a transaction hash for this deposit. The deposit address is the verifiable record of where it was sent.';
        actions.append(link, note);
        details.append(actions);
    }

    // The full receipt is one click away, from the row the reader is already looking at. A
    // deposit's disclosure can name every fact, but the receipt is the page that also shows the
    // payment address and the progress timeline.
    if (item.receipt_url) {
        const actions = document.createElement('div');
        actions.className = 'history-detail-links';
        const receipt = document.createElement('a');
        receipt.className = 'history-detail-link';
        receipt.href = item.receipt_url;
        receipt.textContent = 'View full receipt';
        actions.append(receipt);
        details.append(actions);
    }

    return details;
}

function buildHistoryRow(item, kind) {
    const status = String(item.status || '').toLowerCase();

    const row = document.createElement('div');
    row.className = 'history-row';

    const details = document.createElement('div');
    const label = document.createElement('strong');
    label.textContent = describeHistoryItem(item, kind);
    const subtitle = document.createElement('span');
    subtitle.textContent = describeHistorySubtitle(item, kind);
    details.append(label, subtitle);

    if (kind === 'deposit' && item.deposit_address && status !== 'confirmed') {
        const address = document.createElement('code');
        address.className = 'deposit-address history-address';
        // A full address is 30-90 characters of unbreakable noise in a list, and
        // it made each row several lines tall. Shortened for reading, with the
        // whole value still on the element for hover and for anyone copying it.
        address.textContent = shortenAddress(item.deposit_address);
        address.title = item.deposit_address;
        details.append(address);
    }

    const badge = document.createElement('span');
    // "Refunded" is a different claim from "Failed": it tells the user the money is
    // back, and it is only used when the ledger says so. The colour stays the
    // failure colour because the request was still rejected.
    const refunded = kind === 'withdrawal' && Boolean(item.refunded_at);
    const payoutState = kind === 'withdrawal' ? String(item.payout_status || '').toUpperCase() : '';
    badge.className = `payment-status status-${refunded ? 'refunded' : status}`;
    badge.textContent = withdrawalBadgeLabel(item, payoutState);

    // A crypto withdrawal that is being sent by the provider carries its own progress, which
    // is finer-grained than our own `processing`: the user's money is somewhere specific
    // between "queued" and "sent", and "Processing" alone gives them nothing to look at.
    //
    // Rendered whenever the provider has reported a stage, and not only while our own status
    // says `processing`. The screenshot that prompted this was a payout the provider had
    // rejected while the row still read `processing` -- the one state where the user most
    // needs the reason and the row was blank under the badge. A row with no `payout_status` at
    // all gets nothing, because that is a withdrawal the provider machinery never touched.
    const payoutLabel = kind === 'withdrawal' && payoutState && !refunded
        ? payoutProgressLabel(payoutState, item)
        : null;
    if (payoutLabel) {
        const progress = document.createElement('span');
        progress.className = 'payout-progress';
        progress.textContent = payoutLabel;
        details.append(progress);
    }

    row.append(details, badge);

    // A withdrawal the user can still take back gets a Cancel control.
    //
    // Only rendered when the server says `cancellable`, which is that one gate computed in
    // SQL by the same expression the cancel endpoint enforces. The client deliberately does not
    // derive this from the status: a `processing` row can be either a payout on its way or a
    // claim that was made and released, and only the payout columns tell them apart. Offering
    // Cancel on the wrong one is a click away from refunding a transfer that is still moving.
    if (kind === 'withdrawal' && item.cancellable === true) {
        row.append(buildCancelWithdrawalButton(item));
    }

    // And the same for a deposit that can still be taken back. The server computes `cancellable`
    // in SQL by the same expression the cancel endpoint enforces, and the client derives nothing
    // from `status` -- a `pending` deposit with a `tx_hash` is not abandoned, it is one whose
    // webhook has not landed, and cancelling that would close an address that is about to be paid.
    if (kind === 'deposit' && item.cancellable === true) {
        row.append(buildCancelDepositButton(item));
    }

    // The full record, for the rows that have one. Appended after the row's controls so the
    // disclosure sits last and the Cancel button stays where a user reaching for it expects.
    if (kind === 'withdrawal') {
        const detail = buildWithdrawalDetails(item);
        if (detail) row.append(detail);
    }
    if (kind === 'deposit') {
        const detail = buildDepositDetails(item);
        if (detail) row.append(detail);
    }

    // A crypto deposit that has not been paid yet is a live instruction, not a record. Closing
    // the panel by accident used to leave the customer with a row that said "waiting" and
    // nothing about what to send, which is the state that strands money: the address is unpaid
    // and the only copy of the amount was in the dialog that had just been dismissed.
    //
    // So the row is a button while it is payable. Not a link and not a `div` with a click
    // handler -- a button, because it is reachable by keyboard, announced as a control, and
    // activates on Enter and Space without any of that being re-implemented here.
    if (kind === 'deposit' && item.payable && item.deposit_address) {
        const reopen = document.createElement('button');
        reopen.type = 'button';
        reopen.className = 'history-reopen';
        reopen.textContent = 'Show how to pay';
        reopen.setAttribute('aria-label', `Show how to pay deposit #${item.id} of ${formatBalance(item.amount)}`);

        reopen.addEventListener('click', () => {
            openCashier('deposit');
            // The cashier dialog will load the deposit options and show the existing address
            // We need to wait for the dialog to open and then set the currency/network
            setTimeout(() => {
                const currencySelect = document.getElementById('cashier-deposit-currency');
                const networkSelect = document.getElementById('cashier-deposit-network');
                if (currencySelect && item.asset_code) {
                    currencySelect.value = item.asset_code;
                    currencySelect.dispatchEvent(new Event('change'));
                }
                if (networkSelect && item.network_code) {
                    setTimeout(() => {
                        networkSelect.value = item.network_code;
                        networkSelect.dispatchEvent(new Event('change'));
                    }, 100);
                }
            }, 100);
        });

        row.append(reopen);
        // The row's own class drives the affordance; set after appending so the button styles
        // are in place when the check scripts read the markup.
        row.classList.add('is-reopenable');
    }

    return row;
}

/**
 * Why a withdrawal did not go out, in words the person who owns the money can use.
 *
 * Every place this used to render `failure_reason` or `payout_error` verbatim was showing the
 * provider's own error text to the user: "NOWPayments /v1/payout returned 400.: Insufficient
 * balance". That names a company they have no relationship with, an HTTP status, and an endpoint
 * path, and it tells them nothing they can act on -- worse, "Insufficient balance" describes *our*
 * provider's account, not theirs, so read literally it says the wrong thing about whose money is
 * short. The raw text is still recorded, because it is right for an operator reading the row, and
 * right for the logs. It just stops being the sentence shown to a customer.
 *
 * The sentence is chosen from the row's own state, because that is what we actually know and what
 * the user can act on: whether their money came back, or whether it is being held. An empty
 * return means there is nothing to report, which is the honest answer for a withdrawal that went
 * out normally.
 */
function withdrawalFailureText(item = {}) {
    const status = String(item.status || '').toLowerCase();
    const payoutStatus = String(item.payout_status || '').toUpperCase();
    const refunded = status === 'refunded' || status === 'failed';
    const stillMoving = ['SUBMISSION_UNKNOWN', 'VERIFY_UNKNOWN'].includes(payoutStatus);

    if (stillMoving) {
        return 'We are confirming this transfer with our payout provider. Nothing is needed from you, '
            + 'and the money stays yours either way.';
    }
    if (refunded) {
        return 'We were not able to send this withdrawal, so the full amount has been returned to your balance.';
    }
    if (status === 'cancelled') {
        return 'This withdrawal was cancelled and the full amount has been returned to your balance.';
    }
    if (status === 'paid' || payoutStatus === 'FINISHED') return '';
    if (payoutStatus === 'FAILED' || payoutStatus === 'CANCELLED' || payoutStatus === 'CANCELED'
        || payoutStatus === 'REJECTED' || payoutStatus === 'REJECTED_NOT_CHECKED') {
        return 'We were not able to send this withdrawal. If it has not returned to your balance, '
            + 'it will be refunded shortly.';
    }
    return '';
}

/**
 * The payout stage as a short noun phrase, or nothing.
 *
 * This replaced `String(payout_status || '').replace(/_/g, ' ').toLowerCase()`, which printed the
 * provider's internal vocabulary at the user: a row stuck in `CREATING` read "creating", which
 * describes what *our* system is doing and tells the reader nothing about their money. And for a
 * withdrawal that was never claimed the expression it replaced on the receipt page,
 * `String(withdrawal.payout_status)` with no fallback, printed the literal text "null" as a
 * payout stage.
 *
 * Unmapped stages fall back to "in progress" rather than to the raw word, for the same reason
 * `payoutProgressLabel` does: the provider's vocabulary is not a thing a user can act on, and an
 * unmapped value is the case that most needs a plain answer rather than a silent one.
 */
function payoutStageLabel(item = {}) {
    const stage = String(item.payout_status || '').toUpperCase();
    if (!stage) return '';
    switch (stage) {
        case 'CREATING':
        case 'NEW':
        case 'WAITING':
            return 'Preparing to send';
        case 'PROCESSING':
        case 'SENDING':
            return 'Sending';
        case 'SUBMISSION_UNKNOWN':
        case 'VERIFY_UNKNOWN':
            return 'Confirming with our payout provider';
        case 'FINISHED':
            return 'Confirmed on the network';
        case 'FAILED':
        case 'CANCELLED':
        case 'CANCELED':
        case 'REJECTED':
        case 'REJECTED_NOT_CHECKED':
            return 'Not sent';
        default:
            return 'In progress';
    }
}

/**
 * The provider's payout stage, in words a user can act on.
 *
 * Every state the provider can report is mapped, not just the ones that were first observed.
 * `SENDING` and `VERIFY_UNKNOWN` returned `null` and so rendered as an empty progress line: a
 * withdrawal with a live payout and no text under it, which is indistinguishable from the row
 * that has just come back from the API. An unmapped state is the one case that must never
 * happen silently, so the fallback says the transfer is in progress and unrecognised rather
 * than printing the provider's internal word at someone.
 *
 * The provider's own vocabulary is deliberately not shown: `WAITING` and `REJECTED_NOT_CHECKED`
 * are internal states, and rendering them raw tells the user nothing about whether their money
 * is moving.
 *
 * A null or empty stage returns an empty string rather than a word. A withdrawal that was never
 * claimed has no payout, and printing `null` -- which is what `String(null)` gives -- put the
 * literal text "null" on a user's receipt as a payout stage.
 */
function payoutProgressLabel(payoutStatus, item = {}) {
    if (!payoutStatus) return '';
    switch (String(payoutStatus).toUpperCase()) {
        case 'CREATING':
        case 'NEW':
            return 'Preparing your payout.';
        case 'WAITING':
            return 'Queued with the payout provider.';
        case 'PROCESSING':
            return 'The payout provider is working on your payout.';
        case 'SENDING':
            return 'Sent to the network. This can take a few minutes.';
        case 'SUBMISSION_UNKNOWN':
            return 'Confirming with the payout provider. No action is needed from you.';
        case 'VERIFY_UNKNOWN':
            return 'The payout provider is verifying the transfer. No action is needed from you.';
        case 'FINISHED':
            return 'The transfer was confirmed on the network.';
        case 'FAILED':
        case 'CANCELLED':
        case 'CANCELED':
        case 'REJECTED':
        case 'REJECTED_NOT_CHECKED':
            // Composed from the row's own state rather than quoted from the provider. The reason
            // text is still on the row for an operator; see `withdrawalFailureText` for why it
            // stops being what the user reads.
            return withdrawalFailureText(item) || 'The payout was not sent.';
        default:
            return 'Your payout is in progress.';
    }
}

/**
 * Which withdrawal disclosures the reader has opened in a given list.
 *
 * Both render paths below rebuild every row rather than patching the one that changed, and a
 * rebuild destroys DOM state -- including the `open` attribute on a `<details>`. So a reader
 * who opened a withdrawal to copy the transaction reference would have it snap shut under
 * their cursor every time the poll returned, and the reference would never be readable for
 * as long as it took to select it.
 *
 * Keyed by container and withdrawal id, so opening a row in the account page's list does not
 * open the same row in the dialog's list: those are two views of the same row and the reader
 * opened exactly one of them.
 */
function openDetailIdsFor(containerId) {
    const container = document.getElementById(containerId);
    if (!container) return new Set();
    const open = new Set();
    // Both disclosure kinds, keyed by their own attribute. A shared key would collide across the
    // two id spaces -- withdrawal 12 and deposit 12 are different records -- so the two attributes
    // are read separately and re-opened by the matching one.
    for (const element of container.querySelectorAll('details.history-detail[data-withdrawal-id][open]')) {
        open.add(`w:${element.dataset.withdrawalId}`);
    }
    for (const element of container.querySelectorAll('details.history-detail[data-deposit-id][open]')) {
        open.add(`d:${element.dataset.depositId}`);
    }
    return open;
}

/**
 * Re-opens the disclosures that were open before a rebuild.
 *
 * Assigning the `open` IDL attribute rather than `setAttribute('open', '')`, because the
 * property is what the `open` state is actually read from; the attribute is a reflection of
 * it, and writing the attribute alone is not equivalent on every engine.
 */
function restoreOpenDetails(container, openIds) {
    if (!container || !openIds || openIds.size === 0) return;
    for (const element of container.querySelectorAll('details.history-detail[data-withdrawal-id]')) {
        if (openIds.has(`w:${element.dataset.withdrawalId}`)) element.open = true;
    }
    for (const element of container.querySelectorAll('details.history-detail[data-deposit-id]')) {
        if (openIds.has(`d:${element.dataset.depositId}`)) element.open = true;
    }
}

/**
 * Draws a history list from data already in hand.
 *
 * Used by the live sync, which receives the rows in the same response as the change that
 * caused them, so rendering them here is what saves the second request.
 */
function renderHistoryInto(containerId, items, kind, emptyText) {
    const container = document.getElementById(containerId);
    if (!container) return;
    const openIds = openDetailIdsFor(containerId);
    if (!items.length) {
        container.textContent = emptyText;
        return;
    }
    const fragment = document.createDocumentFragment();
    for (const item of items) fragment.append(buildHistoryRow(item, kind));
    container.replaceChildren(fragment);
    restoreOpenDetails(container, openIds);
}

async function loadPaymentHistory(endpoint, containerId, kind) {
    const container = document.getElementById(containerId);
    if (!container) return { settled: false, settledCount: 0 };
    container.textContent = 'Loading history...';
    const token = getSessionToken();
    if (!token) {
        container.textContent = 'Sign in to view history.';
        return { settled: false, settledCount: 0 };
    }
    try {
        const items = await requestJson(endpoint, {
            headers: { Authorization: `Bearer ${token}` }
        });
        // Read before the rebuild below, for the same reason the live sync reads it: the open
        // disclosures in this list are the reader's, and a poll must not take them away.
        const openIds = openDetailIdsFor(containerId);
        const settledCount = renderDialogHistoryPage(containerId, kind, items, openIds);
        // The balance is re-read only when something in this page has settled, so an open dialog
        // polling every ten seconds is not issuing a balance request on every tick.
        if (settledCount) await refreshBalance();
        return settledCount;
    } catch (error) {
        container.textContent = error.message || 'Could not load your history.';
        return { settled: false, settledCount: 0 };
    }
}

/**
 * Draws a page of a dialog's payment history, and reports what settled.
 *
 * Split out of `loadPaymentHistory` because the same list is drawn from two places -- the dialog
 * fetching its own page, and the live sync repainting what is already open -- and one copy of the
 * row-building rules is better than two that can differ in which ones they announce.
 *
 * `settledCount` is the number of rows in a state the balance has already been credited for. The
 * caller uses it to decide whether a balance refresh is worth doing; this function does not
 * refresh, announce, or mark anything seen, because a list load is not an event. A load that
 * consumed a notification is how a reader gets told about a deposit in the one place they were
 * not looking, and never in the place they were.
 *
 * The open disclosures are carried across the rebuild. They belong to the reader, and a poll
 * that closed the row they had opened took away the thing they were reading.
 */
function renderDialogHistoryPage(containerId, kind, items, openIds = []) {
    const container = typeof containerId === 'string'
        ? document.getElementById(containerId)
        : containerId;
    if (!container) return 0;
    container.replaceChildren();

    if (!Array.isArray(items) || items.length === 0) {
        container.textContent = kind === 'deposit'
            ? 'No deposits yet.'
            : 'No withdrawal requests yet.';
        return 0;
    }

    const fragment = document.createDocumentFragment();
    let settledCount = 0;
    for (const item of items) {
        const status = String(item.status || '').toLowerCase();
        if (status === 'confirmed' || status === 'paid') settledCount += 1;
        fragment.append(buildHistoryRow(item, kind));
    }
    container.append(fragment);
    restoreOpenDetails(container, openIds);
    // The count, not an object: the only thing the caller does with the result is ask whether
    // anything settled, and a number answers that in one word.
    return settledCount;
}

/**
 * The credit screen: what was added, to which reference, and the new balance.
 *
 * This is the moment the whole deposit flow exists for, and it previously had no screen
 * at all -- the balance changed silently behind a status badge in a list. It is a modal
 * rather than a navigation so the user is not taken away from the deposit they are in the
 * middle of, and it links to the standalone receipt for the reference and amount.
 */
async function showDepositSuccess(deposit) {
    const dialog = document.getElementById('deposit-success-dialog');

    // A modal can only show one deposit, and it is a modal: while it is open the user is
    // looking at the previous one. Returning here used to mean the second deposit was never
    // announced anywhere -- the caller had already marked this id as seen before calling, so
    // the credit was not retried on a later poll either, and it disappeared silently. Two
    // deposits landing together is exactly the case where losing one is worst, because the
    // user is watching the first arrive and has no way to notice the second.
    //
    // So the modal is the preferred presentation and the toast is the fallback, not the
    // alternative being skipped. The toast is what carries the notification either way, so
    // this does not announce the same credit twice -- `notifyDepositConfirmed` is called on
    // both paths below.
    if (!dialog || dialog.open) {
        notifyDepositConfirmed(deposit);
        return;
    }

    const amountEl = document.getElementById('deposit-success-amount');
    if (amountEl) amountEl.textContent = formatBalance(deposit.amount);
    const leadEl = document.getElementById('deposit-success-lead');
    if (leadEl) leadEl.textContent = deposit.asset_code
        ? `Your ${deposit.asset_code} deposit has been confirmed and credited.`
        : 'Your card payment has been confirmed and credited.';

    const rows = [['Reference', `#${deposit.id}`]];
    if (deposit.asset_code) {
        rows.push(['Asset', deposit.asset_code]);
        if (deposit.network) rows.push(['Network', deposit.network]);
        if (deposit.pay_amount) rows.push(['Sent', `${deposit.pay_amount} ${deposit.asset_code}`]);
    }
    // The transaction hash is a link, so the one fact a person wants to verify can be opened
    // from the confirmation itself instead of from a second page.
    const receiptExplorer = deposit.explorer || {};
    if (deposit.tx_hash) {
        rows.push(['Transaction', shortenAddress(deposit.tx_hash), receiptExplorer.transactionUrl || null]);
    }
    rows.push(['Credited', formatDateTime(deposit.credited_at || deposit.created_at)]);
    renderReceiptFacts(document.getElementById('deposit-success-facts'), rows);

    // The balance is read after the credit so the number shown is the one the user just
    // earned, not the one from before it landed.
    let balanceText = '--';
    try {
        const data = await requestJson('/api/user/balance', {
            headers: authHeaders()
        });
        applyBalance(data.balance, data.demoBalance);
        balanceText = formatBalance(data.balance);
    } catch (error) {
        // The credit is confirmed regardless; a balance read that fails is not a reason
        // to withhold the confirmation, so the field is simply left unavailable.
    }
    const balanceEl = document.getElementById('deposit-success-balance');
    if (balanceEl) balanceEl.textContent = balanceText;

    const receiptLink = document.getElementById('deposit-success-receipt');
    if (receiptLink) receiptLink.href = deposit.receipt_url || `/receipt/deposit/${deposit.id}`;

    // A toast as well as the dialog: the dialog only appears when the poll that
    // noticed the credit is running, which is while the deposit dialog is open.
    // A payment that lands while the user is elsewhere on the page still needs
    // to announce itself, and a toast is the only thing that does that.
    notifyDepositConfirmed(deposit);

    dialog.showModal();
}

function renderReceiptFacts(container, rows) {
    const list = document.createElement('div');
    for (const [term, value, href] of rows) {
        const dt = document.createElement('dt');
        dt.textContent = term;
        const dd = document.createElement('dd');
        // A third element is an optional explorer URL. It turns the value into a real link so
        // the receipt can hand the reader the transaction instead of naming it.
        if (href) {
            const link = document.createElement('a');
            link.className = 'receipt-link is-inline';
            link.href = href;
            link.target = '_blank';
            link.rel = 'noopener noreferrer';
            link.textContent = value;
            link.title = value;
            dd.append(link);
        } else {
            dd.textContent = value;
        }
        list.append(dt, dd);
    }
    if (container) {
        container.replaceChildren(list);
        container.hidden = false;
    }
}

/* ==========================================================================
   PLAYER MODAL
   ========================================================================== */

let playerModalStatsLoading = false;

/**
 * Opens the PLAYER modal, fetches stats if needed, and renders the modal.
 */
async function openPlayerModal() {
    const overlay = document.getElementById('player-modal-overlay');
    const modal = document.getElementById('player-modal');
    if (!overlay || !modal) return;

    // Show overlay immediately with loading state
    overlay.hidden = false;
    // Trigger reflow for animation
    overlay.offsetHeight;
    modal.hidden = false;

    // Render initial state (with current profileState data)
    renderPlayerModal();

    // Fetch fresh player stats if not already loaded or if data might be stale
    if (!playerModalStatsLoading) {
        await fetchPlayerStats();
        renderPlayerModal();
    }

    // Focus trap: focus the close button
    const closeBtn = document.getElementById('player-modal-close');
    if (closeBtn) closeBtn.focus();
}

/**
 * Closes the PLAYER modal with animation.
 */
function closePlayerModal() {
    const overlay = document.getElementById('player-modal-overlay');
    const modal = document.getElementById('player-modal');
    if (!overlay || !modal) return;

    overlay.classList.add('is-closing');
    modal.classList.add('is-closing');

    // Wait for animation to complete before hiding
    setTimeout(() => {
        overlay.hidden = true;
        modal.hidden = true;
        overlay.classList.remove('is-closing');
        modal.classList.remove('is-closing');
    }, 180); // Match CSS animation duration
}

/**
 * Renders the PLAYER modal content from profileState.
 */
function renderPlayerModal() {
    // Avatar
    const avatarEl = document.getElementById('player-modal-avatar');
    if (avatarEl) {
        const avatarData = profileState.avatarData;
        renderAvatarInto(avatarEl, avatarData, 56);
    }

    // Username
    const usernameEl = document.getElementById('player-modal-username');
    if (usernameEl) {
        const name = profileState.displayName?.trim() || profileState.username || 'Your account';
        usernameEl.textContent = name;
    }

    // Joined date
    const joinedDateEl = document.getElementById('player-modal-joined-date');
    if (joinedDateEl && profileState.joinedAt) {
        const date = new Date(profileState.joinedAt);
        if (!isNaN(date.getTime())) {
            joinedDateEl.textContent = date.toLocaleDateString('en-US', {
                day: 'numeric',
                month: 'short',
                year: 'numeric'
            });
        } else {
            joinedDateEl.textContent = '—';
        }
    } else if (joinedDateEl) {
        joinedDateEl.textContent = '—';
    }

    // Stats
    const formatNumber = (num) => {
        if (num === null || num === undefined || isNaN(Number(num))) return '0';
        const n = Number(num);
        if (n >= 1000000) return (n / 1000000).toFixed(1) + 'M';
        if (n >= 1000) return (n / 1000).toFixed(1) + 'K';
        return String(Math.round(n));
    };

    const formatCurrency = (num) => {
        if (num === null || num === undefined || isNaN(Number(num))) return '$0.00';
        const n = Number(num);
        return '$' + n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    };

    const totalBetsEl = document.getElementById('player-modal-total-bets');
    if (totalBetsEl) totalBetsEl.textContent = formatNumber(profileState.totalBets);

    const wageredEl = document.getElementById('player-modal-wagered');
    if (wageredEl) wageredEl.textContent = formatCurrency(profileState.totalWagered);

    const highestWinEl = document.getElementById('player-modal-highest-win');
    if (highestWinEl) highestWinEl.textContent = formatCurrency(profileState.highestWin);

    const rakebackEl = document.getElementById('player-modal-rakeback');
    if (rakebackEl) rakebackEl.textContent = formatCurrency(profileState.rakeback);

    // The money tracker. A signed amount reads as a gain or a loss at a glance, which a plain
    // figure with two decimals does not; the class is what turns it green or red.
    const formatSignedCurrency = (num) => {
        const n = Number(num) || 0;
        const sign = n > 0 ? '+' : n < 0 ? '-' : '';
        return `${sign}$${Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    };
    const paintSigned = (id, value) => {
        const el = document.getElementById(id);
        if (!el) return;
        const n = Number(value) || 0;
        el.textContent = formatSignedCurrency(n);
        el.classList.toggle('is-positive', n > 0);
        el.classList.toggle('is-negative', n < 0);
    };

    paintSigned('player-modal-profit', profileState.totalProfit);
    paintSigned('player-modal-net', profileState.netDeposits);

    const depositedEl = document.getElementById('player-modal-deposited');
    if (depositedEl) depositedEl.textContent = formatCurrency(profileState.totalDeposited);

    const withdrawnEl = document.getElementById('player-modal-withdrawn');
    if (withdrawnEl) withdrawnEl.textContent = formatCurrency(profileState.totalWithdrawn);
}

/**
 * Fetches player stats from the API and updates profileState.
 */
async function fetchPlayerStats() {
    if (playerModalStatsLoading) return;
    if (!getSessionToken()) return;

    playerModalStatsLoading = true;

    try {
        // Fetch player stats from API
        const data = await requestJson('/api/user/stats', {
            headers: authHeaders(),
            cache: 'no-store'
        });

        if (data && typeof data === 'object') applyPlayerStats(data);
    } catch (error) {
        console.warn('[PlayerModal] Failed to fetch player stats:', error);
        // Keep existing values (zeros) on error
    } finally {
        playerModalStatsLoading = false;
    }
}

/**
 * Copies the `/api/user/stats` document into the state the player card paints from.
 *
 * One function because three paths land the same answer -- the profile load, opening the card,
 * and the live refresh -- and each used to map the fields itself. The money tracker was added
 * to the endpoint after those copies existed, so a field added in one mapper and not the
 * others is how a card ends up live in one place and stale in another.
 */
function applyPlayerStats(data) {
    if (!data || typeof data !== 'object') return;
    const num = (value) => {
        const n = Number(value);
        return Number.isFinite(n) ? n : 0;
    };
    profileState.totalBets = num(data.totalBets);
    profileState.totalWagered = num(data.totalWagered);
    profileState.highestWin = num(data.highestWin);
    profileState.totalProfit = num(data.totalProfit);
    profileState.totalDeposited = num(data.totalDeposited);
    profileState.totalWithdrawn = num(data.totalWithdrawn);
    // Derived on the server, but computed here too so a cached or older payload still shows a
    // coherent figure rather than leaving the tile at zero.
    profileState.netDeposits = data.netDeposits == null
        ? profileState.totalDeposited - profileState.totalWithdrawn
        : num(data.netDeposits);
    // Older API answers only had `rakebackEarned`; both are accepted so the tile cannot go back
    // to reading $0.00 for every account.
    profileState.rakeback = num(data.rakeback ?? data.rakebackEarned);
    if (data.joinedAt) profileState.joinedAt = data.joinedAt;
}

/**
 * Keeps an open player card current without a reload.
 *
 * The card is a snapshot of money that moves while it is on screen -- a bet settles, a deposit
 * credits, a payout goes out. Refetching it on the live poll is cheap (one indexed read), and it
 * is throttled so a burst of balance changes produces one request rather than one per event.
 */
let playerCardRefreshTimer = null;

function playerCardIsOpen() {
    const overlay = document.getElementById('player-modal-overlay');
    return Boolean(overlay && !overlay.hidden);
}

async function refreshPlayerCardLive() {
    if (!playerCardIsOpen() || playerModalStatsLoading) return;
    await fetchPlayerStats();
    if (playerCardIsOpen()) renderPlayerModal();
}

function schedulePlayerCardRefresh() {
    if (!playerCardIsOpen() || playerCardRefreshTimer) return;
    playerCardRefreshTimer = window.setTimeout(() => {
        playerCardRefreshTimer = null;
        refreshPlayerCardLive();
    }, 400);
}

// A bet, a deposit or a payout that lands while the card is open updates it immediately; the
// live poll below catches changes made on another device.
window.addEventListener('wallet:balance-changed', schedulePlayerCardRefresh);

function ensurePlayerModal() {
    if (document.getElementById('player-modal-overlay')) return;

    const overlay = document.createElement('div');
    overlay.className = 'player-modal-overlay';
    overlay.id = 'player-modal-overlay';
    overlay.hidden = true;
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-labelledby', 'player-modal-title');
    overlay.innerHTML = `
        <div class="player-modal" id="player-modal" hidden>
            <header class="player-modal-header">
                <div class="player-modal-title-wrap">
                    <svg class="player-modal-icon" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"></path><circle cx="12" cy="7" r="4"></circle></svg>
                    <h2 class="player-modal-title" id="player-modal-title">PLAYER</h2>
                </div>
                <button type="button" class="player-modal-close" id="player-modal-close" aria-label="Close player modal">
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>
                </button>
            </header>
            <div class="player-modal-body">
                <div class="player-modal-identity">
                    <div class="player-modal-avatar" id="player-modal-avatar" aria-hidden="true"></div>
                    <div class="player-modal-info">
                        <div class="player-modal-name-row">
                            <span class="player-modal-badge" aria-hidden="true">
                                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"></path></svg>
                            </span>
                            <span class="player-modal-username" id="player-modal-username">Your account</span>
                        </div>
                        <div class="player-modal-joined" id="player-modal-joined">Joined <time id="player-modal-joined-date"></time></div>
                    </div>
                </div>
                <div class="player-modal-stats" role="list">
                    <article class="player-modal-stat-card" role="listitem">
                        <div class="player-modal-stat-header">
                            <span class="player-modal-stat-label">TOTAL BETS</span>
                            <svg class="player-modal-stat-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="3" width="20" height="14" rx="2"></rect><path d="M8 21h8M12 17v4"></path></svg>
                        </div>
                        <span class="player-modal-stat-value" id="player-modal-total-bets">0</span>
                    </article>
                    <article class="player-modal-stat-card" role="listitem">
                        <div class="player-modal-stat-header">
                            <span class="player-modal-stat-label">WAGERED</span>
                            <svg class="player-modal-stat-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"></circle><path d="M12 6v6l4 2"></path></svg>
                        </div>
                        <span class="player-modal-stat-value" id="player-modal-wagered">$0.00</span>
                    </article>
                    <article class="player-modal-stat-card" role="listitem">
                        <div class="player-modal-stat-header">
                            <span class="player-modal-stat-label">HIGHEST WIN</span>
                            <svg class="player-modal-stat-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6l-6 6 4 4-10-10"></path><path d="M17 4h3v3"></path></svg>
                        </div>
                        <span class="player-modal-stat-value player-modal-stat-win" id="player-modal-highest-win">$0.00</span>
                    </article>
                    <article class="player-modal-stat-card" role="listitem">
                        <div class="player-modal-stat-header">
                            <span class="player-modal-stat-label">RAKEBACK</span>
                            <svg class="player-modal-stat-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M23 4v6"></path><path d="M17 20v-6"></path><path d="M1 18h18M1 14h18M1 10h18M1 6h18"></path></svg>
                        </div>
                        <span class="player-modal-stat-value" id="player-modal-rakeback">$0.00</span>
                    </article>
                </div>
                <p class="player-modal-section-title">Money tracker</p>
                <div class="player-modal-stats player-modal-money" role="list">
                    <article class="player-modal-stat-card" role="listitem">
                        <div class="player-modal-stat-header">
                            <span class="player-modal-stat-label">PROFIT / LOSS</span>
                            <svg class="player-modal-stat-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 17l6-6 4 4 7-7"></path><path d="M17 8h3v3"></path></svg>
                        </div>
                        <span class="player-modal-stat-value" id="player-modal-profit">$0.00</span>
                    </article>
                    <article class="player-modal-stat-card" role="listitem">
                        <div class="player-modal-stat-header">
                            <span class="player-modal-stat-label">DEPOSITED</span>
                            <svg class="player-modal-stat-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v12"></path><path d="m7 10 5 5 5-5"></path><path d="M4 21h16"></path></svg>
                        </div>
                        <span class="player-modal-stat-value" id="player-modal-deposited">$0.00</span>
                    </article>
                    <article class="player-modal-stat-card" role="listitem">
                        <div class="player-modal-stat-header">
                            <span class="player-modal-stat-label">WITHDRAWN</span>
                            <svg class="player-modal-stat-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 21V9"></path><path d="m7 14 5-5 5 5"></path><path d="M4 3h16"></path></svg>
                        </div>
                        <span class="player-modal-stat-value" id="player-modal-withdrawn">$0.00</span>
                    </article>
                    <article class="player-modal-stat-card" role="listitem">
                        <div class="player-modal-stat-header">
                            <span class="player-modal-stat-label">NET DEPOSITS</span>
                            <svg class="player-modal-stat-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h16M4 12h16M4 17h10"></path></svg>
                        </div>
                        <span class="player-modal-stat-value" id="player-modal-net">$0.00</span>
                    </article>
                </div>
            </div>
        </div>`;
    document.body.append(overlay);
}

function initPlayerCardTriggers() {
    document.getElementById('account-menu-user-row')?.setAttribute('aria-haspopup', 'dialog');
    document.querySelectorAll('#account-menu-panel .account-menu-header-top').forEach((row) => {
        row.dataset.playerModalTrigger = 'true';
        row.setAttribute('role', 'menuitem');
        row.tabIndex = 0;
        row.setAttribute('aria-label', 'Open your player card');
        row.setAttribute('aria-haspopup', 'dialog');
    });

    document.addEventListener('click', (event) => {
        const target = event.target instanceof Element ? event.target.closest(
            '#account-menu-user-row, #account-menu-panel .account-menu-header-top[data-player-modal-trigger]'
        ) : null;
        if (!target) return;
        event.preventDefault();
        closeAccountMenu();
        openPlayerModal();
    });

    document.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        const target = event.target instanceof Element ? event.target.closest(
            '#account-menu-panel .account-menu-header-top[data-player-modal-trigger]'
        ) : null;
        if (!target) return;
        event.preventDefault();
        closeAccountMenu();
        openPlayerModal();
    });
}

/**
 * Initializes the PLAYER modal event listeners.
 */
function initPlayerModal() {
    const overlay = document.getElementById('player-modal-overlay');
    const closeBtn = document.getElementById('player-modal-close');
    const modal = document.getElementById('player-modal');

    if (!overlay || !closeBtn || !modal) return;

    // Close button
    closeBtn.addEventListener('click', (event) => {
        event.stopPropagation();
        closePlayerModal();
    });

    // Backdrop click
    overlay.addEventListener('click', (event) => {
        if (event.target === overlay) {
            closePlayerModal();
        }
    });

    // Escape key
    document.addEventListener('keydown', (event) => {
        if (event.key === 'Escape' && !overlay.hidden) {
            event.stopPropagation();
            closePlayerModal();
        }
    });

    // Trap focus within modal when open
    modal.addEventListener('keydown', (event) => {
        if (event.key === 'Tab' && !overlay.hidden) {
            const focusableElements = modal.querySelectorAll(
                'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'
            );
            if (focusableElements.length === 0) return;

            const firstElement = focusableElements[0];
            const lastElement = focusableElements[focusableElements.length - 1];

            if (event.shiftKey && document.activeElement === firstElement) {
                event.preventDefault();
                lastElement.focus();
            } else if (!event.shiftKey && document.activeElement === lastElement) {
                event.preventDefault();
                firstElement.focus();
            }
        }
    });
}

/**
 * Opens the PLAYER modal, fetches stats if needed, and renders the modal.
 */
async function openPlayerModal() {
    const overlay = document.getElementById('player-modal-overlay');
    const modal = document.getElementById('player-modal');
    if (!overlay || !modal) return;

    // Show overlay immediately with loading state
    overlay.hidden = false;
    // Trigger reflow for animation
    overlay.offsetHeight;
    modal.hidden = false;

    // Render initial state (with current profileState data)
    renderPlayerModal();

    // Fetch fresh player stats if not already loaded or if data might be stale
    if (!playerModalStatsLoading) {
        await fetchPlayerStats();
        renderPlayerModal();
    }

    // Focus trap: focus the close button
    const closeBtn = document.getElementById('player-modal-close');
    if (closeBtn) closeBtn.focus();
}

/**
 * Closes the PLAYER modal with animation.
 */
function closePlayerModal() {
    const overlay = document.getElementById('player-modal-overlay');
    const modal = document.getElementById('player-modal');
    if (!overlay || !modal) return;

    overlay.classList.add('is-closing');
    modal.classList.add('is-closing');

    // Wait for animation to complete before hiding
    setTimeout(() => {
        overlay.hidden = true;
        modal.hidden = true;
        overlay.classList.remove('is-closing');
        modal.classList.remove('is-closing');
    }, 180); // Match CSS animation duration
}

/**
 * Renders the PLAYER modal content from profileState.
 */
function renderPlayerModal() {
    // Avatar
    const avatarEl = document.getElementById('player-modal-avatar');
    if (avatarEl) {
        const avatarData = profileState.avatarData;
        renderAvatarInto(avatarEl, avatarData, 56);
    }

    // Username
    const usernameEl = document.getElementById('player-modal-username');
    if (usernameEl) {
        const name = profileState.displayName?.trim() || profileState.username || 'Your account';
        usernameEl.textContent = name;
    }

    // Joined date
    const joinedDateEl = document.getElementById('player-modal-joined-date');
    if (joinedDateEl && profileState.joinedAt) {
        const date = new Date(profileState.joinedAt);
        if (!isNaN(date.getTime())) {
            joinedDateEl.textContent = date.toLocaleDateString('en-US', {
                day: 'numeric',
                month: 'short',
                year: 'numeric'
            });
        } else {
            joinedDateEl.textContent = '—';
        }
    } else if (joinedDateEl) {
        joinedDateEl.textContent = '—';
    }

    // Stats
    const formatNumber = (num) => {
        if (num === null || num === undefined || isNaN(Number(num))) return '0';
        const n = Number(num);
        if (n >= 1000000) return (n / 1000000).toFixed(1) + 'M';
        if (n >= 1000) return (n / 1000).toFixed(1) + 'K';
        return String(Math.round(n));
    };

    const formatCurrency = (num) => {
        if (num === null || num === undefined || isNaN(Number(num))) return '$0.00';
        const n = Number(num);
        return '$' + n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    };

    const totalBetsEl = document.getElementById('player-modal-total-bets');
    if (totalBetsEl) totalBetsEl.textContent = formatNumber(profileState.totalBets);

    const wageredEl = document.getElementById('player-modal-wagered');
    if (wageredEl) wageredEl.textContent = formatCurrency(profileState.totalWagered);

    const highestWinEl = document.getElementById('player-modal-highest-win');
    if (highestWinEl) highestWinEl.textContent = formatCurrency(profileState.highestWin);

    const rakebackEl = document.getElementById('player-modal-rakeback');
    if (rakebackEl) rakebackEl.textContent = formatCurrency(profileState.rakeback);

    // The money tracker. A signed amount reads as a gain or a loss at a glance, which a plain
    // figure with two decimals does not; the class is what turns it green or red.
    const formatSignedCurrency = (num) => {
        const n = Number(num) || 0;
        const sign = n > 0 ? '+' : n < 0 ? '-' : '';
        return `${sign}$${Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    };
    const paintSigned = (id, value) => {
        const el = document.getElementById(id);
        if (!el) return;
        const n = Number(value) || 0;
        el.textContent = formatSignedCurrency(n);
        el.classList.toggle('is-positive', n > 0);
        el.classList.toggle('is-negative', n < 0);
    };

    paintSigned('player-modal-profit', profileState.totalProfit);
    paintSigned('player-modal-net', profileState.netDeposits);

    const depositedEl = document.getElementById('player-modal-deposited');
    if (depositedEl) depositedEl.textContent = formatCurrency(profileState.totalDeposited);

    const withdrawnEl = document.getElementById('player-modal-withdrawn');
    if (withdrawnEl) withdrawnEl.textContent = formatCurrency(profileState.totalWithdrawn);
}

/**
 * Fetches player stats from the API and updates profileState.
 */
async function fetchPlayerStats() {
    if (playerModalStatsLoading) return;
    if (!getSessionToken()) return;

    playerModalStatsLoading = true;

    try {
        // Fetch player stats from API
        const data = await requestJson('/api/user/stats', {
            headers: authHeaders(),
            cache: 'no-store'
        });

        if (data && typeof data === 'object') applyPlayerStats(data);
    } catch (error) {
        console.warn('[PlayerModal] Failed to fetch player stats:', error);
        // Keep existing values (zeros) on error
    } finally {
        playerModalStatsLoading = false;
    }
}

/**
 * Initializes the PLAYER modal event listeners.
 */
function initPlayerModal() {
    const overlay = document.getElementById('player-modal-overlay');
    const closeBtn = document.getElementById('player-modal-close');
    const modal = document.getElementById('player-modal');

    if (!overlay || !closeBtn || !modal) return;

    // Close button
    closeBtn.addEventListener('click', (event) => {
        event.stopPropagation();
        closePlayerModal();
    });

    // Backdrop click
    overlay.addEventListener('click', (event) => {
        if (event.target === overlay) {
            closePlayerModal();
        }
    });

    // Escape key
    document.addEventListener('keydown', (event) => {
        if (event.key === 'Escape' && !overlay.hidden) {
            event.stopPropagation();
            closePlayerModal();
        }
    });

    // Trap focus within modal when open
    modal.addEventListener('keydown', (event) => {
        if (event.key === 'Tab' && !overlay.hidden) {
            const focusableElements = modal.querySelectorAll(
                'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'
            );
            if (focusableElements.length === 0) return;

            const firstElement = focusableElements[0];
            const lastElement = focusableElements[focusableElements.length - 1];

            if (event.shiftKey && document.activeElement === firstElement) {
                event.preventDefault();
                lastElement.focus();
            } else if (!event.shiftKey && document.activeElement === lastElement) {
                event.preventDefault();
                firstElement.focus();
            }
        }
    });
}

/**
 * Opens the PLAYER modal, fetches stats if needed, and renders the modal.
 */
async function openPlayerModal() {
    const overlay = document.getElementById('player-modal-overlay');
    const modal = document.getElementById('player-modal');
    if (!overlay || !modal) return;

    // Show overlay immediately with loading state
    overlay.hidden = false;
    // Trigger reflow for animation
    overlay.offsetHeight;
    modal.hidden = false;

    // Render initial state (with current profileState data)
    renderPlayerModal();

    // Fetch fresh player stats if not already loaded or if data might be stale
    if (!playerModalStatsLoading) {
        await fetchPlayerStats();
        renderPlayerModal();
    }

    // Focus trap: focus the close button
    const closeBtn = document.getElementById('player-modal-close');
    if (closeBtn) closeBtn.focus();
}

/**
 * Closes the PLAYER modal with animation.
 */
function closePlayerModal() {
    const overlay = document.getElementById('player-modal-overlay');
    const modal = document.getElementById('player-modal');
    if (!overlay || !modal) return;

    overlay.classList.add('is-closing');
    modal.classList.add('is-closing');

    // Wait for animation to complete before hiding
    setTimeout(() => {
        overlay.hidden = true;
        modal.hidden = true;
        overlay.classList.remove('is-closing');
        modal.classList.remove('is-closing');
    }, 180); // Match CSS animation duration
}

/**
 * Renders the PLAYER modal content from profileState.
 */
function renderPlayerModal() {
    // Avatar
    const avatarEl = document.getElementById('player-modal-avatar');
    if (avatarEl) {
        const avatarData = profileState.avatarData;
        renderAvatarInto(avatarEl, avatarData, 56);
    }

    // Username
    const usernameEl = document.getElementById('player-modal-username');
    if (usernameEl) {
        const name = profileState.displayName?.trim() || profileState.username || 'Your account';
        usernameEl.textContent = name;
    }

    // Joined date
    const joinedDateEl = document.getElementById('player-modal-joined-date');
    if (joinedDateEl && profileState.joinedAt) {
        const date = new Date(profileState.joinedAt);
        if (!isNaN(date.getTime())) {
            joinedDateEl.textContent = date.toLocaleDateString('en-US', {
                day: 'numeric',
                month: 'short',
                year: 'numeric'
            });
        } else {
            joinedDateEl.textContent = '—';
        }
    } else if (joinedDateEl) {
        joinedDateEl.textContent = '—';
    }

    // Stats
    const formatNumber = (num) => {
        if (num === null || num === undefined || isNaN(Number(num))) return '0';
        const n = Number(num);
        if (n >= 1000000) return (n / 1000000).toFixed(1) + 'M';
        if (n >= 1000) return (n / 1000).toFixed(1) + 'K';
        return String(Math.round(n));
    };

    const formatCurrency = (num) => {
        if (num === null || num === undefined || isNaN(Number(num))) return '$0.00';
        const n = Number(num);
        return '$' + n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    };

    const totalBetsEl = document.getElementById('player-modal-total-bets');
    if (totalBetsEl) totalBetsEl.textContent = formatNumber(profileState.totalBets);

    const wageredEl = document.getElementById('player-modal-wagered');
    if (wageredEl) wageredEl.textContent = formatCurrency(profileState.totalWagered);

    const highestWinEl = document.getElementById('player-modal-highest-win');
    if (highestWinEl) highestWinEl.textContent = formatCurrency(profileState.highestWin);

    const rakebackEl = document.getElementById('player-modal-rakeback');
    if (rakebackEl) rakebackEl.textContent = formatCurrency(profileState.rakeback);

    // The money tracker. A signed amount reads as a gain or a loss at a glance, which a plain
    // figure with two decimals does not; the class is what turns it green or red.
    const formatSignedCurrency = (num) => {
        const n = Number(num) || 0;
        const sign = n > 0 ? '+' : n < 0 ? '-' : '';
        return `${sign}$${Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    };
    const paintSigned = (id, value) => {
        const el = document.getElementById(id);
        if (!el) return;
        const n = Number(value) || 0;
        el.textContent = formatSignedCurrency(n);
        el.classList.toggle('is-positive', n > 0);
        el.classList.toggle('is-negative', n < 0);
    };

    paintSigned('player-modal-profit', profileState.totalProfit);
    paintSigned('player-modal-net', profileState.netDeposits);

    const depositedEl = document.getElementById('player-modal-deposited');
    if (depositedEl) depositedEl.textContent = formatCurrency(profileState.totalDeposited);

    const withdrawnEl = document.getElementById('player-modal-withdrawn');
    if (withdrawnEl) withdrawnEl.textContent = formatCurrency(profileState.totalWithdrawn);
}

/**
 * Fetches player stats from the API and updates profileState.
 */
async function fetchPlayerStats() {
    if (playerModalStatsLoading) return;
    if (!getSessionToken()) return;

    playerModalStatsLoading = true;

    try {
        // Fetch player stats from API
        const data = await requestJson('/api/user/stats', {
            headers: authHeaders(),
            cache: 'no-store'
        });

        if (data && typeof data === 'object') applyPlayerStats(data);
    } catch (error) {
        console.warn('[PlayerModal] Failed to fetch player stats:', error);
        // Keep existing values (zeros) on error
    } finally {
        playerModalStatsLoading = false;
    }
}

/**
 * Initializes the PLAYER modal event listeners.
 */
function initPlayerModal() {
    const overlay = document.getElementById('player-modal-overlay');
    const closeBtn = document.getElementById('player-modal-close');
    const modal = document.getElementById('player-modal');

    if (!overlay || !closeBtn || !modal) return;

    // Close button
    closeBtn.addEventListener('click', (event) => {
        event.stopPropagation();
        closePlayerModal();
    });

    // Backdrop click
    overlay.addEventListener('click', (event) => {
        if (event.target === overlay) {
            closePlayerModal();
        }
    });

    // Escape key
    document.addEventListener('keydown', (event) => {
        if (event.key === 'Escape' && !overlay.hidden) {
            event.stopPropagation();
            closePlayerModal();
        }
    });

    // Trap focus within modal when open
    modal.addEventListener('keydown', (event) => {
        if (event.key === 'Tab' && !overlay.hidden) {
            const focusableElements = modal.querySelectorAll(
                'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'
            );
            if (focusableElements.length === 0) return;

            const firstElement = focusableElements[0];
            const lastElement = focusableElements[focusableElements.length - 1];

            if (event.shiftKey && document.activeElement === firstElement) {
                event.preventDefault();
                lastElement.focus();
            } else if (!event.shiftKey && document.activeElement === lastElement) {
                event.preventDefault();
                firstElement.focus();
            }
        }
    });
}
/* ==========================================================================
   Incoming deposits, in the wallet
   ========================================================================== */
/*
 * A crypto deposit is not credited when it is sent. The provider sees the payment, the
 * network confirms it, and only then does the balance move -- which can take minutes on a
 * busy chain, and longer if the amount is under the network minimum.
 *
 * Nothing in the wallet used to say any of that. The coin list showed the balance, which
 * by definition had not changed yet, and the live header indicator reports the connection
 * rather than the deposit. So the one question a person has after sending money -- did it
 * arrive? -- had no answer anywhere in the wallet, and the only record was a row in the
 * history list on a different page.
 *
 * This panel answers it, in the wallet dropdown and in the cashier's deposit tab. It reads
 * the rows the page already fetches (`GET /api/user/deposits`, and the live payload), and
 * it polls only while a panel is actually on screen: a closed dropdown that keeps asking is
 * a request per reader per ten seconds for a panel nobody has open.
 */

/** How often an open panel checks while a deposit is still on its way. */
const WALLET_DEPOSIT_FAST_MS = 8000;
/** How often an open panel checks when nothing is outstanding. */
const WALLET_DEPOSIT_SLOW_MS = 30000;
/** The tick that decides whether a check is due, and keeps the payment window moving. */
// A deposit can take minutes to confirm. Polling every 2.5 seconds re-rendered the same
// pending address twenty times a minute and filled the network tab with identical answers;
// eight seconds is still well inside the time it takes to switch apps and come back.
const WALLET_DEPOSIT_TICK_MS = 8000;
/** How many deposits the panel lists before the history page takes over. */
const WALLET_DEPOSIT_MAX_ROWS = 3;

const walletDepositState = {
    rows: [],
    loading: false,
    /** When the rows were last confirmed, or 0 if they never have been. */
    fetchedAt: 0,
    lastError: '',
    started: false
};

/**
 * Which of the four states a deposit row is in.
 *
 * Strings rather than numbers, because the provider's vocabulary is the source and the panel
 * has to keep working when it says something new: an unknown status falls through to
 * `awaiting`, which is the one safe reading -- the money has not arrived yet as far as this
 * page knows, so it keeps watching instead of claiming a credit or a failure.
 */
function walletDepositStatus(row) {
    const status = String(row?.status || '').toLowerCase();
    if (status === 'confirmed' || status === 'paid') return 'credited';
    if (status === 'failed' || status === 'expired' || status === 'refunded' || status === 'rejected') return 'failed';
    if (status === 'confirming' || status === 'sending' || status === 'partially_paid') return 'confirming';
    return 'awaiting';
}

/** True while a deposit is still expected to move the balance. */
function walletDepositIsOpen(row) {
    const status = walletDepositStatus(row);
    return status === 'awaiting' || status === 'confirming';
}

/**
 * The four stages of a deposit, in the order the money goes through them.
 *
 * The number is how many stages are behind the deposit: the address exists from the moment
 * the row does, and `credited` has all four behind it. `failed` is -1, because a failed
 * deposit is not part way along that road -- it left it.
 */
const WALLET_DEPOSIT_STAGES = {
    awaiting: {
        label: 'Waiting for payment',
        done: 1,
        detail: 'The address is live and nothing has reached the chain yet. Your balance updates the moment the network confirms it.'
    },
    confirming: {
        label: 'Confirming on chain',
        // The address and the payment are behind it; the confirmation is the stage it is on,
        // so "Credited" is still to come. Counting it as done would light the last dot
        // while the badge says the money has not arrived yet.
        done: 2,
        detail: 'The payment was detected. The network is confirming it, which usually takes a few minutes.'
    },
    credited: {
        label: 'Credited',
        done: 4,
        detail: 'The money is on your balance.'
    },
    failed: {
        label: 'Not credited',
        done: -1,
        detail: 'The provider reported this payment as failed or expired. Nothing was credited; start a new deposit for a fresh address.'
    }
};

const WALLET_DEPOSIT_STEP_LABELS = ['Address issued', 'Payment seen', 'Confirming', 'Credited'];

/** The dollar figure for a row, or null when the provider never quoted one. */
function walletDepositAmount(row) {
    const amount = Number(row?.usd_amount ?? row?.amount_usd ?? row?.amount);
    return Number.isFinite(amount) && amount > 0 ? amount : null;
}

function walletDepositCoin(row) {
    return String(row?.pay_currency || row?.asset_code || row?.currency_code || 'crypto').toUpperCase();
}

/**
 * How long ago something happened, in words short enough for one line.
 *
 * Compared against the clock rather than from `Date.now()` inside `formatDateTime`, because
 * the panel is repainted on a timer and a date read as "4 min ago" has to stay true as the
 * minutes pass.
 */
function walletDepositAge(when) {
    const then = new Date(when || '').getTime();
    if (!Number.isFinite(then)) return '';
    const seconds = Math.max(0, Math.round((Date.now() - then) / 1000));
    if (seconds < 45) return 'just now';
    const minutes = Math.round(seconds / 60);
    if (minutes < 60) return minutes + ' min ago';
    const hours = Math.round(minutes / 60);
    if (hours < 24) return hours + 'h ago';
    return Math.round(hours / 24) + ' days ago';
}

/**
 * The time left to pay, or '' when the provider quoted no deadline.
 *
 * Rendered only from a real `expires_at`. An invented default would tell a reader their
 * address expires in an hour when it may have expired already, which is the expensive
 * direction to be wrong in.
 */
function walletDepositWindow(row) {
    const deadline = new Date(row?.expires_at || '').getTime();
    if (!Number.isFinite(deadline)) return '';
    const remaining = Math.round((deadline - Date.now()) / 1000);
    if (remaining <= 0) return 'address expired';
    const minutes = Math.floor(remaining / 60);
    const seconds = String(remaining % 60).padStart(2, '0');
    return 'address expires in ' + minutes + ':' + seconds;
}

/** Builds one row of the panel: what it is, how far it has got, and what that means. */
function renderWalletDepositRow(row) {
    const status = walletDepositStatus(row);
    const stage = WALLET_DEPOSIT_STAGES[status];
    const amount = walletDepositAmount(row);
    const coin = walletDepositCoin(row);
    const network = String(row?.network || '').trim();

    const item = document.createElement('li');
    item.className = 'wallet-deposit is-' + status;

    const top = document.createElement('div');
    top.className = 'wallet-deposit-top';

    const amountEl = document.createElement('span');
    amountEl.className = 'wallet-deposit-amount';
    // The amount the provider quoted, in the coin it quoted. "Amount pending" rather than
    // "$0.00": a zero would read as a deposit worth nothing rather than one not yet priced.
    amountEl.textContent = amount === null ? 'Amount pending' : formatBalance(amount);

    const coinEl = document.createElement('span');
    coinEl.className = 'wallet-deposit-coin';
    coinEl.textContent = coin;

    const badge = document.createElement('span');
    badge.className = 'wallet-deposit-badge is-' + status;
    badge.textContent = stage.label;

    top.append(amountEl, coinEl, badge);

    const steps = document.createElement('ol');
    steps.className = 'wallet-deposit-steps';
    WALLET_DEPOSIT_STEP_LABELS.forEach((label, index) => {
        const step = document.createElement('li');
        if (status === 'failed') step.className = 'is-halted';
        else if (index < stage.done) step.className = 'is-done';
        else if (index === stage.done) step.className = 'is-current';
        // `aria-current` on the step the money is on, so the position is spoken as well as
        // shown -- the marks are colour only, which is nothing to a screen reader.
        if (index === stage.done) step.setAttribute('aria-current', 'step');
        step.textContent = label;
        steps.append(step);
    });

    const meta = document.createElement('p');
    meta.className = 'wallet-deposit-meta';
    const facts = [network ? coin + ' on ' + network : coin];
    const created = walletDepositAge(row?.created_at);
    if (created) facts.push('started ' + created);
    if (status === 'awaiting') {
        const windowText = walletDepositWindow(row);
        if (windowText) facts.push(windowText);
    }
    meta.textContent = facts.join(' \u00B7 ');

    const detail = document.createElement('p');
    detail.className = 'wallet-deposit-detail';
    detail.textContent = stage.detail;

    item.append(top, steps, meta, detail);

    // The verifiable record, attached to the row that is about it. A credited deposit gets the
    // on-chain transaction when the provider published a hash, and every row gets the receipt,
    // which is the page that also shows the address and the exact amount to send.
    const links = document.createElement('div');
    links.className = 'wallet-deposit-links';
    const explorer = row?.explorer || {};
    if (status === 'credited' && explorer.transactionUrl) {
        const tx = document.createElement('a');
        tx.className = 'wallet-deposit-link is-tx';
        tx.href = explorer.transactionUrl;
        tx.target = '_blank';
        tx.rel = 'noopener noreferrer';
        tx.textContent = `View tx${explorer.explorerName ? ` on ${explorer.explorerName}` : ''}`;
        links.append(tx);
    }
    if (row?.id) {
        const receipt = document.createElement('a');
        receipt.className = 'wallet-deposit-link';
        receipt.href = `/receipt/deposit/${encodeURIComponent(row.id)}`;
        receipt.textContent = status === 'credited' ? 'Receipt' : 'View deposit';
        links.append(receipt);
    }
    if (links.childElementCount > 0) item.append(links);

    return item;
}

/**
 * Draws every panel on the page from the rows already held.
 *
 * One state and one paint for both places the panel appears, so the dropdown and the cashier
 * can never disagree about the same deposit -- which is exactly the thing a status panel is
 * for.
 */
function paintWalletDeposits() {
    const panels = Array.from(document.querySelectorAll('[data-wallet-deposits]'));
    if (!panels.length) return;

    const signedIn = Boolean(getSessionToken());
    const open = walletDepositState.rows.filter(walletDepositIsOpen);
    // The most recent settled row, for the one-line summary under the list.
    const settled = walletDepositState.rows.find((row) => !walletDepositIsOpen(row));
    const shown = open.slice(0, WALLET_DEPOSIT_MAX_ROWS);
    const checkedAge = walletDepositState.fetchedAt
        ? walletDepositAge(new Date(walletDepositState.fetchedAt).toISOString())
        : '';

    for (const panel of panels) {
        const list = panel.querySelector('.wallet-deposits-list');
        const stateEl = panel.querySelector('.wallet-deposits-state');
        const footEl = panel.querySelector('.wallet-deposits-foot');
        if (!list || !stateEl || !footEl) continue;

        stateEl.classList.toggle('is-error', Boolean(walletDepositState.lastError));

        if (!signedIn) {
            stateEl.textContent = 'Signed out';
            const note = document.createElement('li');
            note.className = 'wallet-deposits-empty';
            note.textContent = 'Sign in to watch a deposit arrive.';
            list.replaceChildren(note);
            footEl.textContent = '';
            continue;
        }

        if (walletDepositState.lastError) stateEl.textContent = 'Retrying';
        else if (!walletDepositState.fetchedAt) stateEl.textContent = 'Checking';
        else if (open.length) stateEl.textContent = open.length === 1 ? '1 on the way' : open.length + ' on the way';
        else stateEl.textContent = 'Up to date';

        if (shown.length) {
            list.replaceChildren(...shown.map(renderWalletDepositRow));
        } else {
            const empty = document.createElement('li');
            empty.className = 'wallet-deposits-empty';
            empty.textContent = walletDepositState.lastError
                ? 'Deposits could not be checked just now. Retrying on its own.'
                : 'Nothing on its way right now.';
            list.replaceChildren(empty);
        }

        if (settled && !open.length) {
            const amount = walletDepositAmount(settled);
            const coin = walletDepositCoin(settled);
            const credited = walletDepositStatus(settled) === 'credited';
            const facts = [credited ? 'Last deposit credited' : 'Last deposit not credited'];
            if (amount !== null) facts.push(formatBalance(amount) + ' ' + coin);
            if (checkedAge) facts.push('checked ' + checkedAge);
            footEl.textContent = facts.join(' \u00B7 ');
        } else {
            footEl.textContent = checkedAge
                ? 'Checked ' + checkedAge + ' \u00B7 updates by itself while this is open'
                : 'Updates by itself while this is open';
        }
    }
}

/** The panel's skeleton. Built here so both mounts are the same markup. */
function buildWalletDepositPanel() {
    const section = document.createElement('section');
    section.className = 'wallet-deposits';
    section.dataset.walletDeposits = '';
    section.setAttribute('role', 'region');
    section.setAttribute('aria-label', 'Incoming deposits');
    section.innerHTML =
        '<div class="wallet-deposits-head">' +
        '<p class="wallet-deposits-title">Incoming deposits</p>' +
        '<span class="wallet-deposits-state" role="status" aria-live="polite">Checking</span>' +
        '</div>' +
        '<ul class="wallet-deposits-list"></ul>' +
        '<p class="wallet-deposits-foot"></p>';
    return section;
}

/**
 * Puts the panel in the two places a deposit is looked for.
 *
 * The wallet dropdown, above the settings button, because that is the list of what the
 * account holds; and the cashier's deposit tab, because that is where the address was just
 * put on screen and the reader is about to leave the site to pay it.
 */
function mountWalletDepositPanels() {
    const balancePanel = document.getElementById('balance-panel');
    if (balancePanel && !balancePanel.querySelector('[data-wallet-deposits]')) {
        const section = buildWalletDepositPanel();
        const settings = balancePanel.querySelector('.balance-panel-settings');
        if (settings) balancePanel.insertBefore(section, settings);
        else balancePanel.append(section);
    }

    const cashierDepositPanel = document.getElementById('cashier-panel-deposit');
    if (cashierDepositPanel && !cashierDepositPanel.querySelector('[data-wallet-deposits]')) {
        cashierDepositPanel.append(buildWalletDepositPanel());
    }
}

/**
 * Reads the deposit rows from the server.
 *
 * Guarded against overlapping requests because the tick, the history event, and the
 * visibility change can all land in the same second, and three identical requests for the
 * same list is three times the traffic for one answer.
 */
async function fetchWalletDeposits() {
    if (walletDepositState.loading) return;
    if (!getSessionToken()) {
        walletDepositState.rows = [];
        walletDepositState.lastError = '';
        paintWalletDeposits();
        return;
    }

    walletDepositState.loading = true;
    try {
        const rows = await requestJson('/api/user/deposits', {
            headers: authHeaders(),
            cache: 'no-store'
        });
        walletDepositState.rows = Array.isArray(rows) ? rows : [];
        walletDepositState.lastError = '';
    } catch (error) {
        if (handleUnauthorized(error)) return;
        // A failed check keeps the rows it already had. Replacing them with nothing because
        // one request failed would tell the reader their deposit had gone away.
        walletDepositState.lastError = error?.message || 'Could not check deposits.';
    } finally {
        walletDepositState.loading = false;
        walletDepositState.fetchedAt = Date.now();
        paintWalletDeposits();
    }
}

/**
 * Takes the rows the live poll already fetched, without a second request.
 *
 * The live payload carries the same rows, so a deposit moving from `confirming` to
 * `confirmed` is repainted within a few seconds rather than at the panel's own interval.
 * Non-empty only: a payload without deposit rows is not evidence that the account has none.
 */
function adoptWalletDeposits(rows) {
    if (!Array.isArray(rows) || rows.length === 0) return;
    walletDepositState.rows = rows;
    walletDepositState.fetchedAt = Date.now();
    walletDepositState.lastError = '';
    paintWalletDeposits();
}

/**
 * Runs on a short timer and decides whether a check is actually due.
 *
 * A panel that is not on screen is not refreshed: the dropdown is closed for most of a
 * session, and polling it would be a request every few seconds for a panel nobody is
 * looking at. `offsetParent` is null for a hidden subtree, which is exactly the test.
 *
 * It also repaints while a payment window is open, because that countdown has to move and
 * there is no request behind it.
 */
function walletDepositTick() {
    if (document.hidden) return;

    const visible = Array.from(document.querySelectorAll('[data-wallet-deposits]'))
        .some((panel) => panel.offsetParent !== null);
    if (!visible) return;

    if (walletDepositState.rows.some((row) => walletDepositIsOpen(row) && row.expires_at)) {
        paintWalletDeposits();
    }

    const pending = walletDepositState.rows.some(walletDepositIsOpen);
    const interval = pending ? WALLET_DEPOSIT_FAST_MS : WALLET_DEPOSIT_SLOW_MS;
    if (Date.now() - walletDepositState.fetchedAt < interval) return;

    fetchWalletDeposits();
}

/** Mounts the panel and starts watching. Safe to call more than once. */
function initWalletDepositTracker() {
    mountWalletDepositPanels();
    paintWalletDeposits();

    if (walletDepositState.started) return;
    walletDepositState.started = true;

    if (getSessionToken()) fetchWalletDeposits();

    window.setInterval(walletDepositTick, WALLET_DEPOSIT_TICK_MS);

    // A tab that comes back into view has missed whatever happened while it was hidden, so
    // the first thing it does is check rather than wait out its interval.
    document.addEventListener('visibilitychange', () => {
        if (!document.hidden && getSessionToken()) fetchWalletDeposits();
    });

    // A credit adds a ledger row, so this event is the earliest notice of one.
    window.addEventListener('hoodbits:historyChanged', () => {
        if (getSessionToken()) fetchWalletDeposits();
    });
}

/* ==========================================================================
   The account page's controls
   ========================================================================== */
/*
 * Several of these buttons shipped with no listener at all: the markup was there, the copy
 * beside it described the action, and pressing them did nothing. Each is wired here to the
 * thing it names, and nothing here offers a control the app cannot actually honour.
 */
/* ==========================================================================
   VIP level benefits
   ========================================================================== */

const LEVEL_TIER_NAMES = ['Rookie', 'Scout', 'Ranger', 'Outlaw', 'Raider', 'Marauder', 'Captain', 'Warlord', 'Overlord', 'Legend'];
let levelBenefitsData = null;

function levelBenefitsFor(level) {
    const lvl = Math.min(100, Math.max(1, Math.round(Number(level) || 1)));
    return {
        level: lvl,
        tier: LEVEL_TIER_NAMES[Math.floor((lvl - 1) / 10)],
        share: Math.round((10 + 20 * ((lvl - 1) / 99)) * 10) / 10,
        reload: lvl <= 1 ? 0 : Math.round(61.5 * ((lvl - 1) / 99) * 100) / 100,
        reward: Math.round((1 + 599 * ((lvl - 1) / 99)) * 100) / 100
    };
}

function paintLevelBenefitSelection(level) {
    const selected = levelBenefitsFor(level);
    const limit = Number(levelBenefitsData?.level) || 1;
    const setText = (id, value) => { const el = document.getElementById(id); if (el) el.textContent = value; };
    setText('level-benefit-share', `${selected.share.toFixed(1)}%`);
    setText('level-benefit-reload', selected.reload > 0 ? formatCurrency(selected.reload) : '—');
    setText('level-benefit-reward', formatCurrency(selected.reward));
    const label = `Level ${selected.level} · ${selected.tier}${selected.level === limit ? ' (You)' : ''}`;
    setText('level-benefits-next', label);
}

function populateLevelBenefits(info) {
    levelBenefitsData = info;
    const current = Math.max(1, Number(info?.level) || 1);
    const select = document.getElementById('level-benefits-select');
    if (select && select.options.length !== 100) {
        select.replaceChildren();
        for (let lvl = 1; lvl <= 100; lvl += 1) {
            const option = document.createElement('option');
            option.value = String(lvl);
            const tier = LEVEL_TIER_NAMES[Math.floor((lvl - 1) / 10)];
            option.textContent = `Level ${lvl} · ${tier}${lvl === current ? ' (You)' : ''}`;
            select.append(option);
        }
        select.value = String(current);
        select.addEventListener('change', () => paintLevelBenefitSelection(select.value));
    }
    const setText = (id, value) => { const el = document.getElementById(id); if (el) el.textContent = value; };
    setText('level-benefits-current', `Level ${current} · ${info?.tier || getTierNameForLevel(current)}`);
    setText('level-benefits-wagered', `${formatCurrency(info?.totalWagered || 0)} wagered`);
    setText('level-benefits-percent', `${Number(info?.progressPercent) || 0}%`);
    const next = Math.min(100, current + 1);
    const currentLabel = document.getElementById('level-benefits-next');
    if (currentLabel && current < 100) currentLabel.textContent = `Next: Level ${next}`;
    const fill = document.getElementById('level-benefits-fill');
    if (fill) fill.style.width = `${Number(info?.progressPercent) || 0}%`;
    const bar = document.getElementById('level-benefits-bar');
    if (bar) {
        bar.setAttribute('aria-valuenow', String(Number(info?.progressPercent) || 0));
        bar.setAttribute('aria-valuetext', `${Number(info?.progressPercent) || 0}% to level ${next}`);
    }
    if (select) select.value = String(current);
    paintLevelBenefitSelection(current);
}

function getTierNameForLevel(level) {
    return LEVEL_TIER_NAMES[Math.floor((Math.min(100, Math.max(1, level)) - 1) / 10)];
}

async function loadLevelBenefits() {
    if (!getSessionToken()) return;
    try {
        const info = await requestJson('/api/user/level', { headers: authHeaders(), cache: 'no-store' });
        populateLevelBenefits(info);
    } catch (error) {
        if (handleUnauthorized(error)) return;
        console.debug('Could not load level benefits:', error.message);
    }
}

/* ==========================================================================
   Account settings: privacy, notifications, TOTP, links, blocked players
   ========================================================================== */

let accountSettingsState = null;
let accountSettingsLoading = false;
let totpSetupSecret = '';
let pendingLinkProvider = '';
let pendingLinkConfirm = null;
const SETTINGS_PROVIDER_NAMES = { google: 'Google', x: 'X.com', wallet: 'Wallet' };
const SETTINGS_PROVIDER_ICONS = {
    google: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="#4285F4" d="M21.6 12.2c0-.7-.1-1.4-.2-2H12v3.9h5.4a4.6 4.6 0 0 1-2 3v2.5h3.2c1.9-1.8 3-4.4 3-7.4Z"/><path fill="#34A853" d="M12 22c2.7 0 5-.9 6.6-2.4l-3.2-2.5c-.9.6-2 1-3.4 1-2.6 0-4.8-1.8-5.6-4.1H3.1v2.5A10 10 0 0 0 12 22Z"/><path fill="#FBBC05" d="M6.4 14a6 6 0 0 1 0-3.9V7.6H3.1a10 10 0 0 0 0 8.8L6.4 14Z"/><path fill="#EA4335" d="M12 6.1c1.5 0 2.8.5 3.8 1.5l2.8-2.8A10 10 0 0 0 3.1 7.6l3.3 2.5A6 6 0 0 1 12 6.1Z"/></svg>',
    x: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="2.5" y="2.5" width="19" height="19" rx="4" fill="#0b0f0d" stroke="#2a3530"/><path fill="#f4f8f6" d="M7 6.5h2.5l2.7 3.8 3.3-3.8H18l-4.8 5.4 5 7.1h-2.6l-3-4.3-3.8 4.3H6.2l5.3-6.2L7 6.5Zm2.2 1.3 6.9 8.9h1.4L10.6 7.8H9.2Z"/></svg>'
};

function settingsHeaders(extra = {}) {
    return { ...authHeaders(), 'Content-Type': 'application/json', ...extra };
}

function setSettingsStatus(id, text, tone = '') {
    const el = document.getElementById(id);
    if (!el) return;
    el.textContent = text || '';
    el.classList.toggle('is-error', tone === 'error');
    el.classList.toggle('is-success', tone === 'success');
}

function applyPreferenceToggles(preferences) {
    for (const input of document.querySelectorAll('[data-setting-toggle]')) {
        const key = input.dataset.settingToggle;
        if (Object.prototype.hasOwnProperty.call(preferences || {}, key)) {
            input.checked = Boolean(preferences[key]);
        }
    }
}

function shortWalletAddress(value) {
    const text = String(value || '');
    return text.length > 16 ? `${text.slice(0, 8)}…${text.slice(-6)}` : text;
}

function renderLinkedAccounts(accounts) {
    const container = document.getElementById('linked-accounts-list');
    if (!container) return;
    const linked = Array.isArray(accounts) ? accounts : [];
    const byProvider = new Map(linked.map((account) => [account.provider, account]));
    const wallets = linked.filter((account) => account.provider === 'wallet');
    const providers = [
        { key: 'google', label: 'Google', icon: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="#4285F4" d="M21.6 12.2c0-.7-.1-1.4-.2-2H12v3.9h5.4a4.6 4.6 0 0 1-2 3v2.5h3.2c1.9-1.8 3-4.4 3-7.4Z"/><path fill="#34A853" d="M12 22c2.7 0 5-.9 6.6-2.4l-3.2-2.5c-.9.6-2 1-3.4 1-2.6 0-4.8-1.8-5.6-4.1H3.1v2.5A10 10 0 0 0 12 22Z"/><path fill="#FBBC05" d="M6.4 14a6 6 0 0 1 0-3.9V7.6H3.1a10 10 0 0 0 0 8.8L6.4 14Z"/><path fill="#EA4335" d="M12 6.1c1.5 0 2.8.5 3.8 1.5l2.8-2.8A10 10 0 0 0 3.1 7.6l3.3 2.5A6 6 0 0 1 12 6.1Z"/></svg>' },
        { key: 'x', label: 'X.com', icon: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="2.5" y="2.5" width="19" height="19" rx="4" fill="#0b0f0d" stroke="#2a3530"/><path fill="#f4f8f6" d="M7 6.5h2.5l2.7 3.8 3.3-3.8H18l-4.8 5.4 5 7.1h-2.6l-3-4.3-3.8 4.3H6.2l5.3-6.2L7 6.5Zm2.2 1.3 6.9 8.9h1.4L10.6 7.8H9.2Z"/></svg>' }
    ];
    const oauthProviders = accountSettingsState?.oauthProviders || {};
    const oauthRows = providers.map((provider) => {
        const link = byProvider.get(provider.key);
        const oauth = oauthProviders[provider.key] === true;
        return `
            <div class="linked-account-row${link ? ' is-connected' : ''}" data-provider="${provider.key}">
                <span class="linked-account-brand linked-account-${provider.key}" aria-hidden="true">${provider.icon}</span>
                <span class="linked-account-name">${provider.label}</span>
                ${link
                    ? `<span class="linked-account-detail">${escapeHtml(link.label)}</span>
                       <span class="linked-account-state"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 12 5 5 9-10"/></svg>Connected</span>
                       <button type="button" class="st-btn st-btn-quiet linked-disconnect" data-unlink="${provider.key}" title="Disconnect ${provider.label}" aria-label="Disconnect ${provider.label}">Disconnect</button>`
                    : `<button type="button" class="st-btn st-btn-primary linked-connect" ${oauth ? `data-oauth="${provider.key}"` : `data-link="${provider.key}"`}>Connect</button>`}
            </div>
        `;
    });

    const walletRows = wallets.map((wallet, index) => {
        const chain = wallet.chain === 'solana' ? 'Solana' : 'EVM';
        const address = String(wallet.label || '');
        return `
            <div class="linked-account-row linked-wallet-row is-connected" data-provider="wallet" data-wallet-index="${index}">
                <span class="linked-account-brand linked-account-wallet" aria-hidden="true"><span class="st-wallet-cluster"><i>₿</i><i>Ξ</i><i></i></span></span>
                <span class="linked-account-name"><span class="linked-wallet-chain">${chain}</span><span class="linked-wallet-address" title="${escapeHtml(address)}">${escapeHtml(shortWalletAddress(address))}</span></span>
                <span class="linked-account-state"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 12 5 5 9-10"/></svg>Linked</span>
                <button type="button" class="st-btn st-btn-quiet linked-disconnect" data-unlink="wallet" data-address="${escapeHtml(address)}" title="Remove this wallet" aria-label="Remove wallet ${escapeHtml(shortWalletAddress(address))}">Remove</button>
            </div>`;
    });

    walletRows.push(`
        <div class="linked-account-row linked-wallet-add" data-provider="wallet">
            <span class="linked-account-brand linked-account-wallet" aria-hidden="true"><span class="st-wallet-cluster"><i>₿</i><i>Ξ</i><i></i></span></span>
            <span class="linked-account-name">${wallets.length ? 'Add another wallet' : 'Connect a wallet'}</span>
            <span class="linked-account-detail">EVM or Solana</span>
            <button type="button" class="st-btn st-btn-primary linked-connect" data-link="wallet">Add wallet</button>
        </div>`);

    container.innerHTML = [...oauthRows, ...walletRows].join('');
}

function renderBlockedUsers(users) {
    const container = document.getElementById('blocked-users-list');
    if (!container) return;
    if (!Array.isArray(users) || users.length === 0) {
        container.innerHTML = '<div class="st-empty"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="m5.6 5.6 12.8 12.8"/></svg><span>You haven\u2019t blocked anyone.</span></div>';
        return;
    }
    container.innerHTML = users.map((user) => `
        <div class="blocked-user-row">
            <span class="blocked-user-avatar" aria-hidden="true">${escapeHtml((user.username || 'P').slice(0, 1).toUpperCase())}</span>
            <span class="blocked-user-copy"><strong>${escapeHtml(user.username)}</strong><small>${user.handle ? '@' + escapeHtml(user.handle) : 'Blocked player'}</small></span>
            <button type="button" class="st-btn st-btn-quiet" data-unblock="${Number(user.userId) || ''}">Unblock</button>
        </div>
    `).join('');
}

function renderTwoFactor(twoFactor) {
    const enabled = Boolean(twoFactor?.enabled);
    const state = document.getElementById('totp-row-state');
    const primary = document.getElementById('totp-primary');
    const setup = document.getElementById('totp-setup');
    const disable = document.getElementById('totp-disable');
    if (state) {
        state.textContent = enabled ? 'Enabled' : 'Off';
        state.classList.toggle('is-on', enabled);
    }
    if (primary) primary.textContent = enabled ? 'Manage' : 'Enable';
    if (setup && enabled) setup.hidden = true;
    if (disable) disable.hidden = !enabled;
}

function applyAccountSettings(settings) {
    // Linking and unlinking return the settings document without `oauthProviders`, because
    // that is server configuration rather than account state. Keeping the previous map is
    // what stops every connect button from silently falling back to the manual label dialog
    // after the first link or disconnect.
    const oauthProviders = settings?.oauthProviders || accountSettingsState?.oauthProviders || {};
    accountSettingsState = { ...(settings || {}), oauthProviders };
    applyPreferenceToggles(settings?.preferences || {});
    renderTwoFactor(settings?.twoFactor || {});
    renderLinkedAccounts(settings?.linkedAccounts || []);
    renderBlockedUsers(settings?.blockedUsers || []);
    // The cashier's wallet panel is built from this same list. Notifying it here is what
    // makes a link created in Settings appear in Deposit, and an unlink disappear from it.
    window.dispatchEvent(new CustomEvent('hoodbits:linkedAccountsChanged'));
}

async function loadAccountSettings(options = {}) {
    if (!getSessionToken()) return;
    const silent = Boolean(options.silent);
    // One read at a time. The live refresh, the tab click and the OAuth return can all land
    // in the same second, and three overlapping reads only give the last one the right to
    // paint -- with no guarantee about which of them is last.
    if (accountSettingsLoading) return;
    accountSettingsLoading = true;
    try {
        const settings = await requestJson('/api/user/account-settings', {
            headers: authHeaders(),
            cache: 'no-store'
        });
        applyAccountSettings(settings);
    } catch (error) {
        if (handleUnauthorized(error)) return;
        if (!silent) {
            setSettingsStatus('totp-status', 'Settings could not be loaded. Try refreshing.', 'error');
        }
    } finally {
        accountSettingsLoading = false;
    }
}

/**
 * True while the Settings tab is the one on screen.
 *
 * The whole account page is one document and every panel is in it, so "is there an element
 * called account-panel-settings" is always yes. The `hidden` attribute is what says whether
 * the reader can see it.
 */
function accountSettingsPanelVisible() {
    const panel = document.getElementById('account-panel-settings');
    return Boolean(panel) && !panel.hidden;
}

/**
 * Keeps the linked-account rows honest while the page stays open.
 *
 * A link can change outside this tab: the OAuth consent screen is a full navigation, the
 * cashier can link a wallet, and a second tab can disconnect one. Returning to the tab used
 * to leave the old state on screen until a manual reload, so the row said Connect for an
 * account that was already linked. A focus/visibility refresh plus a slow poll while the
 * panel is visible is enough, and both skip the fetch when nobody is looking at it.
 */
function initAccountSettingsLiveSync() {
    if (window._accountSettingsLiveSync) return;
    window._accountSettingsLiveSync = true;
    let poll = null;
    const refresh = () => {
        if (document.hidden || !getSessionToken() || !accountSettingsPanelVisible()) return;
        loadAccountSettings({ silent: true });
    };
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    poll = window.setInterval(refresh, 15000);
    window.addEventListener('pagehide', () => {
        if (poll) window.clearInterval(poll);
        poll = null;
    });
    document.querySelectorAll('[data-account-tab="settings"]').forEach((tab) => {
        tab.addEventListener('click', () => window.setTimeout(refresh, 60));
    });
}

async function updateAccountPreference(key, value, input) {
    try {
        const settings = await requestJson('/api/user/account-settings/preferences', {
            method: 'PATCH',
            headers: settingsHeaders(),
            body: JSON.stringify({ [key]: value })
        });
        applyAccountSettings(settings);
        showToast('Settings saved', 'Your preference is updated.', { tone: 'success' });
    } catch (error) {
        if (input) input.checked = !value;
        if (handleUnauthorized(error)) return;
        showToast('Could not save', error.message || 'Try again.', 'error');
    }
}

async function startTotpSetup() {
    const dialog = document.getElementById('totp-dialog');
    const setup = document.getElementById('totp-setup');
    const disable = document.getElementById('totp-disable');
    if (setup) setup.hidden = false;
    if (disable) disable.hidden = true;
    if (dialog && !dialog.open) dialog.showModal();
    setSettingsStatus('totp-status', 'Preparing your authenticator setup…');
    try {
        const data = await requestJson('/api/user/account-settings/2fa/setup', {
            method: 'POST',
            headers: settingsHeaders(),
            body: '{}'
        });
        totpSetupSecret = data.secret || '';
        const qr = document.getElementById('totp-qr');
        if (qr && data.qrCodeDataUrl) qr.src = data.qrCodeDataUrl;
        const secret = document.getElementById('totp-secret');
        if (secret) secret.textContent = totpSetupSecret;
        const setup = document.getElementById('totp-setup');
        if (setup) setup.hidden = false;
        const input = document.getElementById('totp-code');
        if (input) { input.value = ''; input.focus(); }
        setSettingsStatus('totp-status', '');
    } catch (error) {
        if (handleUnauthorized(error)) return;
        setSettingsStatus('totp-status', error.message || 'Could not start setup.', 'error');
    }
}

async function verifyTotpSetup() {
    const input = document.getElementById('totp-code');
    const code = String(input?.value || '').replace(/\D/g, '');
    if (!/^\d{6}$/.test(code)) {
        setSettingsStatus('totp-status', 'Enter the six-digit code from your app.', 'error');
        return;
    }
    try {
        const settings = await requestJson('/api/user/account-settings/2fa/enable', {
            method: 'POST',
            headers: settingsHeaders(),
            body: JSON.stringify({ code })
        });
        applyAccountSettings(settings);
        const setup = document.getElementById('totp-setup');
        if (setup) setup.hidden = true;
        document.getElementById('totp-dialog')?.close();
        setSettingsStatus('totp-status', 'Two-factor authentication is on.', 'success');
        setSettingsStatus('totp-row-status', 'Two-factor authentication is on.', 'success');
        showToast('2FA enabled', 'You will be asked for a code at every sign-in.', { tone: 'success' });
    } catch (error) {
        if (handleUnauthorized(error)) return;
        setSettingsStatus('totp-status', error.message || 'That code was not accepted.', 'error');
    }
}

async function disableTotp() {
    const input = document.getElementById('totp-disable-code');
    const code = String(input?.value || '').replace(/\D/g, '');
    if (!/^\d{6}$/.test(code)) {
        setSettingsStatus('totp-status', 'Enter the current six-digit code to disable 2FA.', 'error');
        return;
    }
    try {
        const settings = await requestJson('/api/user/account-settings/2fa/disable', {
            method: 'POST',
            headers: settingsHeaders(),
            body: JSON.stringify({ code })
        });
        applyAccountSettings(settings);
        if (input) input.value = '';
        document.getElementById('totp-dialog')?.close();
        setSettingsStatus('totp-status', 'Two-factor authentication is off.', 'success');
        setSettingsStatus('totp-row-status', 'Two-factor authentication is off.', 'success');
        showToast('2FA disabled', 'Your authenticator code is no longer required.', { tone: 'success' });
    } catch (error) {
        if (handleUnauthorized(error)) return;
        setSettingsStatus('totp-status', error.message || 'Could not disable 2FA.', 'error');
    }
}

function openLinkConfirm(provider, viaOAuth) {
    const label = SETTINGS_PROVIDER_NAMES[provider] || 'Account';
    pendingLinkConfirm = { provider, viaOAuth: Boolean(viaOAuth) };
    const icon = document.getElementById('link-confirm-icon');
    const name = document.getElementById('link-confirm-name');
    const copy = document.getElementById('link-confirm-copy');
    const title = document.getElementById('link-confirm-title');
    const continueBtn = document.getElementById('link-confirm-continue');
    if (icon) {
        icon.className = `st-confirm-brand st-confirm-${provider}`;
        icon.innerHTML = SETTINGS_PROVIDER_ICONS[provider] || '';
    }
    if (name) name.textContent = label;
    if (title) title.textContent = `Connect ${label}`;
    const status = document.getElementById('link-confirm-status');
    if (status) {
        status.textContent = '';
        status.classList.remove('is-error', 'is-success');
    }
    if (copy) {
        copy.textContent = viaOAuth
            ? `You will be taken to ${label} to sign in and approve the connection. HoodBits never sees your ${label} password.`
            : `${label} sign-in is not configured on this server, so this records the account name you type instead of proving it.`;
    }
    if (continueBtn) {
        continueBtn.disabled = false;
        continueBtn.textContent = viaOAuth ? `Continue to ${label}` : 'Continue';
    }
    const dialog = document.getElementById('link-confirm-dialog');
    if (dialog && !dialog.open) dialog.showModal();
    window.setTimeout(() => continueBtn?.focus(), 40);
}

async function confirmLinkProvider() {
    if (!pendingLinkConfirm) return;
    const { provider, viaOAuth } = pendingLinkConfirm;
    const continueBtn = document.getElementById('link-confirm-continue');
    const status = document.getElementById('link-confirm-status');
    pendingLinkConfirm = null;
    if (viaOAuth) {
        // The dialog stays open while the redirect URL is requested. If the provider is not
        // configured, or the request fails, the answer appears next to the button that was
        // pressed instead of on a settings card hidden behind the dialog.
        await startOAuthLink(continueBtn || document.createElement('button'), provider, status);
        return;
    }
    document.getElementById('link-confirm-dialog')?.close();
    openLinkedAccountDialog(provider);
}

function openLinkedAccountDialog(provider) {
    pendingLinkProvider = provider;
    const label = SETTINGS_PROVIDER_NAMES[provider] || 'Account';
    const title = document.getElementById('linked-account-title');
    const copy = document.getElementById('linked-account-copy');
    const labelText = document.getElementById('linked-account-label-text');
    const input = document.getElementById('linked-account-label');
    if (title) title.textContent = `Connect ${label}`;
    if (copy) copy.textContent = provider === 'wallet'
        ? 'Enter the wallet address you want to link to this account.'
        : `Enter the ${label} account you want to link to this account.`;
    if (labelText) labelText.textContent = provider === 'wallet' ? 'Wallet address' : 'Account email or username';
    if (input) { input.value = ''; input.type = 'text'; }
    setSettingsStatus('linked-account-status', '');
    const dialog = document.getElementById('linked-account-dialog');
    if (dialog && !dialog.open) dialog.showModal();
    window.setTimeout(() => input?.focus(), 40);
}

async function startOAuthLink(button, provider, statusEl) {
    const original = button.textContent;
    button.disabled = true;
    button.textContent = 'Redirecting…';
    if (statusEl) {
        statusEl.textContent = '';
        statusEl.classList.remove('is-error', 'is-success');
    }
    try {
        const response = await requestJson(`/api/user/account-settings/oauth/${encodeURIComponent(provider)}/start`, {
            method: 'POST',
            headers: settingsHeaders(),
            body: '{}'
        });
        if (!response?.url) throw new Error('The provider sign-in could not be started.');
        window.location.assign(response.url);
    } catch (error) {
        if (handleUnauthorized(error)) return;
        const message = error.message || 'Could not start the sign-in flow.';
        if (statusEl) {
            statusEl.textContent = message;
            statusEl.classList.add('is-error');
        }
        setSettingsStatus('linked-status', message, 'error');
        button.disabled = false;
        button.textContent = original;
    }
}

function handleOAuthReturn() {
    const params = new URLSearchParams(window.location.search);
    const linked = params.get('linked');
    const failed = params.get('link_error');
    if (!linked && !failed) return;
    if (linked && SETTINGS_PROVIDER_NAMES[linked]) {
        const label = SETTINGS_PROVIDER_NAMES[linked];
        setSettingsStatus('linked-status', `${label} connected.`, 'success');
        showToast('Account connected', `${label} is now linked to your account.`, { tone: 'success' });
    } else if (failed) {
        // The callback passes the provider's own reason when it has one, so "the state row
        // expired" is shown as that rather than as a generic failure the player cannot act on.
        const detail = failed === '1' ? 'The provider did not complete the connection. Try again.' : failed;
        setSettingsStatus('linked-status', detail, 'error');
        showToast('Connection failed', detail, { tone: 'error' });
    }
    try {
        window.history.replaceState({}, '', window.location.pathname);
    } catch { /* history can be unavailable in restricted contexts */ }
}

/*
 * Browser wallets, discovered rather than assumed.
 *
 * `window.ethereum` used to be the only check, which found MetaMask and missed every wallet
 * that injects somewhere else -- and when several EVM wallets are installed, the object it
 * exposes is whichever won the injection race. EIP-6963 is the standard for asking every
 * installed wallet to announce itself, and Solana wallets expose their own providers. The
 * list below is what makes the Connect button actually open the extension the player chose.
 */
function evmWalletProviders() {
    const found = [];
    const seen = new Set();
    const add = (provider, name) => {
        if (!provider || typeof provider.request !== 'function' || seen.has(provider)) return;
        seen.add(provider);
        found.push({
            kind: 'evm',
            name: provider.providerInfo?.name || name || 'Browser wallet',
            provider
        });
    };
    const announce = (event) => {
        if (event?.detail?.provider) add(event.detail.provider, event.detail.info?.name);
    };
    window.addEventListener('eip6963:announceProvider', announce);
    try { window.dispatchEvent(new Event('eip6963:requestProvider')); } catch { /* older browsers */ }
    window.removeEventListener('eip6963:announceProvider', announce);

    const legacy = window.ethereum;
    if (Array.isArray(legacy?.providers)) {
        for (const provider of legacy.providers) {
            add(provider, provider.isMetaMask ? 'MetaMask'
                : provider.isCoinbaseWallet ? 'Coinbase Wallet'
                    : provider.isBraveWallet ? 'Brave Wallet'
                        : provider.isRabby ? 'Rabby' : 'Browser wallet');
        }
    } else {
        add(legacy, legacy?.isMetaMask ? 'MetaMask'
            : legacy?.isCoinbaseWallet ? 'Coinbase Wallet'
                : legacy?.isBraveWallet ? 'Brave Wallet'
                    : legacy?.isRabby ? 'Rabby' : 'Browser wallet');
    }
    return found;
}

function solanaWalletProviders() {
    const found = [];
    const seen = new Set();
    const add = (provider, name) => {
        if (!provider || typeof provider.connect !== 'function' || seen.has(provider)) return;
        seen.add(provider);
        found.push({ kind: 'solana', name, provider });
    };
    add(window.phantom?.solana, 'Phantom');
    add(window.solflare, 'Solflare');
    add(window.backpack, 'Backpack');
    add(window.solana, window.solana?.isPhantom ? 'Phantom' : 'Solana wallet');
    return found;
}

/** EVM (`0x` + 40 hex) and Solana (base58, 32-44 characters). */
function isWalletAddress(value) {
    const text = String(value || '').trim();
    return /^0x[a-fA-F0-9]{40}$/.test(text) || /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(text);
}

function pickWalletProvider(providers) {
    return new Promise((resolve) => {
        const dialog = document.createElement('dialog');
        dialog.className = 'dialog st-dialog wallet-picker-dialog';
        dialog.setAttribute('aria-labelledby', 'wallet-picker-title');
        dialog.innerHTML = `
            <div class="dialog-panel">
                <div class="dialog-heading">
                    <div>
                        <p class="eyebrow">Wallet</p>
                        <h2 id="wallet-picker-title">Choose a wallet</h2>
                    </div>
                    <button class="icon-button" type="button" data-wallet-cancel aria-label="Close">&times;</button>
                </div>
                <p class="st-dialog-copy">More than one wallet extension is installed. Pick the one to connect.</p>
                <div class="wallet-picker-list">
                    ${providers.map((entry, index) => `
                        <button type="button" class="wallet-picker-option" data-wallet-option="${index}">
                            <span class="wallet-picker-name">${escapeHtml(entry.name)}</span>
                            <span class="wallet-picker-kind">${entry.kind === 'solana' ? 'Solana' : 'EVM'}</span>
                        </button>`).join('')}
                </div>
            </div>`;
        const finish = (value) => {
            if (dialog.open) dialog.close();
            dialog.remove();
            resolve(value);
        };
        dialog.addEventListener('click', (event) => {
            const option = event.target.closest('[data-wallet-option]');
            if (option) {
                finish(providers[Number(option.dataset.walletOption)] || null);
                return;
            }
            if (event.target.closest('[data-wallet-cancel]') || event.target === dialog) finish(null);
        });
        dialog.addEventListener('cancel', (event) => { event.preventDefault(); finish(null); });
        document.body.append(dialog);
        dialog.showModal();
    });
}

async function requestWalletAccount(entry) {
    if (entry.kind === 'evm') {
        const accounts = await entry.provider.request({ method: 'eth_requestAccounts' });
        return Array.isArray(accounts) ? String(accounts[0] || '') : '';
    }
    const result = await entry.provider.connect();
    const key = result?.publicKey || entry.provider.publicKey;
    return key ? String(key.toString()) : '';
}

// Deliberately synchronous. It was `async` with nothing to await, so every template that
// interpolated it printed "[object Promise]" instead of the chain name.
function walletChainName(address) {
    if (/^0x[a-fA-F0-9]{40}$/.test(String(address || ''))) return 'EVM';
    if (/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(String(address || ''))) return 'Solana';
    return 'Wallet';
}

async function linkWalletAddress(address, walletName) {
    const settings = await requestJson('/api/user/account-settings/linked-accounts', {
        method: 'POST',
        headers: settingsHeaders(),
        body: JSON.stringify({ provider: 'wallet', accountLabel: address })
    });
    applyAccountSettings(settings);
    const short = shortWalletAddress(address);
    setSettingsStatus('linked-status', `${walletName} connected · ${walletChainName(address)} ${short}`, 'success');
    showToast('Wallet connected', `${walletChainName(address)} ${short} is linked to your account.`, { tone: 'success' });
}

async function connectBrowserWallet() {
    const providers = [...evmWalletProviders(), ...solanaWalletProviders()];
    if (providers.length === 0) {
        setSettingsStatus('linked-status', 'No wallet extension was found. Install MetaMask, Phantom or Solflare, or enter an address below.', 'error');
        openLinkedAccountDialog('wallet');
        return;
    }

    const picked = providers.length === 1 ? providers[0] : await pickWalletProvider(providers);
    if (!picked) return;

    setSettingsStatus('linked-status', `Waiting for ${picked.name}…`);
    try {
        const address = await requestWalletAccount(picked);
        if (!address) throw new Error(`${picked.name} did not return an address.`);
        if (!isWalletAddress(address)) throw new Error(`${picked.name} returned an address this site cannot read.`);
        await linkWalletAddress(address, picked.name);
    } catch (error) {
        if (handleUnauthorized(error)) return;
        const rejected = Number(error?.code) === 4001 || /reject|denied|cancel/i.test(String(error?.message || ''));
        setSettingsStatus('linked-status', rejected
            ? 'You rejected the request in your wallet.'
            : (error.message || 'Could not connect the wallet.'), 'error');
    }
}

function initAccountSettings() {
    if (window._accountSettingsInitialized) return;
    window._accountSettingsInitialized = true;

    for (const input of document.querySelectorAll('[data-setting-toggle]')) {
        input.addEventListener('change', () => {
            updateAccountPreference(input.dataset.settingToggle, input.checked, input);
        });
    }

    document.getElementById('totp-primary')?.addEventListener('click', () => {
        if (accountSettingsState?.twoFactor?.enabled) {
            const setup = document.getElementById('totp-setup');
            const disable = document.getElementById('totp-disable');
            if (setup) setup.hidden = true;
            if (disable) disable.hidden = false;
            const dialog = document.getElementById('totp-dialog');
            if (dialog && !dialog.open) dialog.showModal();
            setSettingsStatus('totp-status', '');
            window.setTimeout(() => document.getElementById('totp-disable-code')?.focus(), 40);
        } else {
            startTotpSetup();
        }
    });
    document.getElementById('totp-cancel')?.addEventListener('click', () => {
        const setup = document.getElementById('totp-setup');
        if (setup) setup.hidden = true;
        totpSetupSecret = '';
        setSettingsStatus('totp-status', '');
        document.getElementById('totp-dialog')?.close();
    });
    document.getElementById('totp-copy')?.addEventListener('click', async () => {
        if (!totpSetupSecret) return;
        try {
            await navigator.clipboard.writeText(totpSetupSecret);
            setSettingsStatus('totp-status', 'Setup key copied.', 'success');
        } catch {
            setSettingsStatus('totp-status', 'Copy failed — select the key and copy it manually.', 'error');
        }
    });
    document.getElementById('totp-verify')?.addEventListener('click', verifyTotpSetup);
    document.getElementById('totp-code')?.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') { event.preventDefault(); verifyTotpSetup(); }
    });
    document.getElementById('totp-disable-btn')?.addEventListener('click', disableTotp);

    document.getElementById('linked-accounts-list')?.addEventListener('click', async (event) => {
        const connect = event.target.closest('[data-link]');
        const oauth = event.target.closest('[data-oauth]');
        const disconnect = event.target.closest('[data-unlink]');
        if (oauth) {
            openLinkConfirm(oauth.dataset.oauth, true);
            return;
        }
        if (connect) {
            if (connect.dataset.link === 'wallet') {
                await connectBrowserWallet();
            } else {
                openLinkConfirm(connect.dataset.link, false);
            }
            return;
        }
        if (disconnect) {
            const provider = disconnect.dataset.unlink;
            const label = SETTINGS_PROVIDER_NAMES[provider] || 'Account';
            if (disconnect.dataset.busy === 'true') return;
            // The row is replaced by the server's answer, so the button only exists until
            // the request returns. Showing the request in it is what stops a double click
            // from sending two DELETEs, the second of which answers 404 and reads as an error
            // for a disconnect that actually worked.
            disconnect.dataset.busy = 'true';
            disconnect.disabled = true;
            disconnect.textContent = 'Disconnecting…';
            setSettingsStatus('linked-status', '');
            try {
                const address = disconnect.dataset.address || '';
                const query = address ? `?address=${encodeURIComponent(address)}` : '';
                const settings = await requestJson(`/api/user/account-settings/linked-accounts/${encodeURIComponent(provider)}${query}`, {
                    method: 'DELETE',
                    headers: authHeaders()
                });
                applyAccountSettings(settings);
                setSettingsStatus('linked-status', provider === 'wallet' ? 'Wallet removed.' : `${label} disconnected.`, 'success');
                showToast(provider === 'wallet' ? 'Wallet removed' : 'Account disconnected', provider === 'wallet' ? 'The address is no longer linked.' : `${label} is no longer linked.`, { tone: 'success' });
            } catch (error) {
                if (handleUnauthorized(error)) return;
                disconnect.dataset.busy = 'false';
                disconnect.disabled = false;
                disconnect.textContent = 'Disconnect';
                setSettingsStatus('linked-status', error.message || 'Could not update the linked account.', 'error');
            }
        }
    });

    document.getElementById('link-confirm-continue')?.addEventListener('click', confirmLinkProvider);

    document.getElementById('linked-account-form')?.addEventListener('submit', async (event) => {
        event.preventDefault();
        const input = document.getElementById('linked-account-label');
        const submit = document.getElementById('linked-account-submit');
        const label = String(input?.value || '').trim();
        if (!label) {
            setSettingsStatus('linked-account-status', 'Enter an account or wallet address to link.', 'error');
            return;
        }
        if (!pendingLinkProvider) return;
        if (submit) { submit.disabled = true; submit.textContent = 'Connecting…'; }
        try {
            const settings = await requestJson('/api/user/account-settings/linked-accounts', {
                method: 'POST',
                headers: settingsHeaders(),
                body: JSON.stringify({ provider: pendingLinkProvider, accountLabel: label })
            });
            applyAccountSettings(settings);
            document.getElementById('linked-account-dialog')?.close();
            setSettingsStatus('linked-status', `${SETTINGS_PROVIDER_NAMES[pendingLinkProvider] || 'Account'} connected.`, 'success');
            showToast('Account connected', 'The account is now linked.', { tone: 'success' });
        } catch (error) {
            if (handleUnauthorized(error)) return;
            setSettingsStatus('linked-account-status', error.message || 'Could not link that account.', 'error');
        } finally {
            if (submit) { submit.disabled = false; submit.textContent = 'Connect'; }
        }
    });

    document.getElementById('blocked-user-form')?.addEventListener('submit', async (event) => {
        event.preventDefault();
        const input = document.getElementById('blocked-username');
        const username = String(input?.value || '').trim();
        if (!username) return;
        try {
            const settings = await requestJson('/api/user/account-settings/blocked', {
                method: 'POST',
                headers: settingsHeaders(),
                body: JSON.stringify({ username })
            });
            applyAccountSettings(settings);
            if (input) input.value = '';
            setSettingsStatus('blocked-status', `${username} is blocked.`, 'success');
        } catch (error) {
            if (handleUnauthorized(error)) return;
            setSettingsStatus('blocked-status', error.message || 'Could not block that player.', 'error');
        }
    });

    document.getElementById('blocked-users-list')?.addEventListener('click', async (event) => {
        const button = event.target.closest('[data-unblock]');
        if (!button) return;
        try {
            const settings = await requestJson(`/api/user/account-settings/blocked/${encodeURIComponent(button.dataset.unblock)}`, {
                method: 'DELETE',
                headers: authHeaders()
            });
            applyAccountSettings(settings);
            setSettingsStatus('blocked-status', 'Player unblocked.', 'success');
        } catch (error) {
            if (handleUnauthorized(error)) return;
            setSettingsStatus('blocked-status', error.message || 'Could not unblock that player.', 'error');
        }
    });

    if (getSessionToken()) {
        handleOAuthReturn();
        loadAccountSettings();
        initAccountSettingsLiveSync();
    }
}

function wireAccountPageActions() {
    initAccountSettings();
    document.getElementById('account-2fa-btn')?.addEventListener('click', () => {
        // Passkeys are the second factor this app supports. The button opens the same dialog
        // as "Manage passkeys" rather than a form that would ask for a code from an
        // authenticator app we cannot verify.
        const dialog = document.getElementById('passkeys-dialog');
        if (dialog && !dialog.open) dialog.showModal();
    });

    document.getElementById('account-sessions-btn')?.addEventListener('click', openSessionsDialog);
    document.getElementById('delete-account-btn')?.addEventListener('click', requestAccountDeletion);
    document.getElementById('account-email-btn')?.addEventListener('click', requestEmailChange);

    // The account page's copy of the export button: a second button with its own id beside
    // the one in the header menu, which was the only one wired.
    document.getElementById('export-data-btn')?.addEventListener('click', exportTransactions);

    // The dialog's own "Sign out everywhere", which had no listener at all.
    document.getElementById('sessions-revoke-all')?.addEventListener('click', revokeAllSessions);

    document.getElementById('withdrawal-success-close')?.addEventListener('click', () => {
        const dialog = document.getElementById('withdrawal-success-dialog');
        if (dialog && dialog.open) dialog.close();
    });

    // The history pagination, bound twice on purpose.
    //
    // By id first, because that is the button on the page as it arrived; and again by
    // delegation, because `updatePagination` replaces each button with a clone every time the
    // page changes, and a listener bound to the original is gone after the first page. The
    // delegation is what keeps paging working past page one, on every list.
    const stepHistoryPage = (tab, direction) => {
        const state = historySubTabState[tab];
        if (!state) return;
        loadHistoryTab(tab, Math.max(0, (Number(state.page) || 0) + direction));
    };

    // The unified activity pager. Its ids are not the old `<tab>-page-*` shape, so the
    // delegated handler below skipped them and Next did nothing past page one.
    document.getElementById('activity-page-prev')?.addEventListener('click', () => stepHistoryPage(currentHistoryTab, -1));
    document.getElementById('activity-page-next')?.addEventListener('click', () => stepHistoryPage(currentHistoryTab, 1));

    document.getElementById('bets-page-prev')?.addEventListener('click', () => stepHistoryPage('bets', -1));
    document.getElementById('bets-page-next')?.addEventListener('click', () => stepHistoryPage('bets', 1));
    document.getElementById('deposits-page-prev')?.addEventListener('click', () => stepHistoryPage('deposits', -1));
    document.getElementById('deposits-page-next')?.addEventListener('click', () => stepHistoryPage('deposits', 1));
    document.getElementById('withdrawals-page-prev')?.addEventListener('click', () => stepHistoryPage('withdrawals', -1));
    document.getElementById('withdrawals-page-next')?.addEventListener('click', () => stepHistoryPage('withdrawals', 1));
    document.getElementById('tips-page-prev')?.addEventListener('click', () => stepHistoryPage('tips', -1));
    document.getElementById('tips-page-next')?.addEventListener('click', () => stepHistoryPage('tips', 1));

    document.addEventListener('click', (event) => {
        const button = event.target.closest('[id$="-page-prev"], [id$="-page-next"]');
        if (!button) return;
        const match = /^([a-z]+)-page-(prev|next)$/.exec(button.id);
        if (!match || !historySubTabState[match[1]]) return;
        event.preventDefault();
        stepHistoryPage(match[1], match[2] === 'next' ? 1 : -1);
    });
}

/**
 * Fills the sessions dialog with what the app actually knows.
 *
 * There is no device list on the server, only one revoke endpoint, so the dialog shows the
 * session the reader is using and says plainly that other devices are ended by the button
 * below it. A "Loading..." line that never resolves would be worse than that: it implies a
 * list exists and is merely late.
 */
function openSessionsDialog() {
    const dialog = document.getElementById('sessions-dialog');
    if (!dialog) return;

    const list = document.getElementById('sessions-list');
    if (list) {
        const row = document.createElement('div');
        row.className = 'session-row is-current';
        row.innerHTML = '<p class="session-device">This browser<span class="session-tag">Current</span></p>' +
            '<p class="session-meta">Signed in on this tab. The session ends when the tab closes, or when you sign out.</p>';

        const note = document.createElement('p');
        note.className = 'session-note';
        note.textContent = 'We do not keep a device list. "Sign out everywhere" ends every session on the account, including this one.';

        list.replaceChildren(row, note);
    }

    if (typeof dialog.showModal === 'function') {
        if (!dialog.open) dialog.showModal();
    } else {
        dialog.setAttribute('open', '');
    }
}

/**
 * Opens a written request in the support form.
 *
 * Shared by the two settings that a button cannot honestly do on its own: deleting the
 * account, and changing the address it is registered to. Both need a person to confirm the
 * request came from the owner, and both are handled by the support desk rather than by a
 * single click that would either do nothing or do something irreversible.
 *
 * The subject is only filled when the field is empty, so opening it twice does not overwrite
 * what the reader has already typed.
 */
function openSupportRequest(subjectText, bodyText) {
    const dialog = document.getElementById('contact-dialog');
    if (!dialog) return false;

    const subject = document.getElementById('contact-subject');
    const message = document.getElementById('contact-message');

    if (subject && !subject.value.trim()) subject.value = subjectText;
    if (message && !message.value.trim()) {
        message.value = bodyText;
        // The character counter listens for input, and a value set from script fires none.
        message.dispatchEvent(new Event('input'));
    }

    if (typeof dialog.showModal === 'function') {
        if (!dialog.open) dialog.showModal();
    } else {
        dialog.setAttribute('open', '');
    }
    return true;
}

/**
 * Asks for the account to be deleted.
 *
 * A written, human-verified request rather than a button that deletes a ledger of deposits on
 * a mis-click. The button used to do nothing at all, which left a reader pressing it and
 * believing their account was being deleted.
 */
function requestAccountDeletion() {
    openSupportRequest(
        'Please delete my account',
        'I want my account and all data attached to it deleted.\n\n' +
        'Account email: \n\n' +
        'If you need anything else from me to confirm that I own this account, ask in the reply.'
    );
}

/**
 * Asks for the account's email address to be changed.
 *
 * The address is what every receipt, sign-in link and reset link goes to, so it is changed
 * by a written request that is verified with the owner rather than by a field on a card
 * that a borrowed session could rewrite.
 */
function requestEmailChange() {
    openSupportRequest(
        'Please change my account email',
        'I want to change the email address on my account.\n\n' +
        'Current email: \n' +
        'New email: \n\n' +
        'If you need anything else from me to confirm that I own this account, ask in the reply.'
    );
}
/* ==========================================================================
   Lobby tiles: the pointer tilt
   ========================================================================== */
/*
 * Tilts a game tile toward the pointer. The angles are set as custom properties that the
 * tile's own CSS reads, so the transform stays in the stylesheet and this function only
 * reports where the pointer is.
 *
 * Delegated from the document rather than bound per card: both lobbies rebuild their whole
 * grid (the casino one on a favourites change, the home one when the catalogue loads), and
 * per-card listeners would have to be attached again to every card each time -- which is how
 * one card ends up without one.
 *
 * The angles are small on purpose. A card that turns far enough to read as 3D also moves its
 * own label out from under the pointer, and the label is the thing being pointed at. Fine
 * pointers only, and never for a reader who asked for less motion.
 */
let casinoTileMotionReady = false;

function initCasinoTileMotion() {
    if (casinoTileMotionReady) return;
    casinoTileMotionReady = true;

    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    if (!window.matchMedia('(pointer: fine)').matches) return;

    document.addEventListener('pointermove', (event) => {
        const card = event.target && event.target.closest ? event.target.closest('.casino-tile') : null;
        if (!card) return;
        const box = card.getBoundingClientRect();
        if (!box.width || !box.height) return;
        const x = (event.clientX - box.left) / box.width - 0.5;
        const y = (event.clientY - box.top) / box.height - 0.5;
        card.style.setProperty('--tilt-x', (-y * 7).toFixed(2) + 'deg');
        card.style.setProperty('--tilt-y', (x * 9).toFixed(2) + 'deg');
    }, { passive: true });

    // `pointerout` rather than `pointerleave`, which does not bubble: this listener is on the
    // document, so the event has to be one that reaches it. Only cleared when the pointer has
    // actually left the card, not when it moved from the card onto its own label.
    document.addEventListener('pointerout', (event) => {
        const card = event.target && event.target.closest ? event.target.closest('.casino-tile') : null;
        if (!card) return;
        if (event.relatedTarget && card.contains(event.relatedTarget)) return;
        card.style.removeProperty('--tilt-x');
        card.style.removeProperty('--tilt-y');
    }, { passive: true });
}
