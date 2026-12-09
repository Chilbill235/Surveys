/**
 * The standalone deposit receipt.
 *
 * A crypto deposit has no provider checkout to return to -- the customer is shown an
 * address, leaves the site, and pays from their wallet -- so this page is the "where did
 * my money go" answer. It polls the single-deposit endpoint while the payment is
 * unsettled and stops as soon as it is terminal, the same rule the dialog uses, so a
 * settled deposit is not polled forever.
 *
 * The page is a shell: the id comes from the path and every field on screen comes from
 * the authenticated endpoint, so it cannot show a deposit that is not the signed-in
 * user's. It holds no secrets and logs nothing.
 */

const sessionKey = 'hoodbitsCasinoSession';

/**
 * A deposit receipt is one person's money, so the page is gated like the account pages.
 *
 * The gate was already going to send a signed-out visitor to sign in; what is worth stating
 * here is that the fallback below -- the "Sign in to view this deposit" panel -- is now only
 * reachable if the gate script is missing or broken. It is kept because a page that renders
 * an empty shell with no explanation is worse than one that says what is needed, and because
 * the page is a direct-navigation target that someone may have bookmarked with a session that
 * has since been revoked.
 */
function requireSession() {
    if (window.HoodbitsSession && !window.HoodbitsSession.enforce()) return false;
    return Boolean(sessionStorage.getItem(sessionKey));
}
const terminalStatuses = new Set(['confirmed', 'paid', 'failed', 'expired', 'cancelled', 'refunded']);

/**
 * Where "back" goes, and what to call it.
 *
 * This page is reached from more places than there is one correct answer to. A receipt email
 * should send you to your account. A link in the notification panel should send you back to
 * wherever you were when you clicked it. A reader who typed the URL, or who opened it from a
 * chat client's link preview that stripped the referrer, has no "back" at all -- and the one
 * place they can be sent to is the page that starts the thing a failed deposit tells them to
 * start again.
 *
 * So it resolves in three steps, and the label is derived from the answer rather than written
 * once. "Back to offers" on a button that goes to the account page is not a small wrongness: it
 * tells the reader the destination, and if it is wrong they press it and land somewhere they did
 * not choose, which is the complaint this is fixing.
 *
 * Same-origin only. `document.referrer` is whatever the previous page chose to send, and a
 * receipt is a page holding one person's money -- turning an arbitrary referrer into a link
 * would put an off-site URL in this site's chrome, and a `javascript:` referrer would be worse
 * than that. The query and the fragment are kept, because a notification link to a deposit
 * carries `#history-deposit-88` and that fragment is what scrolls the account page to the row
 * the reader was just looking at.
 */
function resolveReturnTarget() {
    const fallback = { href: '/casino/originals', label: 'Back to casino' };
    const referrer = document.referrer;
    if (!referrer) return fallback;
    let url;
    try {
        url = new URL(referrer);
    } catch {
        return fallback;
    }
    if (url.origin !== window.location.origin) return fallback;
    // A receipt linking to another receipt is a loop, and it is the one a self-referring
    // notification or a prefetch can produce.
    if (url.pathname === window.location.pathname) return fallback;
    const path = `${url.pathname}${url.search}${url.hash}`;
    if (url.pathname === '/casino' || url.pathname.startsWith('/casino/')) {
        return { href: path, label: 'Back to casino' };
    }
    if (url.pathname === '/transactions' || url.pathname.startsWith('/transactions/')) {
        return { href: path, label: 'Back to your transactions' };
    }
    if (url.pathname === '/account' || url.pathname.startsWith('/account')) {
        return { href: path, label: 'Back to your account' };
    }
    if (url.pathname === '/') return { href: path, label: 'Back to home' };
    return { href: path, label: 'Go back' };
}

/**
 * Points the action row at wherever the reader came from.
 *
 * Run once, before the first fetch, and not per state: the answer is a property of how the page
 * was opened, and the deposit's status does not change it. A reader who is looking at a failed
 * deposit because a notification brought them here should still be offered the page they were on
 * when the credit did not arrive, and re-deciding that on every poll would mean the button could
 * change destination under their cursor.
 */
