(function () {
    'use strict';

    const FAVORITES_KEY = 'hoodbitsCasinoFavorites';
    const RECENT_KEY = 'hoodbitsCasinoRecentGames';
    const topbar = document.querySelector('.topbar');
    if (!topbar || document.getElementById('site-sidebar-overlay')) return;

    const isRootHome = document.body.dataset.rootHome === 'true';

    /* Which navigation item the current address belongs to.
     *
     * One table for the rail and the drawer, so the correct icon is lit on load -- including
     * when the page was reached by a bookmark, a redirect, a game link or Back, not only by
     * clicking that item. A game page is Originals, /account/rewards is VIP Rewards, and
     * /leaderboard is the weekly race, on every page that draws this navigation. */
    const routePath = (window.location.pathname || '/').replace(/\/+$/, '') || '/';
    const activeNav = (() => {
        if (routePath === '/') return 'home';
        if (/^\/casino(\/|$)/.test(routePath)) return 'originals';
        if (/^\/leaderboard(\/|$)/.test(routePath)) return 'leaderboard';
        if (/^\/(vip|account\/(vip|rewards))(\/|$)/.test(routePath)) return 'vip';
        if (/^\/referral(\/|$)/.test(routePath)) return 'referral';
        if (/^\/(crypto|prices)(\/|$)/.test(routePath)) return 'crypto';
        if (/^\/account\/promotions(\/|$)/.test(routePath)) return 'promotions';
        return '';
    })();
    const navActive = key => (activeNav === key ? ' is-active' : '');
    const rootTopbarSlot = document.getElementById('home-topbar-sidebar-tools');
    const accountMenu = document.getElementById('account-menu');
    const accountPanel = document.getElementById('account-menu-panel');
    const opener = document.createElement('button');
    opener.type = 'button';
    opener.className = 'site-sidebar-trigger';
    opener.setAttribute('aria-label', 'Expand navigation');
    opener.setAttribute('aria-expanded', 'false');
    opener.setAttribute('aria-controls', 'site-sidebar');
    opener.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6h16M4 12h16M4 18h16"/></svg>';

    /* One stroke grid for every rail and drawer glyph: a 24px box, round joins and a
     * 1.9px stroke that stays legible at the rail's 20px size. The previous set mixed
     * filled shapes, odd boxes and a crown drawn from a single spike, so the rail read as
     * borrowed icons rather than one family. */
    const icons = {
        home: '<path d="M4 10.5 12 4l8 6.5V20a1 1 0 0 1-1 1h-4.5v-6h-5v6H5a1 1 0 0 1-1-1z"/>',
        originals: '<rect x="3.2" y="3.2" width="7.4" height="7.4" rx="2"/><rect x="13.4" y="3.2" width="7.4" height="7.4" rx="2"/><circle cx="6.9" cy="17.1" r="3.7"/><path d="M17.1 13.4v7.4M13.4 17.1h7.4"/>',
        star: '<path d="m12 3.6 2.6 5.3 5.9.9-4.3 4.1 1 5.9-5.2-2.8-5.2 2.8 1-5.9L3.5 9.8l5.9-.9z"/>',
        clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3.2 1.9"/>',
        gift: '<rect x="3.2" y="8.4" width="17.6" height="12.4" rx="2.2"/><path d="M3.2 12.6h17.6M12 8.4V20.8"/><path d="M12 8.4H8.3a2.4 2.4 0 1 1 0-4.8c2.4 0 3.7 4.8 3.7 4.8Zm0 0h3.7a2.4 2.4 0 1 0 0-4.8c-2.4 0-3.7 4.8-3.7 4.8Z"/>',
        vip: '<path d="M3.6 8.6 8 11.1l4-6.1 4 6.1 4.4-2.5-1.8 10.4H5.4z"/><path d="M6.6 21h10.8"/>',
        referral: '<circle cx="9" cy="8.4" r="3.2"/><path d="M3.4 20c0-3 2.5-5.3 5.6-5.3S14.6 17 14.6 20"/><path d="M16.4 5.4h4.8M18.8 3v4.8"/><path d="M16.9 15.3A4.9 4.9 0 0 1 20.6 20"/>',
        support: '<path d="M5 13.4v-1.6a7 7 0 0 1 14 0v1.6"/><rect x="3" y="13" width="3.6" height="6.4" rx="1.8"/><rect x="17.4" y="13" width="3.6" height="6.4" rx="1.8"/><path d="M19.2 19.4c0 1.2-1.7 2.1-4.2 2.1"/>',
        wallet: '<path d="M3.4 7.5A2.5 2.5 0 0 1 5.9 5h12.2a2 2 0 0 1 2 2v1.5"/><rect x="3.4" y="7.5" width="17.2" height="12" rx="2.5"/><path d="M20.6 11.2h-3.2a2 2 0 0 0 0 4h3.2"/>',
        search: '<circle cx="10.6" cy="10.6" r="6.6"/><path d="m15.4 15.4 4.7 4.7"/>',
        close: '<path d="m17.5 6.5-11 11M6.5 6.5l11 11"/>',
        chevron: '<path d="m9.5 18 6-6-6-6"/>',
        trophy: '<path d="M8.6 21h6.8M12 17.6V21"/><path d="M7 4.2h10v4.1a5 5 0 0 1-10 0z"/><path d="M17 5.2h2.8v2.6a2.8 2.8 0 0 1-2.8 2.8M7 5.2H4.2v2.6A2.8 2.8 0 0 0 7 10.6"/>',
        crypto: '<circle cx="12" cy="12" r="8.5"/><path d="M9.7 8.2h3.9a2.4 2.4 0 0 1 0 4.8H9.7Zm0 4.8h4.5a2.4 2.4 0 0 1 0 4.8H9.7Zm2-6.2v1.6m0 9.4v1.6"/>'
    };
    const icon = name => `<svg viewBox="0 0 24 24" aria-hidden="true">${icons[name]}</svg>`;
    const navIcon = name => `<span class="site-sidebar-link-icon" aria-hidden="true">${icon(name)}</span>`;
    const menuIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6h16M4 12h16M4 18h16"/></svg>';
    const closeIcon = icon('close');
    function paintOpener(expanded) {
        opener.innerHTML = expanded ? closeIcon : menuIcon;
        opener.setAttribute('aria-expanded', expanded ? 'true' : 'false');
        opener.setAttribute('aria-label', expanded ? 'Collapse navigation' : 'Expand navigation');
    }

    const overlay = document.createElement('div');
    overlay.className = 'site-sidebar-overlay';
    overlay.id = 'site-sidebar-overlay';
    overlay.hidden = true;
    overlay.innerHTML = `
        <button class="site-sidebar-backdrop" type="button" aria-label="Close navigation" tabindex="-1"></button>
        <aside class="site-sidebar" id="site-sidebar" aria-label="Site navigation">
            <header class="site-sidebar-header">
                <div class="site-sidebar-search-wrap">
                    ${icon('search')}
                    <input class="site-sidebar-search" id="site-sidebar-search" type="search" placeholder="Search games" autocomplete="off" aria-label="Search games" aria-controls="site-sidebar-search-results">
                </div>
                <button class="site-sidebar-close" type="button" aria-label="Close navigation">
                    ${icon('close')}
                </button>
            </header>
            <div class="site-sidebar-search-results" id="site-sidebar-search-results" hidden></div>
            <div class="site-sidebar-content">
                <section class="site-sidebar-view" id="site-sidebar-menu">
                    <p class="site-sidebar-label">Menu</p>
                    <nav class="site-sidebar-links" aria-label="Explore the site">
                        <a class="site-sidebar-link${navActive('home')}" href="/">${navIcon('home')}<span>Home</span></a>
                        <button type="button" class="site-sidebar-link" data-sidebar-view="favorites">
                            ${navIcon('star')}<span>Favorites</span><span class="site-sidebar-count" id="site-sidebar-favorite-count">0</span>
                        </button>
                        <button type="button" class="site-sidebar-link" data-sidebar-view="recent">
                            ${navIcon('clock')}<span>Recently played</span>
                        </button>
                        <a class="site-sidebar-link${navActive('originals')}" href="/casino/originals">
                            ${navIcon('originals')}<span>Originals</span>
                        </a>
                        <a class="site-sidebar-link${navActive('crypto')}" href="/crypto">
                            ${navIcon('crypto')}<span>Crypto</span>
                        </a>
                        <div class="site-sidebar-divider"></div>
                        <a class="site-sidebar-link${navActive('leaderboard')}" href="/leaderboard">
                            ${navIcon('trophy')}<span>Weekly race</span>
                        </a>
                        <button type="button" class="site-sidebar-link${navActive('promotions')}" id="site-sidebar-promotions">
                            ${navIcon('gift')}<span>Promotions</span>
                        </button>
                        <button type="button" class="site-sidebar-link${navActive('vip')}" id="site-sidebar-vip">
                            ${navIcon('vip')}<span>VIP Rewards</span>
                        </button>
                        <a class="site-sidebar-link${navActive('referral')}" href="/referral">
                            ${navIcon('referral')}<span>Referral</span>
                        </a>
                        <button type="button" class="site-sidebar-link" data-helpdesk-trigger>
                            ${navIcon('support')}<span>Live Support</span>
                        </button>
                    </nav>
                    <div class="site-sidebar-divider"></div>
                    <p class="site-sidebar-label" id="site-sidebar-account-label">Account</p>
                    <nav class="site-sidebar-links" id="site-sidebar-account-links" aria-label="Account navigation"></nav>
                </section>
                <section class="site-sidebar-view" id="site-sidebar-favorites" hidden>
                    <div class="site-sidebar-favorites-heading">
                        <div>
                            <p class="site-sidebar-label">Your collection</p>
                            <h2>Favorite games</h2>
                        </div>
                        <button type="button" class="site-sidebar-view-back" data-sidebar-view="menu" aria-label="Back to navigation">
                            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m14.5 6-6 6 6 6"/></svg><span>Back</span>
                        </button>
                    </div>
                    <div class="site-sidebar-favorite-list" id="site-sidebar-favorite-list" aria-live="polite"></div>
                </section>
                <section class="site-sidebar-view" id="site-sidebar-recent" hidden>
                    <div class="site-sidebar-favorites-heading">
                        <div>
                            <p class="site-sidebar-label">Pick up where you left off</p>
                            <h2>Recently played</h2>
                        </div>
                        <button type="button" class="site-sidebar-view-back" data-sidebar-view="menu" aria-label="Back to navigation">
                            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m14.5 6-6 6 6 6"/></svg><span>Back</span>
                        </button>
                    </div>
                    <div class="site-sidebar-favorite-list" id="site-sidebar-recent-list" aria-live="polite"></div>
                </section>
            </div>
        </aside>
    `;

    const backdrop = overlay.querySelector('.site-sidebar-backdrop');
    const closeButton = overlay.querySelector('.site-sidebar-close');
    const menuView = overlay.querySelector('#site-sidebar-menu');
    const favoritesView = overlay.querySelector('#site-sidebar-favorites');
    const recentView = overlay.querySelector('#site-sidebar-recent');

    const accountLinks = overlay.querySelector('#site-sidebar-account-links');
    const accountLabel = overlay.querySelector('#site-sidebar-account-label');
    const favoritesList = overlay.querySelector('#site-sidebar-favorite-list');
    const recentList = overlay.querySelector('#site-sidebar-recent-list');
    const favoriteCount = overlay.querySelector('#site-sidebar-favorite-count');
    const searchInput = overlay.querySelector('#site-sidebar-search');
    const searchResults = overlay.querySelector('#site-sidebar-search-results');
    const searchWrap = overlay.querySelector('.site-sidebar-search-wrap');
    const sidebarHeader = overlay.querySelector('.site-sidebar-header');
    const rail = document.createElement('nav');
    rail.className = 'site-sidebar-rail';
    rail.setAttribute('aria-label', 'Quick navigation');
    rail.innerHTML = `
        <div class="site-sidebar-rail-head"></div>
                                <a class="site-sidebar-rail-link${navActive('home')}" href="/" aria-label="Home" title="Home">${icon('home')}</a>
        <a class="site-sidebar-rail-link${navActive('originals')}" href="/casino/originals" aria-label="Originals" title="Originals">${icon('originals')}</a>
        <button type="button" class="site-sidebar-rail-link" data-sidebar-view="favorites" aria-label="Favorites" title="Favorites">${icon('star')}</button>
        <button type="button" class="site-sidebar-rail-link" data-sidebar-view="recent" aria-label="Recently played" title="Recently played">${icon('clock')}</button>
        <span class="site-sidebar-rail-divider"></span>
        <a class="site-sidebar-rail-link${navActive('leaderboard')}" href="/leaderboard" aria-label="Weekly race" title="Weekly race">${icon('trophy')}</a>
        <button type="button" class="site-sidebar-rail-link${navActive('promotions')}" data-sidebar-action="promotions" aria-label="Promotions" title="Promotions">${icon('gift')}</button>
        <button type="button" class="site-sidebar-rail-link${navActive('vip')}" data-sidebar-action="vip" aria-label="VIP Rewards" title="VIP Rewards">${icon('vip')}</button>
        <a class="site-sidebar-rail-link${navActive('referral')}" href="/referral" aria-label="Referral" title="Referral">${icon('referral')}</a>
        <a class="site-sidebar-rail-link${navActive('crypto')}" href="/crypto" aria-label="Crypto" title="Crypto">${icon('crypto')}</a>
        <span class="site-sidebar-rail-divider"></span>
        <button type="button" class="site-sidebar-rail-link" data-helpdesk-trigger aria-label="Live Support" title="Live Support">${icon('support')}</button>
    `;
    // The opener sits where a thumb reaches it: in the header on a phone, and in the
    // rail on a wide screen.
    //
    // Every page but the lobby used to put it in the rail, and on a phone that kept a
    // 56px rail on screen for nothing but the menu button and five icons -- a seventh of
    // the screen taken from the game, the page and the proof sheet beside it. On a phone
    // the rail is hidden (style.css) and the button lives in the header, above the drawer
    // it opens. It is moved rather than duplicated, because two buttons with one
    // `aria-controls` is two controls for one panel.
    const narrowScreen = window.matchMedia('(max-width: 768px)');
    function placeOpener() {
        if (!narrowScreen.matches) {
            // Wide screens keep the button in the rail's own head, at the top of
            // the column it expands, so it never sits in the middle of the header
            // next to the page it is beside.
            const railHead = rail.querySelector('.site-sidebar-rail-head');
            if (railHead) {
                railHead.append(opener);
                return;
            }
        }
        const lead = topbar.querySelector('.topbar-lead');
        const brand = lead ? lead.querySelector('.brand') : topbar.querySelector('.brand');
        if (brand) {
            // After the wordmark, not before it. The wordmark is the page's identity and it
            // belongs on the header's left gutter; a menu button in front of it pushes the
            // brand inboard on every phone and makes the bar look indented for no reason.
            brand.insertAdjacentElement('afterend', opener);
        } else if (lead) {
            lead.append(opener);
        } else if (isRootHome && rootTopbarSlot) {
            rootTopbarSlot.append(opener);
        } else {
            topbar.prepend(opener);
        }
    }
    // Placement waits for DOMContentLoaded because `clock.js` builds `.topbar-lead` in its own
    // DOMContentLoaded handler, and every page loads `clock.js` first, so its handler runs
    // before this one. Placing the opener before that group exists left it loose in the header
    // on every page and left the rail's head empty on wide screens, where the button belongs.
    function startPlacement() {
        placeOpener();
        narrowScreen.addEventListener('change', placeOpener);
    }
    if (document.readyState === 'complete') startPlacement();
    else document.addEventListener('DOMContentLoaded', startPlacement, { once: true });

    document.body.classList.add('site-sidebar-enabled');
    document.body.append(rail);
    document.body.append(overlay);

    let closeTimer = null;
    let catalogPromise = null;
    let favoriteRenderId = 0;
    let returnFocusTo = null;

    function readFavorites() {
        try {
            const value = JSON.parse(localStorage.getItem(FAVORITES_KEY) || '[]');
            return new Set(Array.isArray(value)
                ? value.filter(slug => typeof slug === 'string' && /^[a-z0-9_]+$/i.test(slug))
                : []);
        } catch {
            return new Set();
        }
    }

    function writeFavorites(favorites) {
        try {
            localStorage.setItem(FAVORITES_KEY, JSON.stringify(Array.from(favorites)));
            window.dispatchEvent(new CustomEvent('casino:favorites-changed'));
            return true;
        } catch (error) {
            console.error('[SiteSidebar] Could not save favorites:', error);
            return false;
        }
    }

    function cleanClone(source) {
        const clone = source.cloneNode(true);
        if (clone.nodeType !== Node.ELEMENT_NODE) return clone;
        if (clone.removeAttribute) clone.removeAttribute('id');
        clone.querySelectorAll('[id]').forEach(node => node.removeAttribute('id'));
        clone.querySelectorAll('[role]').forEach(node => node.removeAttribute('role'));
        return clone;
    }

    function goTo(path) {
        closeSidebar(false);
        window.location.assign(path);
    }

    function activateMenuItem(source) {
        closeSidebar(false);
        const id = source.id;
        if (id === 'account-menu-user-row') {
            if (typeof window.openPlayerModal === 'function') window.openPlayerModal();
            else goTo('/account/profile');
            return;
        }
        if (id === 'account-menu-profile') return goTo('/account/profile');
        if (id === 'account-menu-settings') return goTo('/account/settings');
        if (id === 'account-menu-history') return goTo('/account/history');
        if (id === 'account-menu-vip') {
            const rewardsTrigger = document.getElementById('rewards-trigger');
            if (rewardsTrigger) rewardsTrigger.click();
            else goTo('/account/rewards');
            return;
        }
        if (id === 'account-menu-referral') return goTo('/referral');
        if (id === 'account-menu-casino' || id === 'account-menu-casino') return goTo('/casino/originals');
        if (id === 'account-menu-signout') {
            source.click();
            return;
        }
        source.click();
    }

    function renderAccountLinks() {
        accountLinks.replaceChildren();
        const hasAccountMenu = Boolean(accountPanel && accountMenu && !accountMenu.hidden);
        accountLabel.hidden = !hasAccountMenu;
        accountLinks.hidden = !hasAccountMenu;
        if (!hasAccountMenu) return;

        let hasAccountItem = false;
        Array.from(accountPanel.children).forEach(source => {
            if (source.hidden) return;
            if (['account-menu-vip', 'account-menu-referral', 'account-menu-casino', 'account-menu-casino'].includes(source.id)) return;
            if (source.id === 'account-menu-user-row') return;
            if (source.classList.contains('account-menu-divider')) {
                if (!hasAccountItem) return;
                const divider = document.createElement('div');
                divider.className = 'site-sidebar-divider';
                accountLinks.append(divider);
                return;
            }
            if (!source.matches('.account-menu-user-row, .account-menu-item')) return;

            const item = document.createElement(source.tagName === 'A' ? 'a' : 'button');
            item.className = `site-sidebar-link${source.classList.contains('is-danger') ? ' is-danger' : ''}`;
            item.innerHTML = cleanClone(source).innerHTML;
            if (source.getAttribute('aria-label')) item.setAttribute('aria-label', source.getAttribute('aria-label'));
            if (source.tagName === 'A') {
                item.href = source.getAttribute('href');
                item.addEventListener('click', () => closeSidebar(false));
            } else {
                item.type = 'button';
                item.disabled = source.disabled;
                item.addEventListener('click', () => activateMenuItem(source));
            }
            accountLinks.append(item);
            hasAccountItem = true;
        });
    }

    function switchView(view) {
        menuView.hidden = view !== 'menu';
        favoritesView.hidden = view !== 'favorites';
        recentView.hidden = view !== 'recent';
        if (view === 'favorites') renderFavorites();
        if (view === 'recent') renderRecent();
    }

    function openSidebar() {
        clearTimeout(closeTimer);
        returnFocusTo = document.activeElement;
        overlay.hidden = false;
        overlay.classList.remove('is-closing');
        document.body.classList.add('site-sidebar-expanded');
        document.body.classList.add('site-sidebar-open');
        paintOpener(true);
        requestAnimationFrame(() => {
            if (!overlay.hidden) overlay.classList.add('is-open');
        });
        // Only where there is a keyboard. On a phone this put a bright focus ring around a
        // search field nobody had asked to type in, as the first thing that appeared, and
        // raised the soft keyboard over the menu it had just opened.
        if (window.matchMedia('(hover: hover) and (pointer: fine)').matches) searchInput.focus();
        updateFavoriteCount();
    }

    function closeSidebar(restoreFocus, immediate) {
        if (overlay.hidden) return;
        clearTimeout(closeTimer);
        overlay.classList.remove('is-open');
        paintOpener(false);
        if (immediate) {
            overlay.classList.remove('is-open', 'is-closing');
            overlay.hidden = true;
            document.body.classList.remove('site-sidebar-expanded');
            document.body.classList.remove('site-sidebar-open');
            if (restoreFocus !== false && returnFocusTo instanceof HTMLElement) returnFocusTo.focus();
            return;
        }
        overlay.classList.add('is-closing');
        // Keep the overlay mounted until the panel's own 420ms transform has finished.
        // The old 220ms timer hid it halfway through the slide, which is what made the
        // close look like a cut rather than an animation.
        closeTimer = setTimeout(() => {
            overlay.hidden = true;
            overlay.classList.remove('is-open', 'is-closing');
            document.body.classList.remove('site-sidebar-expanded');
            document.body.classList.remove('site-sidebar-open');
            if (restoreFocus !== false && returnFocusTo instanceof HTMLElement) returnFocusTo.focus();
        }, 220);
    }

    function updateFavoriteCount() {
        favoriteCount.textContent = String(readFavorites().size);
    }

    async function loadCatalog() {
        if (!catalogPromise) {
            catalogPromise = fetch('/api/casino/games', {
                headers: { Accept: 'application/json' },
                credentials: 'same-origin'
            }).then(response => {
                if (!response.ok) throw new Error(`Catalog request failed (${response.status}).`);
                return response.json();
            }).then(data => {
                if (!data || !Array.isArray(data.games)) throw new Error('The game catalog response was invalid.');
                return new Map(data.games
                    .filter(game => game && typeof game.slug === 'string' && typeof game.name === 'string')
                    .map(game => [game.slug, game]));
            }).catch(error => {
                catalogPromise = null;
                throw error;
            });
        }
        return catalogPromise;
    }

    function humanizeSlug(slug) {
        return slug.split('_').map(part => part.charAt(0).toUpperCase() + part.slice(1)).join(' ');
    }

    function readRecent() {
        try {
            const value = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]');
            return Array.isArray(value)
                ? value.filter(slug => typeof slug === 'string' && /^[a-z0-9_]+$/i.test(slug)).slice(0, 12)
                : [];
        } catch (error) {
            console.error('[SiteSidebar] Could not read recently played games:', error);
            return [];
        }
    }

    function writeRecent(slugs) {
        try {
            localStorage.setItem(RECENT_KEY, JSON.stringify(slugs.slice(0, 12)));
            window.dispatchEvent(new CustomEvent('casino:recent-games-changed'));
        } catch (error) {
            console.error('[SiteSidebar] Could not save recently played games:', error);
        }
    }

    function recordCurrentGame() {
        const match = window.location.pathname.match(/^\/casino\/originals\/([a-z0-9_]+)\/?$/i);
        if (!match) return;
        const slug = match[1];
        loadCatalog().then(games => {
            if (!games.has(slug)) return;
            writeRecent([slug, ...readRecent().filter(item => item !== slug)]);
        }).catch(error => {
            console.error('[SiteSidebar] Could not record the current game:', error);
        });
    }

    function makeFavoriteRow(slug, game, onRemove, removeLabel) {
        const row = document.createElement('div');
        row.className = 'site-sidebar-favorite';
        const playLink = document.createElement('a');
        playLink.className = 'site-sidebar-favorite-play';
        playLink.href = `/casino/originals/${encodeURIComponent(slug)}`;
        const icon = document.createElement('span');
        icon.className = 'site-sidebar-favorite-icon';
        icon.setAttribute('aria-hidden', 'true');
        icon.textContent = game?.icon || (slug === 'auto_roulette' ? '🎡' : '🎮');
        const name = document.createElement('span');
        name.className = 'site-sidebar-favorite-name';
        name.textContent = game?.name || (slug === 'auto_roulette' ? 'Auto Roulette' : humanizeSlug(slug));
        playLink.append(icon, name);
        playLink.addEventListener('click', () => closeSidebar(false));

        const remove = document.createElement('button');
        remove.className = 'site-sidebar-favorite-remove';
        remove.type = 'button';
        remove.setAttribute('aria-label', removeLabel || `Remove ${name.textContent} from favorites`);
        remove.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><polygon points="12 2.2 15.1 8.5 22 9.5 17 14.3 18.2 21.1 12 17.8 5.8 21.1 7 14.3 2 9.5 8.9 8.5 12 2.2"/></svg>';
        remove.addEventListener('click', onRemove || (() => {
            const nextFavorites = readFavorites();
            nextFavorites.delete(slug);
            writeFavorites(nextFavorites);
        }));

        row.append(playLink, remove);
        return row;
    }

    async function renderFavorites() {
        const renderId = ++favoriteRenderId;
        const favorites = readFavorites();
        updateFavoriteCount();
        favoritesList.replaceChildren();

        if (!favorites.size) {
            const empty = document.createElement('div');
            empty.className = 'site-sidebar-empty';
            empty.innerHTML = '<span aria-hidden="true">☆</span><strong>No favorite games yet</strong><p>Tap the star on any game to save it here.</p>';
            const browse = document.createElement('a');
            browse.href = '/casino/originals';
            browse.className = 'site-sidebar-empty-link';
            browse.textContent = 'Explore games';
            browse.addEventListener('click', () => closeSidebar(false));
            empty.append(browse);
            favoritesList.append(empty);
            return;
        }

        const loading = document.createElement('p');
        loading.className = 'site-sidebar-loading';
        loading.textContent = 'Loading your games…';
        favoritesList.append(loading);
        try {
            const games = await loadCatalog();
            if (renderId !== favoriteRenderId) return;
            favoritesList.replaceChildren();
            Array.from(favorites).forEach(slug => {
                const game = games.get(slug) || (slug === 'auto_roulette' ? { name: 'Auto Roulette', icon: '🎡' } : null);
                favoritesList.append(makeFavoriteRow(slug, game));
            });
        } catch (error) {
            if (renderId !== favoriteRenderId) return;
            favoritesList.replaceChildren();
            const message = document.createElement('p');
            message.className = 'site-sidebar-error';
            message.textContent = 'Could not load the game catalog.';
            const retry = document.createElement('button');
            retry.type = 'button';
            retry.className = 'site-sidebar-retry';
            retry.textContent = 'Try again';
            retry.addEventListener('click', renderFavorites);
            favoritesList.append(message, retry);
            console.error('[SiteSidebar] Could not load favorite games:', error);
        }
    }

    async function renderRecent() {
        const renderId = ++favoriteRenderId;
        const recent = readRecent();
        recentList.replaceChildren();
        if (!recent.length) {
            const empty = document.createElement('div');
            empty.className = 'site-sidebar-empty';
            empty.innerHTML = '<span aria-hidden="true">◷</span><strong>No recent games yet</strong><p>Games you visit will be listed here.</p>';
            recentList.append(empty);
            return;
        }

        const loading = document.createElement('p');
        loading.className = 'site-sidebar-loading';
        loading.textContent = 'Loading your games…';
        recentList.append(loading);
        try {
            const games = await loadCatalog();
            if (renderId !== favoriteRenderId) return;
            recentList.replaceChildren();
            recent.filter(slug => games.has(slug)).forEach(slug => {
                const game = games.get(slug);
                const row = makeFavoriteRow(slug, game, () => {
                    writeRecent(readRecent().filter(item => item !== slug));
                    renderRecent();
                }, `Remove ${game.name} from recently played`);
                recentList.append(row);
            });
        } catch (error) {
            if (renderId !== favoriteRenderId) return;
            recentList.replaceChildren();
            const message = document.createElement('p');
            message.className = 'site-sidebar-error';
            message.textContent = 'Could not load the game catalog.';
            const retry = document.createElement('button');
            retry.type = 'button';
            retry.className = 'site-sidebar-retry';
            retry.textContent = 'Try again';
            retry.addEventListener('click', renderRecent);
            recentList.append(message, retry);
            console.error('[SiteSidebar] Could not load recently played games:', error);
        }
    }

    async function renderSearchResults(query) {
        searchResults.replaceChildren();
        if (!query) {
            searchResults.hidden = true;
            return;
        }
        searchResults.hidden = false;
        const loading = document.createElement('p');
        loading.className = 'site-sidebar-loading';
        loading.textContent = 'Searching games…';
        searchResults.append(loading);
        try {
            const games = await loadCatalog();
            if (searchInput.value.trim() !== query) return;
            const matches = Array.from(games.values())
                .filter(game => `${game.name} ${game.slug}`.toLowerCase().includes(query.toLowerCase()))
                .slice(0, 8);
            searchResults.replaceChildren();
            if (!matches.length) {
                const empty = document.createElement('p');
                empty.className = 'site-sidebar-search-empty';
                empty.textContent = 'No games found.';
                searchResults.append(empty);
                return;
            }
            matches.forEach(game => {
                const link = document.createElement('a');
                link.className = 'site-sidebar-search-result';
                link.href = `/casino/originals/${encodeURIComponent(game.slug)}`;
                const gameIcon = document.createElement('span');
                gameIcon.className = 'site-sidebar-favorite-icon';
                gameIcon.textContent = game.icon || '🎮';
                gameIcon.setAttribute('aria-hidden', 'true');
                const name = document.createElement('span');
                name.textContent = game.name;
                link.append(gameIcon, name);
                link.addEventListener('click', () => closeSidebar(false));
                searchResults.append(link);
            });
        } catch (error) {
            searchResults.replaceChildren();
            const message = document.createElement('p');
            message.className = 'site-sidebar-error';
            message.textContent = 'Could not search the game catalog.';
            searchResults.append(message);
            console.error('[SiteSidebar] Could not search the game catalog:', error);
        }
    }

    function runSidebarAction(action) {
        closeSidebar(false, true);
        if (action === 'promotions') {
            if (typeof window.openCashier === 'function' && document.getElementById('cashier-dialog')) {
                window.openCashier('redeem');
            } else {
                window.location.assign('/account/rewards');
            }
            return;
        }
        if (action === 'vip') {
            // Go to the rewards tab by address. Clicking the header's rewards button from the
            // drawer only toggled a panel that is not on most pages, so the item could open
            // nothing at all; the route always lands on the page it names.
            window.location.assign('/account/rewards');
        }
    }

    opener.addEventListener('click', () => {
        if (overlay.hidden) openSidebar();
        else closeSidebar(true);
    });
    backdrop.addEventListener('click', () => closeSidebar(true));
    closeButton.addEventListener('click', () => closeSidebar(true));
    overlay.querySelectorAll('[data-sidebar-view]').forEach(button => {
        button.addEventListener('click', () => {
            const view = button.getAttribute('data-sidebar-view');
            if (overlay.hidden) openSidebar();
            switchView(view);
        });
    });
    overlay.querySelector('#site-sidebar-promotions').addEventListener('click', () => runSidebarAction('promotions'));
    overlay.querySelector('#site-sidebar-vip').addEventListener('click', () => runSidebarAction('vip'));
    rail.querySelectorAll('[data-sidebar-view]').forEach(button => {
        button.addEventListener('click', () => {
            openSidebar();
            switchView(button.getAttribute('data-sidebar-view'));
        });
    });
    rail.querySelectorAll('[data-sidebar-action]').forEach(button => {
        button.addEventListener('click', () => runSidebarAction(button.getAttribute('data-sidebar-action')));
    });
    overlay.querySelector('[data-helpdesk-trigger]').addEventListener('click', () => closeSidebar(false, true));
    searchInput.addEventListener('input', () => renderSearchResults(searchInput.value.trim()));
    searchInput.addEventListener('keydown', event => {
        if (event.key === 'Escape') {
            searchInput.value = '';
            renderSearchResults('');
        }
    });

    document.addEventListener('keydown', event => {
        if (overlay.hidden) return;
        if (event.key === 'Escape') {
            event.preventDefault();
            closeSidebar(true);
        }
    });

    window.addEventListener('storage', event => {
        if (event.key === FAVORITES_KEY) {
            updateFavoriteCount();
            if (!favoritesView.hidden) renderFavorites();
        }
        if (event.key === RECENT_KEY && !recentView.hidden) renderRecent();
    });
    window.addEventListener('casino:favorites-changed', () => {
        updateFavoriteCount();
        if (!favoritesView.hidden) renderFavorites();
    });
    window.addEventListener('casino:recent-games-changed', () => {
        if (!recentView.hidden) renderRecent();
    });

    renderAccountLinks();
    updateFavoriteCount();
    // The drawer starts closed on every page, including the lobby. It used to pin itself
    // open on a wide screen there, which meant the only visible control was the rail's
    // close icon sitting to the left of the panel, next to the panel's own close icon.
    paintOpener(false);
    if (searchWrap.parentElement !== sidebarHeader) sidebarHeader.prepend(searchWrap);

    if (accountMenu) {
        new MutationObserver(() => {
            renderAccountLinks();
        }).observe(accountMenu, { attributes: true, attributeFilter: ['hidden'] });
    }
    if (accountPanel) {
        // Owner-only rows are hidden by app.js after the profile arrives. Rebuild the
        // sidebar account list when any cloned row changes visibility.
        new MutationObserver(renderAccountLinks).observe(accountPanel, {
            attributes: true,
            attributeFilter: ['hidden'],
            subtree: true
        });
    }
    recordCurrentGame();
})();
