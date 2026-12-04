/* Provably-fair crypto casino.
   One script, two modes, decided by the path:
     /            -> lobby (grid of games, each links to /games/<slug>)
     /games/<slug> -> a single game, full page
   After every settled bet the header + cashier balance are refreshed live through
   window.refreshBalance(), so the money figure is never stale. */
(function () {
    'use strict';

    const TOKEN_KEY = 'offerNetworkSessionToken';
    const state = { balance: 0, busy: false };

    const GAME_META = {
        dice: { name: 'Dice', icon: '🎲', desc: 'Roll under your target.', grad: 'linear-gradient(135deg,#0f2027,#203a43,#2c5364)' },
        coinflip: { name: 'Coinflip', icon: '🪙', desc: 'Heads or tails.', grad: 'linear-gradient(135deg,#3a1c0b,#7a3b12,#b5651d)' },
        limbo: { name: 'Limbo', icon: '🚀', desc: 'Pick a target multiplier.', grad: 'linear-gradient(135deg,#1a0b3a,#3b1c7a,#5b2bb5)' },
        crash: { name: 'Crash', icon: '📈', desc: 'Cash out before the crash.', grad: 'linear-gradient(135deg,#0b1d2a,#123a52,#1c5a7a)' },
        plinko: { name: 'Plinko', icon: '🔻', desc: 'Drop a ball, hit a multiplier.', grad: 'linear-gradient(135deg,#2a0b1a,#5b1c3a,#8a2b5b)' },
        slots: { name: 'Slots', icon: '🎰', desc: 'Match 3 symbols to win.', grad: 'linear-gradient(135deg,#0b2a1a,#1c5b34,#2b8a4a)' },
        roulette: { name: 'Roulette', icon: '🎡', desc: 'Number, colour or parity.', grad: 'linear-gradient(135deg,#2a1c0b,#5b3a1c,#8a5b2b)' },
        wheel: { name: 'Wheel', icon: '🎯', desc: 'Spin for a multiplier.', grad: 'linear-gradient(135deg,#0b1a2a,#1c3a5b,#2b5b8a)' },
        keno: { name: 'Keno', icon: '🔢', desc: 'Pick numbers, match the draw.', grad: 'linear-gradient(135deg,#0b1a2a,#123a5b,#1c5b8a)' },
        dragon_tiger: { name: 'Dragon Tiger', icon: '🐉', desc: 'Dragon, Tiger or Tie.', grad: 'linear-gradient(135deg,#2a0b0b,#5b1c1c,#8a2b2b)' },
        sic_bo: { name: 'Sic Bo', icon: '🎲', desc: 'Three dice, big or small.', grad: 'linear-gradient(135deg,#0b2a1a,#1c5b3a,#2b8a5b)' },
        baccarat: { name: 'Baccarat', icon: '🃏', desc: 'Player, Banker or Tie.', grad: 'linear-gradient(135deg,#1a0b2a,#3b1c5b,#5b2b8a)' },
        rps: { name: 'Rock Paper Scissors', icon: '✂️', desc: 'Best of one, winner takes 1.97×.', grad: 'linear-gradient(135deg,#0b1a1a,#1c5b5b,#2b8a8a)' }
    };
    const ORDER = Object.keys(GAME_META);

    // Original, hoodbit-style 3D game thumbnails (inline SVG, crisp at any size).
    const GAME_ART = {
        dice: `<svg viewBox="0 0 120 120" role="img" aria-label="Dice">
            <defs><linearGradient id="d1" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#fff"/><stop offset="1" stop-color="#c7d2fe"/></linearGradient>
            <linearGradient id="d2" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#34d399"/><stop offset="1" stop-color="#059669"/></linearGradient></defs>
            <g transform="rotate(-14 44 50)"><rect x="18" y="24" width="52" height="52" rx="12" fill="url(#d1)" stroke="#a5b4fc" stroke-width="2"/>
            <g fill="#4338ca"><circle cx="31" cy="37" r="4"/><circle cx="57" cy="63" r="4"/><circle cx="44" cy="50" r="4"/></g></g>
            <g transform="rotate(12 82 78)"><rect x="56" y="52" width="48" height="48" rx="11" fill="url(#d2)" stroke="#065f46" stroke-width="2"/>
            <g fill="#053b2e"><circle cx="68" cy="64" r="3.6"/><circle cx="80" cy="64" r="3.6"/><circle cx="92" cy="64" r="3.6"/><circle cx="68" cy="88" r="3.6"/><circle cx="92" cy="88" r="3.6"/></g></g>
        </svg>`,
        coinflip: `<svg viewBox="0 0 120 120" role="img" aria-label="Coinflip">
            <defs><linearGradient id="c1" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#fef3c7"/><stop offset=".5" stop-color="#fbbf24"/><stop offset="1" stop-color="#d97706"/></linearGradient></defs>
            <circle cx="60" cy="62" r="40" fill="url(#c1)" stroke="#b45309" stroke-width="3"/>
            <circle cx="60" cy="62" r="31" fill="none" stroke="#b45309" stroke-width="2" opacity=".6"/>
            <text x="60" y="78" font-size="46" font-weight="900" text-anchor="middle" fill="#92400e" font-family="sans-serif">$</text>
            <ellipse cx="46" cy="42" rx="14" ry="7" fill="#fff" opacity=".45" transform="rotate(-30 46 42)"/>
        </svg>`,
        limbo: `<svg viewBox="0 0 120 120" role="img" aria-label="Limbo">
            <defs><linearGradient id="l1" x1="0" y1="1" x2="0" y2="0"><stop offset="0" stop-color="#8b5cf6"/><stop offset="1" stop-color="#c4b5fd"/></linearGradient></defs>
            <path d="M60 14 L70 44 L60 38 L50 44 Z" fill="#e9d5ff"/>
            <path d="M60 30 C78 46 78 74 60 96 C42 74 42 46 60 30 Z" fill="url(#l1)" stroke="#6d28d9" stroke-width="2"/>
            <circle cx="60" cy="60" r="8" fill="#0b1020" stroke="#c4b5fd" stroke-width="3"/>
            <path d="M52 92 L48 108 L60 100 L72 108 L68 92" fill="#f59e0b"/>
            <g fill="#fde68a"><circle cx="30" cy="34" r="2.5"/><circle cx="92" cy="44" r="2"/><circle cx="88" cy="26" r="1.6"/></g>
        </svg>`,
        crash: `<svg viewBox="0 0 120 120" role="img" aria-label="Crash">
            <defs><linearGradient id="cr1" x1="0" y1="1" x2="1" y2="0"><stop offset="0" stop-color="#10b981"/><stop offset="1" stop-color="#a7f3d0"/></linearGradient></defs>
            <path d="M14 100 L14 20" stroke="#334155" stroke-width="3"/><path d="M14 100 L108 100" stroke="#334155" stroke-width="3"/>
            <path d="M16 96 C40 90 52 70 66 54 C80 38 92 30 104 22" fill="none" stroke="url(#cr1)" stroke-width="5" stroke-linecap="round"/>
            <g transform="translate(96 14) rotate(35)"><path d="M0 0 L10 4 L0 8 L3 4 Z" fill="#f8fafc"/><rect x="-6" y="2" width="8" height="4" rx="2" fill="#f59e0b"/></g>
            <text x="70" y="80" font-size="20" font-weight="900" fill="#34d399" font-family="sans-serif">2.4×</text>
        </svg>`,
        plinko: `<svg viewBox="0 0 120 120" role="img" aria-label="Plinko">
            <g fill="#64748b"><circle cx="60" cy="26" r="3"/><circle cx="48" cy="42" r="3"/><circle cx="72" cy="42" r="3"/><circle cx="36" cy="58" r="3"/><circle cx="60" cy="58" r="3"/><circle cx="84" cy="58" r="3"/><circle cx="24" cy="74" r="3"/><circle cx="48" cy="74" r="3"/><circle cx="72" cy="74" r="3"/><circle cx="96" cy="74" r="3"/></g>
            <circle cx="60" cy="18" r="7" fill="#22d3ee"/>
            <g><rect x="18" y="92" width="14" height="16" rx="3" fill="#ef4444"/><rect x="38" y="92" width="14" height="16" rx="3" fill="#f59e0b"/><rect x="58" y="92" width="14" height="16" rx="3" fill="#10b981"/><rect x="78" y="92" width="14" height="16" rx="3" fill="#f59e0b"/><rect x="98" y="92" width="14" height="16" rx="3" fill="#ef4444"/></g>
        </svg>`,
        slots: `<svg viewBox="0 0 120 120" role="img" aria-label="Slots">
            <rect x="12" y="34" width="96" height="54" rx="10" fill="#0b1020" stroke="#10b981" stroke-width="3"/>
            <g><rect x="20" y="42" width="24" height="38" rx="5" fill="#f8fafc"/><rect x="48" y="42" width="24" height="38" rx="5" fill="#f8fafc"/><rect x="76" y="42" width="24" height="38" rx="5" fill="#f8fafc"/></g>
            <g font-size="26" font-weight="900" text-anchor="middle" font-family="sans-serif"><text x="32" y="70" fill="#dc2626">7</text><text x="60" y="70" fill="#dc2626">7</text><text x="88" y="70" fill="#dc2626">7</text></g>
            <circle cx="60" cy="26" r="6" fill="#fbbf24"/>
        </svg>`,
        roulette: `<svg viewBox="0 0 120 120" role="img" aria-label="Roulette">
            <circle cx="60" cy="60" r="44" fill="#0b1020" stroke="#b45309" stroke-width="4"/>
            <g>
            <path d="M60 60 L60 16 A44 44 0 0 1 104 60 Z" fill="#dc2626"/>
            <path d="M60 60 L104 60 A44 44 0 0 1 60 104 Z" fill="#0b1020"/>
            <path d="M60 60 L60 104 A44 44 0 0 1 16 60 Z" fill="#dc2626"/>
            <path d="M60 60 L16 60 A44 44 0 0 1 60 16 Z" fill="#0b1020"/>
            </g>
            <circle cx="60" cy="60" r="16" fill="#065f46" stroke="#fbbf24" stroke-width="2"/>
            <circle cx="60" cy="60" r="4" fill="#fbbf24"/>
            <circle cx="88" cy="34" r="5" fill="#f8fafc"/>
        </svg>`,
        wheel: `<svg viewBox="0 0 120 120" role="img" aria-label="Wheel">
            <g>
            <path d="M60 60 L60 12 A48 48 0 0 1 108 60 Z" fill="#10b981"/>
            <path d="M60 60 L108 60 A48 48 0 0 1 60 108 Z" fill="#3b82f6"/>
            <path d="M60 60 L60 108 A48 48 0 0 1 12 60 Z" fill="#8b5cf6"/>
            <path d="M60 60 L12 60 A48 48 0 0 1 60 12 Z" fill="#f59e0b"/>
            </g>
            <circle cx="60" cy="60" r="14" fill="#0b1020" stroke="#f8fafc" stroke-width="3"/>
            <path d="M60 6 L54 22 L66 22 Z" fill="#f8fafc"/>
        </svg>`,
        keno: `<svg viewBox="0 0 120 120" role="img" aria-label="Keno">
            <rect x="12" y="12" width="96" height="96" rx="12" fill="#0b1020" stroke="#1c5b8a" stroke-width="3"/>
            <g font-family="sans-serif" font-weight="800" font-size="15" text-anchor="middle">
            <g fill="#e2e8f0"><text x="30" y="40">7</text><text x="60" y="40">12</text><text x="90" y="40">23</text>
            <text x="30" y="70">34</text><text x="60" y="70">45</text><text x="90" y="70">56</text></g>
            <g fill="#0b1020"><circle cx="30" cy="34" r="12" fill="#1c5b8a"/><circle cx="60" cy="64" r="12" fill="#1c5b8a"/></g>
            <g fill="#34d399"><text x="30" y="40">7</text><text x="60" y="70">45</text></g>
            <text x="30" y="100">68</text><text x="60" y="100">72</text><text x="90" y="100">80</text></g>
        </svg>`,
        dragon_tiger: `<svg viewBox="0 0 120 120" role="img" aria-label="Dragon Tiger">
            <g transform="rotate(-10 40 60)"><rect x="14" y="30" width="44" height="62" rx="7" fill="#0b1020" stroke="#ef4444" stroke-width="3"/>
            <text x="36" y="72" font-size="30" text-anchor="middle" font-family="sans-serif">🐉</text></g>
            <g transform="rotate(10 82 60)"><rect x="62" y="30" width="44" height="62" rx="7" fill="#0b1020" stroke="#f59e0b" stroke-width="3"/>
            <text x="84" y="72" font-size="30" text-anchor="middle" font-family="sans-serif">🐯</text></g>
            <text x="60" y="64" font-size="20" font-weight="900" text-anchor="middle" fill="#f8fafc" font-family="sans-serif">VS</text>
        </svg>`,
        sic_bo: `<svg viewBox="0 0 120 120" role="img" aria-label="Sic Bo">
            <g><rect x="16" y="52" width="40" height="40" rx="8" fill="#f8fafc" stroke="#1c5b3a" stroke-width="2"/>
            <g fill="#0b1020"><circle cx="28" cy="64" r="4"/><circle cx="44" cy="80" r="4"/><circle cx="36" cy="72" r="4"/></g></g>
            <g><rect x="42" y="30" width="40" height="40" rx="8" fill="#f8fafc" stroke="#1c5b3a" stroke-width="2"/>
            <g fill="#0b1020"><circle cx="54" cy="42" r="4"/><circle cx="70" cy="58" r="4"/></g></g>
            <g><rect x="68" y="54" width="40" height="40" rx="8" fill="#f8fafc" stroke="#1c5b3a" stroke-width="2"/>
            <g fill="#ef4444"><circle cx="80" cy="66" r="4"/><circle cx="96" cy="66" r="4"/><circle cx="88" cy="82" r="4"/></g></g>
        </svg>`,
        baccarat: `<svg viewBox="0 0 120 120" role="img" aria-label="Baccarat">
            <g transform="rotate(-8 40 60)"><rect x="14" y="28" width="46" height="64" rx="7" fill="#f8fafc" stroke="#5b2b8a" stroke-width="3"/>
            <text x="37" y="58" font-size="20" font-weight="900" text-anchor="middle" fill="#dc2626" font-family="sans-serif">A</text>
            <text x="37" y="82" font-size="22" text-anchor="middle" font-family="sans-serif">♥</text></g>
            <g transform="rotate(8 82 60)"><rect x="60" y="28" width="46" height="64" rx="7" fill="#0b1020" stroke="#5b2b8a" stroke-width="3"/>
            <text x="83" y="58" font-size="20" font-weight="900" text-anchor="middle" fill="#f8fafc" font-family="sans-serif">K</text>
            <text x="83" y="82" font-size="22" text-anchor="middle" font-family="sans-serif">♠</text></g>
        </svg>`,
        rps: `<svg viewBox="0 0 120 120" role="img" aria-label="Rock Paper Scissors">
            <text x="30" y="56" font-size="34" text-anchor="middle" font-family="sans-serif">✊</text>
            <text x="60" y="92" font-size="34" text-anchor="middle" font-family="sans-serif">✋</text>
            <text x="90" y="56" font-size="34" text-anchor="middle" font-family="sans-serif">✌️</text>
            <circle cx="60" cy="60" r="52" fill="none" stroke="#2b8a8a" stroke-width="2" stroke-dasharray="4 6"/>
        </svg>`
    };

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
        if (!res.ok) throw new Error(data.error || 'Request failed.');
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
        const m = window.location.pathname.match(/\/casino\/originals\/([a-z]+)/i);
        const slug = m ? m[1].toLowerCase() : '';
        return GAME_META[slug] ? slug : null;
    }

    /**
     * Fast account-status check run before a game is painted.
     *
     * A restricted account (frozen / under investigation / banned) must not reach a
     * game, so this reads the cached status once and, if the account is not active,
     * warns in a toast and sends the visitor back to the lobby. Resolves to the
     * status string ('active' when clear) or null when the check could not run, in
     * which case the caller lets the page render and the API stays the authority.
     */
    async function fastStatusCheck() {
        if (!token()) return 'signed_out';
        try {
            const res = await fetch('/api/user/account-status', {
                headers: { Authorization: `Bearer ${token()}` }
            });
            const data = await res.json().catch(() => ({}));
            if (res.status === 403) {
                // Banned: the middleware answers 403 AccountDisabled with a message.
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
            '<span class="casino-eyebrow">RewardZone Originals · Provably fair</span>' +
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
                `<span class="casino-tile-play">Play now <span aria-hidden="true">›</span></span>`;
            grid.append(card);
        }
        wrap.append(grid);

        const hist = el('section', 'casino-history');
        hist.innerHTML = '<span class="casino-history-title">Recent plays</span><div id="casino-history-list" class="casino-history-list">Loading…</div>';
        wrap.append(hist);

        root.append(wrap);
        loadHistory();
    }

    // -------------------------------------------------------------- single game
    function renderGame(root, slug) {
        const m = GAME_META[slug];
        root.innerHTML = '';
        const wrap = el('div', 'casino-game-page');

        const top = el('div', 'casino-game-top');
        top.innerHTML =
            `<a class="casino-back" href="/casino/originals">‹ Back to lobby</a>` +
            `<div class="casino-game-heading"><span class="casino-game-art">${GAME_ART[slug]}</span>` +
            `<div><h1>${m.name}</h1><p>${m.desc}</p></div></div>` +
            `<div class="casino-game-balance"><span>Balance</span><strong id="casino-balance">${money(state.balance)}</strong></div>`;
        wrap.append(top);

        const stage = el('div', 'casino-stage');
        stage.append(buildStage(slug));
        wrap.append(stage);

        const hist = el('div', 'casino-history');
        hist.innerHTML = '<span class="casino-history-title">Your recent plays</span><div id="casino-history-list" class="casino-history-list">Loading…</div>';
        wrap.append(hist);

        root.append(wrap);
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
        const half = el('button', 'casino-chip', '½'); half.type = 'button';
        const dbl = el('button', 'casino-chip', '2×'); dbl.type = 'button';
        const maxBtn = el('button', 'casino-chip', 'Max'); maxBtn.type = 'button';
        half.addEventListener('click', () => { betInput.value = (Math.max(0.1, Number(betInput.value) / 2)).toFixed(2); });
        dbl.addEventListener('click', () => { betInput.value = (Number(betInput.value) * 2).toFixed(2); });
        maxBtn.addEventListener('click', () => { betInput.value = Math.max(0.1, state.balance).toFixed(2); });
        betWrap.append(half, dbl, maxBtn);
        betRow.append(el('label', null, 'Bet amount (USD)'), betWrap);
        controls.append(betRow);

        const params = el('div', 'casino-params');
        controls.append(params);

        const play = el('button', 'casino-play', 'Play');
        play.type = 'button';
        controls.append(play);

        const result = el('div', 'casino-result', '');
        stage.append(canvasHost, controls, result);

        const bet = () => Number(betInput.value);

        if (slug === 'dice') {
            const t = el('input', 'casino-bet-input'); t.type = 'number'; t.min = '2'; t.max = '98'; t.value = '50';
            params.append(el('label', null, 'Target (2-98)'), t);
            play.addEventListener('click', () => doPlay(slug, { target: Number(t.value) }, bet, canvasHost, result, play));
        } else if (slug === 'coinflip') {
            const sel = el('select', 'casino-bet-input');
            sel.innerHTML = '<option value="heads">Heads</option><option value="tails">Tails</option>';
            params.append(el('label', null, 'Side'), sel);
            play.addEventListener('click', () => doPlay(slug, { side: sel.value }, bet, canvasHost, result, play));
        } else if (slug === 'limbo') {
            const t = el('input', 'casino-bet-input'); t.type = 'number'; t.min = '1.01'; t.step = '0.01'; t.value = '2.00';
            params.append(el('label', null, 'Target (×)'), t);
            play.addEventListener('click', () => doPlay(slug, { target: Number(t.value) }, bet, canvasHost, result, play));
        } else if (slug === 'crash') {
            const t = el('input', 'casino-bet-input'); t.type = 'number'; t.min = '1.01'; t.step = '0.01'; t.value = '2.00';
            params.append(el('label', null, 'Auto-cashout (×)'), t);
            play.addEventListener('click', () => doPlay(slug, { autoCashout: Number(t.value) }, bet, canvasHost, result, play));
        } else if (slug === 'plinko') {
            const sel = el('select', 'casino-bet-input');
            sel.innerHTML = '<option value="8">8 rows</option><option value="12" selected>12 rows</option><option value="16">16 rows</option>';
            params.append(el('label', null, 'Rows'), sel);
            play.addEventListener('click', () => doPlay(slug, { rows: Number(sel.value) }, bet, canvasHost, result, play));
        } else if (slug === 'slots') {
            play.addEventListener('click', () => doPlay(slug, {}, bet, canvasHost, result, play));
        } else if (slug === 'roulette') {
            const sel = el('select', 'casino-bet-input');
            sel.innerHTML = '<option value="color">Colour</option><option value="number">Number</option><option value="parity">Parity</option>';
            const extra = el('input', 'casino-bet-input'); extra.type = 'text'; extra.value = 'red'; extra.placeholder = 'red / black / 0-36 / even / odd';
            params.append(el('label', null, 'Pick type'), sel, el('label', null, 'Value'), extra);
            play.addEventListener('click', () => {
                const p = { pick: sel.value };
                if (sel.value === 'color') p.color = extra.value.trim();
                else if (sel.value === 'number') p.number = Number(extra.value.trim());
                else p.parity = extra.value.trim();
                doPlay(slug, p, bet, canvasHost, result, play);
            });
        } else if (slug === 'wheel') {
            play.addEventListener('click', () => doPlay(slug, {}, bet, canvasHost, result, play));
        } else if (slug === 'keno') {
            const wrapK = el('div', 'casino-keno');
            const grid = el('div', 'casino-keno-grid');
            const selected = new Set();
            for (let n = 1; n <= 80; n += 1) {
                const b = el('button', 'casino-keno-cell', String(n));
                b.type = 'button';
                b.addEventListener('click', () => {
                    if (selected.has(n)) { selected.delete(n); b.classList.remove('is-on'); }
                    else if (selected.size < 10) { selected.add(n); b.classList.add('is-on'); }
                    else { toast('Pick up to 10 numbers.', 'error'); }
                });
                grid.append(b);
            }
            wrapK.append(el('label', null, 'Pick 1-10 numbers'), grid);
            params.append(wrapK);
            play.addEventListener('click', () => {
                if (selected.size < 1) { toast('Pick at least one number.', 'error'); return; }
                doPlay(slug, { picks: [...selected].sort((a, b) => a - b) }, bet, canvasHost, result, play);
            });
        } else if (slug === 'dragon_tiger') {
            const sel = el('select', 'casino-bet-input');
            sel.innerHTML = '<option value="dragon">Dragon</option><option value="tiger">Tiger</option><option value="tie">Tie</option>';
            params.append(el('label', null, 'Bet'), sel);
            play.addEventListener('click', () => doPlay(slug, { bet: sel.value }, bet, canvasHost, result, play));
        } else if (slug === 'sic_bo') {
            const sel = el('select', 'casino-bet-input');
            sel.innerHTML = '<option value="big">Big (11-17)</option><option value="small">Small (4-10)</option><option value="any_triple">Any Triple</option>';
            params.append(el('label', null, 'Bet'), sel);
            play.addEventListener('click', () => doPlay(slug, { bet: sel.value }, bet, canvasHost, result, play));
        } else if (slug === 'baccarat') {
            const sel = el('select', 'casino-bet-input');
            sel.innerHTML = '<option value="player">Player</option><option value="banker">Banker</option><option value="tie">Tie</option>';
            params.append(el('label', null, 'Bet'), sel);
            play.addEventListener('click', () => doPlay(slug, { bet: sel.value }, bet, canvasHost, result, play));
        } else if (slug === 'rps') {
            const sel = el('select', 'casino-bet-input');
            sel.innerHTML = '<option value="rock">Rock</option><option value="paper">Paper</option><option value="scissors">Scissors</option>';
            params.append(el('label', null, 'Pick'), sel);
            play.addEventListener('click', () => doPlay(slug, { pick: sel.value }, bet, canvasHost, result, play));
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
        const original = playBtn.textContent;
        playBtn.textContent = 'Playing…';
        resultEl.textContent = '';
        resultEl.className = 'casino-result';
        try {
            const data = await api('/api/user/casino/play', {
                method: 'POST',
                body: JSON.stringify({ game: slug, bet: wager, params })
            });
            state.balance = data.balance;
            setBalance(data.balance);
            // Live balance sync: update the header cluster + cashier from the new figure.
            if (typeof window.refreshBalance === 'function') window.refreshBalance({ silent: true });
            await animate(slug, data, host);
            paintResult(resultEl, data);
            toast(data.win ? `Win ${money(data.payout)}` : 'No win', data.win ? 'success' : 'error');
            loadHistory();
        } catch (err) {
            toast(err.message || 'Play failed.', 'error');
            resultEl.textContent = err.message || 'Play failed.';
            resultEl.className = 'casino-result is-error';
        } finally {
            state.busy = false;
            playBtn.disabled = false;
            playBtn.textContent = original;
        }
    }

    function setBalance(v) {
        const n = document.getElementById('casino-balance');
        if (n) n.textContent = money(v);
        if (window.accountState) window.accountState.balance = v;
    }

    function paintResult(elx, data) {
        const r = data.result || {};
        const cls = data.push ? 'is-push' : data.win ? 'is-win' : 'is-loss';
        elx.className = 'casino-result ' + cls;
        let detail = '';
        if (r.roll != null) detail = `Rolled ${r.roll} vs ${r.target}`;
        else if (r.coin) detail = `Landed ${r.coin}`;
        else if (r.crash != null) detail = `Crashed at ${r.crash}×`;
        else if (r.bucket != null) detail = `Bucket ${r.bucket}`;
        else if (r.reels) detail = r.reels.join(' ');
        else if (r.spin != null && r.pick === 'number') detail = `Spin ${r.spin}`;
        else if (r.spin != null) detail = `Spin ${r.spin}`;
        else if (r.segment != null) detail = `Segment ${r.segment}`;
        else if (r.hit != null) detail = `Matched ${r.hit}/${r.need}`;
        else if (r.dragon) detail = `Dragon ${r.dragon} vs Tiger ${r.tiger}`;
        else if (r.playerTotal != null) detail = `Player ${r.playerTotal} vs Banker ${r.bankerTotal}`;
        else if (r.dice) detail = `Dice ${r.dice.join(' + ')} = ${r.sum}`;
        else if (r.cpu) detail = `${r.pick} vs ${r.cpu}`;
        const label = data.push ? 'Push' : data.win ? 'Win ' + money(data.payout) : 'No win';
        elx.innerHTML = `<strong>${label}</strong><span>${detail}${data.push ? '' : ' · ' + data.multiplier + '×'}</span>`;
    }

    // -------------------------------------------------------------- animation
    async function animate(slug, data, host) {
        host.innerHTML = '';
        if (slug === 'crash') return animateCrash(data, host);
        if (slug === 'plinko') return animatePlinko(data, host);
        if (slug === 'slots') return animateSlots(data, host);
        if (slug === 'coinflip') return animateCoin(data, host);
        if (slug === 'roulette' || slug === 'wheel') return animateWheel(data, host, slug);
        if (slug === 'keno') return animateKeno(data, host);
        if (slug === 'dragon_tiger') return animateDragonTiger(data, host);
        if (slug === 'baccarat') return animateBaccarat(data, host);
        if (slug === 'sic_bo') return animateSicBo(data, host);
        if (slug === 'rps') return animateRps(data, host);
        const big = el('div', 'casino-big');
        host.append(big);
        const target = data.result?.roll ?? data.result?.crash ?? data.multiplier ?? 0;
        return countTo(big, target, 700, slug === 'dice' ? '' : '×');
    }

    function countTo(node, target, ms, suffix) {
        return new Promise((resolve) => {
            const start = performance.now();
            const step = (now) => {
                const p = Math.min(1, (now - start) / ms);
                const val = target * (0.2 + 0.8 * p);
                node.textContent = val.toFixed(2) + (suffix || '');
                if (p < 1) requestAnimationFrame(step);
                else { node.textContent = Number(target).toFixed(2) + (suffix || ''); resolve(); }
            };
            requestAnimationFrame(step);
        });
    }

    function animateCoin(data, host) {
        const coin = el('div', 'casino-coin', '🪙');
        host.append(coin);
        coin.classList.add('is-flipping');
        return wait(900).then(() => { coin.classList.remove('is-flipping'); coin.textContent = data.result?.coin === 'heads' ? 'HEADS' : 'TAILS'; });
    }

    function animateSlots(data, host) {
        const row = el('div', 'casino-slots');
        const cells = [0, 1, 2].map(() => { const c = el('div', 'casino-reel', '❓'); row.append(c); return c; });
        host.append(row);
        const syms = ['🍒', '🍋', '🍊', '🍉', '⭐', '7️⃣', '💎'];
        let ticks = 0;
        const iv = setInterval(() => {
            cells.forEach((c) => { c.textContent = syms[Math.floor(Math.random() * syms.length)]; });
            ticks += 1;
            if (ticks > 12) { clearInterval(iv); cells.forEach((c, i) => { c.textContent = data.result.reels[i]; }); }
        }, 70);
        return wait(1100);
    }

    function animateWheel(data, host, slug) {
        const segs = slug === 'wheel' ? 16 : 37;
        const colors = slug === 'wheel' ? ['#10b981', '#0b1020', '#22d3ee', '#0b1020'] : ['#0e9f6e', '#ef4444', '#0b1020'];
        const wheel = el('div', 'casino-wheel');
        wheel.style.background = `conic-gradient(${Array.from({ length: segs }, (_, i) => `${colors[i % colors.length]} ${(360 / segs) * i}deg ${(360 / segs) * (i + 1)}deg`).join(',')})`;
        host.append(wheel);
        // Force reflow so the transition runs from 0 to the target rotation.
        void wheel.offsetWidth;
        const rot = 360 * 5 + Math.floor(Math.random() * 360);
        wheel.style.transform = `rotate(${rot}deg)`;
        return wait(2600);
    }

    function animateCrash(data, host) {
        const canvas = el('canvas', 'casino-canvas'); canvas.width = 360; canvas.height = 200;
        host.append(canvas);
        const ctx = canvas.getContext('2d');
        const crash = data.result?.crash ?? 1;
        return new Promise((resolve) => {
            let p = 0;
            const draw = () => {
                p += 0.02;
                const w = canvas.width, h = canvas.height;
                ctx.clearRect(0, 0, w, h);
                ctx.strokeStyle = '#1e293b'; ctx.lineWidth = 1;
                for (let x = 0; x < w; x += 40) { ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke(); }
                for (let y = 0; y < h; y += 40) { ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke(); }
                const mult = 1 + (crash - 1) * p;
                const x = p * (w - 20) + 10;
                const y = h - 20 - (h - 40) * p;
                ctx.strokeStyle = '#10b981'; ctx.lineWidth = 3;
                ctx.beginPath(); ctx.moveTo(10, h - 20); ctx.lineTo(x, y); ctx.stroke();
                ctx.fillStyle = '#10b981'; ctx.beginPath(); ctx.arc(x, y, 5, 0, Math.PI * 2); ctx.fill();
                ctx.fillStyle = '#e2e8f0'; ctx.font = 'bold 16px sans-serif';
                ctx.fillText(mult.toFixed(2) + '×', 14, 26);
                if (p < 1) requestAnimationFrame(draw);
                else { ctx.fillStyle = '#ef4444'; ctx.fillText('CRASH ' + crash.toFixed(2) + '×', 14, 50); resolve(); }
            };
            draw();
        });
    }

    function animatePlinko(data, host) {
        const canvas = el('canvas', 'casino-canvas'); canvas.width = 360; canvas.height = 220;
        host.append(canvas);
        const ctx = canvas.getContext('2d');
        const rows = data.result?.rows || 12;
        const bucket = data.result?.bucket || 0;
        return new Promise((resolve) => {
            const pegs = [];
            for (let r = 0; r < rows; r++) {
                for (let c = 0; c <= r; c++) pegs.push({ x: 40 + c * (280 / rows) + (r % 2) * (140 / rows), y: 20 + r * (160 / rows) });
            }
            let p = 0;
            const draw = () => {
                p += 0.03;
                ctx.clearRect(0, 0, 360, 220);
                ctx.fillStyle = '#334155';
                pegs.forEach((pg) => { ctx.beginPath(); ctx.arc(pg.x, pg.y, 2.5, 0, Math.PI * 2); ctx.fill(); });
                const bx = 40 + bucket * (280 / rows) + (rows % 2) * (140 / rows);
                const by = 20 + p * 180;
                const x = 40 + (bx - 40) * p;
                ctx.fillStyle = '#22d3ee'; ctx.beginPath(); ctx.arc(x, by, 6, 0, Math.PI * 2); ctx.fill();
                if (p < 1) requestAnimationFrame(draw); else resolve();
            };
            draw();
        });
    }

    function wait(ms) { return new Promise((r) => setTimeout(r, ms)); }

    const CARD_SUIT = { 0: '♠', 1: '♥', 2: '♦', 3: '♣' };
    function parseCard(label) {
        const m = label.match(/^(.+?)([♠♥♦♣])$/);
        return m ? { rank: m[1], suit: m[2] } : { rank: label, suit: '' };
    }
    function playingCard(label, hidden) {
        const c = el('div', 'casino-card' + (hidden ? ' is-back' : ''));
        if (hidden) { c.textContent = '🂠'; return c; }
        const p = parseCard(label);
        const red = p.suit === '♥' || p.suit === '♦';
        c.innerHTML = `<span class="casino-card-rank${red ? ' is-red' : ''}">${p.rank}</span><span class="casino-card-suit${red ? ' is-red' : ''}">${p.suit}</span>`;
        return c;
    }

    function animateKeno(data, host) {
        const r = data.result || {};
        const drawn = new Set(r.drawn || []);
        const picks = new Set(r.picks || []);
        const wrap = el('div', 'casino-keno-board');
        const cells = [];
        for (let n = 1; n <= 80; n += 1) {
            const c = el('div', 'casino-keno-cell');
            c.textContent = String(n);
            if (picks.has(n)) c.classList.add('is-pick');
            if (drawn.has(n)) c.classList.add('is-draw');
            if (picks.has(n) && drawn.has(n)) c.classList.add('is-hit');
            wrap.append(c);
            cells.push(c);
        }
        host.append(wrap);
        return wait(900);
    }

    function animateDragonTiger(data, host) {
        const r = data.result || {};
        const row = el('div', 'casino-cards');
        const col1 = el('div', 'casino-card-col'); col1.append(el('span', null, 'Dragon'), playingCard(r.dragon, true));
        const vs = el('div', 'casino-vs', 'VS');
        const col2 = el('div', 'casino-card-col'); col2.append(playingCard(r.tiger, true), el('span', null, 'Tiger'));
        row.append(col1, vs, col2);
        host.append(row);
        return wait(800).then(() => {
            col1.replaceChildren(el('span', null, 'Dragon'), playingCard(r.dragon, false));
            col2.replaceChildren(playingCard(r.tiger, false), el('span', null, 'Tiger'));
        });
    }

    function animateBaccarat(data, host) {
        const r = data.result || {};
        const row = el('div', 'casino-cards');
        const colP = el('div', 'casino-card-col');
        colP.append(el('span', null, `Player ${r.playerTotal}`));
        (r.playerHand || []).forEach((h) => colP.append(playingCard(h, false)));
        const vs = el('div', 'casino-vs', 'VS');
        const colB = el('div', 'casino-card-col');
        colB.append(el('span', null, `Banker ${r.bankerTotal}`));
        (r.bankerHand || []).forEach((h) => colB.append(playingCard(h, false)));
        row.append(colP, vs, colB);
        host.append(row);
        return wait(700);
    }

    function animateSicBo(data, host) {
        const r = data.result || {};
        const row = el('div', 'casino-dice');
        const dice = r.dice || [];
        const cells = [0, 1, 2].map((i) => { const d = el('div', 'casino-die', '⚀'); row.append(d); return d; });
        host.append(row);
        const faces = ['⚀', '⚁', '⚂', '⚃', '⚄', '⚅'];
        let ticks = 0;
        const iv = setInterval(() => {
            cells.forEach((c) => { c.textContent = faces[Math.floor(Math.random() * 6)]; });
            ticks += 1;
            if (ticks > 10) { clearInterval(iv); cells.forEach((c, i) => { c.textContent = faces[(dice[i] || 1) - 1]; }); }
        }, 80);
        return wait(1000);
    }

    function animateRps(data, host) {
        const r = data.result || {};
        const map = { rock: '✊', paper: '✋', scissors: '✌️' };
        const row = el('div', 'casino-rps');
        const you = el('div', 'casino-rps-side', `<span>You</span><strong>${map[r.pick] || '❔'}</strong>`);
        const vs = el('div', 'casino-vs', 'VS');
        const cpu = el('div', 'casino-rps-side', `<span>RewardZone</span><strong>❔</strong>`);
        row.append(you, vs, cpu);
        host.append(row);
        return wait(700).then(() => { cpu.innerHTML = `<span>RewardZone</span><strong>${map[r.cpu] || '❔'}</strong>`; });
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
                const g = GAME_META[h.game] || { name: h.game, icon: '🎲' };
                const row = el('div', 'casino-hist-row');
                row.innerHTML = `<span class="casino-hist-game">${g.icon} ${g.name}</span>` +
                    `<span class="casino-hist-bet">${money(h.bet)}</span>` +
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

        // A single game is gated: check the account status fast, before anything is
        // painted. A restricted visitor is warned and sent back to the lobby.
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
        if (slug) renderGame(root, slug);
        else renderLobby(root);
    }

    window.initCasino = init;
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
    else init();
})();