function applyReturnTarget() {
    const link = document.getElementById('receipt-back');
    if (!link) return;
    const target = resolveReturnTarget();
    link.href = target.href;
    link.textContent = target.label;
}

let pollTimer;

/** The deposit id is the last path segment: /receipt/deposit/1234.
 *
 * `RegExp#test` returns a boolean, and using it as if it returned a match array is how this
 * page used to show "That link does not point at a deposit" for every URL including the ones
 * that did: `match[1]` was always undefined. `exec` returns the array, which is what makes the
 * capture group reachable.
 */
function depositIdFromLocation() {
    const match = /\/receipt\/deposit\/(\d+)\/?$/.exec(window.location.pathname);
    return match ? match[1] : null;
}

function formatMoney(value) {
    const amount = Number(value);
    return Number.isFinite(amount)
        ? amount.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })
        : String(value ?? '');
}

/** A coin amount without database padding: 0.062548160000000000 is 0.06254816. */
function formatCoinAmount(value) {
    const amount = Number(value);
    return Number.isFinite(amount)
        ? amount.toLocaleString(undefined, { maximumFractionDigits: 8 })
        : String(value ?? '');
}

/** Numeric comparison, so a numeric column and its text form are the same amount. */
function sameAmount(left, right) {
    const a = Number(left);
    const b = Number(right);
    if (Number.isFinite(a) && Number.isFinite(b)) return a === b;
    return String(left ?? '') === String(right ?? '');
}

/**
 * A timestamp on a twelve-hour clock.
 *
 * A deposit receipt is the one page somebody reads while staring at a block explorer counting
 * confirmations, so the clock has to be the clock they think in. `hour12` is set explicitly
 * rather than inherited from the reader's locale, which would otherwise show this same deadline
 * as "16:16" to one reader and "4:16 PM" to the next. The date stays in their own locale.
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

function statusLabel(status) {
    const known = {
        pending: 'Awaiting payment',
        confirming: 'Confirming with the provider',
        confirmed: 'Credited to your balance',
        paid: 'Credited to your balance',
        failed: 'Payment failed',
        expired: 'Payment expired',
        cancelled: 'Cancelled',
        refunded: 'Refunded'
    };
    return known[status] || status;
}

function setMessage(title, lead, state) {
    const heading = document.getElementById('receipt-heading');
    if (heading) heading.textContent = title;
    const leadEl = document.getElementById('receipt-lead');
    if (leadEl) leadEl.textContent = lead;
    const card = document.getElementById('receipt-card');
    if (card) card.dataset.state = state;
    const mark = document.getElementById('receipt-mark');
    if (mark) mark.dataset.state = state;
}

/**
 * A link to a block explorer, or null when there is nothing to link to.
 *
 * The server decides whether a link exists and the value is only ever used as an `href`, so this
 * trusts `explorer.transactionUrl` and `explorer.addressUrl` rather than building one here. A
 * second copy of the chain table in the client is a second copy to get wrong, and a wrong one
 * produces a confident link to a transaction that was never on any chain.
 */
function explorerLink(label, url, { secondary = false } = {}) {
    if (!url || !label) return null;
    const link = document.createElement('a');
    link.className = `receipt-link${secondary ? ' is-secondary' : ''}`;
    link.href = url;
    const text = document.createElement('span');
    text.textContent = label;
    const arrow = document.createElement('span');
    arrow.className = 'receipt-link-arrow';
    arrow.setAttribute('aria-hidden', 'true');
    arrow.textContent = '↗';
    link.append(text, arrow);
    // A new tab, and no opener: the explorer is a third party, and `noopener` is the difference
    // between "can read this page" and "cannot".
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    return link;
}

/** A short, readable version of a long hash. */
function shorten(value) {
    const text = String(value || '');
    return text.length > 18 ? `${text.slice(0, 8)}…${text.slice(-6)}` : text;
}

