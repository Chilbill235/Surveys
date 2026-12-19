/**
 * HoodbitsGameShell — the one shared frame every one of the 18 games renders inside.
 *
 * It owns the parts that must look and behave the same at every table: the game heading,
 * the Favorite toggle, the Fairness button, the Back to lobby link, the weekly race strip,
 * the seed-commitment round bar, the stage container and the recent-plays list.
 *
 * A game only fills the stage. That keeps one header, one set of dialogs and one mobile
 * layout instead of 18 copies that drift apart.
 */
(function () {
    'use strict';

    const FAVORITES_KEY = 'hoodbitsCasinoFavorites';

    function readFavorites() {
        try {
            const value = JSON.parse(localStorage.getItem(FAVORITES_KEY) || '[]');
            return new Set(Array.isArray(value) ? value : []);
        } catch {
            return new Set();
        }
    }

    function writeFavorites(favorites) {
        try {
            localStorage.setItem(FAVORITES_KEY, JSON.stringify(Array.from(favorites)));
        } catch {
            // Storage may be blocked. The toggle still works for this page view.
        }
        window.dispatchEvent(new CustomEvent('casino:favorites-changed'));
    }

    function escapeText(value) {
        return String(value == null ? '' : value)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    }

    const SHIELD_ICON = '<span class="casino-fair-btn-icon" aria-hidden="true"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 3l7 3v5c0 4.5-3 8-7 10-4-2-7-5.5-7-10V6l7-3z"/><path d="M9 12l2 2 4-4"/></svg></span>';
    const STAR_ICON = '<span class="casino-fair-btn-icon" aria-hidden="true"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 7 8.26 12 2"/></svg></span>';
    const LOCK_ICON = '<span class="casino-commit-lock" aria-hidden="true"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="4" y="10" width="16" height="10" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/></svg></span>';

    /**
     * Mounts the shared shell into `root`.
     *
     * Options:
     *   slug             game slug, used for data-game and the Favorite toggle
     *   name, desc, art heading copy and artwork
     *   variant          extra class on the page wrapper (for example `casino-ar-new`)
     *   raceNode         optional node to place under the heading
     *   includeRoundbar  show the round number / seed commitment bar (default true)
     *   includeHistory   show the recent-plays list (default true)
     *   onFair           click handler for the Fairness button
     *   howItWorks       optional click handler; adds a How It Works button when given
     *
     * Returns the wrapper and the elements a game needs to paint into.
     */
    function mount(root, options) {
        const opts = options || {};
        const slug = String(opts.slug || '');
        const name = escapeText(opts.name || '');
        const desc = escapeText(opts.desc || '');
        const art = opts.art || '';
        const variant = opts.variant ? ' ' + opts.variant : '';

        root.innerHTML = '';
        const wrap = document.createElement('div');
        wrap.className = 'casino-game-page' + variant;
        wrap.dataset.game = slug;

        const top = document.createElement('div');
        top.className = 'casino-game-top';
        top.innerHTML =
            `<div class="casino-game-heading"><div><h1>${name}</h1><p>${desc}</p></div>` +
            `<span class="casino-game-art">${art}</span></div>` +
            '<div class="casino-game-actions">' +
            (typeof opts.howItWorks === 'function'
                ? `<button type="button" class="casino-fair-btn casino-how-btn" id="casino-how-btn" aria-haspopup="dialog" aria-label="How ${name} works" title="How ${name} works">${SHIELD_ICON}<span>How It Works</span></button>`
                : '') +
            `<button type="button" class="casino-fair-btn casino-fav-btn" id="casino-fav-btn" aria-label="Add ${name} to favorites" aria-pressed="false" title="Add ${name} to favorites">${STAR_ICON}<span>Favorite</span></button>` +
            `<button type="button" class="casino-fair-btn" id="casino-fair-btn" aria-haspopup="dialog" aria-label="Open ${name} fairness" title="Open ${name} fairness">${SHIELD_ICON}<span>Fairness</span></button>` +
            '<a class="casino-back" href="/casino/originals" aria-label="Back to lobby"><span aria-hidden="true">&larr;</span> <span class="casino-back-text">Back to lobby</span></a>' +
            '</div>';
        wrap.append(top);

        if (opts.raceNode) wrap.append(opts.raceNode);

        let roundEl = null;
        let commitEl = null;
        let commitHash = null;
        if (opts.includeRoundbar !== false) {
            const roundbar = document.createElement('div');
            roundbar.className = 'casino-roundbar';
            roundbar.innerHTML =
                '<span class="casino-round-num">Round <strong id="casino-round">&mdash;</strong></span>' +
                '<span class="casino-round-hint">Settled play</span>' +
                `<span class="casino-commit" id="casino-commit" hidden>${LOCK_ICON}<span>Seed locked</span><code id="casino-commit-hash"></code></span>`;
            wrap.append(roundbar);
            roundEl = roundbar.querySelector('#casino-round');
            commitEl = roundbar.querySelector('#casino-commit');
            commitHash = roundbar.querySelector('#casino-commit-hash');
        }

        const stage = document.createElement('div');
        stage.className = 'casino-stage';
        wrap.append(stage);

        let historyList = null;
        if (opts.includeHistory !== false) {
            const hist = document.createElement('div');
            hist.className = 'casino-history';
            hist.innerHTML = '<span class="casino-history-title">Your recent plays</span><div id="casino-history-list" class="casino-history-list">Loading&hellip;</div>';
            wrap.append(hist);
            historyList = hist.querySelector('#casino-history-list');
        }

        root.append(wrap);

        // Favorite toggle — shared with the lobby tiles so a star set here survives a reload.
        const favBtn = wrap.querySelector('#casino-fav-btn');
        function paintFav() {
            const on = readFavorites().has(slug);
            if (favBtn) {
                favBtn.classList.toggle('is-active', on);
                favBtn.setAttribute('aria-pressed', String(on));
                favBtn.setAttribute('aria-label', on ? `Remove ${name} from favorites` : `Add ${name} to favorites`);
                favBtn.setAttribute('title', on ? `Remove ${name} from favorites` : `Add ${name} to favorites`);
            }
        }
        paintFav();
        window.addEventListener('casino:favorites-changed', paintFav);
        if (favBtn) {
            favBtn.addEventListener('click', () => {
                const favorites = readFavorites();
                if (favorites.has(slug)) favorites.delete(slug);
                else favorites.add(slug);
                writeFavorites(favorites);
            });
        }

        const fairBtn = wrap.querySelector('#casino-fair-btn');
        if (fairBtn) {
            fairBtn.addEventListener('click', () => {
                if (typeof opts.onFair === 'function') {
                    opts.onFair();
                } else if (window.HoodbitsFairness) {
                    window.HoodbitsFairness.open({ game: slug, mode: 'rounds' });
                } else {
                    window.location.href = '/fairness';
                }
            });
        }

        const howBtn = wrap.querySelector('#casino-how-btn');
        if (howBtn && typeof opts.howItWorks === 'function') {
            howBtn.addEventListener('click', () => opts.howItWorks());
        }

        return { wrap, stage, roundEl, commitEl, commitHash, historyList, favBtn, fairBtn };
    }

    window.HoodbitsGameShell = { mount, readFavorites, writeFavorites };
})();
