(function () {
    'use strict';

    const FAVORITES_KEY = 'hoodbitsCasinoFavorites';
    const RECENT_KEY = 'hoodbitsCasinoRecentGames';
    const topbar = document.querySelector('.topbar');
    if (!topbar || document.getElementById('site-sidebar-overlay')) return;

    const isRootHome = document.body.dataset.rootHome === 'true';
    const isLeaderboard = /^\/leaderboard\/?$/.test(window.location.pathname || '');
    const isCryptoPage = /^\/crypto\/?$/.test(window.location.pathname || '');
    const rootTopbarSlot = document.getElementById('home-topbar-sidebar-tools');
    const accountMenu = document.getElementById('account-menu');
    const accountPanel = document.getElementById('account-menu-panel');
    const accountTrigger = document.getElementById('account-menu-trigger');
    const opener = document.createElement('button');
    opener.type = 'button';
    opener.className = 'site-sidebar-trigger';
    opener.setAttribute('aria-label', 'Expand navigation');
    opener.setAttribute('aria-expanded', 'false');
    opener.setAttribute('aria-controls', 'site-sidebar');
    opener.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6h16M4 12h16M4 18h16"/></svg>';

    const icons = {
        home: '<path d="m3 10 9-7 9 7v10a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z"/>',
        star: '<path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2L12 17.3 6.4 20.2l1.1-6.2L3 9.6l6.2-.9z"/>',
        clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
        gift: '<path d="M3 10h18v11H3zM2 6h20v4H2zM12 6v15"/><path d="M12 6H7.5a2.5 2.5 0 1 1 2.5-2.5C10 5 12 6 12 6Zm0 0h4.5A2.5 2.5 0 1 0 14 3.5C14 5 12 6 12 6Z"/>',
        vip: '<path d="m3 8 4 3 5-7 5 7 4-3-2 12H5z"/><path d="M6 17h12"/>',
        referral: '<circle cx="9" cy="8" r="3"/><path d="M3 20v-1a6 6 0 0 1 12 0v1M16 5h5m-2.5-2.5v5M17 14a5 5 0 0 1 4 5v1"/>',
        support: '<path d="M4 13v-2a8 8 0 0 1 16 0v2"/><rect x="3" y="12" width="4" height="7" rx="2"/><rect x="17" y="12" width="4" height="7" rx="2"/><path d="M17 20h-5"/>',
        wallet: '<rect x="3" y="5" width="18" height="15" rx="2"/><path d="M3 9h18m-5 5h.01"/>',
        search: '<circle cx="10.8" cy="10.8" r="6.8"/><path d="m16 16 5 5"/>',
        close: '<path d="m18 6-12 12M6 6l12 12"/>',
        chevron: '<path d="m9 18 6-6-6-6"/>',
        originals: '<path d="M12 3 3 8l9 5 9-5-9-5Z"/><path d="m3 12 9 5 9-5M3 16l9 5 9-5"/>',
        trophy: '<path d="M8 21h8M12 17v4"/><path d="M7 4h10v4a5 5 0 0 1-10 0V4Z"/><path d="M17 5h3v3a3 3 0 0 1-3 3M7 5H4v3a3 3 0 0 0 3 3"/>',
        crypto: '<circle cx="12" cy="12" r="9"/><path d="M9.5 8.5h4a2.5 2.5 0 0 1 0 5h-4Zm0 5h4.5a2.5 2.5 0 0 1 0 5H9.5Zm2-7v2m0 10v2"/>'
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
            <div class="site-sidebar-brand" aria-hidden="true">
                <span class="site-sidebar-brand-mark">H</span>
                <span class="site-sidebar-brand-copy"><strong>HOODBITS</strong><small>Casino navigation</small></span>
            </div>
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
            <div class="site-sidebar-profile" id="site-sidebar-profile"></div>
            <div class="site-sidebar-content">
                <section class="site-sidebar-view" id="site-sidebar-menu">
                    <p class="site-sidebar-label">Menu</p>
                    <nav class="site-sidebar-links" aria-label="Explore the site">
                        <a class="site-sidebar-link${isRootHome ? ' is-active' : ''}" href="/">${navIcon('home')}<span>Home</span></a>
                        <button type="button" class="site-sidebar-link" data-sidebar-view="favorites">
                            ${navIcon('star')}<span>Favorites</span><span class="site-sidebar-count" id="site-sidebar-favorite-count">0</span>
                        </button>
                        <button type="button" class="site-sidebar-link" data-sidebar-view="recent">
                            ${navIcon('clock')}<span>Recently played</span>
                        </button>
                        <button type="button" class="site-sidebar-link site-sidebar-originals-toggle" id="site-sidebar-originals-toggle"
                                aria-expanded="false" aria-controls="site-sidebar-originals-list">
                            ${navIcon('originals')}<span>Originals</span><span class="site-sidebar-chevron" aria-hidden="true">${icon('chevron')}</span>
                        </button>
                        <nav class="site-sidebar-originals-list" id="site-sidebar-originals-list" aria-label="Original games" hidden></nav>
                        <a class="site-sidebar-link${isCryptoPage ? ' is-active' : ''}" href="/crypto">
                            ${navIcon('crypto')}<span>Crypto</span>
                        </a>
                        <div class="site-sidebar-divider"></div>
                        <a class="site-sidebar-link${isLeaderboard ? ' is-active' : ''}" href="/leaderboard">
                            ${navIcon('trophy')}<span>Weekly race</span>
                        </a>
                        <button type="button" class="site-sidebar-link" id="site-sidebar-promotions">
                            ${navIcon('gift')}<span>Promotions</span>
                        </button>
                        <button type="button" class="site-sidebar-link" id="site-sidebar-vip">
                            ${navIcon('vip')}<span>VIP Rewards</span>
                        </button>
                        <a class="site-sidebar-link" href="/referral">
                            ${navIcon('referral')}<span>Referral</span>
                        </a>
                        <button type="button" class="site-sidebar-link" data-helpdesk-trigger>
                            ${navIcon('support')}<span>Live Support</span>
                        </button>
                    </nav>
                    <div class="site-sidebar-divider"></div>
                    <button class="site-sidebar-link site-sidebar-cashier" id="site-sidebar-cashier" type="button">
                        ${navIcon('wallet')}<span>Open cashier</span>
                    </button>
                    <p class="site-sidebar-label" id="site-sidebar-account-label">Account</p>
                    <nav class="site-sidebar-links" id="site-sidebar-account-links" aria-label="Account navigation"></nav>
                </section>
                <section class="site-sidebar-view" id="site-sidebar-favorites" hidden>
                    <div class="site-sidebar-favorites-heading">
                        <div>
                            <p class="site-sidebar-label">Your collection</p>
                            <h2>Favorite games</h2>
                        </div>
                        <button type="button" data-sidebar-view="menu" aria-label="Back to navigation">Back</button>
                    </div>
                    <div class="site-sidebar-favorite-list" id="site-sidebar-favorite-list" aria-live="polite"></div>
                </section>
                <section class="site-sidebar-view" id="site-sidebar-recent" hidden>
                    <div class="site-sidebar-favorites-heading">
                        <div>
                            <p class="site-sidebar-label">Pick up where you left off</p>
                            <h2>Recently played</h2>
                        </div>
                        <button type="button" data-sidebar-view="menu" aria-label="Back to navigation">Back</button>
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
    const originalsToggle = overlay.querySelector('#site-sidebar-originals-toggle');
    const originalsList = overlay.querySelector('#site-sidebar-originals-list');
    const accountLinks = overlay.querySelector('#site-sidebar-account-links');
    const accountLabel = overlay.querySelector('#site-sidebar-account-label');
    const profileSlot = overlay.querySelector('#site-sidebar-profile');
    const favoritesList = overlay.querySelector('#site-sidebar-favorite-list');
    const recentList = overlay.querySelector('#site-sidebar-recent-list');
    const favoriteCount = overlay.querySelector('#site-sidebar-favorite-count');
    const cashierButton = overlay.querySelector('#site-sidebar-cashier');
    const searchInput = overlay.querySelector('#site-sidebar-search');
    const searchResults = overlay.querySelector('#site-sidebar-search-results');
    const searchWrap = overlay.querySelector('.site-sidebar-search-wrap');
    const sidebarHeader = overlay.querySelector('.site-sidebar-header');
    const rail = document.createElement('nav');
    rail.className = 'site-sidebar-rail';
    rail.setAttribute('aria-label', 'Quick navigation');
    rail.innerHTML = `
        <div class="site-sidebar-rail-head"></div>
        <a class="site-sidebar-rail-link site-sidebar-rail-featured${isLeaderboard ? ' is-active' : ''}" href="/leaderboard" aria-label="Weekly race" title="Weekly race">${icon('trophy')}</a>
        <a class="site-sidebar-rail-link${isRootHome ? ' is-active' : ''}" href="/" aria-label="Home" title="Home">${icon('home')}</a>
        <button type="button" class="site-sidebar-rail-link" data-sidebar-view="favorites" aria-label="Favorites" title="Favorites">${icon('star')}</button>
        <button type="button" class="site-sidebar-rail-link" data-sidebar-view="recent" aria-label="Recently played" title="Recently played">${icon('clock')}</button>
        <span class="site-sidebar-rail-divider"></span>
        <button type="button" class="site-sidebar-rail-link" data-sidebar-action="promotions" aria-label="Promotions" title="Promotions">${icon('gift')}</button>
        <button type="button" class="site-sidebar-rail-link" data-sidebar-action="vip" aria-label="VIP Rewards" title="VIP Rewards">${icon('vip')}</button>
        <a class="site-sidebar-rail-link" href="/referral" aria-label="Referral" title="Referral">${icon('referral')}</a>
        <a class="site-sidebar-rail-link${isCryptoPage ? ' is-active' : ''}" href="/crypto" aria-label="Crypto" title="Crypto">${icon('crypto')}</a>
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
    let rootDesktopMode = false;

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

    function renderProfile() {
        profileSlot.replaceChildren();
        if (isRootHome) {
            const rewards = document.createElement('a');
            rewards.className = 'site-sidebar-rewards-promo';
            rewards.href = '/account/rewards';
            rewards.innerHTML = `
                <span class="site-sidebar-rewards-art" aria-hidden="true">${icon('gift')}</span>
                <span class="site-sidebar-rewards-copy">
                    <strong>Play &amp; Earn</strong>
                    <small>Rewards &amp; rakeback</small>
                </span>
                <span class="site-sidebar-rewards-action">View rewards <b aria-hidden="true">›</b></span>
            `;
            profileSlot.append(rewards);
            return;
        }
        if (!accountMenu || accountMenu.hidden) {
            const welcome = document.createElement('div');
            welcome.className = 'site-sidebar-welcome';
            welcome.innerHTML = '<span class="site-sidebar-avatar" aria-hidden="true">HB</span><span><strong>Welcome to Hoodbits</strong><small>Sign in to manage your account</small></span>';
            const signIn = document.createElement('a');
            signIn.className = 'site-sidebar-signin';
            signIn.href = '/identity/u/login';
            signIn.textContent = 'Sign in or create account';
            signIn.addEventListener('click', () => closeSidebar(false));
            profileSlot.append(welcome, signIn);
            return;
        }

        const source = accountTrigger;
        if (!source) return;
        const snapshot = document.createElement('button');
        snapshot.type = 'button';
        snapshot.className = 'site-sidebar-profile-card';
        snapshot.title = 'Open your player card';
        Array.from(source.childNodes).forEach(node => {
            if (node.nodeType === Node.ELEMENT_NODE
                && (node.classList.contains('account-menu-caret')
                    || node.classList.contains('account-menu-trigger-caret'))) return;
            snapshot.append(cleanClone(node));
        });
        snapshot.addEventListener('click', () => {
            closeSidebar(false, true);
            if (typeof window.openPlayerModal === 'function') window.openPlayerModal();
            else window.location.assign('/account/profile');
        });
        profileSlot.append(snapshot);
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
        searchInput.focus();
        updateFavoriteCount();
    }

    function closeSidebar(restoreFocus, immediate) {
        if (isRootHome && rootDesktopMode) return;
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

    async function renderOriginals() {
        originalsList.replaceChildren();
        const loading = document.createElement('p');
        loading.className = 'site-sidebar-loading';
        loading.textContent = 'Loading games…';
        originalsList.append(loading);
        try {
            const games = await loadCatalog();
            originalsList.replaceChildren();
            if (!games.size) {
                const empty = document.createElement('p');
                empty.className = 'site-sidebar-search-empty';
                empty.textContent = 'No original games are available.';
                originalsList.append(empty);
                return;
            }
            games.forEach((game, slug) => {
                const link = document.createElement('a');
                link.className = 'site-sidebar-sublink';
                link.href = `/casino/originals/${encodeURIComponent(slug)}`;
                link.textContent = game.name;
                link.addEventListener('click', () => closeSidebar(false));
                originalsList.append(link);
            });
        } catch (error) {
            originalsList.replaceChildren();
            const message = document.createElement('p');
            message.className = 'site-sidebar-error';
            message.textContent = 'Could not load original games.';
            const retry = document.createElement('button');
            retry.type = 'button';
            retry.className = 'site-sidebar-retry';
            retry.textContent = 'Try again';
            retry.addEventListener('click', renderOriginals);
            originalsList.append(message, retry);
            console.error('[SiteSidebar] Could not load the game catalog:', error);
        }
    }

    function syncRootSidebarLayout() {
        if (!isRootHome) return;
        if (searchWrap.parentElement !== sidebarHeader) sidebarHeader.prepend(searchWrap);
        const desktop = window.matchMedia('(min-width: 901px)').matches;
        if (desktop) {
            overlay.hidden = false;
            overlay.classList.remove('is-closing');
            overlay.classList.add('is-open');
            document.body.classList.remove('site-sidebar-open');
            if (!rootDesktopMode) document.body.classList.add('site-sidebar-expanded');
            rootDesktopMode = true;
            paintOpener(document.body.classList.contains('site-sidebar-expanded'));
            return;
        }

        if (searchWrap.parentElement !== sidebarHeader) sidebarHeader.prepend(searchWrap);
        overlay.hidden = true;
        overlay.classList.remove('is-open', 'is-closing');
        document.body.classList.remove('site-sidebar-open', 'site-sidebar-expanded');
        rootDesktopMode = false;
        paintOpener(false);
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
            const rewardsTrigger = document.getElementById('rewards-trigger');
            if (rewardsTrigger) rewardsTrigger.click();
            else window.location.assign('/account/rewards');
        }
    }

    opener.addEventListener('click', () => {
        if (isRootHome && rootDesktopMode) {
            const expanded = !document.body.classList.contains('site-sidebar-expanded');
            document.body.classList.toggle('site-sidebar-expanded', expanded);
            paintOpener(expanded);
            return;
        }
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
    originalsToggle.addEventListener('click', () => {
        const expanded = originalsToggle.getAttribute('aria-expanded') !== 'true';
        originalsToggle.setAttribute('aria-expanded', expanded ? 'true' : 'false');
        originalsList.hidden = !expanded;
        if (expanded && !originalsList.childElementCount) renderOriginals();
    });
    cashierButton.addEventListener('click', () => {
        closeSidebar(false, true);
        const cashier = document.getElementById('header-wallet-btn');
        if (cashier && document.getElementById('cashier-dialog')) cashier.click();
        else window.location.assign('/account');
    });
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

    renderProfile();
    renderAccountLinks();
    updateFavoriteCount();
    syncRootSidebarLayout();
    if (isRootHome) window.addEventListener('resize', syncRootSidebarLayout, { passive: true });

    if (accountMenu) {
        new MutationObserver(() => {
            renderProfile();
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
    const identitySource = accountTrigger;
    if (identitySource) {
        new MutationObserver(renderProfile).observe(identitySource, {
            attributes: true,
            childList: true,
            characterData: true,
            subtree: true
        });
    }
    recordCurrentGame();
})();