/**
 * The progress strip: requested, detected, confirmed, credited.
 *
 * A receipt used to show one status word, which cannot distinguish "the provider saw the
 * transaction" from "the money is spendable". Those are the two moments a person waiting on a
 * deposit actually cares about, so they get their own steps.
 */
function renderTimeline(deposit) {
    const timeline = document.getElementById('receipt-timeline');
    if (!timeline) return;
    const status = String(deposit.status || '').toLowerCase();
    const coin = deposit.asset_code || deposit.currency_code || 'crypto';
    const received = Number(deposit.actually_paid);
    const detected = Number.isFinite(received) && received > 0;
    const confirmed = status === 'confirmed' || status === 'paid' || Boolean(deposit.credited_at);
    const failed = ['failed', 'expired', 'cancelled', 'refunded'].includes(status);

    const steps = [
        { label: 'Requested', detail: formatDateTime(deposit.created_at), done: true },
        { label: 'Payment detected', detail: detected ? `${deposit.actually_paid} ${coin} seen by the provider` : 'Waiting for the network', done: detected, current: !detected && !failed },
        { label: 'Confirmed on chain', detail: confirmed ? 'Network confirmation received' : 'Waiting for confirmation', done: confirmed, current: detected && !confirmed && !failed },
        { label: `Credited to ${coin} wallet`, detail: deposit.credited_at ? formatDateTime(deposit.credited_at) : 'Not credited', done: Boolean(deposit.credited_at), current: confirmed && !failed },
    ];
    if (failed) {
        steps.push({ label: statusLabel(status), detail: 'This deposit will not be credited', done: false, failed: true });
    }

    timeline.replaceChildren(...steps.map((step) => {
        const item = document.createElement('li');
        item.className = 'receipt-step'
            + (step.done ? ' is-done' : '')
            + (step.current ? ' is-current' : '')
            + (step.failed ? ' is-failed' : '');
        const mark = document.createElement('span');
        mark.className = 'receipt-step-mark';
        mark.setAttribute('aria-hidden', 'true');
        mark.textContent = step.done ? '✓' : step.failed ? '×' : '';
        const copy = document.createElement('span');
        copy.className = 'receipt-step-copy';
        const label = document.createElement('strong');
        label.textContent = step.label;
        const detail = document.createElement('span');
        detail.textContent = step.detail;
        copy.append(label, detail);
        item.append(mark, copy);
        return item;
    }));
    timeline.hidden = false;
}

