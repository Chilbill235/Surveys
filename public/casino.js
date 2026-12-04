/* Provably-fair crypto casino.
   One script, two modes, decided by the path:
     /            -> lobby (grid of games, each links to /casino/originals/<slug>)
     /casino/originals/<slug> -> a single game, full page
   After every settled bet the header + cashier balance are refreshed live through
   window.refreshBalance(), so the money figure is never stale. */
(function () {
    'use strict';

    const TOKEN_KEY = 'offerNetworkSessionToken';
    const CLIENT_SEED_KEY = 'hoodbitsClientSeed';
    const state = { balance: 0, busy: false, round: 0, commit: null };

    function getClientSeed() {
        let seed = localStorage.getItem(CLIENT_SEED_KEY);
        if (!seed) {
            const array = new Uint8Array(16);
            crypto.getRandomValues(array);
            seed = Array.from(array, b => b.toString(16).padStart(2, '0')).join('');
            localStorage.setItem(CLIENT_SEED_KEY, seed);
        }
        return seed;
    }

    function setClientSeed(seed) {
        localStorage.setItem(CLIENT_SEED_KEY, seed);
    }

    const GAME_META = {
        dice: { name: 'Dice', icon: '\u{1F3B2}', desc: 'Roll under your target.', grad: 'linear-gradient(135deg,#0f2027,#203a43,#2c5364)' },
        coinflip: { name: 'Coinflip', icon: '\u{1FA99}', desc: 'Heads or tails.', grad: 'linear-gradient(135deg,#3a1c0b,#7a3b12,#b5651d)' },
        limbo: { name: 'Limbo', icon: '\u{1F680}', desc: 'Pick a target multiplier.', grad: 'linear-gradient(135deg,#1a0b3a,#3b1c7a,#5b2bb5)' },
        crash: { name: 'Crash', icon: '\u{1F4C8}', desc: 'Cash out before the crash.', grad: 'linear-gradient(135deg,#0b1d2a,#123a52,#1c5a7a)' },
        plinko: { name: 'Plinko', icon: '\u{1F53B}', desc: 'Drop a ball, hit a multiplier.', grad: 'linear-gradient(135deg,#2a0b1a,#5b1c3a,#8a2b5b)' },
        slots: { name: 'Slots', icon: '\u{1F3B0}', desc: 'Match 3 symbols to win.', grad: 'linear-gradient(135deg,#0b2a1a,#1c5b34,#2b8a4a)' },
        roulette: { name: 'Roulette', icon: '\u{1F3A1}', desc: 'Number, colour or parity.', grad: 'linear-gradient(135deg,#2a1c0b,#5b3a1c,#8a5b2b)' },
        wheel: { name: 'Wheel', icon: '\u{1F3AF}', desc: 'Spin for a multiplier.', grad: 'linear-gradient(135deg,#0b1a2a,#1c3a5b,#2b5b8a)' },
        keno: { name: 'Keno', icon: '\u{1F522}', desc: 'Pick numbers, match the draw.', grad: 'linear-gradient(135deg,#0b1a2a,#123a5b,#1c5b8a)' },
        dragon_tiger: { name: 'Dragon Tiger', icon: '\u{1F409}', desc: 'Dragon, Tiger or Tie.', grad: 'linear-gradient(135deg,#2a0b0b,#5b1c1c,#8a2b2b)' },
        sic_bo: { name: 'Sic Bo', icon: '\u{1F3B2}', desc: 'Three dice, big or small.', grad: 'linear-gradient(135deg,#0b2a1a,#1c5b3a,#2b8a5b)' },
        baccarat: { name: 'Baccarat', icon: '\u{1F0CF}', desc: 'Player, Banker or Tie.', grad: 'linear-gradient(135deg,#1a0b2a,#3b1c5b,#5b2b8a)' },
        rps: { name: 'Rock Paper Scissors', icon: '\u{2702}\u{FE0F}', desc: 'Best of one, winner takes 1.97x.', grad: 'linear-gradient(135deg,#0b1a1a,#1c5b5b,#2b8a8a)' },
        auto_roulette: { name: 'Auto Roulette', icon: '\u{1F3A1}', desc: 'Live table. 15s to bet, then the wheel spins.', grad: 'linear-gradient(135deg,#2a1c0b,#5b3a1c,#8a5b2b)' }
    };
    const ORDER = Object.keys(GAME_META);

    // Original, hoodbit-style 3D game thumbnails (inline SVG, crisp at any size).
    const GAME_ART = {
        dice: `<svg viewBox="0 0 120 120" role="img" aria-label="Dice">
            <defs>
            <linearGradient id="dA" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#ffffff"/><stop offset="1" stop-color="#c7d2fe"/></linearGradient>
            <linearGradient id="dB" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#34d399"/><stop offset="1" stop-color="#047857"/></linearGradient>
            <radialGradient id="dg" cx=".5" cy=".5" r=".5"><stop offset="0" stop-color="#6366f1" stop-opacity=".5"/><stop offset="1" stop-color="#6366f1" stop-opacity="0"/></radialGradient>
            </defs>
            <circle cx="60" cy="64" r="52" fill="url(#dg)"/>
            <ellipse cx="60" cy="104" rx="40" ry="7" fill="#000" opacity=".35"/>
            <g transform="rotate(-16 42 48)"><rect x="16" y="22" width="52" height="52" rx="13" fill="url(#dA)" stroke="#a5b4fc" stroke-width="2"/>
            <g fill="#4338ca"><circle cx="29" cy="35" r="4.2"/><circle cx="55" cy="61" r="4.2"/><circle cx="42" cy="48" r="4.2"/></g></g>
            <g transform="rotate(14 82 80)"><rect x="56" y="54" width="48" height="48" rx="12" fill="url(#dB)" stroke="#065f46" stroke-width="2"/>
            <g fill="#022c22"><circle cx="68" cy="66" r="3.8"/><circle cx="80" cy="66" r="3.8"/><circle cx="92" cy="66" r="3.8"/><circle cx="68" cy="90" r="3.8"/><circle cx="92" cy="90" r="3.8"/></g></g>
        </svg>`,
        coinflip: `<svg viewBox="0 0 120 120" role="img" aria-label="Coinflip">
            <defs><linearGradient id="cg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#fef3c7"/><stop offset=".5" stop-color="#fbbf24"/><stop offset="1" stop-color="#b45309"/></linearGradient></defs>
            <ellipse cx="60" cy="106" rx="34" ry="6" fill="#000" opacity=".35"/>
            <circle cx="60" cy="60" r="42" fill="url(#cg)" stroke="#92400e" stroke-width="3"/>
            <circle cx="60" cy="60" r="33" fill="none" stroke="#92400e" stroke-width="2" opacity=".55"/>
            <g fill="#92400e"><rect x="58" y="18" width="4" height="6"/><rect x="58" y="96" width="4" height="6"/><rect x="18" y="58" width="6" height="4"/><rect x="96" y="58" width="6" height="4"/></g>
            <text x="60" y="80" font-size="50" font-weight="900" text-anchor="middle" fill="#7c2d12" font-family="sans-serif">$</text>
            <ellipse cx="44" cy="40" rx="15" ry="7" fill="#fff" opacity=".5" transform="rotate(-30 44 40)"/>
        </svg>`,
        limbo: `<svg viewBox="0 0 120 120" role="img" aria-label="Limbo">
            <defs><linearGradient id="lb" x1="0" y1="1" x2="0" y2="0"><stop offset="0" stop-color="#7c3aed"/><stop offset="1" stop-color="#c4b5fd"/></linearGradient>
            <linearGradient id="lf" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fbbf24"/><stop offset="1" stop-color="#ef4444"/></linearGradient></defs>
            <path d="M60 26 C80 46 80 78 60 100 C40 78 40 46 60 26 Z" fill="url(#lb)" stroke="#5b21b6" stroke-width="2"/>
            <circle cx="60" cy="58" r="9" fill="#0b1020" stroke="#ddd6fe" stroke-width="3"/>
            <path d="M52 96 L46 116 L60 106 L74 116 L68 96 Z" fill="url(#lf)"/>
            <g fill="#fde68a"><circle cx="28" cy="30" r="2.4"/><circle cx="94" cy="40" r="2"/><circle cx="88" cy="22" r="1.6"/><circle cx="24" cy="60" r="1.6"/></g>
        </svg>`,
        crash: `<svg viewBox="0 0 120 120" role="img" aria-label="Crash">
            <defs><linearGradient id="crg" x1="0" y1="1" x2="1" y2="0"><stop offset="0" stop-color="#10b981"/><stop offset="1" stop-color="#a7f3d0"/></linearGradient></defs>
            <path d="M14 102 L14 18" stroke="#334155" stroke-width="3"/><path d="M14 102 L110 102" stroke="#334155" stroke-width="3"/>
            <path d="M16 98 C40 92 54 70 68 52 C82 34 94 26 106 18 L106 102 L16 102 Z" fill="#10b981" opacity=".12"/>
            <path d="M16 98 C40 92 54 70 68 52 C82 34 94 26 106 18" fill="none" stroke="url(#crg)" stroke-width="5" stroke-linecap="round"/>
            <g transform="translate(98 10) rotate(38)"><path d="M0 0 L12 5 L0 10 L4 5 Z" fill="#f8fafc"/><rect x="-7" y="3" width="9" height="4" rx="2" fill="#f59e0b"/></g>
            <text x="66" y="84" font-size="22" font-weight="900" fill="#34d399" font-family="sans-serif">2.4x</text>
        </svg>`,
        plinko: `<svg viewBox="0 0 120 120" role="img" aria-label="Plinko">
            <g fill="#64748b"><circle cx="60" cy="22" r="3"/><circle cx="48" cy="38" r="3"/><circle cx="72" cy="38" r="3"/><circle cx="36" cy="54" r="3"/><circle cx="60" cy="54" r="3"/><circle cx="84" cy="54" r="3"/><circle cx="24" cy="70" r="3"/><circle cx="48" cy="70" r="3"/><circle cx="72" cy="70" r="3"/><circle cx="96" cy="70" r="3"/></g>
            <circle cx="60" cy="14" r="7" fill="#22d3ee"/>
            <path d="M60 14 L60 54 L48 70" stroke="#22d3ee" stroke-width="2" opacity=".4" fill="none"/>
            <g><rect x="14" y="92" width="15" height="16" rx="3" fill="#ef4444"/><rect x="35" y="92" width="15" height="16" rx="3" fill="#f59e0b"/><rect x="56" y="92" width="15" height="16" rx="3" fill="#10b981"/><rect x="77" y="92" width="15" height="16" rx="3" fill="#f59e0b"/><rect x="98" y="92" width="15" height="16" rx="3" fill="#ef4444"/></g>
        </svg>`,
        slots: `<svg viewBox="0 0 120 120" role="img" aria-label="Slots">
            <defs><linearGradient id="sg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fbbf24"/><stop offset="1" stop-color="#b45309"/></linearGradient></defs>
            <rect x="10" y="30" width="100" height="58" rx="12" fill="url(#sg)" stroke="#78350f" stroke-width="2"/>
            <rect x="16" y="36" width="88" height="46" rx="8" fill="#0b1020"/>
            <g><rect x="20" y="40" width="24" height="38" rx="5" fill="#f8fafc"/><rect x="48" y="40" width="24" height="38" rx="5" fill="#f8fafc"/><rect x="76" y="40" width="24" height="38" rx="5" fill="#f8fafc"/></g>
            <g font-size="26" font-weight="900" text-anchor="middle" font-family="sans-serif"><text x="32" y="68" fill="#dc2626">7</text><text x="60" y="68" fill="#dc2626">7</text><text x="88" y="68" fill="#dc2626">7</text></g>
            <g fill="#fef08a"><circle cx="18" cy="34" r="3"/><circle cx="102" cy="34" r="3"/><circle cx="60" cy="26" r="3"/></g>
            <rect x="52" y="86" width="16" height="10" rx="3" fill="#78350f"/>
        </svg>`,
        roulette: `<svg viewBox="0 0 120 120" role="img" aria-label="Roulette">
            <circle cx="60" cy="60" r="46" fill="#0b1020" stroke="#b45309" stroke-width="4"/>
            <g>
            <path d="M60 60 L60 14 A46 46 0 0 1 106 60 Z" fill="#dc2626"/>
            <path d="M60 60 L106 60 A46 46 0 0 1 60 106 Z" fill="#111827"/>
            <path d="M60 60 L60 106 A46 46 0 0 1 14 60 Z" fill="#dc2626"/>
            <path d="M60 60 L14 60 A46 46 0 0 1 60 14 Z" fill="#111827"/>
            </g>
            <circle cx="60" cy="60" r="18" fill="#065f46" stroke="#fbbf24" stroke-width="2"/>
            <circle cx="60" cy="60" r="4" fill="#fbbf24"/>
            <circle cx="90" cy="32" r="5" fill="#f8fafc"/>
        </svg>`,
        wheel: `<svg viewBox="0 0 120 120" role="img" aria-label="Wheel">
            <g>
            <path d="M60 60 L60 12 A48 48 0 0 1 108 60 Z" fill="#10b981"/>
            <path d="M60 60 L108 60 A48 48 0 0 1 60 108 Z" fill="#3b82f6"/>
            <path d="M60 60 L60 108 A48 48 0 0 1 12 60 Z" fill="#8b5cf6"/>
            <path d="M60 60 L12 60 A48 48 0 0 1 60 12 Z" fill="#f59e0b"/>
            </g>
            <circle cx="60" cy="60" r="15" fill="#0b1020" stroke="#f8fafc" stroke-width="3"/>
            <path d="M60 4 L53 22 L67 22 Z" fill="#f8fafc"/>
        </svg>`,
        keno: `<svg viewBox="0 0 120 120" role="img" aria-label="Keno">
            <rect x="10" y="10" width="100" height="100" rx="14" fill="#0b1020" stroke="#1c5b8a" stroke-width="3"/>
            <g font-family="sans-serif" font-weight="800" font-size="15" text-anchor="middle">
            <g fill="#334155"><circle cx="30" cy="34" r="12"/><circle cx="60" cy="34" r="12"/><circle cx="90" cy="34" r="12"/><circle cx="30" cy="64" r="12"/><circle cx="60" cy="64" r="12"/><circle cx="90" cy="64" r="12"/><circle cx="30" cy="94" r="12"/><circle cx="60" cy="94" r="12"/><circle cx="90" cy="94" r="12"/></g>
            <g fill="#e2e8f0"><text x="30" y="39">7</text><text x="60" y="39">12</text><text x="90" y="39">23</text><text x="30" y="69">34</text><text x="60" y="69">45</text><text x="90" y="69">56</text><text x="30" y="99">68</text><text x="60" y="99">72</text><text x="90" y="99">80</text></g>
            <circle cx="60" cy="64" r="12" fill="#10b981"/><text x="60" y="69" fill="#04130d">45</text>
            </g>
        </svg>`,
        dragon_tiger: `<svg viewBox="0 0 120 120" role="img" aria-label="Dragon Tiger">
            <g transform="rotate(-12 40 60)"><rect x="12" y="28" width="46" height="64" rx="8" fill="#0b1020" stroke="#ef4444" stroke-width="3"/><text x="35" y="72" font-size="30" text-anchor="middle" font-family="sans-serif">\u{1F409}</text></g>
            <g transform="rotate(12 82 60)"><rect x="62" y="28" width="46" height="64" rx="8" fill="#0b1020" stroke="#f59e0b" stroke-width="3"/><text x="85" y="72" font-size="30" text-anchor="middle" font-family="sans-serif">\u{1F42F}</text></g>
            <circle cx="60" cy="60" r="13" fill="#0b1020" stroke="#f8fafc" stroke-width="2"/><text x="60" y="65" font-size="12" font-weight="900" text-anchor="middle" fill="#f8fafc" font-family="sans-serif">VS</text>
        </svg>`,
        sic_bo: `<svg viewBox="0 0 120 120" role="img" aria-label="Sic Bo">
            <g><rect x="12" y="54" width="40" height="40" rx="8" fill="#f8fafc" stroke="#1c5b3a" stroke-width="2"/><g fill="#0b1020"><circle cx="24" cy="66" r="4"/><circle cx="40" cy="82" r="4"/><circle cx="32" cy="74" r="4"/></g></g>
            <g><rect x="42" y="30" width="40" height="40" rx="8" fill="#f8fafc" stroke="#1c5b3a" stroke-width="2"/><g fill="#0b1020"><circle cx="54" cy="42" r="4"/><circle cx="70" cy="58" r="4"/></g></g>
            <g><rect x="70" y="56" width="40" height="40" rx="8" fill="#f8fafc" stroke="#1c5b3a" stroke-width="2"/><g fill="#ef4444"><circle cx="82" cy="68" r="4"/><circle cx="98" cy="68" r="4"/><circle cx="90" cy="84" r="4"/></g></g>
        </svg>`,
        baccarat: `<svg viewBox="0 0 120 120" role="img" aria-label="Baccarat">
            <g transform="rotate(-10 40 60)"><rect x="12" y="26" width="46" height="66" rx="8" fill="#f8fafc" stroke="#5b2b8a" stroke-width="3"/><text x="35" y="56" font-size="20" font-weight="900" text-anchor="middle" fill="#dc2626" font-family="sans-serif">A</text><text x="35" y="82" font-size="22" text-anchor="middle" font-family="sans-serif">?</text></g>
            <g transform="rotate(10 82 60)"><rect x="62" y="26" width="46" height="66" rx="8" fill="#0b1020" stroke="#5b2b8a" stroke-width="3"/><text x="85" y="56" font-size="20" font-weight="900" text-anchor="middle" fill="#f8fafc" font-family="sans-serif">K</text><text x="85" y="82" font-size="22" text-anchor="middle" font-family="sans-serif">?</text></g>
        </svg>`,
        rps: `<svg viewBox="0 0 120 120" role="img" aria-label="Rock Paper Scissors">
            <circle cx="60" cy="60" r="50" fill="none" stroke="#2b8a8a" stroke-width="2" stroke-dasharray="4 6"/>
            <text x="30" y="54" font-size="32" text-anchor="middle" font-family="sans-serif">\u{270A}</text>
            <text x="60" y="94" font-size="32" text-anchor="middle" font-family="sans-serif">\u{270B}</text>
            <text x="90" y="54" font-size="32" text-anchor="middle" font-family="sans-serif">\u{270C}</text>
        </svg>`
    };
    // Auto Roulette shares the roulette thumbnail.
    GAME_ART.auto_roulette = GAME_ART.roulette;

    function token() {
        try { return sessionStorage.getItem(TOKEN_KEY); } catch { return null; }
    }
    function money(v) {
        const n = Number(v);
        return Number.isFinite(n) ? `$${n.toFixed(2)}` : '$0.00';
    }
    async function api(path, options) {
        const res = await fetch(path, {
            ...options,
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token()}`, ...(options?.headers || {}) }
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
            const error = new Error(data.error || 'Request failed.');
            error.status = res.status;
            error.data = data;
            throw error;
        }
        return data;
    }
    function toast(msg, tone) {
        if (window.showToast) window.showToast('Casino', msg, { tone: tone || 'info' });
        else console.log('[casino]', msg);
    }
    function el(tag, cls, html) {
        const n = document.createElement(tag);
        if (cls) n.className = cls;
        if (html != null) n.innerHTML = html;
        return n;
    }
    function currentGame() {
        const m = window.location.pathname.match(/\/casino\/originals\/([a-z_]+)/i);
        const slug = m ? m[1].toLowerCase() : '';
        return GAME_META[slug] ? slug : null;
    }

    /**
     * Fast account-status check run before a game is painted.
     */
    async function fastStatusCheck() {
        if (!token()) return 'signed_out';
        try {
            const res = await fetch('/api/user/account-status', {
                headers: { Authorization: `Bearer ${token()}` }
            });
            const data = await res.json().catch(() => ({}));
            if (res.status === 403) {
                return { restricted: true, status: 'banned', message: data.message || 'Your account is banned.' };
            }
            if (!res.ok) return null;
            const status = String(data.accountStatus || 'active');
            if (status !== 'active') {
                return { restricted: true, status, message: statusMessage(status) };
            }
            if (Number.isFinite(Number(data.balance))) state.balance = Number(data.balance);
            return 'active';
        } catch {
            return null;
        }
    }

    function statusMessage(status) {
        if (status === 'frozen') return 'Your account is frozen. All play is paused; withdrawals remain available.';
        if (status === 'under_investigation') return 'Your account is under investigation. Play is paused while we review.';
        if (status === 'banned') return 'Your account has been banned and cannot access the casino.';
        return 'Your account is restricted and cannot play right now.';
    }

    // ------------------------------------------------------------------ lobby
    function renderLobby(root) {
        root.innerHTML = '';
        const wrap = el('div', 'casino-lobby');

        const hero = el('section', 'casino-hero');
        hero.innerHTML =
            '<div class="casino-hero-copy">' +
            '<span class="casino-eyebrow">Hoodbits Originals &middot; Provably fair</span>' +
            '<h1>Crypto Casino</h1>' +
            '<p>13 original games. Instant deposits, instant cashouts. Every round is provably fair with a 1% house edge.</p>' +
            '</div>' +
            `<div class="casino-hero-art" aria-hidden="true">${GAME_ART.dice}</div>`;
        wrap.append(hero);

        const grid = el('section', 'casino-grid');
        grid.id = 'games';
        for (const slug of ORDER) {
            const m = GAME_META[slug];
            const card = el('a', 'casino-tile');
            card.href = `/casino/originals/${slug}`;
            card.style.background = m.grad;
            card.innerHTML =
                `<span class="casino-tile-art">${GAME_ART[slug]}</span>` +
                `<span class="casino-tile-badge">Originals</span>` +
                `<span class="casino-tile-name">${m.name}</span>` +
                `<span class="casino-tile-play">Play now <span aria-hidden="true">&rarr;</span></span>`;
            grid.append(card);
        }
        wrap.append(grid);

        // Provably Fair info section - full width below games
        const fair = el('section', 'casino-fair');
        fair.innerHTML =
            '<div class="casino-fair-content">' +
            '<span class="casino-fair-icon" aria-hidden="true"><svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 3l7 3v5c0 4.5-3 8-7 10-4-2-7-5.5-7-10V6l7-3z"/><path d="M9 12l2 2 4-4"/></svg></span>' +
            '<div class="casino-fair-text">' +
            '<strong>Provably Fair</strong>' +
            '<span>1% house edge &middot; verifiable every round</span>' +
            '</div>' +
            '<a class="casino-fair-link" href="/fairness">Learn how it works <span aria-hidden="true">&rarr;</span></a>' +
            '</div>';
        wrap.append(fair);

        // Live Bets section
        const liveBets = el('section', 'casino-live-bets');
        liveBets.innerHTML =
            '<div class="casino-live-bets-header">' +
            '<span class="casino-live-bets-title">Live Bets</span>' +
            '<div class="casino-live-bets-tabs" role="tablist" aria-label="Live bets categories" id="live-bets-tabs">' +
            '<button class="casino-live-tab is-active" role="tab" aria-selected="true" data-tab="all-bets" id="tab-all-bets">All Bets</button>' +
            '<button class="casino-live-tab" role="tab" aria-selected="false" data-tab="high-wins" id="tab-high-wins">High Wins</button>' +
            '<button class="casino-live-tab" role="tab" aria-selected="false" data-tab="lucky-wins" id="tab-lucky-wins">Lucky Wins</button>' +
            '<button class="casino-live-tab" role="tab" aria-selected="false" data-tab="my-bets" id="tab-my-bets">My Bets</button>' +
            '<button class="casino-live-tab" role="tab" aria-selected="false" data-tab="all-trades" id="tab-all-trades">All Trades</button>' +
            '<button class="casino-live-tab" role="tab" aria-selected="false" data-tab="my-trades" id="tab-my-trades">My Trades</button>' +
            '</div>' +
            '</div>' +
            '<div class="casino-live-bets-table-wrapper">' +
            '<table class="casino-live-bets-table" id="live-bets-table" aria-live="polite">' +
            '<thead>' +
            '<tr>' +
            '<th scope="col">#</th>' +
            '<th scope="col">Game</th>' +
            '<th scope="col">Player</th>' +
            '<th scope="col">Bet</th>' +
            '<th scope="col">Multiplier</th>' +
            '<th scope="col">Payout</th>' +
            '</tr>' +
            '</thead>' +
            '<tbody id="live-bets-body"></tbody>' +
            '</table>' +
            '</div>';
        wrap.append(liveBets);

        const hist = el('section', 'casino-history');
        hist.innerHTML = '<span class="casino-history-title">Recent plays</span><div id="casino-history-list" class="casino-history-list">Loading&hellip;</div>';
        wrap.append(hist);

        root.append(wrap);
        loadHistory();
        initLiveBets();
    }

    // -------------------------------------------------------------- single game
    function renderGame(root, slug) {
        const m = GAME_META[slug];
        root.innerHTML = '';
        state.round = 0;
        if (slug === 'auto_roulette') {
            renderAutoRoulette(root, m);
            return;
        }
        const wrap = el('div', 'casino-game-page');

        const top = el('div', 'casino-game-top');
        top.innerHTML =
            `<button type="button" class="casino-fair-btn" id="casino-fair-btn" aria-haspopup="dialog" title="Open ${m.name} fairness">` +
            `<span class="casino-fair-btn-icon" aria-hidden="true"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 3l7 3v5c0 4.5-3 8-7 10-4-2-7-5.5-7-10V6l7-3z"/><path d="M9 12l2 2 4-4"/></svg></span>` +
            `<span>Fairness</span></button>` +
            `<a class="casino-back" href="/casino/originals">&larr; Back to lobby</a>` +
            `<div class="casino-game-heading"><span class="casino-game-art">${GAME_ART[slug]}</span>` +
            `<div><h1>${m.name}</h1><p>${m.desc}</p></div></div>`;
        wrap.append(top);

        const roundbar = el('div', 'casino-roundbar');
        roundbar.innerHTML =
            `<span class="casino-round-num">Round <strong id="casino-round">0</strong></span>` +
            `<span class="casino-round-hint">Instant play</span>` +
            `<span class="casino-commit" id="casino-commit" hidden>` +
            `<span class="casino-commit-lock" aria-hidden="true"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="4" y="10" width="16" height="10" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/></svg></span>` +
            `<span>Seed locked</span><code id="casino-commit-hash"></code></span>`;
        wrap.append(roundbar);

        const stage = el('div', 'casino-stage');
        stage.append(buildStage(slug));
        wrap.append(stage);

        const hist = el('div', 'casino-history');
        hist.innerHTML = '<span class="casino-history-title">Your recent plays</span><div id="casino-history-list" class="casino-history-list">Loading&hellip;</div>';
        wrap.append(hist);

        root.append(wrap);
        document.getElementById('casino-fair-btn')?.addEventListener('click', () => {
            if (window.HoodbitsFairness) {
                window.HoodbitsFairness.open({ game: slug, commit: state.commit });
            } else {
                window.location.href = '/fairness';
            }
        });
        refreshCommit();
        loadHistory();
    }

    function buildStage(slug) {
        const stage = el('div', 'casino-stage-inner');
        const canvasHost = el('div', 'casino-visual');
        const controls = el('div', 'casino-controls');

        const betRow = el('div', 'casino-bet');
        const betInput = el('input', 'casino-bet-input');
        betInput.type = 'number'; betInput.min = '0.1'; betInput.step = '0.1'; betInput.value = '1.00';
        const betWrap = el('div', 'casino-bet-wrap');
        betWrap.append(betInput);
        const half = el('button', 'casino-chip', '\u00BD'); half.type = 'button';
        const dbl = el('button', 'casino-chip', '2x'); dbl.type = 'button';
        const maxBtn = el('button', 'casino-chip', 'Max'); maxBtn.type = 'button';
        half.addEventListener('click', () => { betInput.value = (Math.max(0.1, Number(betInput.value) / 2)).toFixed(2); });
        dbl.addEventListener('click', () => { betInput.value = (Number(betInput.value) * 2).toFixed(2); });
        maxBtn.addEventListener('click', () => { betInput.value = Math.max(0.1, state.balance).toFixed(2); });
        betWrap.append(half, dbl, maxBtn);
        betRow.append(el('label', null, 'Bet amount (USD)'), betWrap);
        controls.append(betRow);

        const params = el('div', 'casino-params');
        controls.append(params);

        const play = el('button', 'casino-play', '<span class="casino-play-label">Play</span>');
        play.type = 'button';
        controls.append(play);

        const result = el('div', 'casino-result', '');
        stage.append(canvasHost, controls, result);

        const bet = () => Number(betInput.value);
        const bind = (fn) => play.addEventListener('click', fn);

        // Rich segmented picker (card-style buttons, not plain selects).
        const seg = (options) => {
            const wrap = el('div', 'casino-seg');
            let current = options[0].value;
            const btns = options.map((o) => {
                const b = el('button', 'casino-seg-btn' + (o.value === current ? ' is-on' : ''));
                b.type = 'button';
                b.innerHTML = (o.icon ? `<span class="casino-seg-icon">${o.icon}</span>` : '') + `<span>${o.label}</span>`;
                b.addEventListener('click', () => {
                    current = o.value;
                    btns.forEach((x) => x.classList.remove('is-on'));
                    b.classList.add('is-on');
                });
                wrap.append(b);
                return b;
            });
            return { node: wrap, value: () => current };
        };

        if (slug === 'dice') {
            const out = el('output', 'casino-slider-val', '50');
            const r = el('input', 'casino-slider'); r.type = 'range'; r.min = '2'; r.max = '98'; r.value = '50';
            r.addEventListener('input', () => { out.textContent = r.value; });
            params.append(el('label', null, 'Roll under'), el('div', 'casino-slider-row', r, out));
            bind(() => doPlay(slug, { target: Number(r.value) }, bet, canvasHost, result, play));
        } else if (slug === 'coinflip') {
            const s = seg([{ value: 'heads', label: 'Heads', icon: '\u{1FA99}' }, { value: 'tails', label: 'Tails', icon: '\u{1FA99}' }]);
            params.append(el('label', null, 'Call the side'), s.node);
            bind(() => doPlay(slug, { side: s.value() }, bet, canvasHost, result, play));
        } else if (slug === 'limbo') {
            const out = el('output', 'casino-slider-val', '2.00x');
            const r = el('input', 'casino-slider'); r.type = 'range'; r.min = '1.01'; r.max = '20'; r.step = '0.01'; r.value = '2';
            r.addEventListener('input', () => { out.textContent = Number(r.value).toFixed(2) + 'x'; });
            params.append(el('label', null, 'Target multiplier'), el('div', 'casino-slider-row', r, out));
            bind(() => doPlay(slug, { target: Number(r.value) }, bet, canvasHost, result, play));
        } else if (slug === 'crash') {
            const out = el('output', 'casino-slider-val', '2.00x');
            const r = el('input', 'casino-slider'); r.type = 'range'; r.min = '1.01'; r.max = '20'; r.step = '0.01'; r.value = '2';
            r.addEventListener('input', () => { out.textContent = Number(r.value).toFixed(2) + 'x'; });
            params.append(el('label', null, 'Auto-cashout'), el('div', 'casino-slider-row', r, out));
            bind(() => doPlay(slug, { autoCashout: Number(r.value) }, bet, canvasHost, result, play));
        } else if (slug === 'plinko') {
            const s = seg([{ value: '8', label: '8 rows' }, { value: '12', label: '12 rows' }, { value: '16', label: '16 rows' }]);
            params.append(el('label', null, 'Difficulty'), s.node);
            bind(() => doPlay(slug, { rows: Number(s.value()) }, bet, canvasHost, result, play));
        } else if (slug === 'slots') {
            bind(() => doPlay(slug, {}, bet, canvasHost, result, play));
        } else if (slug === 'roulette') {
            const board = el('div', 'casino-roulette-board');
            const state2 = { pick: 'color', value: 'red' };
            const zero = el('button', 'casino-rb-zero', '0'); zero.type = 'button';
            zero.addEventListener('click', () => { state2.pick = 'number'; state2.value = '0'; mark(zero); });
            board.append(zero);
            const grid = el('div', 'casino-rb-grid');
            const RED = new Set([1, 3, 5, 7, 9, 12, 14, 16, 18, 19, 21, 23, 25, 27, 30, 32, 34, 36]);
            const cells = [];
            for (let n = 1; n <= 36; n += 1) {
                const b = el('button', 'casino-rb-cell ' + (RED.has(n) ? 'is-red' : 'is-black'), String(n));
                b.type = 'button';
                b.addEventListener('click', () => { state2.pick = 'number'; state2.value = String(n); mark(b); });
                grid.append(b); cells.push(b);
            }
            board.append(grid);
            const outside = el('div', 'casino-rb-outside');
            const mk = (label, pick, val) => { const b = el('button', 'casino-rb-out', label); b.type = 'button'; b.addEventListener('click', () => { state2.pick = pick; state2.value = val; mark(b); }); outside.append(b); return b; };
            mk('RED', 'color', 'red'); mk('BLACK', 'color', 'black'); mk('EVEN', 'parity', 'even'); mk('ODD', 'parity', 'odd');
            board.append(outside);
            function mark(active) { [...cells, zero, ...outside.children].forEach((x) => x.classList.remove('is-on')); active.classList.add('is-on'); }
            params.append(el('label', null, 'Place your bet'), board);
            bind(() => doPlay(slug, { pick: state2.pick, ...(state2.pick === 'number' ? { number: Number(state2.value) } : state2.pick === 'color' ? { color: state2.value } : { parity: state2.value }) }, bet, canvasHost, result, play));
        } else if (slug === 'wheel') {
            bind(() => doPlay(slug, {}, bet, canvasHost, result, play));
        } else if (slug === 'keno') {
            const wrapK = el('div', 'casino-keno');
            const grid = el('div', 'casino-keno-grid');
            const selected = new Set();
            const count = el('span', 'casino-keno-count', '0 / 10 picked');
            for (let n = 1; n <= 80; n += 1) {
                const b = el('button', 'casino-keno-cell', String(n)); b.type = 'button';
                b.addEventListener('click', () => {
                    if (selected.has(n)) { selected.delete(n); b.classList.remove('is-on'); }
                    else if (selected.size < 10) { selected.add(n); b.classList.add('is-on'); }
                    else { toast('Pick up to 10 numbers.', 'error'); }
                    count.textContent = selected.size + ' / 10 picked';
                });
                grid.append(b);
            }
            wrapK.append(el('div', 'casino-keno-head', el('label', null, 'Pick 1-10 numbers'), count), grid);
            params.append(wrapK);
            bind(() => { if (selected.size < 1) { toast('Pick at least one number.', 'error'); return; } doPlay(slug, { picks: [...selected].sort((a, b) => a - b) }, bet, canvasHost, result, play); });
        } else if (slug === 'dragon_tiger') {
            const s = seg([{ value: 'dragon', label: 'Dragon', icon: '\u{1F432}' }, { value: 'tiger', label: 'Tiger', icon: '\u{1F42F}' }, { value: 'tie', label: 'Tie', icon: '\u{1F91D}' }]);
            params.append(el('label', null, 'Pick a side'), s.node);
            bind(() => doPlay(slug, { bet: s.value() }, bet, canvasHost, result, play));
        } else if (slug === 'sic_bo') {
            const s = seg([{ value: 'big', label: 'Big 11-17', icon: '\u{1F53C}' }, { value: 'small', label: 'Small 4-10', icon: '\u{1F53D}' }, { value: 'any_triple', label: 'Any Triple', icon: '\u{1F3B2}' }]);
            params.append(el('label', null, 'Pick a bet'), s.node);
            bind(() => doPlay(slug, { bet: s.value() }, bet, canvasHost, result, play));
        } else if (slug === 'baccarat') {
            const s = seg([{ value: 'player', label: 'Player', icon: '\u{1F535}' }, { value: 'banker', label: 'Banker', icon: '\u{1F534}' }, { value: 'tie', label: 'Tie', icon: '\u{1F91D}' }]);
            params.append(el('label', null, 'Pick a side'), s.node);
            bind(() => doPlay(slug, { bet: s.value() }, bet, canvasHost, result, play));
        } else if (slug === 'rps') {
            const s = seg([{ value: 'rock', label: 'Rock', icon: '\u{1F44A}' }, { value: 'paper', label: 'Paper', icon: '\u{1F590}' }, { value: 'scissors', label: 'Scissors', icon: '\u{270C}\u{FE0F}' }]);
            params.append(el('label', null, 'Pick your move'), s.node);
            bind(() => doPlay(slug, { pick: s.value() }, bet, canvasHost, result, play));
        }

        return stage;
    }

    async function doPlay(slug, params, bet, host, resultEl, playBtn) {
        if (state.busy) return;
        if (!token()) { toast('Sign in to play.', 'error'); return; }
        const wager = Number(bet());
        if (!Number.isFinite(wager) || wager < 0.1) { toast('Enter a valid bet.', 'error'); return; }
        if (wager > state.balance) { toast('Insufficient balance.', 'error'); return; }
        state.busy = true;
        playBtn.disabled = true;
        playBtn.classList.add('is-loading');
        resultEl.textContent = '';
        resultEl.className = 'casino-result';
        try {
            const clientSeed = getClientSeed();
            const body = { game: slug, bet: wager, params, clientSeed };
            if (state.commit && state.commit.commitId) body.commitId = state.commit.commitId;
            let data;
            try {
                data = await api('/api/user/casino/play', { method: 'POST', body: JSON.stringify(body) });
            } catch (err) {
                if (err.data && err.data.code === 'seed_commit_spent') {
                    // Another tab (or a retry) spent this commitment. No money moved on the
                    // failed request, so take a fresh commitment and place the bet once more.
                    await refreshCommit();
                    if (state.commit && state.commit.commitId) body.commitId = state.commit.commitId;
                    else delete body.commitId;
                    data = await api('/api/user/casino/play', { method: 'POST', body: JSON.stringify(body) });
                } else {
                    throw err;
                }
            }
            try {
                await animate(slug, data, host);
            } catch (animError) {
                // The bet is already settled. A visual glitch must not hide the result.
                console.warn('[casino] animation failed', animError);
            }
            state.balance = data.balance;
            setBalance(data.balance);
            if (typeof window.refreshBalance === 'function') window.refreshBalance({ silent: true });
            paintResult(resultEl, data);
            if (data.push) toast('Push \u00B7 stake returned', 'info');
            else toast(data.win ? `Win ${money(data.payout)}` : 'No win', data.win ? 'success' : 'error');
            state.round += 1;
            const roundEl = document.getElementById('casino-round');
            if (roundEl) roundEl.textContent = String(state.round);
            await refreshCommit();
            loadHistory();
            refreshLiveBets();
        } catch (err) {
            toast(err.message || 'Play failed.', 'error');
            resultEl.textContent = err.message || 'Play failed.';
            resultEl.className = 'casino-result is-error';
        } finally {
            state.busy = false;
            playBtn.classList.remove('is-loading');
            playBtn.disabled = false;
        }
    }

    function setBalance(v) {
        if (window.accountState) window.accountState.balance = v;
    }

    // ---------------------------------------------------------- seed commitment
    // The server commits to the next round's seed before the bet. The player sees the hash
    // now; the seed itself is revealed after the round settles. `refreshCommit` replaces a
    // spent or missing commitment, and the roundbar shows the current hash so the
    // commitment is visible while the bet is being placed.
    async function refreshCommit() {
        if (!token()) {
            state.commit = null;
            updateCommitBar();
            return null;
        }
        try {
            const data = await api('/api/user/casino/commit', {
                method: 'POST',
                body: JSON.stringify({ clientSeed: getClientSeed() })
            });
            state.commit = data;
            updateCommitBar();
            return data;
        } catch {
            state.commit = null;
            updateCommitBar();
            return null;
        }
    }

    function updateCommitBar() {
        const box = document.getElementById('casino-commit');
        const hash = document.getElementById('casino-commit-hash');
        if (!box || !hash) return;
        if (state.commit && state.commit.serverSeedHash) {
            box.hidden = false;
            hash.textContent = state.commit.serverSeedHash.slice(0, 20) + '\u2026';
            hash.title = state.commit.serverSeedHash;
        } else {
            box.hidden = true;
        }
    }

    function countMoney(node, from, to) {
        const start = performance.now();
        const dur = 500;
        const step = (now) => {
            const p = Math.min(1, (now - start) / dur);
            const eased = 1 - Math.pow(1 - p, 3);
            node.textContent = money(from + (to - from) * eased);
            node.classList.add('is-bump');
            if (p < 1) requestAnimationFrame(step);
            else { node.textContent = money(to); setTimeout(() => node.classList.remove('is-bump'), 120); }
        };
        requestAnimationFrame(step);
    }

    function paintResult(elx, data) {
        const r = data.result || {};
        const cls = data.push ? 'is-push' : data.win ? 'is-win' : 'is-loss';
        elx.className = 'casino-result ' + cls;
        let detail = '';
        try {
            if (window.HoodbitsFairness && window.HoodbitsFairness.summarize) {
                detail = window.HoodbitsFairness.summarize(data.game, r);
            }
        } catch { /* fall back to the local descriptions below */ }
        if (!detail) {
            if (r.roll != null) detail = `Rolled ${r.roll} vs ${r.target}`;
            else if (r.coin) detail = `Landed ${r.coin}`;
            else if (r.crash != null) detail = `Crashed at ${r.crash}x`;
            else if (r.bucket != null) detail = `Bucket ${r.bucket}`;
            else if (r.reels) detail = r.reels.join(' ');
            else if (r.spin != null) detail = `Spin ${r.spin}`;
            else if (r.segment != null) detail = `Segment ${r.segment}`;
            else if (r.hit != null) detail = `Matched ${r.hit}/${r.need}`;
            else if (r.dragon) detail = `Dragon ${r.dragon} vs Tiger ${r.tiger}`;
            else if (r.playerTotal != null) detail = `Player ${r.playerTotal} vs Banker ${r.bankerTotal}`;
            else if (r.dice) detail = `Dice ${r.dice.join(' + ')} = ${r.sum}`;
            else if (r.cpu) detail = `${r.pick} vs ${r.cpu}`;
        }
        const label = data.push ? 'Push' : data.win ? 'Win ' + money(data.payout) : 'No win';
        elx.innerHTML = `<strong>${label}</strong><span>${detail}${data.push ? '' : ' \u00B7 ' + data.multiplier + 'x'}</span>`;
        if (data.win) elx.classList.add('is-celebrate');
    }

    // -------------------------------------------------------------- animation
    async function animate(slug, data, host) {
        host.innerHTML = '';
        if (slug === 'crash') return animateCrash(data, host);
        if (slug === 'plinko') return animatePlinko(data, host);
        if (slug === 'slots') return animateSlots(data, host);
        if (slug === 'coinflip') return animateCoin(data, host);
        if (slug === 'roulette') return animateRoulette(data, host);
        if (slug === 'wheel') return animateWheel(data, host);
        if (slug === 'keno') return animateKeno(data, host);
        if (slug === 'dragon_tiger') return animateDragonTiger(data, host);
        if (slug === 'baccarat') return animateBaccarat(data, host);
        if (slug === 'sic_bo') return animateSicBo(data, host);
        if (slug === 'rps') return animateRps(data, host);
        if (slug === 'dice') return animateDice(data, host);
        if (slug === 'limbo') return animateLimbo(data, host);
        const big = el('div', 'casino-big');
        host.append(big);
        return countTo(big, data.multiplier ?? 0, 700, 'x');
    }

    function countTo(node, target, ms, suffix) {
        return new Promise((resolve) => {
            const start = performance.now();
            const step = (now) => {
                const p = Math.min(1, (now - start) / ms);
                node.textContent = (target * (0.2 + 0.8 * p)).toFixed(2) + (suffix || '');
                if (p < 1) requestAnimationFrame(step);
                else { node.textContent = Number(target).toFixed(2) + (suffix || ''); resolve(); }
            };
            requestAnimationFrame(step);
        });
    }

    function wait(ms) { return new Promise(r => setTimeout(r, ms)); }

    const DIE_FACES = ['\u2680', '\u2681', '\u2682', '\u2683', '\u2684', '\u2685'];
    function dieFace(n) { return DIE_FACES[((Math.floor(Number(n)) - 1) % 6 + 6) % 6]; }

    /** A playing card with the rank and suit split so the suit can be coloured. */
    function cardNode(label, extraClass) {
        const text = String(label || '');
        const suit = text.slice(-1);
        const rank = text.slice(0, -1) || text;
        const red = suit === '\u2665' || suit === '\u2666';
        const card = el('div', 'casino-card' + (red ? ' is-red' : '') + (extraClass ? ' ' + extraClass : ''));
        card.innerHTML = `<span class="casino-card-rank">${rank}</span><span class="casino-card-suit">${suit}</span>`;
        return card;
    }

    function resultBadge(text, tone) {
        const badge = el('div', 'casino-anim-badge' + (tone ? ' is-' + tone : ''));
        badge.textContent = text;
        return badge;
    }

    function animateDice(data, host) {
        const r = data.result || {};
        const wrap = el('div', 'casino-dice-wrap');
        const die = el('div', 'casino-die3d', dieFace(1));
        const bar = el('div', 'casino-bar');
        const fill = el('div', 'casino-bar-fill');
        const marker = el('div', 'casino-bar-marker');
        marker.style.left = r.target + '%';
        bar.append(fill, marker);
        const big = el('div', 'casino-big', '0.00');
        wrap.append(die, big, bar);
        host.append(wrap);
        die.classList.add('is-rolling');
        const spin = setInterval(() => {
            die.textContent = dieFace(1 + Math.floor(Math.random() * 6));
        }, 90);
        return countTo(big, r.roll, 900, '').then(() => {
            clearInterval(spin);
            die.classList.remove('is-rolling');
            die.textContent = dieFace((Math.floor(r.roll) % 6) + 1);
            die.classList.toggle('is-win', !!r.win);
            die.classList.toggle('is-loss', !r.win);
            fill.style.width = Math.max(0, Math.min(100, r.roll)) + '%';
            fill.classList.toggle('is-win', r.win);
            wrap.append(resultBadge(r.win ? `Rolled ${r.roll} · under ${r.target}` : `Rolled ${r.roll} · needed under ${r.target}`, r.win ? 'win' : 'loss'));
        });
    }

    function animateLimbo(data, host) {
        const r = data.result || {};
        const target = Number(r.target) || 2;
        const shown = r.win ? target : Math.max(1.01, target * 0.35);
        const wrap = el('div', 'casino-limbo');
        const track = el('div', 'casino-limbo-track');
        const line = el('div', 'casino-limbo-target');
        line.style.bottom = '78%';
        line.dataset.label = `${target.toFixed(2)}x`;
        const rocket = el('div', 'casino-rocket', '\u{1F680}');
        const big = el('div', 'casino-big', '1.00x');
        track.append(line, rocket);
        wrap.append(track, big);
        host.append(wrap);
        return countTo(big, shown, 1400, 'x').then(() => {
            rocket.style.bottom = (r.win ? 78 : 18) + '%';
            rocket.classList.toggle('is-crashed', !r.win);
            wrap.append(resultBadge(r.win ? `Reached ${target.toFixed(2)}x` : `Stopped below ${target.toFixed(2)}x`, r.win ? 'win' : 'loss'));
        });
    }

    function animateCoin(data, host) {
        const coin = el('div', 'casino-coin', '$');
        host.append(coin);
        coin.classList.add('is-flipping');
        return wait(1000).then(() => {
            coin.classList.remove('is-flipping');
            coin.textContent = data.result?.coin === 'heads' ? 'HEADS' : 'TAILS';
            coin.classList.toggle('is-win', data.win);
            host.append(resultBadge(data.win ? 'Correct call' : 'Wrong side', data.win ? 'win' : 'loss'));
        });
    }

    const SLOT_SYMS = ['\u{1F352}', '\u{1F34B}', '\u{1F34A}', '\u{1F349}', '\u{2B50}', '7\u{FE0F}\u{20E3}', '\u{1F48E}'];
    function animateSlots(data, host) {
        const result = data.result.reels;
        const CELL = 88, LAND = 24, CELLS = 28;
        const machine = el('div', 'slot-machine' + (data.win ? ' is-win' : ''));
        const payline = el('div', 'slot-payline');
        const reels = result.map((sym) => {
            const reel = el('div', 'slot-reel');
            const strip = el('div', 'slot-strip');
            for (let k = 0; k < CELLS; k += 1) {
                const s = k === LAND ? sym : SLOT_SYMS[Math.floor(Math.random() * SLOT_SYMS.length)];
                const cell = el('div', 'slot-cell', s);
                cell.style.height = CELL + 'px';
                strip.append(cell);
            }
            reel.append(strip);
            machine.append(reel);
            return { reel, strip };
        });
        machine.append(payline);
        host.append(machine);
        const durs = [1200, 1650, 2100];
        return new Promise((resolve) => {
            let done = 0;
            reels.forEach((rf, i) => {
                rf.reel.classList.add('is-spinning');
                void rf.reel.offsetWidth;
                rf.reel.style.transition = `transform ${durs[i]}ms cubic-bezier(.12,.75,.2,1)`;
                rf.strip.style.transform = `translateY(-${LAND * CELL}px)`;
                setTimeout(() => {
                    rf.reel.classList.remove('is-spinning');
                    rf.reel.classList.add('is-stopped');
                    done += 1;
                    if (done === reels.length) setTimeout(resolve, 250);
                }, durs[i] + 40);
            });
        });
    }

    function animateRoulette(data, host) {
        const r = data.result || {};
        const segs = 37;
        const RED = new Set([1, 3, 5, 7, 9, 12, 14, 16, 18, 19, 21, 23, 25, 27, 30, 32, 34, 36]);
        const wheel = el('div', 'casino-wheel roulette-wheel');
        const stops = [];
        for (let i = 0; i < segs; i += 1) {
            const col = i === 0 ? '#10b981' : RED.has(i) ? '#dc2626' : '#0b1020';
            stops.push(`${col} ${(360 / segs) * i}deg ${(360 / segs) * (i + 1)}deg`);
        }
        wheel.style.background = `conic-gradient(${stops.join(',')})`;
        const pointer = el('div', 'casino-wheel-pointer');
        const ball = el('div', 'casino-ball');
        const wrap = el('div', 'casino-roulette');
        wrap.append(wheel, pointer, ball);
        host.append(wrap);
        void wheel.offsetWidth;
        const seg = 360 / segs;
        const targetAngle = 360 * 6 + (360 - r.spin * seg);
        wheel.style.transform = `rotate(${targetAngle}deg)`;
        ball.style.setProperty('--ball-angle', `${360 * 5}deg`);
        const color = r.spin === 0 ? 'green' : RED.has(r.spin) ? 'red' : 'black';
        return wait(3200).then(() => {
            wrap.append(resultBadge(`${r.spin} ${color}`, color));
        });
    }

    // ------------------------------------------------- auto roulette (live rounds)
    const AR_RED = new Set([1, 3, 5, 7, 9, 12, 14, 16, 18, 19, 21, 23, 25, 27, 30, 32, 34, 36]);
    function arColor(n) { return n === 0 ? 'green' : AR_RED.has(n) ? 'red' : 'black'; }

    function renderAutoRoulette(root, m) {
        const wrap = el('div', 'casino-game-page casino-ar');
        wrap.innerHTML =
            `<div class="casino-game-top">` +
            `<button type="button" class="casino-fair-btn" id="ar-fair-btn"><span class="casino-fair-btn-icon" aria-hidden="true">&#127919;</span><span>Provably fair</span></button>` +
            `<a class="casino-back" href="/casino/originals">&larr; Back to lobby</a>` +
            `<div class="casino-game-heading"><span class="casino-game-art">${GAME_ART.auto_roulette}</span>` +
            `<div><h1>${m.name}</h1><p>${m.desc}</p></div></div></div>` +
            `<div class="casino-roundbar">` +
            `<span class="casino-round-num">Round <strong id="ar-round">&mdash;</strong></span>` +
            `<span class="ar-phase" id="ar-phase">Connecting&hellip;</span>` +
            `<span class="ar-countdown" id="ar-countdown">--</span>` +
            `<span class="ar-players" id="ar-players"></span></div>` +
            `<div class="casino-stage"><div class="casino-stage-inner">` +
            `<div class="casino-visual ar-visual" id="ar-visual">` +
            `<div class="casino-roulette"><div class="casino-wheel roulette-wheel" id="ar-wheel"></div>` +
            `<div class="casino-wheel-pointer"></div><div class="casino-ball" id="ar-ball"></div></div>` +
            `<div class="ar-result" id="ar-result"></div></div>` +
            `<div class="casino-controls">` +
            `<div class="casino-bet"><label>Bet amount (USD)</label>` +
            `<div class="casino-bet-wrap"><input class="casino-bet-input" id="ar-amount" type="number" min="0.1" step="0.1" value="1.00">` +
            `<button class="casino-chip" id="ar-half" type="button">&frac12;</button>` +
            `<button class="casino-chip" id="ar-dbl" type="button">2x</button>` +
            `<button class="casino-chip" id="ar-max" type="button">Max</button></div></div>` +
            `<div class="casino-params"><label>Place your bet</label><div class="casino-roulette-board" id="ar-board"></div></div>` +
            `<button class="casino-play" id="ar-play" type="button"><span class="casino-play-label">Place bet</span></button>` +
            `<div class="ar-recent" id="ar-recent"></div>` +
            `</div></div></div>`;
        root.append(wrap);

        const wheel = wrap.querySelector('#ar-wheel');
        const ball = wrap.querySelector('#ar-ball');
        const RED = AR_RED;
        const segs = 37;
        wheel.style.background = `conic-gradient(${Array.from({ length: segs }, (_, i) => {
            const col = i === 0 ? '#10b981' : RED.has(i) ? '#dc2626' : '#0b1020';
            return `${col} ${(360 / segs) * i}deg ${(360 / segs) * (i + 1)}deg`;
        }).join(',')})`;

        const sel = { pick: 'color', value: 'red' };
        const board = wrap.querySelector('#ar-board');
        const cells = [];
        const zero = el('button', 'casino-rb-zero', '0'); zero.type = 'button';
        zero.addEventListener('click', () => { sel.pick = 'number'; sel.value = '0'; mark(zero); });
        board.append(zero);
        const grid = el('div', 'casino-rb-grid');
        for (let n = 1; n <= 36; n += 1) {
            const b = el('button', 'casino-rb-cell ' + (RED.has(n) ? 'is-red' : 'is-black'), String(n));
            b.type = 'button';
            b.addEventListener('click', () => { sel.pick = 'number'; sel.value = String(n); mark(b); });
            grid.append(b); cells.push(b);
        }
        board.append(grid);
        const outside = el('div', 'casino-rb-outside');
        const mk = (label, pick, val) => { const b = el('button', 'casino-rb-out', label); b.type = 'button'; b.addEventListener('click', () => { sel.pick = pick; sel.value = val; mark(b); }); outside.append(b); return b; };
        mk('RED', 'color', 'red'); mk('BLACK', 'color', 'black'); mk('EVEN', 'parity', 'even'); mk('ODD', 'parity', 'odd');
        board.append(outside);
        function mark(active) { [...cells, zero, ...outside.children].forEach((x) => x.classList.remove('is-on')); active.classList.add('is-on'); }
        mark(outside.children[0]);

        const amountEl = wrap.querySelector('#ar-amount');
        wrap.querySelector('#ar-half').addEventListener('click', () => { amountEl.value = (Math.max(0.1, Number(amountEl.value) / 2)).toFixed(2); });
        wrap.querySelector('#ar-dbl').addEventListener('click', () => { amountEl.value = (Number(amountEl.value) * 2).toFixed(2); });
        wrap.querySelector('#ar-max').addEventListener('click', () => { amountEl.value = Math.max(0.1, state.balance).toFixed(2); });
        wrap.querySelector('#ar-fair-btn').addEventListener('click', () => { window.location.href = '/fairness'; });

        const playBtn = wrap.querySelector('#ar-play');
        const phaseEl = wrap.querySelector('#ar-phase');
        const countdownEl = wrap.querySelector('#ar-countdown');
        const roundEl = wrap.querySelector('#ar-round');
        const playersEl = wrap.querySelector('#ar-players');
        const resultEl = wrap.querySelector('#ar-result');
        const recentEl = wrap.querySelector('#ar-recent');

        let closesAt = 0;
        let endsAt = 0;
        let phase = 'connecting';
        let lastRoundId = null;
        let animatedRound = null;
        let busy = false;

        function paintRecent(recent) {
            recentEl.innerHTML = '';
            (recent || []).slice(0, 14).forEach((r) => {
                const chip = el('span', 'ar-recent-chip ' + arColor(r.number), String(r.number));
                recentEl.append(chip);
            });
        }

        function updateCountdown() {
            const now = Date.now();
            if (phase === 'betting') {
                const ms = Math.max(0, closesAt - now);
                countdownEl.textContent = `Bets close in ${Math.ceil(ms / 1000)}s`;
                countdownEl.className = 'ar-countdown ' + (ms <= 5000 ? 'is-urgent' : '');
                playBtn.disabled = busy || ms <= 0;
            } else if (phase === 'spinning') {
                const ms = Math.max(0, endsAt - now);
                countdownEl.textContent = `Next round in ${Math.ceil(ms / 1000)}s`;
                countdownEl.className = 'ar-countdown';
                playBtn.disabled = true;
            } else {
                countdownEl.textContent = '--';
                playBtn.disabled = true;
            }
        }

        async function spinTo(number) {
            const seg = 360 / segs;
            const target = 360 * 6 + (360 - number * seg);
            const ballTarget = 360 * 5; // ends at the pointer (top) where the winning pocket is
            wheel.style.transition = 'none';
            ball.style.transition = 'none';
            wheel.style.transform = 'rotate(0deg)';
            ball.style.setProperty('--ball-angle', '0deg');
            void wheel.offsetWidth;
            wheel.style.transition = 'transform 4.2s cubic-bezier(.17,.67,.12,1)';
            ball.style.transition = 'transform 4.2s cubic-bezier(.17,.67,.12,1)';
            wheel.style.transform = `rotate(${target}deg)`;
            ball.style.setProperty('--ball-angle', `${ballTarget}deg`);
            await wait(4300);
            resultEl.className = 'ar-result is-' + arColor(number);
            resultEl.innerHTML = `<span class="ar-result-num">${number}</span><span class="ar-result-color">${arColor(number)}</span>`;
        }

        async function poll() {
            if (!token()) { phaseEl.textContent = 'Sign in to play'; playBtn.disabled = true; return; }
            try {
                const s = await api('/api/user/casino/auto-roulette');
                state.balance = s.balance ?? state.balance;
                setBalance(state.balance);
                if (typeof window.refreshBalance === 'function') window.refreshBalance({ silent: true });
                roundEl.textContent = String(s.roundId);
                playersEl.textContent = s.players ? `${s.players} playing` : '';
                paintRecent(s.recent);

                const newRound = s.roundId !== lastRoundId;
                if (newRound) {
                    lastRoundId = s.roundId;
                    resultEl.className = 'ar-result';
                    resultEl.innerHTML = '';
                    wheel.style.transition = 'none';
                    ball.style.transition = 'none';
                    wheel.style.transform = 'rotate(0deg)';
                    ball.style.setProperty('--ball-angle', '0deg');
                }

                phase = s.phase;
                closesAt = Date.now() + s.closesInMs;
                endsAt = Date.now() + s.endsInMs;
                phaseEl.textContent = phase === 'betting' ? 'Betting open' : phase === 'spinning' ? 'Spinning' : 'Settling';
                phaseEl.className = 'ar-phase is-' + phase;

                if (phase === 'spinning' && s.resultNumber != null && animatedRound !== s.roundId) {
                    animatedRound = s.roundId;
                    await spinTo(s.resultNumber);
                }
                updateCountdown();
            } catch (err) {
                phaseEl.textContent = 'Reconnecting';
            }
        }

        playBtn.addEventListener('click', async () => {
            if (busy || phase !== 'betting') return;
            const amount = Number(amountEl.value);
            if (!Number.isFinite(amount) || amount < 0.1) { toast('Enter a valid bet.', 'error'); return; }
            if (amount > state.balance) { toast('Insufficient balance.', 'error'); return; }
            busy = true;
            playBtn.classList.add('is-loading');
            try {
                const res = await api('/api/user/casino/auto-roulette/bet', {
                    method: 'POST',
                    body: JSON.stringify({ amount, pick: sel.pick, value: sel.value })
                });
                state.balance = res.balance;
                setBalance(res.balance);
                toast(`Bet placed \u00B7 ${money(amount)}`, 'success');
                await poll();
            } catch (err) {
                toast(err.message || 'Bet failed.', 'error');
                await poll();
            } finally {
                busy = false;
                playBtn.classList.remove('is-loading');
                updateCountdown();
            }
        });

        poll();
        setInterval(poll, 1000);
        setInterval(updateCountdown, 200);
    }

    function animateWheel(data, host) {
        const segs = 16;
        const colors = ['#10b981', '#0b1020', '#22d3ee', '#0b1020'];
        const wheel = el('div', 'casino-wheel');
        wheel.style.background = `conic-gradient(${Array.from({ length: segs }, (_, i) => `${colors[i % colors.length]} ${(360 / segs) * i}deg ${(360 / segs) * (i + 1)}deg`).join(',')})`;
        const pointer = el('div', 'casino-wheel-pointer');
        const wrap = el('div', 'casino-roulette');
        wrap.append(wheel, pointer);
        host.append(wrap);
        void wheel.offsetWidth;
        const seg = 360 / segs;
        const idx = data.result?.segment ?? 0;
        const target = 360 * 6 + (360 - idx * seg);
        wheel.style.transform = `rotate(${target}deg)`;
        return wait(2800).then(() => {
            wrap.append(resultBadge(`${data.multiplier}x · segment ${idx}`, data.win ? 'win' : 'loss'));
        });
    }

    function animateCrash(data, host) {
        const canvas = el('canvas', 'casino-canvas'); canvas.width = 420; canvas.height = 220;
        host.append(canvas);
        const ctx = canvas.getContext('2d');
        const r = data.result || {};
        const crash = Math.max(1, Number(r.crash) || 1);
        const auto = Number(r.auto) || 0;
        // A 1000x crash would leave the chart after two pixels. The chart caps its axis at
        // 10x and the actual value is still printed in the corner and in the result line.
        const cap = Math.min(crash, 10);
        return new Promise((resolve) => {
            let p = 0;
            const draw = () => {
                p = Math.min(1, p + 0.018);
                const w = canvas.width;
                const h = canvas.height;
                const pad = 22;
                ctx.clearRect(0, 0, w, h);
                ctx.strokeStyle = 'rgba(148,163,184,0.18)'; ctx.lineWidth = 1;
                for (let x = pad; x <= w - pad; x += 42) { ctx.beginPath(); ctx.moveTo(x, pad); ctx.lineTo(x, h - pad); ctx.stroke(); }
                for (let y = pad; y <= h - pad; y += 42) { ctx.beginPath(); ctx.moveTo(pad, y); ctx.lineTo(w - pad, y); ctx.stroke(); }

                const mult = 1 + (cap - 1) * p;
                const x = pad + p * (w - pad * 2);
                const y = h - pad - (h - pad * 2) * ((mult - 1) / Math.max(1, cap - 1));
                const grad = ctx.createLinearGradient(pad, h - pad, w - pad, pad);
                grad.addColorStop(0, '#10b981'); grad.addColorStop(1, '#a7f3d0');
                ctx.strokeStyle = grad; ctx.lineWidth = 4;
                ctx.beginPath(); ctx.moveTo(pad, h - pad); ctx.lineTo(x, y); ctx.stroke();
                ctx.lineTo(x, h - pad); ctx.lineTo(pad, h - pad); ctx.closePath();
                ctx.fillStyle = 'rgba(16,185,129,0.12)'; ctx.fill();
                ctx.fillStyle = '#10b981'; ctx.beginPath(); ctx.arc(x, y, 5, 0, Math.PI * 2); ctx.fill();

                if (auto > 1 && auto <= cap) {
                    const ay = h - pad - (h - pad * 2) * ((auto - 1) / Math.max(1, cap - 1));
                    ctx.save();
                    ctx.setLineDash([5, 5]);
                    ctx.strokeStyle = 'rgba(56,189,248,0.85)'; ctx.lineWidth = 1.5;
                    ctx.beginPath(); ctx.moveTo(pad, ay); ctx.lineTo(w - pad, ay); ctx.stroke();
                    ctx.restore();
                    ctx.fillStyle = '#38bdf8'; ctx.font = 'bold 12px sans-serif';
                    ctx.fillText(`auto ${auto.toFixed(2)}x`, pad + 4, Math.max(pad + 12, ay - 6));
                }

                ctx.fillStyle = '#e2e8f0'; ctx.font = 'bold 20px sans-serif';
                ctx.fillText(mult.toFixed(2) + 'x', pad + 4, pad + 20);
                if (p < 1) requestAnimationFrame(draw);
                else {
                    ctx.fillStyle = data.win ? '#34d399' : '#ef4444';
                    ctx.font = 'bold 18px sans-serif';
                    ctx.fillText(data.win ? `CASHED OUT @ ${auto.toFixed(2)}x` : `CRASH @ ${crash.toFixed(2)}x`, pad + 4, pad + 46);
                    resolve();
                }
            };
            draw();
        });
    }

    function animatePlinko(data, host) {
        const canvas = el('canvas', 'casino-canvas'); canvas.width = 420; canvas.height = 290;
        host.append(canvas);
        const ctx = canvas.getContext('2d');
        const r = data.result || {};
        const rows = r.rows || 12;
        const bucket = r.bucket || 0;
        const table = (window.HoodbitsFairness && window.HoodbitsFairness.plinkoTable)
            ? window.HoodbitsFairness.plinkoTable(rows)
            : [];
        const W = canvas.width;
        const padX = 34;
        const top = 24;
        const rowH = 15;
        const pegGap = (W - padX * 2) / rows;
        const center = W / 2;

        const pegs = [];
        for (let row = 0; row < rows; row += 1) {
            for (let c = 0; c <= row; c += 1) {
                pegs.push({ x: center + (c - row / 2) * pegGap, y: top + row * rowH });
            }
        }

        // Spread the known number of right-moves evenly across the rows so the ball
        // visibly bounces peg to peg and still lands in the correct bucket.
        const points = [{ x: center, y: 6 }];
        let rights = 0;
        for (let row = 0; row < rows; row += 1) {
            const nextRights = Math.round(((row + 1) * bucket) / rows);
            if (nextRights > rights) rights = nextRights;
            points.push({ x: center + (2 * rights - (row + 1)) * (pegGap / 2), y: top + row * rowH });
        }
        points.push({ x: center + (2 * bucket - rows) * (pegGap / 2), y: top + rows * rowH + 18 });

        return new Promise((resolve) => {
            let p = 0;
            const draw = () => {
                p = Math.min(1, p + 0.014);
                ctx.clearRect(0, 0, W, canvas.height);
                ctx.fillStyle = 'rgba(148,163,184,0.65)';
                pegs.forEach((pg) => { ctx.beginPath(); ctx.arc(pg.x, pg.y, 2.6, 0, Math.PI * 2); ctx.fill(); });

                const travelled = p * (points.length - 1);
                const i = Math.min(points.length - 2, Math.floor(travelled));
                const t = travelled - i;
                const a = points[i];
                const b = points[i + 1];
                const x = a.x + (b.x - a.x) * t;
                const y = a.y + (b.y - a.y) * t;
                ctx.fillStyle = 'rgba(34,211,238,0.28)';
                ctx.beginPath(); ctx.arc(x, y, 10, 0, Math.PI * 2); ctx.fill();
                ctx.fillStyle = '#22d3ee';
                ctx.beginPath(); ctx.arc(x, y, 6, 0, Math.PI * 2); ctx.fill();

                const by = top + rows * rowH + 30;
                const bw = (W - padX * 2) / (rows + 1);
                for (let bIdx = 0; bIdx <= rows; bIdx += 1) {
                    const bx = padX + bIdx * bw;
                    const win = bIdx === bucket && p >= 1;
                    ctx.fillStyle = win ? (r.win ? '#10b981' : '#ef4444') : 'rgba(71,85,105,0.85)';
                    ctx.fillRect(bx + 1, by, bw - 2, 22);
                    ctx.fillStyle = '#e2e8f0';
                    ctx.font = 'bold 8px sans-serif';
                    ctx.textAlign = 'center';
                    ctx.fillText(table[bIdx] != null ? `${table[bIdx]}x` : '', bx + bw / 2, by + 14);
                }
                ctx.textAlign = 'left';

                if (p < 1) requestAnimationFrame(draw);
                else {
                    host.append(resultBadge(`Bucket ${bucket} · ${r.multiplier}x`, r.push ? 'push' : r.win ? 'win' : 'loss'));
                    resolve();
                }
            };
            draw();
        });
    }

    function animateKeno(data, host) {
        const r = data.result || {};
        const drawn = new Set(r.drawn || []);
        const picks = new Set(r.picks || []);
        const wrap = el('div', 'casino-keno-board');
        const cells = [];
        for (let n = 1; n <= 80; n += 1) {
            const c = el('div', 'casino-keno-cell', String(n));
            if (picks.has(n)) c.classList.add('is-pick');
            wrap.append(c); cells.push({ n, c });
        }
        host.append(wrap);
        const order = [...drawn];
        return new Promise((resolve) => {
            let i = 0;
            const iv = setInterval(() => {
                if (i >= order.length) { clearInterval(iv); resolve(); return; }
                const cell = cells.find((x) => x.n === order[i]);
                if (cell) { cell.c.classList.add('is-draw'); if (picks.has(cell.n)) cell.c.classList.add('is-hit'); }
                i += 1;
            }, 120);
        });
    }

    function animateDragonTiger(data, host) {
        const r = data.result || {};
        const wrap = el('div', 'casino-dt');
        const d = cardNode(r.dragon || '?', 'dragon');
        const t = cardNode(r.tiger || '?', 'tiger');
        wrap.append(d, el('div', 'casino-dt-vs', 'VS'), t);
        host.append(wrap);
        return wait(800).then(() => {
            d.classList.toggle('is-win', r.win && r.bet === 'dragon');
            t.classList.toggle('is-win', r.win && r.bet === 'tiger');
            if (r.win && r.bet === 'tie') { d.classList.add('is-tie'); t.classList.add('is-tie'); }
            const outcome = r.dragonRank > r.tigerRank ? 'Dragon' : r.tigerRank > r.dragonRank ? 'Tiger' : 'Tie';
            wrap.append(resultBadge(`${outcome} · ${r.dragon} vs ${r.tiger}`, r.win ? 'win' : r.bet === 'tie' && outcome === 'Tie' ? 'win' : 'loss'));
        });
    }

    function animateBaccarat(data, host) {
        const r = data.result || {};
        const wrap = el('div', 'casino-baccarat');
        const hand = (name, cards, total) => {
            const box = el('div', 'casino-baccarat-hand ' + name);
            box.append(el('span', 'casino-hand-label', name === 'player' ? 'Player' : 'Banker'));
            const row = el('div', 'casino-hand-cards');
            (cards || []).forEach((c) => row.append(cardNode(c)));
            box.append(row, el('span', 'casino-hand-total', String(total)));
            return box;
        };
        const ph = hand('player', r.playerHand, r.playerTotal);
        const bh = hand('banker', r.bankerHand, r.bankerTotal);
        wrap.append(ph, bh);
        host.append(wrap);
        return wait(600).then(() => {
            if (r.outcome === 'player') ph.classList.add('is-win');
            else if (r.outcome === 'banker') bh.classList.add('is-win');
            else { ph.classList.add('is-tie'); bh.classList.add('is-tie'); }
            wrap.append(resultBadge(`${r.outcome} · ${r.playerTotal}–${r.bankerTotal}`, r.win ? 'win' : 'loss'));
        });
    }

    function animateSicBo(data, host) {
        const r = data.result || {};
        const wrap = el('div', 'casino-sicbo');
        const dice = el('div', 'casino-sicbo-dice');
        (r.dice || []).forEach((n) => dice.append(el('span', 'casino-die-face', dieFace(n))));
        wrap.append(dice, el('div', 'casino-sicbo-sum', `Total ${r.sum}`));
        host.append(wrap);
        return wait(500).then(() => {
            wrap.append(resultBadge(`${(r.dice || []).join(' + ')} = ${r.sum}`, r.win ? 'win' : 'loss'));
        });
    }

    const RPS_ICONS = { rock: '\u270A', paper: '\u270B', scissors: '\u270C' };
    function animateRps(data, host) {
        const r = data.result || {};
        const wrap = el('div', 'casino-rps casino-rps-anim');
        const you = el('div', 'casino-rps-choice you is-shooting', '\u2753');
        const cpu = el('div', 'casino-rps-choice cpu is-shooting', '\u2753');
        const youLabel = el('span', 'casino-rps-label', 'Rock\u2026');
        const cpuLabel = el('span', 'casino-rps-label', 'Rock\u2026');
        you.append(youLabel);
        cpu.append(cpuLabel);
        const countdown = el('div', 'casino-rps-countdown', 'Rock\u2026');
        wrap.append(you, el('div', 'casino-rps-vs', 'VS'), cpu, countdown);
        host.append(wrap);

        const steps = ['Rock\u2026', 'Paper\u2026', 'Scissors\u2026', 'Shoot!'];
        let i = 0;
        const step = () => {
            countdown.textContent = steps[i];
            countdown.classList.add('is-pop');
            setTimeout(() => countdown.classList.remove('is-pop'), 200);
            i += 1;
            if (i < steps.length) { setTimeout(step, 450); return; }
            // Reveal both hands.
            you.classList.remove('is-shooting');
            cpu.classList.remove('is-shooting');
            you.firstChild.textContent = RPS_ICONS[r.pick] || '\u2753';
            cpu.firstChild.textContent = RPS_ICONS[r.cpu] || '\u2753';
            youLabel.textContent = r.pick || '';
            cpuLabel.textContent = r.cpu || '';
            you.classList.add('is-reveal');
            cpu.classList.add('is-reveal');
            countdown.textContent = '';
            setTimeout(() => {
                if (r.outcome === 'win') you.classList.add('is-win');
                else if (r.outcome === 'lose') cpu.classList.add('is-win');
                else { you.classList.add('is-tie'); cpu.classList.add('is-tie'); }
                wrap.append(resultBadge(r.outcome === 'win' ? 'You win' : r.outcome === 'tie' ? 'Tie \u00B7 stake returned' : 'CPU wins', r.outcome === 'win' ? 'win' : r.outcome === 'tie' ? 'push' : 'loss'));
            }, 350);
        };
        setTimeout(step, 300);
        return wait(2600);
    }

    // -------------------------------------------------------------- live bets
    let liveBetsTimer = null;
    let liveBetsActiveTab = 'all-bets';

    function initLiveBets() {
        const tabs = document.getElementById('live-bets-tabs');
        if (!tabs) return;
        tabs.addEventListener('click', (e) => {
            const btn = e.target.closest('.casino-live-tab');
            if (!btn) return;
            const tab = btn.dataset.tab;
            if (tab === liveBetsActiveTab) return;
            tabs.querySelectorAll('.casino-live-tab').forEach((b) => {
                b.classList.toggle('is-active', b === btn);
                b.setAttribute('aria-selected', b === btn);
            });
            liveBetsActiveTab = tab;
            fetchLiveBets(tab);
        });
        fetchLiveBets('all-bets');
        if (liveBetsTimer) clearInterval(liveBetsTimer);
        liveBetsTimer = setInterval(() => fetchLiveBets(liveBetsActiveTab), 15000);
    }

    async function fetchLiveBets(tab) {
        const body = document.getElementById('live-bets-body');
        if (!body) return;
        try {
            const res = await api(`/api/casino/live-bets?tab=${tab}&limit=20`);
            renderLiveBets(body, res.bets || []);
        } catch {
            body.innerHTML = '<tr><td colspan="6" class="casino-empty">Could not load live bets.</td></tr>';
        }
    }

    function renderLiveBets(body, bets) {
        body.innerHTML = '';
        for (const bet of bets) {
            const row = document.createElement('tr');
            const isWin = Number(bet.multiplier) > 1;
            const gameIcon = GAME_META[bet.game]?.icon || '\u{1F3B2}';
            const betNum = bet.betNumber != null ? `#${bet.betNumber}` : '&mdash;';
            row.innerHTML =
                `<td class="casino-live-betnum">${betNum}</td>` +
                `<td class="casino-live-game"><span class="casino-live-game-icon">${gameIcon}</span><span>${bet.game}</span></td>` +
                `<td class="casino-live-player">${escapeHtml(bet.player)}</td>` +
                `<td class="casino-live-bet">${money(bet.bet)}</td>` +
                `<td class="casino-live-multiplier ${isWin ? 'is-win' : 'is-loss'}">${Number(bet.multiplier).toFixed(2)}x</td>` +
                `<td class="casino-live-payout ${isWin ? 'is-win' : ''}">${money(bet.payout)}</td>`;
            body.append(row);
        }
    }

    function refreshLiveBets() {
        fetchLiveBets(liveBetsActiveTab);
    }

    function escapeHtml(text) {
        const div = document.createElement('div');
        div.textContent = text;
        return div.innerHTML;
    }

    async function loadHistory() {
        const list = document.getElementById('casino-history-list');
        if (!list) return;
        if (!token()) { list.innerHTML = '<div class="casino-empty">Sign in to see your plays.</div>'; return; }
        try {
            const data = await api('/api/user/casino/history');
            const items = data.history || [];
            if (!items.length) { list.innerHTML = '<div class="casino-empty">No plays yet.</div>'; return; }
            list.innerHTML = '';
            for (const h of items.slice(0, 12)) {
                const g = GAME_META[h.game] || { name: h.game, icon: '\u{1F3B2}' };
                const row = el('div', 'casino-hist-row');
                const betNum = h.betNumber != null ? `#${h.betNumber} ` : '';
                row.innerHTML = `<span class="casino-hist-game">${g.icon} ${g.name}</span>` +
                    `<span class="casino-hist-bet">${betNum}${money(h.bet)}</span>` +
                    `<span class="casino-hist-res ${h.win ? 'is-win' : 'is-loss'}">${h.win ? '+' : ''}${money(h.payout - h.bet)}</span>`;
                list.append(row);
            }
        } catch {
            list.innerHTML = '<div class="casino-empty">Could not load plays.</div>';
        }
    }

    async function init() {
        const root = document.getElementById('casino-root');
        if (!root) return;
        const slug = currentGame();

        if (slug) {
            const verdict = await fastStatusCheck();
            if (verdict && verdict.restricted) {
                toast(verdict.message, 'warning');
                window.location.replace('/casino/originals');
                return;
            }
        }

        try {
            if (window.accountState && Number.isFinite(window.accountState.balance)) {
                state.balance = window.accountState.balance;
            } else if (token()) {
                const bal = await api('/api/user/balance');
                state.balance = Number(bal.balance ?? 0);
            }
        } catch {
            state.balance = window.accountState?.balance ?? 0;
        }
        if (slug) {
            renderGame(root, slug);
        } else {
            renderLobby(root);
        }
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();