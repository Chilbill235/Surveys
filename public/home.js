/* Root lobby: dynamic game catalog, favorites, carousel, and public live bets. */

/**
 * Toast used when the root catalog request cannot be completed.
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
 * Give up on the fetch after this long. Without a timeout, a request that
 * hangs leaves the skeleton on screen forever. */
const FETCH_TIMEOUT_MS = 10_000;

/**
 * The message shown when the catalog cannot be loaded. */
const LOAD_ERROR_MESSAGE = 'Games could not be loaded right now.';
const HOME_FAVORITES_KEY = 'hoodbitsCasinoFavorites';
let homeFavorites = new Set();

function syncHomeFavorites() {
    try {
        const saved = JSON.parse(localStorage.getItem(HOME_FAVORITES_KEY) || '[]');
        homeFavorites = new Set(Array.isArray(saved) ? saved.filter(slug => typeof slug === 'string') : []);
    } catch {
        homeFavorites = new Set();
    }

    document.querySelectorAll('.casino-tile-favorite[data-game]').forEach(star => {
        const slug = star.dataset.game;
        const active = homeFavorites.has(slug);
        const name = star.closest('.casino-tile-wrap')?.querySelector('.casino-tile-name')?.textContent || slug;
        star.classList.toggle('is-active', active);
        star.setAttribute('aria-pressed', active ? 'true' : 'false');
        star.setAttribute('aria-label', `${active ? 'Remove' : 'Add'} ${name} ${active ? 'from' : 'to'} favorites`);
    });
}

window.addEventListener('casino:favorites-changed', syncHomeFavorites);
window.addEventListener('storage', event => {
    if (event.key === HOME_FAVORITES_KEY) syncHomeFavorites();
});

document.addEventListener('DOMContentLoaded', () => {
    // The catalogue is the page's main product, so it leads. The hero stays first; the games
    // move immediately after it and ahead of the promo cards, which used to be the first
    // thing a visitor saw on a phone.
    const lobby = document.querySelector('.casino-lobby');
    const games = lobby?.querySelector('.casino-originals');
    const promos = lobby?.querySelector('.casino-promos');
    if (lobby && games && promos) lobby.insertBefore(games, promos);
    initRevealOnScroll();
    initFragmentTargets();
    initHomeCarousel();
    initHomeLiveBets();
    loadHomeGames();
    loadHeroConfig();

    const retry = document.getElementById('casino-preview-retry');
    if (retry) {
        retry.addEventListener('click', () => {
            hideError();
            loadHomeGames();
        });
    }
});

/** Fills the hero KPI strip from the public runtime config. */
async function loadHeroConfig() {
    try {
        const response = await fetch('/api/v1/config', { headers: { Accept: 'application/json' } });
        if (!response.ok) return;
        const config = await response.json();
        if (!config || typeof config !== 'object') return;
        const originals = document.getElementById('hb-hero-originals');
        if (originals && Array.isArray(config.games)) originals.textContent = String(config.games.length);
        const edge = document.getElementById('hb-hero-edge');
        if (edge && config.economics && Number.isFinite(Number(config.economics.rtpBps))) {
            const edgePct = (10000 - Number(config.economics.rtpBps)) / 100;
            edge.textContent = `${edgePct % 1 === 0 ? edgePct.toFixed(0) : edgePct.toFixed(2)}%`;
        }
        const minBet = document.getElementById('hb-hero-minbet');
        if (minBet && config.economics && Number.isFinite(Number(config.economics.minBetUsdCents))) {
            minBet.textContent = `$${(Number(config.economics.minBetUsdCents) / 100).toFixed(2)}`;
        }
    } catch {
        // The fallback numbers already in the markup stay in place.
    }
}

/**
 * Fades each section in as it comes into view.
 */