function renderFacts(deposit) {
    const facts = document.getElementById('receipt-facts');
    if (!facts) return;
    const asset = String(deposit.asset_code || 'USD').toUpperCase();
    const creditedCoin = deposit.creditedCoinAmount ?? deposit.coin_credited ?? deposit.actually_paid;
    const rows = [];

    if (creditedCoin && asset !== 'USD') {
        rows.push(['Credited', `${formatCoinAmount(creditedCoin)} ${asset}`]);
    }
    rows.push(['Value', `${formatMoney(deposit.amount)} ${deposit.currency_code || 'USD'}`]);
    if (asset !== 'USD') rows.push(['Wallet', `${asset} wallet`]);
    if (deposit.network) rows.push(['Network', deposit.network]);
    if (deposit.pay_amount) rows.push(['Quoted amount', `${deposit.pay_amount} ${asset}`.trim()]);
    if (deposit.actually_paid && !sameAmount(deposit.actually_paid, creditedCoin)) {
        rows.push(['Actually received', `${formatCoinAmount(deposit.actually_paid)} ${asset}`.trim()]);
    }
    rows.push(['Status', statusLabel(deposit.status)]);
    rows.push(['Deposit reference', `#${deposit.id}`]);
    if (deposit.tx_hash) rows.push(['Transaction hash', shorten(deposit.tx_hash)]);
    if (deposit.deposit_address) rows.push(['Address', deposit.deposit_address]);
    rows.push(['Created', formatDateTime(deposit.created_at)]);
    // Only while the deposit can still be paid. Once it is settled the deadline is history, and
    // showing a timestamp in the past next to "credited" reads as a second problem.
    if (deposit.expires_at && !terminalStatuses.has(String(deposit.status || '').toLowerCase())) {
        rows.push(['Pay by', formatDateTime(deposit.expires_at)]);
    }
    if (deposit.credited_at) {
        rows.push(['Credited at', formatDateTime(deposit.credited_at)]);
    }

    const list = document.createElement('div');
    const explorer = deposit.explorer || {};
    for (const [term, value] of rows) {
        const dt = document.createElement('dt');
        dt.textContent = term;
        const dd = document.createElement('dd');
        // The hash is the one fact on this receipt a reader wants to open, so it is the link
        // itself rather than plain text with a button somewhere below it.
        if (term === 'Transaction hash' && explorer.transactionUrl) {
            const tx = document.createElement('a');
            tx.className = 'receipt-link is-inline';
            tx.href = explorer.transactionUrl;
            tx.target = '_blank';
            tx.rel = 'noopener noreferrer';
            tx.textContent = value;
            tx.title = deposit.tx_hash || value;
            dd.append(tx);
        } else {
            dd.textContent = value;
        }
        // A 40-character wallet address breaks the two-column layout on a phone.
        if (String(value).length > 34) dd.className = 'is-wrappable';
        list.append(dt, dd);
    }

    // The explorer links.
    //
    // Only the transaction link is shown. An address link answers "has anything arrived here"
    // rather than "did my payment go through", and putting the two side by side is how a reader
    // ends up checking an address and concluding their money is missing when it is sitting in a
    // transaction they never opened.
    const txLink = explorerLink(
        explorer.transactionUrl ? `View ${asset} transaction on ${explorer.explorerName}` : '',
        explorer.transactionUrl
    );
    const addressLink = explorerLink(
        explorer.addressUrl ? `View deposit address on ${explorer.explorerName}` : '',
        explorer.addressUrl,
        { secondary: true }
    );
    if (txLink || addressLink) {
        const links = document.createElement('div');
        links.className = 'receipt-links';
        if (txLink) links.append(txLink);
        if (addressLink) links.append(addressLink);
        if (!txLink && addressLink) {
            const note = document.createElement('p');
            note.className = 'receipt-link-note';
            note.textContent = 'The provider has not published a transaction hash for this deposit. The address link is the verifiable record of where it was sent.';
            links.append(note);
        }
        list.append(links);
    }

    facts.replaceChildren(list);
    facts.hidden = false;
}

function stopPolling() {
    window.clearInterval(pollTimer);
    pollTimer = undefined;
}

/** Returns the receipt card element, or null if the page shell is missing. */
function getReceiptCard() {
    return document.getElementById('receipt-card');
}

