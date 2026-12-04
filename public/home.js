/* Casino Home page: a short game preview plus the summary figures in the stat strip. */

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
 * How many games the preview shows. The full catalog is one click away. */
const PREVIEW_LIMIT = 4;

/**
 * Give up on the fetch after this long. Without a timeout, a request that
 * hangs leaves the skeleton on screen forever. */
const FETCH_TIMEOUT_MS = 10_000;

/**
 * The message shown when the catalog cannot be loaded. */
const LOAD_ERROR_MESSAGE = 'Games could not be loaded right now.';

document.addEventListener('DOMContentLoaded', () => {
    initRevealOnScroll();
    initFragmentTargets();
    loadHomeGames();

    const retry = document.getElementById('casino-preview-retry');
    if (retry) {
        retry.addEventListener('click', () => {
            hideError();
            loadHomeGames();
        });
    }
});

/**
 * Fades each section in as it comes into view. */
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

function setStat(id, value) {
    const element = document.getElementById(id);
    if (element) element.textContent = value;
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
 * Renders up to `PREVIEW_LIMIT` game cards. */
function renderGamePreview(grid, games) {
    if (games.length === 0) {
        const empty = document.createElement('p');
        empty.className = 'empty-state';
        empty.textContent = 'No games available right now.';
        grid.append(empty);
        return;
    }

    const fragment = document.createDocumentFragment();
    games.slice(0, PREVIEW_LIMIT).forEach((game, index) => {
        const item = document.createElement('a');
        item.href = `/casino/originals/${game.slug}`;
        item.className = 'casino-tile';
        item.style.background = game.grad;
        item.style.setProperty('--card-delay', `${index * 60}ms`);

        const art = document.createElement('span');
        art.className = 'casino-tile-art';
        art.innerHTML = game.art;

        const badge = document.createElement('span');
        badge.className = 'casino-tile-badge';
        badge.textContent = 'Originals';

        const name = document.createElement('span');
        name.className = 'casino-tile-name';
        name.textContent = game.name;

        const play = document.createElement('span');
        play.className = 'casino-tile-play';
        play.innerHTML = 'Play now <span aria-hidden="true">→</span>';

        item.append(art, badge, name, play);
        fragment.append(item);
    });

    grid.append(fragment);
}