function initRevealOnScroll() {
    const sections = document.querySelectorAll('.home-shell > section');
    if (!sections.length) return;

    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;

    if (typeof IntersectionObserver !== 'function') return;

    for (const section of sections) {
        if (section.classList.contains('casino-hero-section')) continue;
        section.classList.add('will-reveal');
    }

    const observer = new IntersectionObserver((entries) => {
        for (const entry of entries) {
            if (!entry.isIntersecting) continue;
            entry.target.classList.add('is-revealed');
            observer.unobserve(entry.target);
        }
    }, {
        rootMargin: '0px 0px -8% 0px',
        threshold: 0.05,
    });

    for (const section of sections) {
        if (section.classList.contains('will-reveal')) observer.observe(section);
    }
}

/**
 * Makes a `#` link land on something the reader can actually see or act on. */
function initFragmentTargets() {
    const openFragmentTarget = () => {
        const target = document.getElementById(window.location.hash.slice(1));
        if (!target) return;

        if (typeof target.open === 'boolean') target.open = true;

        const section = target.closest('section');
        if (section) section.classList.add('is-revealed');

        target.scrollIntoView();
    };

    openFragmentTarget();
    window.addEventListener('hashchange', openFragmentTarget);
}

function showError(message) {
    const banner = document.getElementById('casino-preview-error');
    const text = document.getElementById('casino-preview-error-text');
    if (text) text.textContent = message;
    if (banner) banner.hidden = false;
}

function hideError() {
    const banner = document.getElementById('casino-preview-error');
    if (banner) banner.hidden = true;
}

/** Marks the grid as busy and returns it, or null if the page is missing it. */
function beginLoading() {
    const grid = document.getElementById('casino-preview-grid');
    if (!grid) return null;

    grid.setAttribute('aria-busy', 'true');
    return grid;
}

/** Clears the loading skeletons. */
function clearSkeletons(grid) {
    if (!grid) return;
    grid.removeAttribute('aria-busy');
    grid.replaceChildren();
}

async function loadHomeGames() {
    const grid = beginLoading();
    if (!grid) return;

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

    try {
        const response = await fetch('/api/casino/games', {
            signal: controller.signal,
            headers: { Accept: 'application/json' },
        });
        if (!response.ok) {
            throw new Error(`Games endpoint returned ${response.status}.`);
        }

        const data = await response.json();
        if (!data || !Array.isArray(data.games)) {
            throw new Error('The games response was not valid.');
        }

        clearSkeletons(grid);
        hideError();
        const originalsCount = document.getElementById('hb-hero-originals');
        if (originalsCount) originalsCount.textContent = String(data.games.length);
        renderGamePreview(grid, data.games);
    } catch (error) {
        if (error.name === 'AbortError') {
            clearSkeletons(grid);
            showError('The game list took too long to load.');
            showHomeToast('Catalog unavailable', 'The game list took too long to load.', 'warning');
            return;
        }

        console.error('Home page could not load games:', error);
        clearSkeletons(grid);
        showError(LOAD_ERROR_MESSAGE);
        showHomeToast('Catalog unavailable', LOAD_ERROR_MESSAGE, 'error');
    } finally {
        clearTimeout(timeoutId);
    }
}

/**
 * Renders all game cards. */