async function load(showFooter) {
    if (!requireSession()) return;
    const card = getReceiptCard();
    if (!card) return;

    const id = depositIdFromLocation();
    if (!id) {
        setMessage('Deposit not found', 'That link does not point at a deposit.', 'failed');
        card.setAttribute('aria-busy', 'false');
        return;
    }

    const token = sessionStorage.getItem(sessionKey);
    if (!token) {
        setMessage(
            'Sign in to view this deposit',
            'Deposit receipts belong to your account, so this page needs you signed in on this device.',
            'pending'
        );        card.setAttribute('aria-busy', 'false');
        const actions = document.getElementById('receipt-actions');
        if (actions) actions.hidden = false;
        const copyLink = document.getElementById('receipt-copy-link');
        if (copyLink) copyLink.hidden = true;
        return;
    }

    let deposit;
    try {
        const response = await fetch(`/api/user/deposits/${id}`, {
            headers: { Authorization: `Bearer ${token}` }
        });
        if (response.status === 404) {
            setMessage('Deposit not found', 'No deposit with that reference belongs to your account.', 'failed');
            card.setAttribute('aria-busy', 'false');
            return;
        }
        if (response.status === 401) {
            // The token existed a moment ago and has stopped working, which is the same
            // state the gate refuses. Sending the visitor to sign in and back to this receipt
            // is the useful answer; a panel telling them it expired leaves them holding a
            // link they cannot open.
            if (window.HoodbitsSession) {
                window.HoodbitsSession.goToLogin(window.HoodbitsSession.currentReturnPath());
                return;
            }
            setMessage('Session expired', 'Sign in again to view this deposit.', 'pending');
            card.setAttribute('aria-busy', 'false');
            return;
        }
        if (!response.ok) throw new Error('Could not load the deposit.');
        deposit = await response.json();
    } catch (error) {
        setMessage('Could not load this deposit', error.message, 'failed');
        card.setAttribute('aria-busy', 'false');
        return;
    }

    card.setAttribute('aria-busy', 'false');
    renderFacts(deposit);
    renderTimeline(deposit);
    const actions = document.getElementById('receipt-actions');
    if (actions) actions.hidden = false;

    const status = String(deposit.status || '').toLowerCase();
    if (status === 'confirmed' || status === 'paid') {
        stopPolling();
        const credited = deposit.creditedCoinAmount ?? deposit.actually_paid;
        const asset = deposit.asset_code || 'crypto';
        setMessage(
            credited ? `${formatCoinAmount(credited)} ${asset} added to your ${asset} wallet` : `Credited ${formatMoney(deposit.amount)} USD`,
            `This deposit has been confirmed and is available in your ${asset} wallet.`,
            'confirmed'
        );
        setFootnote('Keep this link if you need to show the deposit again.');
        return;
    }
    if (terminalStatuses.has(status)) {
        stopPolling();
        // No page named in this sentence. It used to end with "Start a new deposit from the offers
        // page", which is only true for a reader who arrived from the offers page -- and this page
        // is just as often reached from the account, from a notification, or from an email, where
        // sending someone to the offers page to fix a payment failure is sending them to the wrong
        // part of the site to do something the Wallet button is right there for. The button below
        // already goes back where they came from; this sentence only has to be true everywhere.
        setMessage(
            statusLabel(status),
            'This deposit will not be credited, and nothing has been added to your wallet. You can start a new one whenever you are ready.',
            'failed'
        );
        return;
    }

    setMessage(
        'Waiting for your payment',
        `Send ${deposit.pay_amount ? `${deposit.pay_amount} ${deposit.asset_code}` : 'the exact amount'} ` +
        `to the address below${deposit.network ? ` on the ${deposit.network} network` : ''}. ` +
        'This page updates itself once the provider confirms it.',
        'pending'
    );
    setFootnote('You can close this page. Your balance updates whether or not you keep it open.');

    // Poll only while unsettled, and only while the tab is visible. A hidden tab polling
    // every few seconds for a payment that may not arrive for an hour is pure waste.
    if (!pollTimer) {
        pollTimer = window.setInterval(() => {
            if (document.hidden) return;
            load(false);
        }, 10000);
    }
}

function setFootnote(text) {
    const footnote = document.getElementById('receipt-footnote');
    if (!footnote) return;
    if (!text) {
        footnote.hidden = true;
        return;
    }
    footnote.textContent = text;
    footnote.hidden = false;
}

function wireCopyLink() {
    const copy = document.getElementById('receipt-copy-link');
    if (!copy) return;
    copy.addEventListener('click', async (event) => {
        // The link is a real navigation target, so it must stay a real link for
        // middle-click, right-click and keyboard users. The click handler only takes over
        // for a plain left click, where copying is what the label promises.
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
        event.preventDefault();
        try {
            await navigator.clipboard.writeText(window.location.href);
            copy.textContent = 'Link copied';
        } catch {
            copy.textContent = 'Copy from the address bar';
        }
    });
}

document.addEventListener('visibilitychange', () => {
    // Coming back to the tab should show the current state, not whatever was last polled.
    if (!document.hidden && !pollTimer) load(false);
});

wireCopyLink();
applyReturnTarget();
load(true);