function renderGamePreview(grid, games) {
    if (games.length === 0) {
        const empty = document.createElement('p');
        empty.className = 'empty-state';
        empty.textContent = 'No games available right now.';
        grid.append(empty);
        return;
    }

    const fragment = document.createDocumentFragment();
    syncHomeFavorites();
    // The lobby is a shop window: put the strongest cards first, in the order the
    // home page is designed around. Unknown/new games keep their server order after
    // these, so adding a game to the backend never hides it.
    const featuredOrder = ['cross_road', 'rps', 'roulette', 'crash', 'wheel', 'coinflip', 'dice', 'plinko', 'slots', 'slots_outlaw', 'slots_candy', 'limbo', 'keno', 'dragon_tiger', 'sic_bo', 'baccarat', 'blackjack', 'auto_roulette'];
    const rank = (slug) => {
        const index = featuredOrder.indexOf(slug);
        return index === -1 ? featuredOrder.length : index;
    };
    const orderedGames = games.slice().sort((a, b) => rank(a.slug) - rank(b.slug));
    const palettes = {
        dice: 'linear-gradient(145deg,#381666,#16082b)',
        coinflip: 'linear-gradient(145deg,#0d3b7a,#061836)',
        limbo: 'linear-gradient(145deg,#2a1259,#0d0720)',
        crash: 'linear-gradient(145deg,#1b2a64,#0a1028)',
        plinko: 'linear-gradient(145deg,#3a2210,#140c06)',
        slots: 'linear-gradient(145deg,#4b1146,#1a0619)',
        roulette: 'linear-gradient(145deg,#0b3b28,#061b13)',
        wheel: 'linear-gradient(145deg,#1e3d14,#0b1a07)',
        keno: 'linear-gradient(145deg,#0b4d69,#071b29)',
        dragon_tiger: 'linear-gradient(145deg,#4a1118,#170608)',
        sic_bo: 'linear-gradient(145deg,#381666,#16082b)',
        baccarat: 'linear-gradient(145deg,#132a30,#091317)',
        rps: 'linear-gradient(145deg,#155d64,#09171a)'
    };
    orderedGames.forEach((game, i) => {
        const wrap = document.createElement('div');
        wrap.className = 'casino-tile-wrap';
        wrap.dataset.game = game.slug;

        const item = document.createElement('a');
        item.href = `/casino/originals/${game.slug}`;
        item.className = 'casino-tile';
        item.style.background = palettes[game.slug] || 'linear-gradient(145deg,#1b3f55,#08131d)';
        item.style.setProperty('--card-delay', `${i * 60}ms`);
        item.setAttribute('aria-label', `Play ${game.name}`);

        const name = document.createElement('span');
        name.className = 'casino-tile-name';
        name.textContent = game.name;

        const scrim = document.createElement('span');
        scrim.className = 'casino-tile-scrim';
        const art = document.createElement('div');
        art.className = 'casino-tile-artwork';
        art.setAttribute('aria-hidden', 'true');
        art.innerHTML = window.GameCardArtwork
            ? window.GameCardArtwork(game.slug, game.name).replace(/^<div class="casino-tile-artwork"[^>]*>/, '').replace(/<\/div>$/, '')
            : '<svg viewBox="0 0 120 120" preserveAspectRatio="xMidYMid meet" aria-hidden="true"><defs><linearGradient id="home-fallback-chip" x1="0" y1="0" x2="1" y2="1"><stop stop-color="#6ee7b7"/><stop offset="1" stop-color="#047857"/></linearGradient></defs><circle cx="60" cy="60" r="36" fill="#071c15" stroke="url(#home-fallback-chip)" stroke-width="8"/><circle cx="60" cy="60" r="23" fill="url(#home-fallback-chip)" stroke="#d1fae5" stroke-width="2"/><path d="M60 44v32m-10-24h14a7 7 0 0 1 0 14H52" fill="none" stroke="#052e16" stroke-width="5" stroke-linecap="round"/></svg>';

        const star = document.createElement('button');
        const active = homeFavorites.has(game.slug);
        star.type = 'button';
        star.className = `casino-tile-favorite${active ? ' is-active' : ''}`;
        star.dataset.game = game.slug;
        star.setAttribute('aria-pressed', active ? 'true' : 'false');
        star.setAttribute('aria-label', `${active ? 'Remove' : 'Add'} ${game.name} ${active ? 'from' : 'to'} favorites`);
        star.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><polygon points="12 2.2 15.1 8.5 22 9.5 17 14.3 18.2 21.1 12 17.8 5.8 21.1 7 14.3 2 9.5 8.9 8.5 12 2.2"/></svg>';
        star.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            const nowActive = !homeFavorites.has(game.slug);
            if (nowActive) homeFavorites.add(game.slug);
            else homeFavorites.delete(game.slug);
            try {
                localStorage.setItem(HOME_FAVORITES_KEY, JSON.stringify(Array.from(homeFavorites)));
                window.dispatchEvent(new CustomEvent('casino:favorites-changed'));
            } catch {}
            star.classList.toggle('is-active', nowActive);
            star.setAttribute('aria-pressed', nowActive ? 'true' : 'false');
            star.setAttribute('aria-label', `${nowActive ? 'Remove' : 'Add'} ${game.name} ${nowActive ? 'from' : 'to'} favorites`);
        });

        item.append(scrim, art, name);
        wrap.append(item, star);
        fragment.append(wrap);
    });

    grid.append(fragment);
    updateHomeCarousel();
}

function initHomeCarousel() {
    const grid = document.getElementById('casino-preview-grid');
    const previous = document.getElementById('casino-games-prev');
    const next = document.getElementById('casino-games-next');
    if (!grid || !previous || !next) return;

    previous.addEventListener('click', () => scrollHomeCarousel(grid, -1));
    next.addEventListener('click', () => scrollHomeCarousel(grid, 1));
    grid.addEventListener('scroll', updateHomeCarousel, { passive: true });
    window.addEventListener('resize', updateHomeCarousel, { passive: true });
    updateHomeCarousel();
}

function scrollHomeCarousel(grid, direction) {
    const distance = Math.max(220, grid.clientWidth * 0.78) * direction;
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
        grid.scrollLeft += distance;
        return;
    }
    grid.scrollBy({ left: distance, behavior: 'smooth' });
}

function updateHomeCarousel() {
    const grid = document.getElementById('casino-preview-grid');
    const previous = document.getElementById('casino-games-prev');
    const next = document.getElementById('casino-games-next');
    if (!grid || !previous || !next) return;

    previous.disabled = grid.scrollLeft <= 1;
    next.disabled = grid.scrollLeft + grid.clientWidth >= grid.scrollWidth - 1;
}

function initHomeLiveBets() {
    const tabs = document.getElementById('home-live-bets-tabs');
    const body = document.getElementById('home-live-bets-body');
    if (!tabs || !body) return;

    let activeTab = 'all-bets';
    let requestId = 0;
    let activeController = null;
    let currentBets = [];

    const openFromRow = (row) => {
        const index = Number(row.dataset.betIndex);
        if (!Number.isInteger(index) || !currentBets[index]) return;
        openLiveBetReceipt(currentBets[index]);
    };
    body.addEventListener('click', (event) => {
        const row = event.target.closest('tr[data-bet-index]');
        if (row && body.contains(row)) openFromRow(row);
    });
    body.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        const row = event.target.closest('tr[data-bet-index]');
        if (!row || !body.contains(row)) return;
        event.preventDefault();
        openFromRow(row);
    });
    const load = async () => {
        const currentRequest = ++requestId;
        if (activeController) activeController.abort();
        const controller = new AbortController();
        activeController = controller;
        const timeoutId = window.setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
        try {
            // Eight rows, not twenty. In a 20-row table the section grew to a thousand pixels and
            // pushed everything below it off the screen, which on a landing page is most of the
            // way to a second page of nothing. The feed refreshes every 30s, so a short window
            // still shows current activity.
            const response = await fetch(`/api/casino/live-bets?tab=${encodeURIComponent(activeTab)}&limit=8`, {
                headers: { Accept: 'application/json' },
                signal: controller.signal,
            });
            if (!response.ok) throw new Error(`Live bets endpoint returned ${response.status}.`);
            const data = await response.json();
            if (!data || !Array.isArray(data.bets)) throw new Error('The live bets response was not valid.');
            if (currentRequest === requestId) {
                currentBets = data.bets;
                renderHomeLiveBets(body, data.bets);
            }
        } catch {
            if (currentRequest === requestId) {
                renderHomeLiveBetsMessage(body, controller.signal.aborted
                    ? 'Live bets took too long to load.'
                    : 'Live bets could not be loaded.');
            }
        } finally {
            window.clearTimeout(timeoutId);
            if (currentRequest === requestId) activeController = null;
        }
    };

    tabs.addEventListener('click', event => {
        const button = event.target.closest('.casino-live-tab');
        if (!button || !tabs.contains(button) || button.dataset.tab === activeTab) return;
        activeTab = button.dataset.tab;
        tabs.querySelectorAll('.casino-live-tab').forEach(tab => {
            const selected = tab === button;
            tab.classList.toggle('is-active', selected);
            tab.setAttribute('aria-selected', selected ? 'true' : 'false');
        });
        renderHomeLiveBetsMessage(body, 'Loading live bets…');
        load();
    });

    load();
    window.setInterval(() => {
        if (!document.hidden) load();
    }, 30_000);
}

/* The feed stores the API key, not the label: without this the table read `cross_road`
 * and `outlaw_hoodies` where every other surface shows "Cross the Road" and "Outlaw
 * Hoodies". Keep the keys in step with `src/services/casino.js` GAMES. */
const HOME_GAME_LABELS = {
    dice: 'Dice', coinflip: 'Coinflip', limbo: 'Limbo', crash: 'Crash', plinko: 'Plinko',
    slots: 'Slots', roulette: 'Roulette', wheel: 'Wheel', keno: 'Keno',
    dragon_tiger: 'Dragon Tiger', sic_bo: 'Sic Bo', baccarat: 'Baccarat',
    rps: 'Rock Paper Scissors', cross_road: 'Cross the Road', blackjack: 'Blackjack',
    auto_roulette: 'Auto Roulette', outlaw_hoodies: 'Outlaw Hoodies', candyhood: 'Candyhood'
};

function renderHomeLiveBets(body, bets) {
    if (!bets.length) {
        renderHomeLiveBetsMessage(body, 'No live bets right now.');
        return;
    }

    const fragment = document.createDocumentFragment();
    for (let betIndex = 0; betIndex < bets.length; betIndex += 1) {
        const bet = bets[betIndex];
        const multiplier = bet.multiplier == null || bet.multiplier === '' ? NaN : Number(bet.multiplier);
        // A settled bet's `win` is the truth, and its multiplier is only what it
        // paid: `multiplier > 1` painted a losing 36.63x roulette number bet
        // as a win, and printed a potential multiplier a loss never reached.
        const isWin = bet.win === true;
        const paidMultiplier = Number(bet.payout) > 0 && Number.isFinite(multiplier) ? multiplier : 0;
        const row = document.createElement('tr');
        row.dataset.betIndex = String(betIndex);
        row.tabIndex = 0;
        row.setAttribute('aria-label', `Open bet receipt for ${HOME_GAME_LABELS[bet.game] || bet.game || 'game'}`);
        const values = [
            bet.betNumber == null ? '—' : `#${bet.betNumber}`,
            HOME_GAME_LABELS[bet.game] || bet.game || '—',
            bet.player || '—',
            formatHomeMoney(bet.bet),
            Number.isFinite(multiplier) ? `${paidMultiplier.toFixed(2)}x` : '—',
            formatHomeMoney(bet.payout),
        ];
        values.forEach((value, index) => {
            const cell = document.createElement('td');
            cell.textContent = String(value);
            if (index === 0) cell.className = 'casino-live-betnum';
            if (index === 4) cell.className = `casino-live-multiplier${isWin ? ' is-win' : ' is-loss'}`;
            if (index === 5 && isWin) cell.className = 'casino-live-payout is-win';
            row.append(cell);
        });
        fragment.append(row);
    }
    body.replaceChildren(fragment);
}

function openLiveBetReceipt(bet) {
    const dialog = document.getElementById('live-bet-dialog');
    const receipt = document.getElementById('live-bet-receipt');
    const note = document.getElementById('live-bet-receipt-note');
    const verifyLink = document.getElementById('live-bet-verify-link');
    if (!dialog || !receipt) return;

    const multiplier = bet.multiplier == null || bet.multiplier === '' ? NaN : Number(bet.multiplier);
    const isWin = bet.win === true;
    const paidMultiplier = Number(bet.payout) > 0 && Number.isFinite(multiplier) ? multiplier : 0;
    const rows = [
        ['Bet number', bet.betNumber == null ? '—' : `#${bet.betNumber}`],
        ['Game', HOME_GAME_LABELS[bet.game] || bet.game || '—'],
        ['Player', bet.player || '—'],
        ['Bet', formatHomeMoney(bet.bet)],
        ['Multiplier', Number.isFinite(multiplier) ? `${paidMultiplier.toFixed(2)}x` : '—'],
        ['Payout', formatHomeMoney(bet.payout)],
        ['Result', isWin ? 'Win' : 'Loss'],
        ['Settled', bet.createdAt ? new Date(bet.createdAt).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'medium' }) : '—'],
    ];
    const fragment = document.createDocumentFragment();
    for (const [label, value] of rows) {
        const dt = document.createElement('dt');
        dt.textContent = label;
        const dd = document.createElement('dd');
        dd.textContent = String(value);
        fragment.append(dt, dd);
    }
    receipt.replaceChildren(fragment);
    if (note) {
        note.textContent = bet.betNumber == null
            ? 'This bet has no public number, so it cannot be reopened on the fairness page.'
            : 'Share this bet number with the player. The fairness page recomputes the round from the revealed seed.';
    }
    if (verifyLink) {
        verifyLink.href = bet.betNumber == null
            ? '/fairness'
            : `/fairness?bet=${encodeURIComponent(bet.betNumber)}`;
    }
    if (typeof dialog.showModal === 'function') {
        if (!dialog.open) dialog.showModal();
    } else {
        dialog.setAttribute('open', '');
    }
}

function renderHomeLiveBetsMessage(body, message) {
    const row = document.createElement('tr');
    const cell = document.createElement('td');
    cell.className = 'casino-empty';
    cell.colSpan = 6;
    cell.textContent = message;
    row.append(cell);
    body.replaceChildren(row);
}

function formatHomeMoney(value) {
    if (value == null || value === '') return '—';
    const amount = Number(value);
    return Number.isFinite(amount) ? `$${amount.toFixed(2)}` : '—';
}

/**
 * The "How it works" link is an in-page anchor, so opening it leaves #casino-how
 * in the address bar. That fragment only means something while the section is on
 * screen: once the reader has scrolled past it the URL still points at a place
 * they have left, and copying it hands someone a jump link to the wrong spot.
 * Drop the hash when the section leaves the viewport -- replaceState, so no
 * history entry is added and Back still goes where it did before.
 */
function releaseHowHash() {
    const section = document.getElementById('casino-how');
    if (!section) return;
    const drop = () => {
        if (window.location.hash !== '#casino-how') return;
        window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search);
    };
    if ('IntersectionObserver' in window) {
        const observer = new IntersectionObserver((entries) => {
            for (const entry of entries) if (!entry.isIntersecting) drop();
        }, { threshold: 0, rootMargin: '-12% 0px -22% 0px' });
        observer.observe(section);
    }
    // The observer batch can run a frame late on a fast flick; this covers the
    // same condition directly, and only while the hash is still there.
    window.addEventListener('scroll', () => {
        if (window.location.hash !== '#casino-how') return;
        const rect = section.getBoundingClientRect();
        if (rect.bottom < 0 || rect.top > window.innerHeight) drop();
    }, { passive: true });
}

releaseHowHash();
