/* Provably-fair crypto casino.
   One script, two modes, decided by the path:
     /            -> lobby (grid of games, each links to /casino/originals/<slug>)
     /casino/originals/<slug> -> a single game, full page
   After every settled bet the header + cashier balance are refreshed live through
   window.refreshBalance(), so the money figure is never stale. */
(function () {
    'use strict';

    const TOKEN_KEY = 'hoodbitsCasinoSession';
    const CLIENT_SEED_KEY = 'hoodbitsClientSeed';
    const state = { balance: 0, busy: false, round: 0, commit: null };

    /**
     * The currency selected in the header. app.js owns the selection and its saved value; the
     * game reads it here so a round is staked from the same ledger the pill is showing.
     */
    function activeCurrency() {
        try {
            return String(window.getWalletCurrency?.() || 'USD').toUpperCase();
        } catch {
            return 'USD';
        }
    }

    function selectedCoin() {
        const code = activeCurrency();
        if (code === 'USD') return null;
        const coins = window.accountState?.coins;
        if (!Array.isArray(coins)) return null;
        return coins.find((coin) => String(coin.symbol || coin.code || '').toUpperCase() === code) || null;
    }

    /** What the player can stake, in the USD terms every table limit uses. */
    function playableBalance() {
        if (activeCurrency() === 'USD') {
            const cash = Number(window.accountState?.balance);
            return Number.isFinite(cash) ? cash : (Number.isFinite(state.balance) ? state.balance : 0);
        }
        const fiat = Number(selectedCoin()?.fiatAmount);
        return Number.isFinite(fiat) ? fiat : 0;
    }

    function currencyAmount(value) {
        const n = Number(value);
        if (!Number.isFinite(n)) return '0';
        return n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 8 });
    }

    // A game is a long-lived page, but the header can change currency while it is open. These
    // handlers let the bet panel follow the pill instead of asking for a reload.
    const currencyRepaintHandlers = new Set();
    function repaintCurrency() {
        state.balance = playableBalance();
        for (const paint of currencyRepaintHandlers) {
            try { paint(); } catch { /* a torn-down stage must not break the event */ }
        }
    }
    window.addEventListener('wallet:currency-changed', repaintCurrency);
    window.addEventListener('wallet:balance-changed', repaintCurrency);

    // The same numbers the server enforces (`src/services/casinoLimits.js`). They are written
    // here so the input can refuse a bet the server would refuse, instead of accepting it and
    // surfacing the refusal after the animation has already started. The server remains the
    // rule; this is the page agreeing with it.
    const MIN_BET = 0.1;
    const MAX_BET = 25000;
    const MAX_WIN = 250000;
    const BET_LIMITS_COPY = `Min $${MIN_BET.toFixed(2)} \u00B7 Max bet $${MAX_BET.toLocaleString('en-US')} \u00B7 Max win $${MAX_WIN.toLocaleString('en-US')}`;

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
        limbo: { name: 'Limbo', icon: '\u{1F4C8}', desc: 'Pick a target multiplier.', grad: 'linear-gradient(135deg,#1a0b3a,#3b1c7a,#5b2bb5)' },
        crash: { name: 'Crash', icon: '\u{1F680}', desc: 'Cash out before the crash.', grad: 'linear-gradient(135deg,#0b1d2a,#123a52,#1c5a7a)' },
        plinko: { name: 'Plinko', icon: '\u{1F53B}', desc: 'Drop a ball, hit a multiplier.', grad: 'linear-gradient(135deg,#2a0b1a,#5b1c3a,#8a2b5b)' },
        slots: { name: 'Slots', icon: '\u{1F3B0}', desc: 'Five reels. Ten paylines. Bandit bonus.', grad: 'linear-gradient(135deg,#3d0d20,#7a1f34,#c08a2e)' },
        roulette: { name: 'Roulette', icon: '\u{1F3A1}', desc: 'Number, colour or parity.', grad: 'linear-gradient(135deg,#2a1c0b,#5b3a1c,#8a5b2b)' },
        wheel: { name: 'Wheel', icon: '\u{1F3AF}', desc: 'Spin for a multiplier.', grad: 'linear-gradient(135deg,#0b1a2a,#1c3a5b,#2b5b8a)' },
        keno: { name: 'Keno', icon: '\u{1F522}', desc: 'Pick numbers, match the draw.', grad: 'linear-gradient(135deg,#0b1a2a,#123a5b,#1c5b8a)' },
        dragon_tiger: { name: 'Dragon Tiger', icon: '\u{1F409}', desc: 'Dragon, Tiger or Tie.', grad: 'linear-gradient(135deg,#2a0b0b,#5b1c1c,#8a2b2b)' },
        sic_bo: { name: 'Sic Bo', icon: '\u{1F3B2}', desc: 'Three dice, big or small.', grad: 'linear-gradient(135deg,#0b2a1a,#1c5b3a,#2b8a5b)' },
        baccarat: { name: 'Baccarat', icon: '\u{1F0CF}', desc: 'Player, Banker or Tie.', grad: 'linear-gradient(135deg,#1a0b2a,#3b1c5b,#5b2b8a)' },
        rps: { name: 'Rock Paper Scissors', icon: '\u{2702}\u{FE0F}', desc: 'Best of one, winner takes 1.97x.', grad: 'linear-gradient(135deg,#0b1a1a,#1c5b5b,#2b8a8a)' },
        blackjack: { name: 'Blackjack', icon: '\u2660\uFE0F', desc: 'Beat the dealer to 21. Hit, stand, double or split.', grad: 'linear-gradient(135deg,#081a11,#0d3d25,#17693f)' },
        auto_roulette: { name: 'Auto Roulette', icon: '\u{1F552}', desc: 'Live table. 15s to bet, then the wheel spins.', grad: 'linear-gradient(135deg,#2a1c0b,#5b3a1c,#8a5b2b)' },
        cross_road: { name: 'Cross the Road', icon: '\u{1F413}', desc: 'Cross lane by lane. Cash out before the traffic.', grad: 'linear-gradient(135deg,#2f2108,#5b3d0c,#9a6a10)' },
        slots_outlaw: { name: 'Outlaw Hoodies', icon: '\u{1F3F9}', desc: 'Revolvers, whiskey and dynamite. Outlaw wilds.', grad: 'linear-gradient(135deg,#10291a,#1c5230,#2c7a45)' },
        slots_candy: { name: 'Candyhood', icon: '\u{1F36C}', desc: 'Lollipops, candy bars and donuts. Sweet wilds.', grad: 'linear-gradient(135deg,#3a0f2a,#7a1f55,#c04a8a)' }
    };
    // The order the lobby shows them in. New games go next to their family rather than at the
    // end, so the grid reads as a catalogue instead of an append log. `slots_outlaw` and
    // `slots_candy` are themed slots that share the slots engine; their API keys are
    // `outlaw_hoodies` and `candyhood`.
    const ORDER = [
        'cross_road', 'dice', 'plinko', 'roulette', 'crash', 'wheel', 'blackjack', 'coinflip',
        'slots', 'slots_outlaw', 'slots_candy', 'baccarat', 'limbo', 'keno',
        'dragon_tiger', 'sic_bo', 'rps', 'auto_roulette'
    ];
    // The game key the API expects. Most slugs are the key; the themed slots are not.
    const GAME_API_KEY = { slots_outlaw: 'outlaw_hoodies', slots_candy: 'candyhood' };
    function apiGameFor(slug) { return GAME_API_KEY[slug] || slug; }
    // The reverse lookup. History and the live feed carry the API key, so a slug-only
    // lookup showed raw `outlaw_hoodies` / `candyhood` rows with the generic dice icon
    // next to a game the lobby calls "Outlaw Hoodies".
    const GAME_SLUG_BY_API = { outlaw_hoodies: 'slots_outlaw', candyhood: 'slots_candy' };
    function gameMeta(key) { return GAME_META[key] || GAME_META[GAME_SLUG_BY_API[key]] || {}; }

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
        </svg>`,
        cross_road: `<svg viewBox="0 0 120 120" role="img" aria-label="Cross the Road">
            <defs><linearGradient id="cr-road" x1="0" y1="0" x2="0" y2="1"><stop stop-color="#334155"/><stop offset="1" stop-color="#0f172a"/></linearGradient>
            <linearGradient id="cr-sky" x1="0" y1="0" x2="0" y2="1"><stop stop-color="#fbbf24" stop-opacity=".35"/><stop offset="1" stop-color="#78350f" stop-opacity="0"/></linearGradient></defs>
            <rect x="6" y="12" width="108" height="96" rx="14" fill="#0b1220" stroke="#334155" stroke-width="2"/>
            <rect x="6" y="12" width="108" height="96" rx="14" fill="url(#cr-sky)"/>
            <path d="M26 108 40 30h40l14 78z" fill="url(#cr-road)" stroke="#475569" stroke-width="2"/>
            <g stroke="#fcd34d" stroke-width="3" stroke-dasharray="7 8" opacity=".9"><path d="M60 104V34"/></g>
            <g stroke="#e2e8f0" stroke-width="1.4" opacity=".5"><path d="M34 58h12M74 58h12M30 78h14M76 78h14"/></g>
            <g transform="translate(26 84)">
                <ellipse cx="0" cy="16" rx="12" ry="3.5" fill="#000" opacity=".45"/>
                <path d="M-8 4c0-7 4-12 8-12s8 5 8 12v10H-8z" fill="#f8fafc" stroke="#cbd5e1" stroke-width="1.5"/>
                <circle cx="0" cy="-8" r="6.5" fill="#fef3c7" stroke="#f59e0b" stroke-width="1.5"/>
                <path d="M-1-15l3-6 3 6z" fill="#ef4444"/><path d="M5-10l6 2-5 3z" fill="#f97316"/>
                <circle cx="2" cy="-9" r="1.2" fill="#111"/><path d="M-5 2l4 6 4-6" fill="none" stroke="#f59e0b" stroke-width="1.6"/>
            </g>
            <g transform="translate(78 48)">
                <rect x="-15" y="-9" width="30" height="20" rx="6" fill="#dc2626" stroke="#fca5a5" stroke-width="1.5"/>
                <rect x="-8" y="-4" width="16" height="7" rx="2" fill="#7f1d1d"/>
                <circle cx="-9" cy="11" r="3" fill="#111827" stroke="#64748b" stroke-width="1.5"/>
                <circle cx="9" cy="11" r="3" fill="#111827" stroke="#64748b" stroke-width="1.5"/>
                <path d="M-15 0h-4" stroke="#fde047" stroke-width="2"/>
            </g>
            <g font-family="sans-serif" font-weight="900" font-size="7" fill="#fbbf24"><text x="100" y="24">2.8x</text><text x="100" y="34">9.2x</text></g>
        </svg>`,
        slots_outlaw: `<svg viewBox="0 0 120 120" role="img" aria-label="Outlaw Hoodies">
            <defs><linearGradient id="oh-cloak" x1="0" y1="0" x2="1" y2="1"><stop stop-color="#34d399"/><stop offset=".55" stop-color="#15803d"/><stop offset="1" stop-color="#052e16"/></linearGradient></defs>
            <ellipse cx="60" cy="106" rx="38" ry="7" fill="#020806" opacity=".5"/>
            <path d="M60 16c-22 6-32 26-31 48 1 18 8 30 13 38h36c5-8 12-20 13-38 1-22-9-42-31-48z" fill="url(#oh-cloak)" stroke="#6ee7b7" stroke-width="2"/>
            <path d="M38 52c6-14 16-22 22-22s16 8 22 22c-6 8-14 12-22 12s-16-4-22-12z" fill="#04130d"/>
            <g fill="#fde68a"><circle cx="52" cy="50" r="2.4"/><circle cx="68" cy="50" r="2.4"/></g>
            <path d="M54 60c4 3 8 3 12 0" fill="none" stroke="#6ee7b7" stroke-width="2" stroke-linecap="round"/>
            <path d="M44 72l-10 18M76 72l10 18" stroke="#fbbf24" stroke-width="3" stroke-linecap="round"/>
            <circle cx="88" cy="36" r="12" fill="#fbbf24" stroke="#fff3b0" stroke-width="2"/><text x="88" y="41" text-anchor="middle" font-size="13" font-weight="900" fill="#78350f" font-family="sans-serif">$</text>
        </svg>`,
        slots_candy: `<svg viewBox="0 0 120 120" role="img" aria-label="Candyhood">
            <defs><linearGradient id="ch-bg" x1="0" y1="0" x2="1" y2="1"><stop stop-color="#f9a8d4"/><stop offset=".5" stop-color="#ec4899"/><stop offset="1" stop-color="#7e22ce"/></linearGradient></defs>
            <ellipse cx="60" cy="106" rx="38" ry="7" fill="#2a0618" opacity=".5"/>
            <circle cx="60" cy="56" r="36" fill="url(#ch-bg)" stroke="#fbcfe8" stroke-width="2"/>
            <path d="M34 40c4-14 13-22 26-22s22 8 26 22c-6-4-15-6-26-6s-20 2-26 6z" fill="#fdf2f8" opacity=".8"/>
            <g fill="#4a044e"><circle cx="48" cy="52" r="4"/><circle cx="72" cy="52" r="4"/></g>
            <path d="M50 66c6 7 14 7 20 0" fill="none" stroke="#4a044e" stroke-width="3" stroke-linecap="round"/>
            <g><rect x="22" y="76" width="6" height="22" rx="3" fill="#fef3c7"/><circle cx="25" cy="74" r="9" fill="#f9a8d4" stroke="#fff" stroke-width="2"/><path d="M25 65v18M16 74h18" stroke="#fff" stroke-width="2"/></g>
            <g><rect x="92" y="76" width="6" height="22" rx="3" fill="#fef3c7"/><circle cx="95" cy="74" r="9" fill="#a78bfa" stroke="#fff" stroke-width="2"/><path d="M95 65v18M86 74h18" stroke="#fff" stroke-width="2"/></g>
        </svg>`,
        blackjack: `<svg viewBox="0 0 120 120" role="img" aria-label="Blackjack">
            <ellipse cx="61" cy="108" rx="43" ry="7" fill="#020806" opacity=".55"/>
            <g transform="rotate(-13 39 65)">
                <rect x="12" y="27" width="52" height="72" rx="9" fill="#f8fafc" stroke="#cbd5e1" stroke-width="2"/>
                <text x="22" y="46" fill="#0f172a" font-size="16" font-weight="900" font-family="sans-serif">A</text>
                <path d="M38 57c-11-13-22 5 0 20 22-15 11-33 0-20z" fill="#0f172a"/>
                <text x="22" y="92" fill="#0f172a" font-size="13" font-weight="900" font-family="sans-serif">A</text>
            </g>
            <g transform="rotate(9 79 63)">
                <rect x="57" y="23" width="52" height="72" rx="9" fill="#f8fafc" stroke="#cbd5e1" stroke-width="2"/>
                <text x="67" y="42" fill="#b91c1c" font-size="16" font-weight="900" font-family="sans-serif">K</text>
                <path d="M83 58c-12-14-23 5 0 21 23-16 12-35 0-21z" fill="#b91c1c"/>
                <text x="67" y="88" fill="#b91c1c" font-size="13" font-weight="900" font-family="sans-serif">K</text>
            </g>
            <circle cx="92" cy="26" r="16" fill="#16a34a" stroke="#86efac" stroke-width="2"/>
            <text x="92" y="31" text-anchor="middle" fill="#04130d" font-size="12" font-weight="900" font-family="sans-serif">21</text>
            <g><circle cx="25" cy="103" r="11" fill="#dc2626" stroke="#fca5a5" stroke-width="2"/><circle cx="48" cy="105" r="11" fill="#0f172a" stroke="#94a3b8" stroke-width="2"/><circle cx="71" cy="103" r="11" fill="#16a34a" stroke="#86efac" stroke-width="2"/></g>
        </svg>`
    };
    // Auto Roulette header art: a countdown clock beside the wheel, so it reads as
    // the live table rather than the same picture as single-player Roulette.
    GAME_ART.auto_roulette = `<svg viewBox="0 0 120 120" role="img" aria-label="Auto Roulette">
        <ellipse cx="60" cy="106" rx="43" ry="7" fill="#020806" opacity=".55"/>
        <rect x="8" y="20" width="104" height="80" rx="16" fill="#0d3b28" stroke="#34d399" stroke-width="2.5"/>
        <circle cx="40" cy="60" r="25" fill="#07130e" stroke="#f5cf72" stroke-width="4"/>
        <path d="M40 60V46M40 60l11 7" stroke="#e2e8f0" stroke-width="3.5" stroke-linecap="round"/>
        <circle cx="40" cy="60" r="3.5" fill="#34d399"/>
        <g transform="translate(82 61)"><circle r="20" fill="#1f2937" stroke="#fbbf24" stroke-width="3"/>
            <path d="M0 0 0-19a19 19 0 0 1 16 9z" fill="#dc2626"/>
            <path d="M0 0l16-10a19 19 0 0 1 2 14z" fill="#0f172a"/>
            <path d="M0 0l-18-1a19 19 0 0 1 8-16z" fill="#dc2626"/>
            <path d="M0 0l-10 16a19 19 0 0 1-8-17z" fill="#0f172a"/>
            <circle r="5" fill="#fbbf24"/>
        </g>
        <circle cx="82" cy="25" r="4" fill="#fbbf24"/>
    </svg>`;

    /**
     * Shared lobby artwork component.
     *
     * Slugs and titles come exclusively from GAME_META/ORDER. This function only
     * chooses a custom inline-SVG treatment for an existing catalog key, then
     * falls back to a distinct generic 3D emblem for future registry entries.
     */
    function GameCardArtwork(slug, name) {
        if (window.GameCardArtwork) {
            return window.GameCardArtwork(slug, name);
        }
        const key = String(slug || '').toLowerCase().replace(/[^a-z0-9]+/g, '-');
        const uid = `gc-${key || 'game'}-${key.length}`;
        const sparkles = `<g fill="#fff" opacity=".72"><circle cx="18" cy="24" r="1.4"/><circle cx="94" cy="18" r="1.2"/><circle cx="106" cy="66" r="1.6"/><circle cx="16" cy="82" r="1.1"/></g>`;
        let backdrop = 'linear-gradient(145deg,#1c3a78,#080d18)';

        let art = '';
        if (slug === 'roulette' || slug === 'auto_roulette') {
            backdrop = 'linear-gradient(145deg,#0b3b28,#061b13)';
            art = `<ellipse cx="64" cy="105" rx="43" ry="8" fill="#020806" opacity=".55"/>
                <g transform="translate(5 0) rotate(-10 60 58)">
                  <defs><linearGradient id="${uid}-wood" x1="0" y1="0" x2="1" y2="1"><stop stop-color="#9f6738"/><stop offset=".5" stop-color="#3d1e12"/><stop offset="1" stop-color="#160a07"/></linearGradient></defs>
                  <circle cx="60" cy="58" r="43" fill="url(#${uid}-wood)" stroke="#d6a45b" stroke-width="4"/>
                  <circle cx="60" cy="58" r="34" fill="#07130e" stroke="#f5cf72" stroke-width="2"/>
                  <g fill="#0e7a4c"><path d="M60 58V24a34 34 0 0 1 24 10z"/><path d="M60 58l24-24a34 34 0 0 1 10 24z"/></g>
                  <g fill="#b91c35"><path d="M60 58h34a34 34 0 0 1-10 24z"/><path d="M60 58l24 24a34 34 0 0 1-24 10z"/></g>
                  <g fill="#20252b"><path d="M60 58v34a34 34 0 0 1-24-10z"/><path d="M60 58L36 82a34 34 0 0 1-10-24z"/></g>
                  <g fill="#e7ecef"><circle cx="60" cy="24" r="2"/><circle cx="94" cy="58" r="2"/><circle cx="60" cy="92" r="2"/><circle cx="26" cy="58" r="2"/></g>
                  <circle cx="60" cy="58" r="13" fill="url(#${uid}-wood)" stroke="#dcae61" stroke-width="3"/><circle cx="60" cy="58" r="5" fill="#e8edf0"/>
                </g>
                <g transform="translate(70 76)"><ellipse cx="0" cy="25" rx="24" ry="7" fill="#020806" opacity=".45"/><g transform="rotate(-8)"><ellipse cx="-10" cy="10" rx="15" ry="7" fill="#101318" stroke="#e8edf0" stroke-width="2"/><ellipse cx="6" cy="18" rx="15" ry="7" fill="#b91c35" stroke="#f87171" stroke-width="2"/><ellipse cx="20" cy="8" rx="15" ry="7" fill="#198754" stroke="#34d399" stroke-width="2"/></g></g>`;
        } else if (slug === 'dice' || slug === 'sic_bo') {
            backdrop = 'linear-gradient(145deg,#381666,#16082b)';
            art = `<ellipse cx="61" cy="105" rx="44" ry="8" fill="#07030d" opacity=".5"/>
                <g transform="rotate(-12 46 54)">
                  <defs><linearGradient id="${uid}-d1" x1="0" y1="0" x2="1" y2="1"><stop stop-color="#f3efff"/><stop offset=".55" stop-color="#b7a3ee"/><stop offset="1" stop-color="#7351af"/></linearGradient></defs>
                  <rect x="19" y="24" width="54" height="54" rx="12" fill="url(#${uid}-d1)" stroke="#d8cff2" stroke-width="2"/>
                  <path d="M31 24h30l12 11H31z" fill="#fff" opacity=".38"/>
                  <g fill="#3d235f"><circle cx="33" cy="38" r="5"/><circle cx="59" cy="64" r="5"/><circle cx="46" cy="51" r="5"/></g>
                </g>
                <g transform="rotate(13 82 82)">
                  <defs><linearGradient id="${uid}-d2" x1="0" y1="0" x2="1" y2="1"><stop stop-color="#9b72dc"/><stop offset=".55" stop-color="#57349a"/><stop offset="1" stop-color="#281449"/></linearGradient></defs>
                  <rect x="58" y="57" width="48" height="48" rx="11" fill="url(#${uid}-d2)" stroke="#bba1e8" stroke-width="2"/>
                  <g fill="#2a1648"><circle cx="70" cy="69" r="4"/><circle cx="82" cy="69" r="4"/><circle cx="94" cy="69" r="4"/><circle cx="70" cy="93" r="4"/><circle cx="94" cy="93" r="4"/></g>
                </g>`;
        } else if (slug === 'coinflip') {
            backdrop = 'linear-gradient(145deg,#0d3b7a,#061836)';
            art = `<ellipse cx="60" cy="106" rx="40" ry="7" fill="#02091a" opacity=".5"/>
                <g fill="none" stroke="#78c9ff" stroke-width="5" stroke-linecap="round" opacity=".9"><path d="M24 55a38 38 0 0 1 61-20"/><path d="l-8-1 8-9"/></g>
                <g fill="none" stroke="#2e75c9" stroke-width="4" stroke-linecap="round" opacity=".8"><path d="M96 65a38 38 0 0 1-61 20"/><path d="l8 1-8 9"/></g>
                <g transform="rotate(-8 60 58)">
                  <defs><linearGradient id="${uid}-coin" x1="0" y1="0" x2="1" y2="1"><stop stop-color="#fff4a6"/><stop offset=".38" stop-color="#ffc83d"/><stop offset=".7" stop-color="#c98219"/><stop offset="1" stop-color="#6f4510"/></linearGradient></defs>
                  <ellipse cx="63" cy="60" rx="36" ry="43" fill="#7a5012"/><circle cx="57" cy="57" r="38" fill="url(#${uid}-coin)" stroke="#ffe79a" stroke-width="4"/><circle cx="57" cy="57" r="29" fill="none" stroke="#9c6417" stroke-width="2"/>
                  <path d="M49 77V38h12c10 0 16 5 16 13 0 6-4 10-10 12l12 14H66l-9-12v12z" fill="#8e5a12"/><path d="M57 45v25" stroke="#fff1a3" stroke-width="2" opacity=".7"/>
                </g>`;
        } else if (slug === 'limbo' || slug === 'crash') {
            backdrop = 'linear-gradient(145deg,#2a1259,#0d0720)';
            art = `<ellipse cx="64" cy="105" rx="38" ry="7" fill="#05010d" opacity=".55"/>
                <g transform="rotate(32 64 58)">
                  <defs><linearGradient id="${uid}-rocket" x1="0" y1="0" x2="1" y2="1"><stop stop-color="#f8fafc"/><stop offset=".5" stop-color="#b7c5df"/><stop offset="1" stop-color="#60708d"/></linearGradient><linearGradient id="${uid}-flame" x1="0" y1="0" x2="0" y2="1"><stop stop-color="#fff7a1"/><stop offset=".45" stop-color="#fb923c"/><stop offset="1" stop-color="#db2777"/></linearGradient></defs>
                  <path d="M50 83c-5 10-4 21 14 31 18-10 19-21 14-31z" fill="url(#${uid}-flame)" stroke="#fb7185" stroke-width="2"/>
                  <path d="M58 86c-2 7-1 13 6 18 7-5 8-11 6-18z" fill="#fff7cc"/>
                  <path d="M64 20c23 14 27 46 11 69H53C37 66 41 34 64 20z" fill="url(#${uid}-rocket)" stroke="#e2e8f0" stroke-width="2"/>
                  <circle cx="64" cy="53" r="12" fill="#17143a" stroke="#8be9fd" stroke-width="4"/><circle cx="64" cy="53" r="6" fill="#22d3ee"/>
                  <path d="M53 70l-18 15 22-2z" fill="#db2777"/><path d="M75 70l18 15-22-2z" fill="#db2777"/>
                </g><text x="95" y="28" text-anchor="middle" fill="#d7d2ff" font-size="13" font-weight="900" font-family="sans-serif">2.4×</text>`;
        } else if (slug === 'plinko') {
            backdrop = 'linear-gradient(145deg,#3a2210,#140c06)';
            art = `<g fill="#8aa0ad" stroke="#d7e2e8" stroke-width=".5"><circle cx="60" cy="23" r="4"/><circle cx="48" cy="39" r="4"/><circle cx="72" cy="39" r="4"/><circle cx="36" cy="55" r="4"/><circle cx="60" cy="55" r="4"/><circle cx="84" cy="55" r="4"/><circle cx="24" cy="71" r="4"/><circle cx="48" cy="71" r="4"/><circle cx="72" cy="71" r="4"/><circle cx="96" cy="71" r="4"/></g>
                <circle cx="60" cy="16" r="7" fill="#fde047" stroke="#fff7c2" stroke-width="2"/><path d="M60 16l-12 23 12 16-12 16" fill="none" stroke="#facc15" stroke-width="3" stroke-linecap="round" opacity=".7"/>
                <g stroke="#fff" stroke-opacity=".35" stroke-width="1"><rect x="12" y="88" width="18" height="22" rx="5" fill="#dc2626"/><rect x="32" y="88" width="18" height="22" rx="5" fill="#ea580c"/><rect x="52" y="88" width="18" height="22" rx="5" fill="#facc15"/><rect x="72" y="88" width="18" height="22" rx="5" fill="#22c55e"/><rect x="92" y="88" width="18" height="22" rx="5" fill="#16a34a"/></g>`;
        } else if (slug === 'wheel') {
            backdrop = 'linear-gradient(145deg,#1e3d14,#0b1a07)';
            art = `<ellipse cx="60" cy="106" rx="41" ry="7" fill="#030b02" opacity=".5"/><circle cx="60" cy="57" r="43" fill="#10240a" stroke="#f4cf62" stroke-width="5"/>
                <g><path d="M60 57V14a43 43 0 0 1 30 13z" fill="#ef4444"/><path d="M60 57l30-30a43 43 0 0 1 13 30z" fill="#22c55e"/><path d="M60 57h43a43 43 0 0 1-13 30z" fill="#3b82f6"/><path d="M60 57l30 30a43 43 0 0 1-30 13z" fill="#a855f7"/><path d="M60 57v43a43 43 0 0 1-30-13z" fill="#f59e0b"/><path d="M60 57L30 87a43 43 0 0 1-13-30z" fill="#eab308"/><path d="M60 57H17a43 43 0 0 1 13-30z" fill="#ec4899"/><path d="M60 57L30 27a43 43 0 0 1 30-13z" fill="#14b8a6"/></g>
                <circle cx="60" cy="57" r="12" fill="#f8fafc" stroke="#10240a" stroke-width="4"/><circle cx="60" cy="57" r="4" fill="#16a34a"/>
                <path d="M60 5l-9 15h18z" fill="#fff3af" stroke="#d4a72c" stroke-width="2"/>
                <g font-family="sans-serif" font-weight="900" font-size="9" text-anchor="middle"><rect x="18" y="96" width="23" height="15" rx="5" fill="#16a34a"/><text x="29.5" y="107" fill="#fff">2×</text><rect x="48" y="96" width="23" height="15" rx="5" fill="#2563eb"/><text x="59.5" y="107" fill="#fff">5×</text><rect x="78" y="96" width="23" height="15" rx="5" fill="#dc2626"/><text x="89.5" y="107" fill="#fff">50×</text></g>`;
        } else if (slug === 'slots') {
            backdrop = 'linear-gradient(145deg,#4b1146,#1a0619)';
            art = `<ellipse cx="60" cy="107" rx="43" ry="7" fill="#10030f" opacity=".55"/>
                <g transform="rotate(-2 60 58)"><defs><linearGradient id="${uid}-slot" x1="0" y1="0" x2="1" y2="1"><stop stop-color="#ffe777"/><stop offset=".5" stop-color="#f59e0b"/><stop offset="1" stop-color="#92400e"/></linearGradient></defs>
                  <rect x="16" y="31" width="88" height="64" rx="16" fill="url(#${uid}-slot)" stroke="#ffd978" stroke-width="3"/>
                  <rect x="24" y="39" width="72" height="44" rx="8" fill="#26091f" stroke="#6e254c" stroke-width="2"/>
                  <g><rect x="29" y="44" width="19" height="34" rx="5" fill="#fffaf0"/><rect x="51" y="44" width="19" height="34" rx="5" fill="#fffaf0"/><rect x="73" y="44" width="18" height="34" rx="5" fill="#fffaf0"/></g>
                  <g fill="#dc2626" font-family="sans-serif" font-size="25" font-weight="900" text-anchor="middle"><text x="38.5" y="70">7</text><text x="60.5" y="70">7</text><text x="82" y="70">7</text></g>
                  <circle cx="106" cy="63" r="7" fill="#dc2626" stroke="#fee2e2" stroke-width="2"/><rect x="102" y="70" width="8" height="18" rx="4" fill="#7c2d12"/>
                </g><g fill="#fde68a"><path d="M18 22l3 6 6 3-6 3-3 6-3-6-6-3 6-3z"/><path d="M104 18l2 5 5 2-5 2-2 5-2-5-5-2 5-2z"/></g>`;
        } else if (slug === 'baccarat' || slug === 'dragon_tiger') {
            backdrop = slug === 'baccarat' ? 'linear-gradient(145deg,#132a30,#091317)' : 'linear-gradient(145deg,#4a1118,#170608)';
            art = `<ellipse cx="61" cy="106" rx="42" ry="7" fill="#020607" opacity=".55"/>
                <g transform="rotate(-10 43 64)"><rect x="14" y="28" width="52" height="70" rx="9" fill="#fbfdff" stroke="#a8d5cf" stroke-width="2"/><text x="25" y="47" fill="#dc2626" font-size="16" font-weight="900" font-family="sans-serif">A</text><path d="M40 58c-11-13-22 5 0 19 22-14 11-32 0-19z" fill="#dc2626"/><text x="40" y="88" fill="#dc2626" font-size="15" text-anchor="middle" font-family="sans-serif">♥</text></g>
                <g transform="rotate(9 78 62)"><rect x="55" y="24" width="52" height="70" rx="9" fill="#f9fafb" stroke="#d3dce0" stroke-width="2"/><text x="66" y="43" fill="#111827" font-size="16" font-weight="900" font-family="sans-serif">K</text><path d="M81 61c-12-14-23 5 0 20 23-15 12-34 0-20z" fill="#111827"/><text x="81" y="85" fill="#111827" font-size="15" text-anchor="middle" font-family="sans-serif">♠</text></g>
                <g transform="translate(48 82)"><circle r="16" fill="#b91c1c" stroke="#fbbf24" stroke-width="3"/><circle r="10" fill="none" stroke="#fcd34d" stroke-width="2"/><text y="5" fill="#fff" font-size="12" font-weight="900" text-anchor="middle" font-family="sans-serif">$</text></g>`;
        } else if (slug === 'rps') {
            backdrop = 'linear-gradient(145deg,#155d64,#09171a)';
            art = `<ellipse cx="60" cy="108" rx="43" ry="7" fill="#061012" opacity=".5"/>
                <g transform="rotate(-12 35 70)"><rect x="12" y="48" width="44" height="44" rx="14" fill="#dbeafe" stroke="#93c5fd" stroke-width="3"/><text x="34" y="79" text-anchor="middle" font-size="34" font-family="sans-serif">✊</text></g>
                <g transform="translate(72 38) rotate(10)"><rect x="-20" y="-20" width="44" height="44" rx="14" fill="#fef3c7" stroke="#fde68a" stroke-width="3"/><text x="2" y="11" text-anchor="middle" font-size="34" font-family="sans-serif">✌</text></g>
                <g transform="translate(61 91) rotate(-4)"><rect x="-21" y="-18" width="42" height="36" rx="12" fill="#dcfce7" stroke="#86efac" stroke-width="3"/><text x="0" y="9" text-anchor="middle" font-size="26" font-family="sans-serif">VS</text></g>`;
        } else if (slug === 'keno') {
            backdrop = 'linear-gradient(145deg,#0b4d69,#071b29)';
            art = `<ellipse cx="60" cy="106" rx="42" ry="7" fill="#020b11" opacity=".5"/>
                <rect x="12" y="20" width="96" height="82" rx="13" fill="#102c44" stroke="#7dd3fc" stroke-width="2"/>
                <g><rect x="21" y="29" width="18" height="18" rx="6" fill="#1d4ed8"/><rect x="51" y="29" width="18" height="18" rx="6" fill="#334155"/><rect x="81" y="29" width="18" height="18" rx="6" fill="#0891b2"/><rect x="21" y="53" width="18" height="18" rx="6" fill="#334155"/><rect x="51" y="53" width="18" height="18" rx="6" fill="#10b981"/><rect x="81" y="53" width="18" height="18" rx="6" fill="#334155"/><rect x="21" y="77" width="18" height="18" rx="6" fill="#0891b2"/><rect x="51" y="77" width="18" height="18" rx="6" fill="#334155"/><rect x="81" y="77" width="18" height="18" rx="6" fill="#2563eb"/></g>
                <g fill="#fff" font-size="9" font-weight="900" text-anchor="middle" font-family="sans-serif"><text x="30" y="41">7</text><text x="60" y="41">12</text><text x="90" y="41">23</text><text x="60" y="65">45</text><text x="30" y="89">68</text><text x="90" y="89">80</text></g>`;
        } else if (slug === 'mines') {
            backdrop = 'linear-gradient(145deg,#4a1118,#170608)';
            art = `<g fill="#20242a" stroke="#59636d" stroke-width="1"><rect x="18" y="25" width="26" height="26" rx="6"/><rect x="47" y="25" width="26" height="26" rx="6"/><rect x="76" y="25" width="26" height="26" rx="6"/><rect x="18" y="54" width="26" height="26" rx="6"/><rect x="47" y="54" width="26" height="26" rx="6" fill="#7f1d1d"/><rect x="76" y="54" width="26" height="26" rx="6"/></g>
                <circle cx="60" cy="67" r="18" fill="#090b0d" stroke="#6b7280" stroke-width="3"/><path d="M64 51l8-10" stroke="#ef4444" stroke-width="3"/><circle cx="76" cy="38" r="4" fill="#facc15"/><g fill="#34d399"><rect x="82" y="60" width="14" height="14" rx="3" transform="rotate(45 89 67)"/></g>`;
        } else {
            backdrop = 'linear-gradient(145deg,#1b3f55,#08131d)';
            art = `<ellipse cx="60" cy="105" rx="39" ry="7" fill="#02070a" opacity=".55"/>
                <g transform="translate(60 58)"><defs><linearGradient id="${uid}-gem" x1="0" y1="0" x2="1" y2="1"><stop stop-color="#dff8ff"/><stop offset=".45" stop-color="#62aaff"/><stop offset="1" stop-color="#35358e"/></linearGradient></defs>
                <path d="M0-42l32 21 8 38-40 24-40-24 8-38z" fill="url(#${uid}-gem)" stroke="#a5e4ff" stroke-width="2"/><path d="M0-42l-32 21 32 18 32-18z" fill="#e5f7ff" opacity=".6"/><path d="M0-3l40-18-8 38z" fill="#3b66c9" opacity=".75"/><path d="M0-3l-32-18-8 38z" fill="#73c7ff" opacity=".6"/></g>`;
        }

        return `<div class="casino-tile-artwork" aria-hidden="true">
            <svg viewBox="0 0 120 120" preserveAspectRatio="xMidYMid meet" role="img" aria-label="${name}">
              <defs>
                <linearGradient id="${uid}-bg" x1="0" y1="0" x2="1" y2="1"><stop stop-color="#ffffff" stop-opacity=".16"/><stop offset=".5" stop-color="#ffffff" stop-opacity="0"/><stop offset="1" stop-color="#000000" stop-opacity=".18"/></linearGradient>
                <radialGradient id="${uid}-glow" cx=".5" cy=".45" r=".62"><stop stop-color="#fff" stop-opacity=".24"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></radialGradient>
                <filter id="${uid}-shadow" x="-30%" y="-30%" width="160%" height="180%"><feDropShadow dx="0" dy="7" stdDeviation="5" flood-color="#000" flood-opacity=".52"/></filter>
              </defs>
              <rect width="120" height="120" fill="transparent"/>
              ${sparkles}
              <circle cx="60" cy="58" r="54" fill="url(#${uid}-glow)"/>
              <g filter="url(#${uid}-shadow)">${art}</g>
              <rect width="120" height="120" fill="url(#${uid}-bg)" pointer-events="none"/>
            </svg>
            </div>`;
    }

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
        if (html != null) {
            // A DOM node must be appended, not stringified: `innerHTML = element`
            // renders "[object HTMLInputElement]" (the slider-row bug).
            if (typeof html === 'object' && html.nodeType) n.append(html);
            else n.innerHTML = html;
        }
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
    const CASINO_FAVORITES_KEY = 'hoodbitsCasinoFavorites';
    let lobbyFavorites = new Set();
    const CASINO_CARD_PALETTES = {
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
        rps: 'linear-gradient(145deg,#155d64,#09171a)',
        cross_road: 'linear-gradient(145deg,#4a3008,#1a0f02)',
        slots_outlaw: 'linear-gradient(145deg,#173f25,#07150c)',
        slots_candy: 'linear-gradient(145deg,#4b1238,#190512)',
        blackjack: 'linear-gradient(145deg,#081a11,#0d3d25)',
        auto_roulette: 'linear-gradient(145deg,#0b3b28,#061b13)',
        fallback: 'linear-gradient(145deg,#1b3f55,#08131d)'
    };

    function readCasinoFavorites() {
        try {
            const value = JSON.parse(localStorage.getItem(CASINO_FAVORITES_KEY) || '[]');
            return new Set(Array.isArray(value) ? value : []);
        } catch {
            return new Set();
        }
    }

    function writeCasinoFavorites(favorites) {
        try {
            localStorage.setItem(CASINO_FAVORITES_KEY, JSON.stringify(Array.from(favorites)));
        } catch {
            // Lobby navigation still works if browser storage is unavailable.
        }
        window.dispatchEvent(new CustomEvent('casino:favorites-changed'));
    }

    function syncLobbyFavorites() {
        lobbyFavorites = readCasinoFavorites();
        document.querySelectorAll('.casino-tile-favorite[data-game]').forEach(favorite => {
            const slug = favorite.dataset.game;
            const active = lobbyFavorites.has(slug);
            const name = GAME_META[slug]?.name || slug;
            favorite.classList.toggle('is-active', active);
            favorite.setAttribute('aria-pressed', active ? 'true' : 'false');
            favorite.setAttribute('aria-label', `${active ? 'Remove' : 'Add'} ${name} ${active ? 'from' : 'to'} favorites`);
        });
    }

    window.addEventListener('casino:favorites-changed', syncLobbyFavorites);
    window.addEventListener('storage', event => {
        if (event.key === CASINO_FAVORITES_KEY) syncLobbyFavorites();
    });

    function renderLobbyPromos() {
        const promos = el('section', 'casino-promos');
        promos.setAttribute('aria-label', 'Rewards and game fairness');
        promos.innerHTML = `
                                    <a class="casino-promo-card casino-promo-rewards" href="/account/rewards">
                <span class="casino-promo-art" aria-hidden="true">
                    <svg viewBox="0 0 280 180" fill="none" xmlns="http://www.w3.org/2000/svg">
                        <defs>
                            <linearGradient id="lobby-gift" x1="96" y1="68" x2="190" y2="161" gradientUnits="userSpaceOnUse">
                                <stop stop-color="#34D399"/><stop offset="1" stop-color="#047857"/>
                            </linearGradient>
                            <linearGradient id="lobby-gold" x1="104" y1="25" x2="182" y2="112" gradientUnits="userSpaceOnUse">
                                <stop stop-color="#FFF1A8"/><stop offset=".52" stop-color="#FBBF24"/><stop offset="1" stop-color="#B45309"/>
                            </linearGradient>
                            <filter id="lobby-gift-shadow" x="48" y="12" width="211" height="186" filterUnits="userSpaceOnUse" color-interpolation-filters="sRGB">
                                <feDropShadow dx="0" dy="12" stdDeviation="9" flood-color="#020806" flood-opacity=".56"/>
                            </filter>
                        </defs>
                        <ellipse cx="169" cy="158" rx="82" ry="13" fill="#020806" fill-opacity=".52"/>
                        <g fill="url(#lobby-gold)" stroke="#FFE39A" stroke-width="2">
                            <ellipse cx="90" cy="126" rx="16" ry="7" transform="rotate(-25 90 126)"/>
                            <ellipse cx="224" cy="132" rx="17" ry="7" transform="rotate(22 224 132)"/>
                            <ellipse cx="203" cy="42" rx="14" ry="6" transform="rotate(-35 203 42)"/>
                        </g>
                        <g filter="url(#lobby-gift-shadow)">
                            <path d="M92 75h143v76a12 12 0 0 1-12 12h-119a12 12 0 0 1-12-12V75Z" fill="url(#lobby-gift)" stroke="#6EE7B7" stroke-width="3"/>
                            <path d="M151 75h27v88h-27z" fill="#064E3B" fill-opacity=".8"/>
                            <path d="M81 63a10 10 0 0 1 10-10h135a10 10 0 0 1 10 10v17H81V63Z" fill="#10B981" stroke="#A7F3D0" stroke-width="3"/>
                            <path d="M151 53h27v27h-27z" fill="#065F46"/>
                            <path d="M164 53c-35-9-47-34-31-39 17-5 30 18 31 39Zm0 0c35-9 47-34 31-39-17-5-30 18-31 39Z" fill="url(#lobby-gold)" stroke="#FFF1A8" stroke-width="3"/>
                            <circle cx="164" cy="55" r="8" fill="#FDE68A"/>
                        </g>
                        <path d="m60 53 4 9 10 1-7 7 2 10-9-5-9 5 2-10-7-7 10-1 4-9Zm175 18 3 6 7 1-5 5 1 7-6-3-6 3 1-7-5-5 7-1 3-6Z" fill="#FDE68A"/>
                    </svg>
                </span>
                <span class="casino-promo-copy">
                    <span class="casino-promo-eyebrow">Rewards</span>
                    <strong>Play &amp; Earn</strong>
                </span>
                <span class="casino-promo-footer">
                    <span><i class="casino-promo-dot" aria-hidden="true"></i><span>Rewards &amp; rakeback</span></span>
                    <span class="casino-promo-link">View rewards <b aria-hidden="true">›</b></span>
                </span>
            </a>
            <a class="casino-promo-card casino-promo-fairness" href="/fairness">
                <span class="casino-promo-art" aria-hidden="true">
                    <svg viewBox="0 0 280 180" fill="none" xmlns="http://www.w3.org/2000/svg">
                        <defs>
                            <linearGradient id="lobby-shield" x1="107" y1="24" x2="208" y2="151" gradientUnits="userSpaceOnUse">
                                <stop stop-color="#C084FC"/><stop offset=".55" stop-color="#7E22CE"/><stop offset="1" stop-color="#3B0764"/>
                            </linearGradient>
                            <linearGradient id="lobby-proof" x1="108" y1="57" x2="182" y2="138" gradientUnits="userSpaceOnUse">
                                <stop stop-color="#A7F3D0"/><stop offset="1" stop-color="#10B981"/>
                            </linearGradient>
                            <filter id="lobby-shield-shadow" x="66" y="6" width="172" height="181" filterUnits="userSpaceOnUse" color-interpolation-filters="sRGB">
                                <feDropShadow dx="0" dy="12" stdDeviation="9" flood-color="#070014" flood-opacity=".62"/>
                            </filter>
                        </defs>
                        <ellipse cx="151" cy="158" rx="74" ry="12" fill="#09021A" fill-opacity=".58"/>
                        <g filter="url(#lobby-shield-shadow)">
                            <path d="M151 22 213 45v42c0 39-25 61-62 78-37-17-62-39-62-78V45l62-23Z" fill="url(#lobby-shield)" stroke="#E9D5FF" stroke-width="3"/>
                            <path d="M151 38 198 55v31c0 29-18 46-47 60-29-14-47-31-47-60V55l47-17Z" fill="#160B2A" fill-opacity=".72" stroke="#D8B4FE" stroke-opacity=".6" stroke-width="2"/>
                            <circle cx="151" cy="83" r="29" fill="url(#lobby-proof)" stroke="#D1FAE5" stroke-width="3"/>
                            <path d="m138 83 9 9 18-20" stroke="#064E3B" stroke-width="7" stroke-linecap="round" stroke-linejoin="round"/>
                        </g>
                        <g fill="#FDE68A">
                            <path d="m60 39 4 9 10 1-7 7 2 10-9-5-9 5 2-10-7-7 10-1 4-9Z"/>
                            <path d="m230 57 3 6 7 1-5 5 1 7-6-3-6 3 1-7-5-5 7-1 3-6Z"/>
                            <circle cx="77" cy="120" r="3"/><circle cx="231" cy="112" r="3"/><circle cx="205" cy="26" r="2.5"/>
                        </g>
                        <path d="M42 133c23-14 40-14 55 0m93-94c15-12 32-13 48-4" stroke="#C084FC" stroke-opacity=".52" stroke-width="2" stroke-linecap="round"/>
                    </svg>
                </span>
                <span class="casino-promo-copy">
                    <span class="casino-promo-eyebrow">Provably fair</span>
                    <strong>Verify Every Round</strong>
                </span>
                <span class="casino-promo-footer">
                    <span><i class="casino-promo-dot is-gold" aria-hidden="true"></i><span>Fairness tools and game proofs</span></span>
                    <span class="casino-promo-link">Learn how <b aria-hidden="true">›</b></span>
                </span>
            </a>
        `;
        return promos;
    }

    // ----------------------------------------------------------- lobby race strip
    //
    // The race is the one promotion on the lobby whose numbers are different for every
    // reader, so it is a strip rather than a card: pool, deadline and your own place, in
    // one row that reads at a glance above the games.

    function renderRaceStrip() {
        const strip = el('a', 'casino-race');
        strip.href = '/leaderboard';
        strip.setAttribute('aria-label', 'Weekly race leaderboard');
        strip.innerHTML =
            '<span class="casino-race-badge" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M8 21h8M12 17v4"/><path d="M7 4h10v4a5 5 0 0 1-10 0V4Z"/><path d="M17 5h3v3a3 3 0 0 1-3 3M7 5H4v3a3 3 0 0 0 3 3"/></svg></span>' +
            '<span class="casino-race-copy"><strong id="lobby-race-title">Weekly Race</strong><small>1 race point per $1 wagered</small></span>' +
            '<span class="casino-race-stat"><span>Ends in</span><strong id="lobby-race-ends">—</strong></span>' +
            '<span class="casino-race-stat"><span>Your place</span><strong id="lobby-race-rank">—</strong></span>' +
            '<span class="casino-race-go">View <b aria-hidden="true">›</b></span>';

        loadLeaderboard().then((data) => {
            const period = data?.period || {};
            const title = document.getElementById('lobby-race-title');
            if (title) title.textContent = `${raceMoney(period.prizePool)} Weekly Race`;
            const ends = document.getElementById('lobby-race-ends');
            const endsAt = new Date(period.end).getTime();
            const helper = window.hoodbitsWeeklyRace;
            if (ends && Number.isFinite(endsAt) && helper) {
                const tick = () => { ends.textContent = helper.formatEndsIn(endsAt - Date.now()); };
                tick();
                window.setInterval(tick, 60_000);
            }
            const rank = document.getElementById('lobby-race-rank');
            if (rank) {
                rank.textContent = data?.me?.rank
                    ? `#${data.me.rank}`
                    : token() ? 'Unranked' : 'Sign in';
            }
        }).catch(() => {
            const ends = document.getElementById('lobby-race-ends');
            if (ends) ends.textContent = 'Weekly';
        });

        return strip;
    }

    function renderLobby(root) {
        root.innerHTML = '';
        const wrap = el('div', 'casino-lobby');

        // Games first. The lobby is the catalogue, and the promos and the race strip used to sit
        // above it, so the first screen on a phone was two banners and a bonus hub before a
        // single game. They now follow the grid, where they explain what you can play rather
        // than standing in front of it.
        const gamesSection = el('section', 'casino-originals');
        gamesSection.setAttribute('aria-labelledby', 'casino-originals-title');
        gamesSection.innerHTML =
            '<div class="casino-originals-heading">' +
            '<div class="casino-originals-title-wrap">' +
            '<svg class="casino-originals-mark" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="m5 5 6 6m8 8-6-6m0-4 6-6m-8 8-6 6" stroke="currentColor" stroke-width="3" stroke-linecap="round"/><path d="m15 4 5-1-1 5M4 15l-1 5 5-1M20 15l1 5-5-1M4 9 3 4l5 1" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>' +
            '<h1 id="casino-originals-title">Originals</h1>' +
            `<span class="casino-originals-count">${ORDER.length} games · 1% edge</span>` +
            '</div>' +
            '<div class="casino-carousel-controls" aria-label="Browse games">' +
            '<button type="button" class="casino-carousel-button" id="casino-games-prev" aria-label="Previous games" disabled><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m15 18-6-6 6-6"/></svg></button>' +
            '<button type="button" class="casino-carousel-button" id="casino-games-next" aria-label="Next games"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9 18 6-6-6-6"/></svg></button>' +
            '</div>' +
            '</div>';

        // Search, category and sort controls for the Originals catalog.
        const toolbar = el('div', 'lobby-toolbar');
        toolbar.innerHTML =
            '<label class="lobby-search"><span class="visually-hidden">Search games</span>' +
            '<input type="search" id="lobby-game-search" placeholder="Search games" autocomplete="off" spellcheck="false"></label>' +
            '<div class="lobby-filter-pills" role="group" aria-label="Game categories">' +
            '<button type="button" class="lobby-filter-pill is-active" data-lobby-category="all" aria-pressed="true">All</button>' +
            '<button type="button" class="lobby-filter-pill" data-lobby-category="instant" aria-pressed="false">Instant</button>' +
            '<button type="button" class="lobby-filter-pill" data-lobby-category="table" aria-pressed="false">Table</button>' +
            '<button type="button" class="lobby-filter-pill" data-lobby-category="cards" aria-pressed="false">Cards</button>' +
            '<button type="button" class="lobby-filter-pill" data-lobby-category="arcade" aria-pressed="false">Arcade</button>' +
            '<button type="button" class="lobby-filter-pill" data-lobby-category="multiplier" aria-pressed="false">Multiplier</button>' +
            '<button type="button" class="lobby-filter-pill" data-lobby-category="favorites" aria-pressed="false">Favorites</button>' +
            '</div>' +
            '<label class="lobby-sort"><span class="visually-hidden">Sort games</span>' +
            '<select id="lobby-game-sort"><option value="popular">Popular</option><option value="az">A\u2013Z</option></select></label>';
        gamesSection.append(toolbar);

        const viewport = el('div', 'casino-grid-viewport');
        const grid = el('div', 'casino-grid');
        grid.id = 'games';
        grid.setAttribute('aria-label', 'Original casino games');
        grid.tabIndex = 0;
        syncLobbyFavorites();

        const LOBBY_CATEGORY = {
            dice: 'instant', coinflip: 'instant', limbo: 'multiplier', crash: 'multiplier',
            plinko: 'arcade', slots: 'arcade', slots_outlaw: 'arcade', slots_candy: 'arcade',
            roulette: 'table', wheel: 'multiplier', keno: 'instant', dragon_tiger: 'cards',
            sic_bo: 'table', baccarat: 'cards', rps: 'instant', cross_road: 'arcade',
            blackjack: 'cards', auto_roulette: 'table'
        };
        const lobbyView = { query: '', category: 'all', sort: 'popular' };

        const appendLobbyTile = (slug) => {
            const m = GAME_META[slug];
            const tileWrap = el('div', 'casino-tile-wrap');
            tileWrap.dataset.game = slug;

            const card = el('a', 'casino-tile');
            card.href = `/casino/originals/${slug}`;
            card.setAttribute('aria-label', `Play ${m.name}`);
            card.style.background = CASINO_CARD_PALETTES[slug] || CASINO_CARD_PALETTES.fallback;
            card.innerHTML =
                `<span class="casino-tile-scrim"></span>` +
                GameCardArtwork(slug, m.name) +
                `<span class="casino-tile-name">${m.name}</span>`;

            const favorite = el('button', `casino-tile-favorite${lobbyFavorites.has(slug) ? ' is-active' : ''}`);
            favorite.type = 'button';
            favorite.dataset.game = slug;
            favorite.setAttribute('aria-pressed', lobbyFavorites.has(slug) ? 'true' : 'false');
            favorite.setAttribute('aria-label', `${lobbyFavorites.has(slug) ? 'Remove' : 'Add'} ${m.name} ${lobbyFavorites.has(slug) ? 'from' : 'to'} favorites`);
            favorite.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><polygon points="12 2.2 15.1 8.5 22 9.5 17 14.3 18.2 21.1 12 17.8 5.8 21.1 7 14.3 2 9.5 8.9 8.5 12 2.2"/></svg>';
            favorite.addEventListener('click', (event) => {
                event.preventDefault();
                event.stopPropagation();
                const active = lobbyFavorites.has(slug);
                if (active) lobbyFavorites.delete(slug);
                else lobbyFavorites.add(slug);
                writeCasinoFavorites(lobbyFavorites);
                if (lobbyView.category === 'favorites') {
                    paintLobbyGames();
                    return;
                }
                const nowActive = !active;
                favorite.classList.toggle('is-active', nowActive);
                favorite.setAttribute('aria-pressed', nowActive ? 'true' : 'false');
                favorite.setAttribute('aria-label', `${nowActive ? 'Remove' : 'Add'} ${m.name} ${nowActive ? 'from' : 'to'} favorites`);
            });

            tileWrap.append(card, favorite);
            grid.append(tileWrap);
        };

        const visibleLobbySlugs = () => {
            const q = lobbyView.query.trim().toLowerCase();
            let list = ORDER.filter((slug) => {
                const m = GAME_META[slug];
                if (q && !m.name.toLowerCase().includes(q) && !m.desc.toLowerCase().includes(q)) return false;
                if (lobbyView.category === 'favorites') return lobbyFavorites.has(slug);
                if (lobbyView.category !== 'all' && LOBBY_CATEGORY[slug] !== lobbyView.category) return false;
                return true;
            });
            if (lobbyView.sort === 'az') list = list.slice().sort((a, b) => GAME_META[a].name.localeCompare(GAME_META[b].name));
            return list;
        };

        const paintLobbyGames = () => {
            grid.replaceChildren();
            const slugs = visibleLobbySlugs();
            if (!slugs.length) {
                const empty = el('p', 'casino-grid-empty');
                empty.textContent = 'No games match your filters.';
                grid.append(empty);
            } else {
                for (const slug of slugs) appendLobbyTile(slug);
            }
        };

        viewport.append(grid);
        gamesSection.append(viewport);
        // The Originals index is the catalogue: the games, the live feed and the footer. The
        // reward banners, the race and the fairness strip are marketing for other pages and
        // used to sit between the title and the games, pushing the grid below the fold.
        wrap.append(gamesSection);

        const previousButton = gamesSection.querySelector('#casino-games-prev');
        const nextButton = gamesSection.querySelector('#casino-games-next');
        const updateCarouselControls = () => {
            previousButton.disabled = grid.scrollLeft <= 1;
            nextButton.disabled = grid.scrollLeft + grid.clientWidth >= grid.scrollWidth - 1;
        };
        previousButton.addEventListener('click', () => {
            grid.scrollBy({
                left: -Math.max(220, grid.clientWidth * 0.78),
                behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth'
            });
        });
        nextButton.addEventListener('click', () => {
            grid.scrollBy({
                left: Math.max(220, grid.clientWidth * 0.78),
                behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth'
            });
        });
        grid.addEventListener('scroll', updateCarouselControls, { passive: true });
        if (typeof ResizeObserver === 'function') {
            const carouselObserver = new ResizeObserver(updateCarouselControls);
            carouselObserver.observe(grid);
        }
        requestAnimationFrame(updateCarouselControls);

        // Wire the catalog toolbar and paint the first set of tiles.
        const searchInput = toolbar.querySelector('#lobby-game-search');
        const sortSelect = toolbar.querySelector('#lobby-game-sort');
        if (searchInput) {
            searchInput.addEventListener('input', () => {
                lobbyView.query = searchInput.value || '';
                paintLobbyGames();
                updateCarouselControls();
            });
        }
        if (sortSelect) {
            sortSelect.addEventListener('change', () => {
                lobbyView.sort = sortSelect.value === 'az' ? 'az' : 'popular';
                paintLobbyGames();
                updateCarouselControls();
            });
        }
        toolbar.querySelectorAll('[data-lobby-category]').forEach((pill) => {
            pill.addEventListener('click', () => {
                const category = pill.dataset.lobbyCategory || 'all';
                lobbyView.category = category;
                toolbar.querySelectorAll('[data-lobby-category]').forEach((other) => {
                    const on = other === pill;
                    other.classList.toggle('is-active', on);
                    other.setAttribute('aria-pressed', on ? 'true' : 'false');
                });
                paintLobbyGames();
                updateCarouselControls();
            });
        });
        paintLobbyGames();

        // Live Bets section
        const liveBets = el('section', 'casino-live-bets');
        liveBets.innerHTML =
            '<div class="casino-live-bets-header">' +
            '<div class="casino-live-bets-heading">' +
            '<span class="casino-live-bets-title"><span class="casino-live-pulse" aria-hidden="true"></span>Live Bets</span>' +
            '<p class="casino-live-meta" id="live-bets-meta" role="status" aria-live="off"><span class="casino-live-meta-text" id="live-bets-meta-text">Connecting&hellip;</span></p>' +
            '</div>' +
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
        // The feed sits under the "Originals" heading and above the game carousel, not below
        // the promos and the fairness strip: it is the proof the site is live, and it used to
        // need a full page of scrolling to find. It stays below the h1 so the page still opens
        // with its own name rather than with a table.
        wrap.append(liveBets);

        root.append(wrap);
        initLiveBets();
    }

    // -------------------------------------------------------------- single game
    function renderGame(root, slug) {
        const m = GAME_META[slug];
        if (slug === 'auto_roulette') {
            renderAutoRoulette(root, m);
            return;
        }
        // Every game mounts inside the one shared GameShell: heading, Favorite, Fairness,
        // Back to lobby, race strip, round bar, stage and recent plays.
        const shell = window.HoodbitsGameShell.mount(root, {
            slug,
            name: m.name,
            desc: m.desc,
            art: GAME_ART[slug] || '',
            raceNode: renderRaceStrip(),
            onFair: () => {
                if (window.HoodbitsFairness) {
                    // Rounds only: a player mid-session wants the commitment for the next
                    // round and the proofs of this game's settled rounds, not the nine-field
                    // verify form. That lives on `/fairness`, one link away in the sheet.
                    window.HoodbitsFairness.open({ game: slug, commit: state.commit, mode: 'rounds' });
                } else {
                    window.location.href = '/fairness';
                }
            }
        });
        shell.stage.append(buildStage(slug));
        refreshCommit();
        loadHistory();
    }

    function buildBlackjackStage() {
        const stage = el('div', 'casino-stage-inner bj-stage-inner');
        const visual = el('div', 'casino-visual bj-visual');
        visual.innerHTML = `
            <div class="bj-table" id="bj-table">
                <div class="bj-table-rail">
                    <span class="bj-table-name"><span class="bj-shoe-dot" aria-hidden="true"></span> BLACKJACK · 8 DECKS</span>
                    <span class="bj-table-rule">Dealer stands on 17 · Blackjack pays 2.475×</span>
                </div>
                <div class="bj-dealer" id="bj-dealer">
                    <div class="bj-seat-label">DEALER <span class="bj-total" id="bj-dealer-total">--</span></div>
                    <div class="bj-hand-cards" id="bj-dealer-cards"></div>
                </div>
                <div class="bj-table-message" id="bj-message" aria-live="polite">Place your bet and deal a hand.</div>
                <div class="bj-hands" id="bj-hand-list"></div>
                <div class="bj-chips" id="bj-chips" aria-hidden="true">
                    <span class="bj-chip is-red"></span><span class="bj-chip is-green"></span><span class="bj-chip is-black"></span>
                </div>
            </div>`;
        const controls = el('div', 'casino-controls bj-controls');
        controls.innerHTML = `
            <div class="bj-control-head">
                <span class="bj-control-eyebrow">TABLE LIMITS</span>
                <h2 class="bj-control-title">Your hand</h2>
                <p class="bj-control-copy">Build a total as close to 21 as you can without going over.</p>
            </div>
            <div class="casino-bet bj-bet">
                <label for="bj-bet-input">Bet amount (USD value)</label>
                <div class="casino-bet-wrap">
                    <input class="casino-bet-input" id="bj-bet-input" type="number" min="${MIN_BET}" max="${MAX_BET}" step="0.1" value="1.00" inputmode="decimal">
                    <button class="casino-chip" type="button" data-bj-chip="half">½</button>
                    <button class="casino-chip" type="button" data-bj-chip="double">2x</button>
                    <button class="casino-chip" type="button" data-bj-chip="max">Max</button>
                </div>
                <div class="bj-quick-chips" role="group" aria-label="Quick bet amounts">
                    <button class="bj-quick-chip" type="button" data-bj-quick="1">$1</button>
                    <button class="bj-quick-chip" type="button" data-bj-quick="5">$5</button>
                    <button class="bj-quick-chip" type="button" data-bj-quick="25">$25</button>
                    <button class="bj-quick-chip" type="button" data-bj-quick="100">$100</button>
                    <button class="bj-quick-chip" type="button" data-bj-quick="500">$500</button>
                    <button class="bj-quick-chip" type="button" data-bj-quick="1000">$1,000</button>
                </div>
                <p class="casino-bet-limits">${BET_LIMITS_COPY}</p>
                <p class="casino-currency-note" id="bj-currency-note"></p>
            </div>
            <div class="bj-actions" id="bj-actions">
                <button class="bj-action is-deal" type="button" id="bj-deal">Deal</button>
                <button class="bj-action" type="button" id="bj-hit" disabled>Hit <kbd>H</kbd></button>
                <button class="bj-action" type="button" id="bj-stand" disabled>Stand <kbd>S</kbd></button>
                <button class="bj-action" type="button" id="bj-double" disabled>Double <kbd>D</kbd></button>
                <button class="bj-action" type="button" id="bj-split" disabled>Split <kbd>P</kbd></button>
            </div>
            <div class="casino-bet-error" id="bj-error" role="alert"></div>
            <div class="bj-session" id="bj-session" hidden>
                <span><b id="bj-stat-hands">0</b> <span id="bj-hands-label">hands</span></span>
                <span><b id="bj-stat-wins">0</b> won</span>
                <span><b id="bj-stat-net">$0.00</b> session</span>
            </div>`;
        stage.append(visual, controls);

        const table = visual.querySelector('#bj-table');
        const dealerCards = visual.querySelector('#bj-dealer-cards');
        const dealerTotal = visual.querySelector('#bj-dealer-total');
        const handList = visual.querySelector('#bj-hand-list');
        const message = visual.querySelector('#bj-message');
        const betInput = controls.querySelector('#bj-bet-input');
        const dealBtn = controls.querySelector('#bj-deal');
        const hitBtn = controls.querySelector('#bj-hit');
        const standBtn = controls.querySelector('#bj-stand');
        const doubleBtn = controls.querySelector('#bj-double');
        const splitBtn = controls.querySelector('#bj-split');
        const errorEl = controls.querySelector('#bj-error');
        const currencyNote = controls.querySelector('#bj-currency-note');
        const sessionEl = controls.querySelector('#bj-session');

        let hand = null;
        let busy = false;
        let seenCards = new Set();
        let roundKey = null;
        let dealStep = 0;
        let holeShown = false;
        const statsCounted = new Set();
        let lastBet = 1;
        try { lastBet = Number(localStorage.getItem('hoodbits:blackjack-bet')) || 1; } catch { /* storage blocked */ }
        betInput.value = Math.min(MAX_BET, Math.max(MIN_BET, lastBet)).toFixed(2);
        const stats = { hands: 0, wins: 0, net: 0 };
        try {
            const saved = JSON.parse(sessionStorage.getItem('hoodbits:blackjack-session') || 'null');
            if (saved) Object.assign(stats, saved);
        } catch { /* storage blocked */ }
        const paintStats = () => {
            sessionEl.hidden = stats.hands === 0;
            controls.querySelector('#bj-stat-hands').textContent = String(stats.hands);
            const handsLabel = controls.querySelector('#bj-hands-label');
            if (handsLabel) handsLabel.textContent = stats.hands === 1 ? 'hand' : 'hands';
            controls.querySelector('#bj-stat-wins').textContent = String(stats.wins);
            controls.querySelector('#bj-stat-net').textContent = (stats.net >= 0 ? '+' : '-') + money(Math.abs(stats.net));
            controls.querySelector('#bj-stat-net').classList.toggle('is-down', stats.net < 0);
            try { sessionStorage.setItem('hoodbits:blackjack-session', JSON.stringify(stats)); } catch { /* storage blocked */ }
        };
        paintStats();

        const setError = (text) => { errorEl.textContent = text || ''; errorEl.style.display = text ? 'block' : 'none'; };
        const clampBet = (value) => Math.min(MAX_BET, Math.max(MIN_BET, Number(value) || MIN_BET));

        function paintCurrency() {
            const code = activeCurrency();
            const available = playableBalance();
            currencyNote.innerHTML = `Playing in <strong>${code}</strong>`;
            currencyNote.classList.toggle('is-empty', available < 0.1);
            if (!hand && !busy) {
                dealBtn.disabled = available < 0.1;
                dealBtn.title = available < 0.1 ? `No ${code} available to play` : '';
            }
        }
        currencyRepaintHandlers.add(paintCurrency);
        paintCurrency();

        function cardNode(label, hidden = false) {
            const card = document.createElement('div');
            if (hidden) { card.className = 'bj-card is-back'; card.innerHTML = '<span class="bj-card-back-mark">HB</span>'; return card; }
            const rank = String(label).slice(0, -1);
            const suit = String(label).slice(-1);
            card.className = 'bj-card' + (suit === '♥' || suit === '♦' ? ' is-red' : '');
            card.dataset.card = label;
            card.innerHTML = `<span class="bj-card-corner">${rank}<i>${suit}</i></span><span class="bj-card-suit">${suit}</span><span class="bj-card-corner is-bottom">${rank}<i>${suit}</i></span>`;
            return card;
        }

        // A card seen before stays still. New cards get the next deal slot, so cards
        // fall one at a time instead of in pairs. `slots` lets the first four cards of
        // a fresh round follow the real deal order: player, dealer, player, dealer.
        function addCards(host, cards, prefix, { slots = null } = {}) {
            cards.forEach((label, index) => {
                const key = `${prefix}-${index}-${label}`;
                const node = cardNode(label);
                if (!seenCards.has(key)) {
                    node.classList.add('is-new');
                    const slot = slots && slots[index] != null ? slots[index] : dealStep++;
                    node.style.setProperty('--deal-i', String(slot));
                    seenCards.add(key);
                }
                host.append(node);
            });
        }

        const handResultLabel = (text) => String(text || '').replace('blackjack', 'BLACKJACK').toUpperCase();

        function renderHands(data, { freshDeal = false } = {}) {
            handList.replaceChildren();
            const hands = Array.isArray(data.hands) && data.hands.length
                ? data.hands
                : [{ cards: data.player || [], total: data.playerTotal, active: true, bet: data.bet, doubled: data.doubled }];
            hands.forEach((item, index) => {
                const box = document.createElement('div');
                box.className = 'bj-hand' + (item.active && data.status === 'player' ? ' is-active' : '')
                    + (item.outcome ? ' is-' + item.outcome : '');
                const head = document.createElement('div');
                head.className = 'bj-hand-head';
                const label = document.createElement('span');
                label.className = 'bj-hand-label';
                label.textContent = hands.length > 1 ? `HAND ${index + 1}` : 'YOUR HAND';
                const total = document.createElement('span');
                total.className = 'bj-hand-total';
                const soft = item.soft && !item.outcome ? ' \u00B7 soft' : '';
                total.textContent = (item.total != null ? item.total : '--') + soft;
                if (item.total > 21) {
                    total.classList.add('is-bust');
                    total.textContent = item.total + ' BUST';
                }
                head.append(label, total);
                const cards = document.createElement('div');
                cards.className = 'bj-hand-cards';
                addCards(cards, item.cards || [], `p${index}`, {
                    slots: freshDeal && index === 0 ? [0, 2] : null
                });
                box.append(head, cards);
                if (hands.length > 1 || item.doubled || item.blackjack || item.outcome) {
                    const stake = document.createElement('span');
                    stake.className = 'bj-hand-stake';
                    stake.textContent = money(item.bet) + (item.doubled ? ' \u00B7 DOUBLED' : '') + (item.blackjack ? ' \u00B7 BLACKJACK' : '');
                    box.append(stake);
                }
                if (item.outcome) {
                    const result = document.createElement('span');
                    result.className = 'bj-hand-result';
                    result.textContent = handResultLabel(item.outcome);
                    box.append(result);
                }
                handList.append(box);
            });
        }

        function paintHand(data) {
            if (!data) {
                hand = null;
                roundKey = null;
                seenCards = new Set();
                dealStep = 0;
                holeShown = false;
                dealerCards.replaceChildren(cardNode('A♠', true), cardNode('K♥', true));
                dealerCards.querySelectorAll('.bj-card').forEach((card, i) => { card.style.setProperty('--deal-i', String(i)); card.classList.add('is-new'); });
                dealerTotal.textContent = '--';
                handList.replaceChildren();
                message.textContent = 'Place your bet and deal a hand.';
                message.className = 'bj-table-message';
                setActions(false);
                dealBtn.textContent = 'Deal';
                dealBtn.disabled = playableBalance() < 0.1;
                betInput.disabled = false;
                controls.querySelectorAll('[data-bj-chip], [data-bj-quick]').forEach((button) => { button.disabled = false; });
                return;
            }
            // A new hand id means a new round: forget the previous cards so the fresh
            // deal animates again. The same hand redrawn after a hit keeps its history.
            if (data.handId != null && data.handId !== roundKey) {
                roundKey = data.handId;
                seenCards = new Set();
                dealStep = 4;
                holeShown = false;
            }
            hand = data.status === 'player' ? data : null;
            const settled = data.status === 'settled';
            const activeHand = !settled && Array.isArray(data.hands) ? data.hands[data.activeIndex] : null;
            const firstPaint = seenCards.size === 0;
            if (firstPaint) dealStep = 4;

            dealerCards.replaceChildren();
            if (settled) {
                const dealer = data.dealer || [];
                dealer.forEach((label, index) => {
                    const wasHole = index === 1 && holeShown;
                    const key = index === 1 ? 'd-hole' : `d-${index}-${label}`;
                    const node = cardNode(label);
                    if (wasHole) {
                        // The hole card turns over instead of dealing again from the shoe.
                        node.classList.add('is-flip');
                        seenCards.add(key);
                    } else if (!seenCards.has(key)) {
                        node.classList.add('is-new');
                        const slot = firstPaint ? (index === 0 ? 1 : index === 1 ? 3 : dealStep++) : dealStep++;
                        node.style.setProperty('--deal-i', String(slot));
                        seenCards.add(key);
                    }
                    dealerCards.append(node);
                });
                holeShown = false;
            } else {
                addCards(dealerCards, data.dealer || [], 'd', { slots: firstPaint ? [1, 3] : null });
                // The server deliberately withholds the hole card while the hand is live.
                // The table still deals it face down, so the second card is a real back.
                if (data.dealerHidden !== false) {
                    const hole = cardNode('', true);
                    if (!seenCards.has('d-hole')) {
                        hole.classList.add('is-new');
                        hole.style.setProperty('--deal-i', String(firstPaint ? 3 : dealStep++));
                        seenCards.add('d-hole');
                    }
                    dealerCards.append(hole);
                    holeShown = true;
                } else {
                    holeShown = false;
                }
            }
            dealerTotal.textContent = String(data.dealerTotal != null ? data.dealerTotal : '--');
            renderHands(data, { freshDeal: firstPaint });

            betInput.disabled = !settled;
            controls.querySelectorAll('[data-bj-chip], [data-bj-quick]').forEach((button) => { button.disabled = !settled; });
            dealBtn.textContent = settled ? 'Deal again' : 'Hand in play';
            dealBtn.disabled = !settled || playableBalance() < 0.1;
            setActions(!settled, data);

            if (settled) {
                const won = data.win;
                const push = data.push;
                message.className = 'bj-table-message is-result ' + (won ? 'is-win' : push ? 'is-push' : 'is-loss');
                const title = data.natural && won ? 'BLACKJACK' : won ? 'YOU WIN' : push ? 'PUSH' : 'DEALER WINS';
                const net = Number(data.net) || 0;
                const netText = (net >= 0 ? '+' : '-') + money(Math.abs(net));
                const settledHands = Array.isArray(data.hands) ? data.hands : [];
                let detail;
                if (settledHands.length > 1) {
                    const handWins = settledHands.filter((item) => item.win).length;
                    const handPushes = settledHands.filter((item) => item.push).length;
                    const handLosses = settledHands.length - handWins - handPushes;
                    detail = `${handWins} won \u00B7 ${handPushes} push \u00B7 ${handLosses} lost \u00B7 ${netText}`;
                } else if (data.outcome === 'blackjack') {
                    detail = `Blackjack pays 2.475\u00D7 \u00B7 ${netText}`;
                } else if (data.outcome === 'bust') {
                    detail = `Busted over 21 \u00B7 ${netText}`;
                } else if (data.outcome === 'push') {
                    detail = 'Push \u00B7 stake returned';
                } else if (won && data.dealerTotal > 21) {
                    detail = `Dealer busted \u00B7 ${netText}`;
                } else if (won) {
                    detail = `You beat ${data.dealerTotal} \u00B7 ${netText}`;
                } else {
                    detail = `Dealer ${data.dealerTotal} beats ${data.playerTotal} \u00B7 ${netText}`;
                }
                message.innerHTML = `<strong>${title}</strong><span>${detail}</span>`;
                const statKey = data.betNumber != null ? String(data.betNumber) : `hand-${data.handId}`;
                if (!statsCounted.has(statKey)) {
                    statsCounted.add(statKey);
                    stats.hands += 1;
                    if (won) stats.wins += 1;
                    stats.net = Math.round((stats.net + net) * 100) / 100;
                    paintStats();
                }
                setBalance(data.playBalance ?? data.balance);
                if (typeof window.refreshBalance === 'function') window.refreshBalance({ silent: true });
                refreshCommit();
                loadHistory();
                // After a split or double the total wager is bigger than the base bet.
                // Remember the original stake, not the round total, for the next deal.
                const firstHand = settledHands[0];
                const baseBet = firstHand
                    ? Number(firstHand.bet) / (firstHand.doubled ? 2 : 1)
                    : Number(data.bet);
                lastBet = Number.isFinite(baseBet) && baseBet > 0 ? baseBet : (Number(data.bet) || lastBet);
                try { localStorage.setItem('hoodbits:blackjack-bet', String(lastBet)); } catch { /* storage blocked */ }
                if (!betInput.value || Number(betInput.value) <= 0) betInput.value = lastBet.toFixed(2);
            } else {
                message.className = 'bj-table-message is-live';
                const moveHint = data.activeIndex > 0 || (Array.isArray(data.hands) && data.hands.length > 1)
                    ? `Hand ${(data.activeIndex || 0) + 1} of ${data.hands.length}`
                    : 'Your hand';
                message.innerHTML = `<strong>YOUR MOVE</strong><span>${activeHand ? `${moveHint} \u00B7 ${activeHand.total}${activeHand.soft ? ' (soft)' : ''}` : 'Choose hit, stand, double or split.'}</span>`;
                setBalance(data.playBalance ?? data.balance);
                if (typeof window.refreshBalance === 'function') window.refreshBalance({ silent: true });
            }
            table.classList.toggle('is-settled', settled);
            table.classList.toggle('is-live', !settled);
            paintCurrency();
        }

        function setActions(enabled, data = {}) {
            hitBtn.disabled = !enabled || data.canHit === false;
            standBtn.disabled = !enabled || data.canStand === false;
            doubleBtn.disabled = !enabled || data.canDouble === false;
            splitBtn.disabled = !enabled || data.canSplit === false;
        }

        async function act(move) {
            if (!hand || busy || hand.status !== 'player') return;
            busy = true;
            setError('');
            setActions(false);
            document.body.classList.add('bj-busy');
            try {
                const data = await api('/api/user/casino/blackjack/action', {
                    method: 'POST',
                    body: JSON.stringify({ handId: hand.handId, action: move })
                });
                // After a split the second hand keeps the old second card. Mark that card
                // as already seen so only the two new cards deal in.
                if (move === 'split' && Array.isArray(hand.hands)) {
                    const activeIndex = Number(hand.activeIndex) || 0;
                    const oldCards = hand.hands[activeIndex]?.cards || [];
                    if (oldCards.length >= 2) {
                        seenCards.add(`p${activeIndex + 1}-0-${oldCards[1]}`);
                    }
                }
                paintHand(data);
            } catch (err) {
                setError(err.message || 'The table could not complete that move.');
                paintHand(hand);
            } finally {
                busy = false;
                document.body.classList.remove('bj-busy');
            }
        }

        async function deal() {
            if (busy) return;
            const wager = Number(betInput.value);
            const available = playableBalance();
            if (!Number.isFinite(wager) || wager < 0.1) { setError('Enter a valid bet.'); return; }
            if (wager > MAX_BET) { setError(`The maximum bet is $${MAX_BET.toLocaleString('en-US')}.`); return; }
            if (available < 0.1) { setError(`No ${activeCurrency()} available to play.`); return; }
            if (wager > available) { setError(activeCurrency() === 'USD' ? 'Insufficient balance.' : `Insufficient ${activeCurrency()} balance.`); return; }
            busy = true;
            setError('');
            dealBtn.disabled = true;
            dealBtn.classList.add('is-loading');
            try {
                const body = { bet: wager, clientSeed: getClientSeed(), currency: activeCurrency() };
                if (state.commit && state.commit.commitId) body.commitId = state.commit.commitId;
                let data = await api('/api/user/casino/blackjack/deal', { method: 'POST', body: JSON.stringify(body) });
                paintHand(data);
                lastBet = wager;
                try { localStorage.setItem('hoodbits:blackjack-bet', String(lastBet)); } catch { /* storage blocked */ }
                if (data.status === 'settled') { /* finalize path already refreshed */ }
            } catch (err) {
                if (err.data && err.data.code === 'seed_commit_spent') {
                    await refreshCommit();
                    try {
                        const retryBody = { bet: wager, clientSeed: getClientSeed(), currency: activeCurrency() };
                        if (state.commit && state.commit.commitId) retryBody.commitId = state.commit.commitId;
                        paintHand(await api('/api/user/casino/blackjack/deal', { method: 'POST', body: JSON.stringify(retryBody) }));
                    } catch (retryError) { setError(retryError.message || 'The hand could not be dealt.'); }
                } else {
                    setError(err.message || 'The hand could not be dealt.');
                }
            } finally {
                busy = false;
                dealBtn.classList.remove('is-loading');
                dealBtn.disabled = Boolean(hand) || playableBalance() < 0.1;
            }
        }

        controls.querySelectorAll('[data-bj-chip]').forEach((button) => {
            button.addEventListener('click', () => {
                if (hand) return;
                const value = Number(betInput.value) || 0.1;
                betInput.value = clampBet(button.dataset.bjChip === 'half' ? value / 2
                    : button.dataset.bjChip === 'double' ? value * 2
                        : Math.min(playableBalance(), MAX_BET)).toFixed(2);
            });
        });
        controls.querySelectorAll('[data-bj-quick]').forEach((button) => {
            button.addEventListener('click', () => {
                if (hand) return;
                betInput.value = clampBet(Number(button.dataset.bjQuick) || MIN_BET).toFixed(2);
            });
        });
        dealBtn.addEventListener('click', deal);
        hitBtn.addEventListener('click', () => act('hit'));
        standBtn.addEventListener('click', () => act('stand'));
        doubleBtn.addEventListener('click', () => act('double'));
        splitBtn.addEventListener('click', () => act('split'));

        // Keyboard players should not have to move to the mouse between hands.
        const keyHandler = (event) => {
            if (event.target && /INPUT|TEXTAREA|SELECT/.test(event.target.tagName)) return;
            if (!hand) {
                if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); deal(); }
                return;
            }
            const key = event.key.toLowerCase();
            const moves = { h: [hitBtn, 'hit'], s: [standBtn, 'stand'], d: [doubleBtn, 'double'], p: [splitBtn, 'split'] };
            const chosen = moves[key];
            if (!chosen) return;
            event.preventDefault();
            // A disabled action must stay disabled from the keyboard too.
            if (!chosen[0].disabled) act(chosen[1]);
        };
        document.addEventListener('keydown', keyHandler);
        window.addEventListener('pagehide', () => document.removeEventListener('keydown', keyHandler), { once: true });

        // A refresh used to abandon the hand on screen while the server still held it.
        (async () => {
            try {
                if (!token()) { paintHand(null); return; }
                const data = await api('/api/user/casino/blackjack/hand');
                if (data && data.hand) {
                    paintHand(data.hand);
                    const activeBet = Number(data.hand.bet) / Math.max(1, data.hand.hands?.length || 1);
                    if (Number.isFinite(activeBet) && activeBet > 0) betInput.value = activeBet.toFixed(2);
                } else {
                    paintHand(null);
                }
            } catch { paintHand(null); }
        })();

        return stage;
    }

    function buildStage(slug) {
        if (slug === 'blackjack') return buildBlackjackStage();
        const stage = el('div', 'casino-stage-inner');
        const canvasHost = el('div', 'casino-visual');
        // Until the first round settles the visual area would be a large empty
        // panel, which reads as a game that failed to load. Show the game art and
        // a one-line prompt instead; `doPlay` replaces it with the animation.
        const meta = GAME_META[slug];
        if (meta) {
            canvasHost.innerHTML =
                `<div class="casino-idle">` +
                `<div class="casino-idle-art" aria-hidden="true">${GAME_ART[slug] || ''}</div>` +
                `<div class="casino-idle-copy"><strong>${meta.name}</strong>` +
                `<span>${meta.desc} Set your bet and press <b>Play</b>.</span></div></div>`;
        }
        const controls = el('div', 'casino-controls');

        const betRow = el('div', 'casino-bet');
        const betInput = el('input', 'casino-bet-input');
        betInput.type = 'number';
        betInput.min = String(MIN_BET);
        betInput.max = String(MAX_BET);
        betInput.step = '0.1';
        betInput.value = '1.00';
        const betWrap = el('div', 'casino-bet-wrap');
        betWrap.append(betInput);
        const clampBet = (value) => Math.min(MAX_BET, Math.max(MIN_BET, value));
        const half = el('button', 'casino-chip', '\u00BD'); half.type = 'button';
        const dbl = el('button', 'casino-chip', '2x'); dbl.type = 'button';
        const maxBtn = el('button', 'casino-chip', 'Max'); maxBtn.type = 'button';
        half.addEventListener('click', () => { betInput.value = clampBet(Number(betInput.value) / 2).toFixed(2); });
        dbl.addEventListener('click', () => { betInput.value = clampBet(Number(betInput.value) * 2).toFixed(2); });
        // "Max" means the most that may be staked, not the whole balance: a balance above the
        // table limit must not fill the field with a number the server rejects.
        maxBtn.addEventListener('click', () => { betInput.value = clampBet(Math.min(playableBalance(), MAX_BET)).toFixed(2); });
        betWrap.append(half, dbl, maxBtn);
        betRow.append(el('label', null, 'Bet amount (USD value)'), betWrap);
        controls.append(betRow);

        // A chip rack rather than only a number box: each chip sets the stake, and the
        // roulette board reads its denomination from this rack (see below). The values
        // are the table's usual colours, so "green" always means 25 everywhere.
        const CHIP_VALUES = [0.5, 1, 5, 25, 100, 500, 1000, 5000];
        const chipListeners = [];
        const rack = el('div', 'casino-chip-rack');
        rack.setAttribute('role', 'group');
        rack.setAttribute('aria-label', 'Chip value');
        const chipButtons = CHIP_VALUES.map((value) => {
            const chip = el('button', 'poker-chip');
            chip.type = 'button';
            chip.dataset.chipValue = String(value);
            chip.setAttribute('aria-label', `Bet ${value} per chip`);
            chip.innerHTML = `<span>${value >= 1 ? value : value.toFixed(2).replace('0.', '.')}</span>`;
            chip.addEventListener('click', () => {
                betInput.value = clampBet(value).toFixed(2);
                chipButtons.forEach((node) => node.classList.toggle('is-on', node === chip));
                chipListeners.forEach((fn) => fn(value));
            });
            rack.append(chip);
            return chip;
        });
        chipButtons[1].classList.add('is-on');
        const rackCaption = el('p', 'casino-chip-caption', 'Chip value');

        // A chip nobody can cover is not a bet. It is greyed out and disabled instead of
        // being selected and then refused after the press, and the state follows the
        // balance as it changes mid-session.
        const paintChipAffordability = () => {
            const available = playableBalance();
            let fallback = null;
            chipButtons.forEach((chip) => {
                const value = Number(chip.dataset.chipValue);
                const affordable = value <= available;
                chip.disabled = !affordable;
                chip.title = affordable ? '' : 'Not enough balance for this chip';
                if (affordable) fallback = chip;
            });
            const active = chipButtons.find((chip) => chip.classList.contains('is-on'));
            if (active && active.disabled && fallback) {
                chipButtons.forEach((chip) => chip.classList.toggle('is-on', chip === fallback));
                betInput.value = clampBet(Number(fallback.dataset.chipValue)).toFixed(2);
                chipListeners.forEach((fn) => fn(Number(fallback.dataset.chipValue)));
            }
        };
        paintChipAffordability();
        currencyRepaintHandlers.add(paintChipAffordability);
        controls.append(rackCaption, rack);
        controls.append(el('p', 'casino-bet-limits', BET_LIMITS_COPY));

        const currencyNote = el('p', 'casino-currency-note');
        controls.append(currencyNote);

        const params = el('div', 'casino-params');
        controls.append(params);

        const play = el('button', 'casino-play', '<span class="casino-play-label">Play</span>');
        play.type = 'button';
        controls.append(play);

        const paintCurrency = () => {
            const code = activeCurrency();
            const coin = selectedCoin();
            const available = playableBalance();
            currencyNote.innerHTML = `Playing in <strong>${code}</strong>`;
            currencyNote.classList.toggle('is-empty', available < MIN_BET);
            if (!state.busy) {
                play.disabled = available < MIN_BET;
                play.title = available < MIN_BET ? `No ${code} available to play` : '';
            }
        };
        currencyRepaintHandlers.add(paintCurrency);
        paintCurrency();

        // Inline error message for bet validation (replaces toasts)
        const betError = el('div', 'casino-bet-error', '');
        controls.append(betError);

        const result = el('div', 'casino-result', '');
        stage.append(canvasHost, controls, result);

        const bet = () => Number(betInput.value);
        const bind = (fn) => play.addEventListener('click', fn);

        // Rich segmented picker (card-style buttons, not plain selects).
        const seg = (options, onChange) => {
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
                    if (typeof onChange === 'function') onChange(o.value);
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
            const diceRow = el('div', 'casino-slider-row');
            diceRow.append(r, out);
            params.append(el('label', null, 'Roll under'), diceRow);
            bind(() => doPlay(slug, { target: Number(r.value) }, bet, canvasHost, result, play));
        } else if (slug === 'coinflip') {
            const s = seg([{ value: 'heads', label: 'Heads', icon: '\u{1FA99}' }, { value: 'tails', label: 'Tails', icon: '\u{1FA99}' }]);
            params.append(el('label', null, 'Call the side'), s.node);
            bind(() => doPlay(slug, { side: s.value() }, bet, canvasHost, result, play));
        } else if (slug === 'limbo' || slug === 'crash') {
            // The range gives quick control up to 20x; the number box reaches the full
            // server limit of 100000x for players who want a long shot.
            const out = el('input', 'casino-slider-val casino-slider-input');
            out.type = 'number'; out.min = '1.01'; out.max = '100000'; out.step = '0.01'; out.value = '2.00';
            out.inputMode = 'decimal';
            out.setAttribute('aria-label', slug === 'limbo' ? 'Target multiplier' : 'Auto-cashout multiplier');
            const r = el('input', 'casino-slider'); r.type = 'range'; r.min = '1.01'; r.max = '20'; r.step = '0.01'; r.value = '2';
            r.addEventListener('input', () => { out.value = Number(r.value).toFixed(2); });
            out.addEventListener('input', () => {
                const v = Number(out.value);
                if (Number.isFinite(v)) r.value = String(Math.min(20, Math.max(1.01, v)));
            });
            const readTarget = () => {
                let v = Number(out.value);
                if (!Number.isFinite(v)) v = 2;
                v = Math.min(100000, Math.max(1.01, Math.round(v * 100) / 100));
                out.value = v.toFixed(2);
                return v;
            };
            const row = el('div', 'casino-slider-row');
            row.append(r, out);
            params.append(el('label', null, slug === 'limbo' ? 'Target multiplier' : 'Auto-cashout'), row);
            if (slug === 'limbo') bind(() => doPlay(slug, { target: readTarget() }, bet, canvasHost, result, play));
            else bind(() => doPlay(slug, { autoCashout: readTarget() }, bet, canvasHost, result, play));
        } else if (slug === 'plinko') {
            const s = seg([{ value: '8', label: '8 rows' }, { value: '12', label: '12 rows' }, { value: '16', label: '16 rows' }]);
            params.append(el('label', null, 'Difficulty'), s.node);
            bind(() => doPlay(slug, { rows: Number(s.value()) }, bet, canvasHost, result, play));
        } else if (slug === 'slots' || slug === 'slots_outlaw' || slug === 'slots_candy') {
            const rules = el('div', 'slot-rules');
            const themed = slug === 'slots_outlaw' ? 'Outlaw wilds pay the outlaw line'
                : slug === 'slots_candy' ? 'Candy wilds stick through the bonus'
                    : null;
            rules.innerHTML = '<span><b>10</b> fixed paylines</span>'
                + '<span><b>WILD</b> substitutes</span>'
                + '<span><b>3 safes</b> trigger 8 free spins</span>'
                + '<span><b>Sticky wilds</b> in the bonus</span>'
                + (themed ? `<span class="slot-theme-note"><b>${themed.split(' ')[0]}</b> ${themed.split(' ').slice(1).join(' ')}</span>` : '');
            params.append(rules);
            bind(() => doPlay(slug, {}, bet, canvasHost, result, play));
        } else if (slug === 'roulette') {
            // A real board: chips sit on several numbers and outside bets and ride
            // one spin. Each new chip is the current bet amount; clicking a cell
            // that already has a chip takes it back. Red and black are exclusive,
            // because a chip on each covers the whole wheel at 2.04x and cannot
            // lose; the server enforces the same rule.
            const board = el('div', 'casino-roulette-board');
            const RED = new Set([1, 3, 5, 7, 9, 12, 14, 16, 18, 19, 21, 23, 25, 27, 30, 32, 34, 36]);
            const chips = new Map();
            const chipNodes = new Map();
            let selectedChip = 1;
            chipListeners.push((value) => { selectedChip = value; });
            const chipValue = () => Math.max(0.1, selectedChip);
            const total = () => Math.round([...chips.values()].reduce((sum, n) => sum + n, 0) * 100) / 100;
            const totalRow = el('div', 'casino-rb-total');
            const totalText = el('strong', 'casino-rb-total-amount', money(0));
            const totalCount = el('span', 'casino-rb-total-count', 'No chips on the table');
            totalRow.append(totalText, totalCount);
            const paint = () => {
                for (const [key, node] of chipNodes) {
                    const amount = chips.get(key);
                    node.classList.toggle('is-chip', !!amount);
                    const badge = node.querySelector('.casino-rb-chip');
                    if (badge) badge.textContent = amount ? amount.toFixed(2) : '';
                }
                totalText.textContent = money(total());
                const bets = chips.size;
                totalCount.textContent = bets
                    ? `${bets} chip${bets === 1 ? '' : 's'} on one spin`
                    : 'No chips on the table';
                const label = play.querySelector('.casino-play-label');
                if (label) label.textContent = bets ? `Spin ${bets} chip${bets === 1 ? '' : 's'}` : 'Place a chip';
            };
            const addChip = (key) => {
                if (chips.has(key)) {
                    chips.delete(key);
                    betError.textContent = '';
                    betError.style.display = 'none';
                } else {
                    if (chips.size >= 18) {
                        betError.textContent = 'Place at most 18 chips on one spin.';
                        betError.style.display = 'block';
                        return;
                    }
                    if (total() + chipValue() > MAX_BET) {
                        betError.textContent = `The table maximum is $${MAX_BET.toLocaleString('en-US')} per spin.`;
                        betError.style.display = 'block';
                        return;
                    }
                    if (total() + chipValue() > playableBalance()) {
                        betError.textContent = 'That chip is more than your available balance.';
                        betError.style.display = 'block';
                        return;
                    }
                    betError.textContent = '';
                    betError.style.display = 'none';
                    if (key === 'color:red') chips.delete('color:black');
                    if (key === 'color:black') chips.delete('color:red');
                    chips.set(key, chipValue());
                }
                paint();
            };
            const cell = (key, node) => {
                chipNodes.set(key, node);
                node.append(el('span', 'casino-rb-chip'));
                node.addEventListener('click', () => addChip(key));
            };
            const zero = el('button', 'casino-rb-zero', '0'); zero.type = 'button';
            cell('number:0', zero);
            board.append(zero);
            const grid = el('div', 'casino-rb-grid');
            for (let n = 1; n <= 36; n += 1) {
                const b = el('button', 'casino-rb-cell ' + (RED.has(n) ? 'is-red' : 'is-black'), String(n));
                b.type = 'button';
                cell('number:' + n, b);
                grid.append(b);
            }
            board.append(grid);
            const outside = el('div', 'casino-rb-outside');
            const mk = (label, key) => {
                const b = el('button', 'casino-rb-out' + (key === 'color:red' ? ' is-red' : ''), label);
                b.type = 'button';
                cell(key, b);
                outside.append(b);
            };
            mk('RED', 'color:red'); mk('BLACK', 'color:black'); mk('EVEN', 'parity:even'); mk('ODD', 'parity:odd');
            board.append(outside, totalRow);
            params.append(el('label', null, 'Place your chips'), board);
            params.append(el('p', 'casino-rb-hint', 'Pick a chip value, then click a number or outside bet to place it. Chips ride one spin; click a cell again to take its chip back. One colour per spin, up to 18 chips.'));
            paint();
            bind(() => {
                if (!chips.size) {
                    betError.textContent = 'Place at least one chip.';
                    betError.style.display = 'block';
                    return;
                }
                betError.textContent = '';
                betError.style.display = 'none';
                const bets = [...chips.entries()].map(([key, amount]) => {
                    const at = key.indexOf(':');
                    return { pick: key.slice(0, at), value: key.slice(at + 1), amount };
                });
                doPlay(slug, { bets }, total, canvasHost, result, play).then((played) => {
                    // Only a round that actually played takes the chips off the
                    // table: a signed-out press or a rejected bet leaves them up.
                    if (played) {
                        chips.clear();
                        paint();
                    }
                });
            });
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
                    else {
                        kenoError.textContent = 'Pick up to 10 numbers.';
                        kenoError.style.display = 'block';
                        return;
                    }
                    count.textContent = selected.size + ' / 10 picked';
                    if (selected.size >= 1) { kenoError.textContent = ''; kenoError.style.display = 'none'; }
                });
                grid.append(b);
            }
            const kenoHead = el('div', 'casino-keno-head');
            kenoHead.append(el('label', null, 'Pick 1-10 numbers'), count);
            wrapK.append(kenoHead, grid);
            // Inline error for keno validation
            const kenoError = el('div', 'casino-bet-error', '');
            params.append(wrapK, kenoError);
            bind(() => {
                if (selected.size < 1) { kenoError.textContent = 'Pick at least one number.'; kenoError.style.display = 'block'; return; }
                kenoError.textContent = ''; kenoError.style.display = 'none';
                doPlay(slug, { picks: [...selected].sort((a, b) => a - b) }, bet, canvasHost, result, play);
            });
        } else if (slug === 'dragon_tiger') {
            const s = seg([{ value: 'dragon', label: 'Dragon', icon: '\u{1F432}' }, { value: 'tiger', label: 'Tiger', icon: '\u{1F42F}' }, { value: 'tie', label: 'Tie', icon: '\u{1F91D}' }]);
            params.append(el('label', null, 'Pick a side'), s.node);
            bind(() => doPlay(slug, { bet: s.value() }, bet, canvasHost, result, play));
        } else if (slug === 'sic_bo') {
            // The full table: big/small, any triple, an exact total (4-17) and a single face (1-6).
            // The server already settles sum: and single: bets, so this exposes the whole game.
            const sums = seg(Array.from({ length: 16 }, (_, i) => ({ value: String(i + 3), label: String(i + 3) })));
            const faces = seg(Array.from({ length: 6 }, (_, i) => ({ value: String(i + 1), label: String(i + 1) })));
            const sumsRow = el('div', 'casino-sicbo-detail');
            sumsRow.append(el('label', null, 'Exact total (3-18)'), sums.node);
            const facesRow = el('div', 'casino-sicbo-detail');
            facesRow.append(el('label', null, 'Single number (1-6)'), faces.node);
            sumsRow.hidden = true;
            facesRow.hidden = true;
            const showDetail = (kind) => {
                sumsRow.hidden = kind !== 'sum';
                facesRow.hidden = kind !== 'single';
            };
            const s = seg([
                { value: 'big', label: 'Big 11-17', icon: '\u{1F53C}' },
                { value: 'small', label: 'Small 4-10', icon: '\u{1F53D}' },
                { value: 'any_triple', label: 'Any Triple', icon: '\u{1F3B2}' },
                { value: 'sum', label: 'Exact total', icon: '\u{1F522}' },
                { value: 'single', label: 'Single number', icon: '\u{1F3AF}' }
            ], showDetail);
            params.append(el('label', null, 'Pick a bet'), s.node, sumsRow, facesRow);
            bind(() => {
                const kind = s.value();
                const pick = kind === 'sum' ? `sum:${sums.value()}` : kind === 'single' ? `single:${faces.value()}` : kind;
                doPlay(slug, { bet: pick }, bet, canvasHost, result, play);
            });
        } else if (slug === 'baccarat') {
            const s = seg([{ value: 'player', label: 'Player', icon: '\u{1F535}' }, { value: 'banker', label: 'Banker', icon: '\u{1F534}' }, { value: 'tie', label: 'Tie', icon: '\u{1F91D}' }]);
            const speed = seg([{ value: '250', label: 'Fast', icon: '\u{26A1}' }, { value: '450', label: 'Normal', icon: '\u{1F3B2}' }, { value: '750', label: 'Slow', icon: '\u{1F422}' }]);
            params.append(el('label', null, 'Pick a side'), s.node);
            params.append(el('label', null, 'Card reveal speed'), speed.node);
            bind(() => doPlay(slug, { bet: s.value(), revealMs: Number(speed.value()) }, bet, canvasHost, result, play));
        } else if (slug === 'rps') {
            const s = seg([{ value: 'rock', label: 'Rock', icon: '\u{1F44A}' }, { value: 'paper', label: 'Paper', icon: '\u{1F590}' }, { value: 'scissors', label: 'Scissors', icon: '\u{270C}\u{FE0F}' }]);
            params.append(el('label', null, 'Pick your move'), s.node);
            bind(() => doPlay(slug, { pick: s.value() }, bet, canvasHost, result, play));
        } else if (slug === 'cross_road') {
            // One stake, ten lanes, and the player decides at every lane. Place the bet, then
            // click Cross for each lane and Cash out when they want to stop. The stake is held
            // by the server until one of those two happens, so there is no lane chosen in
            // advance and the board never moves on its own.
            const MODES = [
                { value: 'medium', label: 'Medium', icon: '\u{1F3C3}' },
                { value: 'easy', label: 'Easy', icon: '\u{1F6B6}' },
                { value: 'hard', label: 'Hard', icon: '\u{1F525}' },
                { value: 'daredevil', label: 'Daredevil', icon: '\u{1F480}' }
            ];
            const modePick = seg(MODES);
            params.append(el('label', null, 'Difficulty'), modePick.node);
            params.append(el('div', 'casino-cross-hint',
                'Click Cross for each lane. Cash out whenever you like \u2014 the stake stays held until you do.'));
            bind(() => startCrossRoadRound(modePick.value(), bet, canvasHost, result, play));
            // A round left open by a reload is picked back up rather than stranded.
            resumeCrossRoad(canvasHost, result, play);
        }

        return stage;
    }

    /**
     * Throws a short burst of confetti over the panel a win is shown in.
     *
     * Removed by a timeout rather than by `animationend` alone, because an animation that
     * never starts -- a backgrounded tab, a browser that drops it -- would leave the nodes
     * invisible over the stage for the rest of the session.
     */
    function burstConfetti(host) {
        if (!host) return;
        if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;

        let layer = host.querySelector('.casino-confetti');
        if (!layer) {
            layer = el('div', 'casino-confetti');
            layer.setAttribute('aria-hidden', 'true');
            host.append(layer);
            window.setTimeout(() => layer.remove(), 1600);
        }

        // Reusing the layer means a run of quick wins does not stack layers over each other,
        // each with its own removal timer, on top of a stage that is being redrawn anyway.
        const colors = ['#34d399', '#22d3ee', '#fbbf24', '#f472b6', '#a78bfa', '#f87171'];
        for (let i = 0; i < 18; i += 1) {
            const bit = document.createElement('span');
            bit.style.setProperty('--x', (4 + Math.random() * 92).toFixed(1) + '%');
            bit.style.setProperty('--dx', (Math.random() * 120 - 60).toFixed(0) + 'px');
            bit.style.setProperty('--rot', (Math.random() * 720 - 360).toFixed(0) + 'deg');
            bit.style.setProperty('--d', Math.round(Math.random() * 180) + 'ms');
            bit.style.setProperty('--c', colors[i % colors.length]);
            layer.append(bit);
            window.setTimeout(() => bit.remove(), 1700);
        }
    }

    async function doPlay(slug, params, bet, host, resultEl, playBtn) {
        let settled = false;
        const betError = host.querySelector('.casino-bet-error') || playBtn.parentElement?.querySelector('.casino-bet-error');
        const clearError = () => { if (betError) { betError.textContent = ''; betError.style.display = 'none'; } };
        const showError = (msg) => { if (betError) { betError.textContent = msg; betError.style.display = 'block'; } };

        if (!token()) { showError('Sign in to play.'); return; }
        const wager = Number(bet());
        const currency = activeCurrency();
        const available = playableBalance();
        if (!Number.isFinite(wager) || wager < MIN_BET) { showError('Enter a valid bet.'); return; }
        if (wager > MAX_BET) { showError(`The maximum bet is $${MAX_BET.toLocaleString('en-US')}.`); return; }
        if (available < MIN_BET) {
            showError(currency === 'USD'
                ? 'Your USD balance is too low to play.'
                : `You have no ${currency} available to play. Deposit ${currency} or switch currency in the wallet.`);
            return;
        }
        if (wager > available) {
            showError(currency === 'USD' ? 'Insufficient balance.' : `Insufficient ${currency} balance.`);
            return;
        }
        clearError();
        // The stake leaves the balance on the press. The server settles atomically before the
        // animation, so this projected figure is what the account will hold if the round loses;
        // the win is written after the reveal, below.
        if (currency === 'USD' && typeof window.previewBalance === 'function') {
            window.previewBalance(available - wager, 'debit');
        }
        state.busy = true;
        playBtn.disabled = true;
        playBtn.classList.add('is-loading');
        resultEl.textContent = '';
        resultEl.className = 'casino-result';
        // Loading feedback in the visual while the bet is being placed, so the
        // gap between the click and the animation is never a dead frame. The spinner
        // alone: a "Spinning…"/"Rolling…" caption under every game was the first thing
        // every round showed, and the reveal that follows already says what happened.
        host.innerHTML = '<div class="casino-loading" aria-hidden="true">'
            + '<span class="casino-spinner"></span></div>';
        try {
            const clientSeed = getClientSeed();
            // Themed slots show their own slug in the URL; the API knows the shared engine
            // by its own key. This is the one place the two names meet.
            const body = { game: apiGameFor(slug), bet: wager, params, clientSeed, currency };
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
                // The bet is already settled by the time the animation runs, so the
                // visual is a courtesy, not the result. `requestAnimationFrame` is
                // paused when the tab is occluded, and a loop-driven animation
                // (plinko, crash) would otherwise never resolve and leave the Play
                // button disabled forever. Race it against a bound so the result
                // and the controls always come back.
                // Slots can run a bonus with many free spins, so they get a longer bound.
                // The themed variants use their own slugs, so match the family, not one name.
                const animLimit = slug.startsWith('slots') ? 45000 : 9000;
                await Promise.race([animate(slug, data, host, params), wait(animLimit)]);
            } catch (animError) {
                // A visual glitch must not hide a settled result.
                console.warn('[casino] animation failed', animError);
            }
            state.balance = Number(data.playBalance ?? data.balance ?? 0);
            setBalance(state.balance);
            if (typeof window.refreshBalance === 'function') window.refreshBalance({ silent: true });
            if (currency === 'USD' && typeof window.previewBalance === 'function') {
                // The real figure, now that the round is known. A win counts up in green; a
                // loss settles back to the debit it already showed.
                window.previewBalance(Number(data.playBalance ?? data.balance ?? state.balance), data.win ? 'credit' : 'debit');
            }
            paintResult(resultEl, data);
            // The roundbar names the round the proof belongs to. It used to count
            // plays in this tab from zero, which said nothing about the settled
            // round and started again on every reload.
            const roundEl = document.getElementById('casino-round');
            const settledNumber = data.verification && data.verification.betNumber;
            if (roundEl) roundEl.textContent = settledNumber ? '#' + settledNumber : '\u2014';
            // Resolves true only when a round was actually played and shown. The
            // caller clears the table's chips on it, and every early return -- not
            // signed in, invalid bet, failed request -- resolves undefined, so a
            // rejected spin leaves the chips where the player put them.
            settled = true;
            await refreshCommit();
            loadHistory();
            } catch (err) {
                host.innerHTML = '';
                // The projected debit only happened on screen. Put the account's real figure
                // back before showing the error, so a rejected bet does not look like a loss.
                if (typeof window.refreshBalance === 'function') window.refreshBalance({ silent: true });
                if (betError) { betError.textContent = err.message || 'Play failed.'; betError.style.display = 'block'; }
                resultEl.textContent = err.message || 'Play failed.';
                resultEl.className = 'casino-result is-error';
            } finally {
            state.busy = false;
            playBtn.classList.remove('is-loading');
            playBtn.disabled = playableBalance() < MIN_BET;
            repaintCurrency();
            // The public feed is refreshed only now. Your own bet is settled on the
            // server the moment it is placed, so it appears there with its multiplier
            // and payout; polling during the animation showed your result before the
            // reels, the ball or the wheel had finished moving.
            refreshLiveBets();
        }
        return settled;
    }

    function setBalance(v) {
        // `accountState.balance` is USD cash. When a coin is selected the game's figure is that
        // coin's fiat value, and writing it into the cash field would make the header price USD
        // as if it were the coin. The coin field itself is refreshed from the server instead.
        if (window.accountState && activeCurrency() === 'USD') window.accountState.balance = v;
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
                body: JSON.stringify({ clientSeed: getClientSeed(), game: currentGame() })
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
        let lastTick = 0;
        const step = (now) => {
            const p = Math.min(1, (now - start) / dur);
            const eased = 1 - Math.pow(1 - p, 3);
            node.textContent = money(from + (to - from) * eased);
            node.classList.add('is-bump');
            if (now - lastTick > 90) {
                lastTick = now;
                try { window.HoodbitsSounds?.play('tick'); } catch { /* audio is optional */ }
            }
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
        try {
            if (window.HoodbitsSounds) {
                if (data.push) window.HoodbitsSounds.play('cashout');
                else if (data.win) window.HoodbitsSounds.play('win', { multiplier: Number(data.multiplier) || 0 });
                else window.HoodbitsSounds.play('loss');
            }
        } catch { /* a sound failure must not stop the result from painting */ }
        if (data.win) {
            // Count the payout up from zero so a win reads as a payout, not a static label.
            elx.innerHTML = `<strong>Win <span class="casino-result-amount">${money(0)}</span></strong>`
                + `<span>${detail} \u00B7 ${data.multiplier}x</span>`;
            const amountEl = elx.querySelector('.casino-result-amount');
            if (amountEl) countMoney(amountEl, 0, Number(data.payout) || 0);
        } else {
            // A settled multiplier is what the bet paid: on a loss that is 0x, so
            // the line names the outcome and its detail instead of printing a
            // potential multiplier the bet never reached.
            elx.innerHTML = `<strong>${label}</strong><span>${detail}</span>`;
        }
        if (data.win && data.currency && data.currency !== 'USD' && Number(data.coinPayout) > 0) {
            const paid = document.createElement('span');
            paid.className = 'casino-result-coin';
            paid.textContent = `Paid ${currencyAmount(data.coinPayout)} ${data.currency}`;
            elx.append(paid);
        }
        if (data.capped) {
            // The multiplier and the money disagree only because the table win cap paid the
            // maximum. Saying it here is the difference between "the maths is wrong" and "the
            // cap applied", and the fairness proof still reproduces the uncapped figure.
            const cap = document.createElement('span');
            cap.className = 'casino-result-cap';
            cap.textContent = `Paid at the $${MAX_WIN.toLocaleString('en-US')} table maximum`;
            elx.append(cap);
        }
        if (data.win) {
            elx.classList.add('is-celebrate');
            // The stage the win happened on, which is the panel the confetti falls over. The
            // result line sits under the stage on narrow screens, so the visual is asked for
            // first and the parent is only the fallback.
            burstConfetti(elx.closest('.casino-visual') || elx.parentElement);
        }
    }

    // -------------------------------------------------------------- animation
    async function animate(slug, data, host, params) {
        host.innerHTML = '';
        if (slug === 'coinflip') {
            try { window.HoodbitsSounds?.play('flip'); } catch { /* audio is optional */ }
        }
        if (slug === 'crash') return animateCrash(data, host);
        if (slug === 'plinko') return animatePlinko(data, host);
        if (slug === 'slots' || slug === 'slots_outlaw' || slug === 'slots_candy') return animateSlots(data, host, slug);
        if (slug === 'coinflip') return animateCoin(data, host);
        if (slug === 'roulette') return animateRoulette(data, host);
        if (slug === 'wheel') return animateWheel(data, host);
        if (slug === 'keno') return animateKeno(data, host);
        if (slug === 'dragon_tiger') return animateDragonTiger(data, host);
        if (slug === 'baccarat') return animateBaccarat(data, host, params);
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
        const reduceMotion = window.matchMedia
            && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        if (reduceMotion) {
            coin.textContent = data.result?.coin === 'heads' ? 'HEADS' : 'TAILS';
            coin.classList.toggle('is-win', data.win);
            host.append(resultBadge(data.win ? 'Correct call' : 'Wrong side', data.win ? 'win' : 'loss'));
            return Promise.resolve();
        }
        coin.classList.add('is-flipping');
        return wait(1000).then(() => {
            coin.classList.remove('is-flipping');
            coin.textContent = data.result?.coin === 'heads' ? 'HEADS' : 'TAILS';
            coin.classList.toggle('is-win', data.win);
            host.append(resultBadge(data.win ? 'Correct call' : 'Wrong side', data.win ? 'win' : 'loss'));
        });
    }

    // ---------------------------------------------------------------- Slots
    const SLOT_SYMBOL_INFO = {
        ten: { label: '10', type: 'royal' },
        jack: { label: 'J', type: 'royal' },
        queen: { label: 'Q', type: 'royal' },
        king: { label: 'K', type: 'royal' },
        ace: { label: 'A', type: 'royal' },
        whiskey: { label: '\u{1F943}', type: 'premium' },
        money: { label: '\u{1F4B0}', type: 'premium' },
        dynamite: { label: '\u{1F9E8}', type: 'premium' },
        bandit: { label: '\u{1F920}', type: 'premium' },
        wild: { label: 'WILD', type: 'wild' },
        safe: { label: '\u{1F512}', type: 'scatter' }
    };
    const SLOT_LINE_ROWS = [
        [1, 1, 1, 1, 1], [0, 0, 0, 0, 0], [2, 2, 2, 2, 2], [0, 1, 2, 1, 0], [2, 1, 0, 1, 2],
        [1, 0, 0, 0, 1], [1, 2, 2, 2, 1], [0, 0, 1, 2, 2], [2, 2, 1, 0, 0], [0, 1, 2, 2, 1]
    ];
    const SLOT_LINE_COLORS = ['#fbbf24', '#38bdf8', '#f472b6', '#34d399', '#c084fc', '#fb923c', '#facc15', '#22d3ee', '#fb7185', '#a3e635'];

    // The two themed slots share the audited paytable but not the symbols. A candy machine
    // that deals whiskey, dynamite and a bandit is the same game wearing a different border,
    // which is exactly how they used to read. These maps are presentation only: the symbol
    // ids and their payouts stay the shared engine's.
    const SLOT_THEME_SYMBOLS = {
        candy: {
            whiskey: { emoji: '\u{1F36C}' }, money: { emoji: '\u{1F36D}' },
            dynamite: { emoji: '\u{1F36B}' }, bandit: { emoji: '\u{1F369}' },
            scatter: { emoji: '\u{1F381}' }, wildStamp: 'CANDY'
        },
        outlaw: { wildStamp: 'OUTLAW' }
    };

    function slotSymbolLabel(id, theme = 'bandit') {
        const info = SLOT_SYMBOL_INFO[id] || {};
        const skin = SLOT_THEME_SYMBOLS[theme] || {};
        return skin[id]?.emoji || skin[info.type]?.emoji || info.label || id;
    }

    // The bonus copy names the scatter by the theme's own symbol: a candy machine pays
    // in gifts, not safes, and calling it "Bandit Bonus" on a candy cabinet read as a bug.
    function slotThemeCopy(theme = 'bandit') {
        if (theme === 'candy') {
            return { scatters: 'gifts', scatterTitle: '3 GIFTS', bonus: 'CANDY BONUS', bonusTitle: 'Candy Bonus' };
        }
        if (theme === 'outlaw') {
            return { scatters: 'safes', scatterTitle: '3 SAFES', bonus: 'OUTLAW BONUS', bonusTitle: 'Outlaw Bonus' };
        }
        return { scatters: 'safes', scatterTitle: '3 SAFES', bonus: 'BANDIT BONUS', bonusTitle: 'Bandit Bonus' };
    }

    function slotSymbolNode(id, theme = 'bandit') {
        const info = SLOT_SYMBOL_INFO[id] || SLOT_SYMBOL_INFO.ten;
        const skin = SLOT_THEME_SYMBOLS[theme] || {};
        const label = skin[id]?.emoji || skin[info.type]?.emoji || info.label;
        const cell = el('div', 'slot-cell slot-sym-' + id + ' slot-theme-' + theme);
        if (info.type === 'royal') {
            cell.innerHTML = `<span class="slot-royal">${info.label}</span><span class="slot-royal-mark">${theme === 'candy' ? '\u2665' : '\u2666'}</span>`;
        } else if (info.type === 'wild') {
            cell.innerHTML = `<span class="slot-wild-word">WILD</span><span class="slot-wild-stamp">${skin.wildStamp || 'BANDIT'}</span>`;
        } else if (info.type === 'scatter') {
            cell.innerHTML = `<span class="slot-scatter-icon">${label}</span><span class="slot-scatter-word">BONUS</span>`;
        } else {
            cell.innerHTML = `<span class="slot-emoji">${label}</span>`;
        }
        return cell;
    }

    function slotRandomSymbol() {
        const ids = Object.keys(SLOT_SYMBOL_INFO);
        return ids[Math.floor(Math.random() * ids.length)];
    }

        /**
     * Cross the Road, played one lane at a time -- the "chicken" format.
     *
     * The stake is held by the server from the first Cross until the player cashes out or a
     * lane hits, so this board is a live round rather than a replay of a result that was
     * already paid. Every click is one request, and the lane the server returns is the one
     * that is drawn; nothing about the sequence is decided in the browser.
     *
     * The scene is a top-down road: the chicken starts on the near verge, each lane pays its
     * multiplier, traffic runs both ways, and the run ends either on the far kerb or under a
     * car. Crossing is also bound to Space / ArrowUp and cashing out to C, because a
     * click-a-lane-at-a-time game is exactly the one people play in a hurry.
     */
    const CROSS_CHICKEN_SVG = `
        <svg viewBox="0 0 48 48" role="img" aria-label="Chicken">
            <ellipse cx="24" cy="41" rx="14" ry="3.4" fill="#000" opacity=".35"/>
            <path d="M12 30c0-9 5-16 12-16s12 7 12 16v6a3 3 0 0 1-3 3H15a3 3 0 0 1-3-3z" fill="#f8fafc" stroke="#cbd5e1" stroke-width="1.6"/>
            <path d="M18 24c2.4-2.6 9.6-2.6 12 0" fill="none" stroke="#e2e8f0" stroke-width="1.6" stroke-linecap="round"/>
            <circle cx="24" cy="16" r="8.4" fill="#fef9c3" stroke="#f59e0b" stroke-width="1.8"/>
            <path d="M24 7.5c1.4 0 2.4 1 2.4 2.4 0 1.2-.8 2-1.8 2.2l-2.6-1.4c.4-1.9 1-3.2 2-3.2Z" fill="#ef4444"/>
            <path d="M32 13.6 40 16l-7.6 3z" fill="#f97316"/>
            <circle cx="26.6" cy="14.4" r="1.5" fill="#0f172a"/>
            <circle cx="22.4" cy="18.6" r="1.2" fill="#fca5a5" stroke="#f87171" stroke-width=".8"/>
            <path d="M18.6 33l-3.4 6.6M29.4 33l3.4 6.6" stroke="#f59e0b" stroke-width="2.6" stroke-linecap="round"/>
            <path d="M17 37.5h4M27 37.5h4" stroke="#fbbf24" stroke-width="2" stroke-linecap="round"/>
            <path d="M6 34c-.6-1.6 0-3 1.6-3.4 1.4-.4 2.6.4 3 1.8M42 34c.6-1.6 0-3-1.6-3.4-1.4-.4-2.6.4-3 1.8" fill="none" stroke="#e2e8f0" stroke-width="1.6" stroke-linecap="round"/>
        </svg>`;
    const CROSS_CAR_SVG = `
        <svg viewBox="0 0 40 72" role="img" aria-label="Car">
            <rect x="4" y="10" width="32" height="52" rx="10" fill="#dc2626" stroke="#fca5a5" stroke-width="2"/>
            <rect x="9" y="18" width="22" height="14" rx="5" fill="#0f172a" opacity=".75"/>
            <rect x="9" y="40" width="22" height="12" rx="5" fill="#7f1d1d"/>
            <rect x="7" y="6" width="8" height="6" rx="2" fill="#fde047"/>
            <rect x="25" y="6" width="8" height="6" rx="2" fill="#fde047"/>
            <rect x="7" y="60" width="8" height="5" rx="2" fill="#7f1d1d"/>
            <rect x="25" y="60" width="8" height="5" rx="2" fill="#7f1d1d"/>
            <rect x="15" y="42" width="10" height="3" rx="1.5" fill="#fecaca"/>
        </svg>`;

    function startCrossRoadRound(mode, betFn, host, resultEl, playBtn) {
        if (state.busy) return;
        const errorEl = playBtn.parentElement?.querySelector('.casino-bet-error');
        const showError = (message) => {
            if (errorEl) { errorEl.textContent = message; errorEl.style.display = 'block'; }
        };
        const wager = Number(betFn());
        const currency = activeCurrency();
        const available = playableBalance();
        if (!token()) return showError('Sign in to play.');
        if (!Number.isFinite(wager) || wager < MIN_BET) return showError('Enter a valid bet.');
        if (wager > MAX_BET) return showError(`The maximum bet is $${MAX_BET.toLocaleString('en-US')}.`);
        if (available < MIN_BET) {
            return showError(currency === 'USD'
                ? 'Your USD balance is too low to play.'
                : `You have no ${currency} available to play. Deposit ${currency} or switch currency in the wallet.`);
        }
        if (wager > available) {
            return showError(currency === 'USD' ? 'Insufficient balance.' : `Insufficient ${currency} balance.`);
        }
        if (errorEl) errorEl.textContent = '';
        state.busy = true;
        playBtn.disabled = true;
        playBtn.classList.add('is-loading');
        resultEl.textContent = '';
        resultEl.className = 'casino-result';
        host.innerHTML = '<div class="casino-loading" aria-hidden="true"><span class="casino-spinner"></span></div>';
        return (async () => {
            try {
                const start = await api('/api/user/casino/cross-road/start', {
                    method: 'POST',
                    body: JSON.stringify({ bet: wager, mode, currency, clientSeed: getClientSeed() })
                });
                state.balance = Number(start.playBalance ?? start.balance ?? state.balance);
                setBalance(state.balance);
                if (typeof window.refreshBalance === 'function') window.refreshBalance({ silent: true });
                if (currency === 'USD' && typeof window.previewBalance === 'function') {
                    window.previewBalance(state.balance, 'debit');
                }
                await playCrossRoadRound(start, host, resultEl);
            } catch (err) {
                host.innerHTML = '';
                if (typeof window.refreshBalance === 'function') window.refreshBalance({ silent: true });
                showError(err.message || 'Cross the Road could not start.');
                resultEl.textContent = err.message || 'Cross the Road could not start.';
                resultEl.className = 'casino-result is-error';
            } finally {
                state.busy = false;
                playBtn.classList.remove('is-loading');
                playBtn.disabled = playableBalance() < MIN_BET;
                repaintCurrency();
                refreshCommit();
                loadHistory();
                refreshLiveBets();
            }
        })();
    }

    /** A round left open in another tab or before a reload is picked back up, not orphaned. */
    async function resumeCrossRoad(host, resultEl, playBtn) {
        if (!token() || state.busy) return;
        try {
            const data = await api('/api/user/casino/cross-road/active');
            if (!data.round) {
                // A round left open for too long is settled by the server: cashed out
                // at the lanes it reached, or refunded if it never moved. Show that
                // result and refresh the balance instead of dropping it silently.
                if (data.settled) {
                    state.balance = Number(data.settled.playBalance ?? data.settled.balance ?? state.balance);
                    setBalance(state.balance);
                    if (typeof window.refreshBalance === 'function') window.refreshBalance({ silent: true });
                    toast(data.settled.refunded
                        ? 'Your open Cross the Road round was cancelled and the stake returned.'
                        : `Your open Cross the Road round was cashed out for ${money(data.settled.payout)}.`, 'info');
                    refreshCommit();
                    loadHistory();
                }
                return;
            }
            state.busy = true;
            playBtn.disabled = true;
            await playCrossRoadRound(data.round, host, resultEl);
        } catch {
            // No round to resume, or the read failed: the board stays ready for a new bet.
        } finally {
            state.busy = false;
            playBtn.disabled = playableBalance() < MIN_BET;
            repaintCurrency();
        }
    }

    function playCrossRoadRound(start, host, resultEl) {
        const bet = Number(start.bet) || 0;
        const ladder = Array.isArray(start.ladder) && start.ladder.length
            ? start.ladder
            : Array.from({ length: 10 }, (_, i) => ({ lane: i + 1, multiplier: 1 }));
        const total = ladder.length;
        const multOf = (index) => Number(ladder[index]?.multiplier) || 0;

        const lanes = ladder.map((entry, i) => {
            const speed = 2.4 + (i % 4) * 0.55;
            const reverse = i % 2 === 1 ? ' is-rev' : '';
            const cars = [0, 1, 2].map((n) => (
                `<span class="cr2-car${reverse}" style="--t:${(speed + n * 0.8).toFixed(2)}s;--d:${(n * 0.9 + i * 0.23).toFixed(2)}s"></span>`
            )).join('');
            return `<div class="cr2-lane" data-lane="${i + 1}">
                <span class="cr2-lane-mult">${Number(entry.multiplier).toFixed(2)}x</span>
                <div class="cr2-traffic" aria-hidden="true">${cars}</div>
            </div>`;
        }).join('');

        const root = el('div', 'cr2');
        root.innerHTML = `
            <div class="cr2-hud">
                <span class="cr2-mode">${start.modeLabel || 'Medium'}</span>
                <div class="cr2-metrics">
                    <div class="cr2-metric"><span>Multiplier</span><strong data-mult>1.00x</strong></div>
                    <div class="cr2-metric is-cash"><span>Cash out</span><strong data-cash>${money(0)}</strong></div>
                </div>
            </div>
            <div class="cr2-scene">
                <div class="cr2-verge is-start" aria-hidden="true"><span>START</span></div>
                <div class="cr2-road" role="img" aria-label="Traffic lanes">
                    ${lanes}
                </div>
                <div class="cr2-chicken" data-chicken aria-hidden="true">${CROSS_CHICKEN_SVG}</div>
                <div class="cr2-hitcar" data-hitcar aria-hidden="true">${CROSS_CAR_SVG}</div>
                <div class="cr2-stamp" aria-hidden="true">BUSTED</div>
            </div>
            <div class="cr2-caption" aria-live="polite">Bet placed. Cross into lane 1 for ${Number(multOf(0)).toFixed(2)}x.</div>
            <div class="cr2-controls">
                <div class="cr2-auto">
                    <label class="cr2-auto-label">
                        <input type="checkbox" data-auto>
                        <span>Auto cash out at</span>
                    </label>
                    <span class="cr2-auto-input">
                        <input type="number" data-auto-target min="1.01" step="0.1" value="${Math.max(1.5, Number(multOf(Math.min(3, total - 1))).toFixed(2))}">
                        <em>x</em>
                    </span>
                </div>
                <div class="cr2-actions">
                    <button type="button" class="cr2-btn cr2-cross" data-cross>Cross</button>
                    <button type="button" class="cr2-btn cr2-cash" data-cashout disabled>Cash out</button>
                </div>
            </div>
            <p class="cr2-keys"><kbd>Space</kbd> / <kbd>&uarr;</kbd> cross &middot; <kbd>C</kbd> cash out</p>`;
        host.replaceChildren(root);

        const laneEls = [...root.querySelectorAll('.cr2-lane')];
        const chicken = root.querySelector('[data-chicken]');
        const hitcar = root.querySelector('[data-hitcar]');
        const stamp = root.querySelector('.cr2-stamp');
        const multEl = root.querySelector('[data-mult]');
        const cashEl = root.querySelector('[data-cash]');
        const caption = root.querySelector('.cr2-caption');
        const crossBtn = root.querySelector('[data-cross]');
        const cashBtn = root.querySelector('[data-cashout]');
        const autoBox = root.querySelector('[data-auto]');
        const autoTarget = root.querySelector('[data-auto-target]');
        let step = Math.max(0, Math.min(total, Number(start.step) || 0));
        let busy = false;
        let settled = false;

        const placeChicken = (index, instant) => {
            // 0 is the near verge; lane 1 sits in the first band above it.
            const percent = index <= 0 ? 2 : 9 + ((index - 0.5) / total) * 83;
            if (instant) chicken.style.transition = 'none';
            chicken.style.bottom = percent + '%';
            if (instant) {
                void chicken.offsetWidth;
                chicken.style.transition = '';
            }
        };
        placeChicken(step, true);
        for (let i = 0; i < step; i += 1) laneEls[i].classList.add('is-safe');

        const autoTargetValue = () => {
            const value = Number(autoTarget.value);
            return Number.isFinite(value) && value > 1 ? value : 0;
        };

        const paint = () => {
            const next = ladder[step];
            const cleared = step > 0 ? multOf(step - 1) : 1;
            crossBtn.disabled = busy || step >= total || settled;
            crossBtn.innerHTML = step >= total
                ? 'All lanes crossed'
                : `Cross <small>${Number(next.multiplier).toFixed(2)}x</small>`;
            cashBtn.disabled = busy || step < 1 || settled;
            cashBtn.innerHTML = step < 1
                ? 'Cash out'
                : `Cash out <small>${money(bet * cleared)}</small>`;
            multEl.textContent = cleared.toFixed(2) + 'x';
            cashEl.textContent = money(step > 0 ? bet * cleared : 0);
            laneEls.forEach((node, index) => {
                node.classList.toggle('is-next', index === step && !settled);
                node.classList.toggle('is-current', index === step - 1);
            });
        };
        paint();

        const settle = (data, win) => {
            settled = true;
            state.balance = Number(data.playBalance ?? data.balance ?? state.balance);
            setBalance(state.balance);
            if (typeof window.refreshBalance === 'function') window.refreshBalance({ silent: true });
            if (typeof window.previewBalance === 'function') {
                window.previewBalance(state.balance, win ? 'credit' : 'debit');
            }
            const roundEl = document.getElementById('casino-round');
            if (roundEl && data.verification?.betNumber) roundEl.textContent = '#' + data.verification.betNumber;
            paintResult(resultEl, {
                game: 'cross_road',
                win,
                payout: Number(data.payout) || 0,
                multiplier: Number(data.multiplier) || 0,
                result: {
                    mode: start.mode,
                    modeLabel: start.modeLabel,
                    win,
                    multiplier: Number(data.multiplier) || 0,
                    step,
                    target: total,
                    bustedAt: data.busted ? data.lane : undefined,
                    survived: win ? step : Math.max(0, step - 1)
                }
            });
        };

        const stopKeys = () => document.removeEventListener('keydown', onKey);

        const cashOut = async (auto) => {
            if (busy || step < 1 || settled) return;
            busy = true;
            paint();
            try {
                const res = await api('/api/user/casino/cross-road/cashout', {
                    method: 'POST',
                    body: JSON.stringify({ roundId: start.roundId })
                });
                root.classList.add('is-win');
                chicken.classList.add('is-safe-hop');
                caption.textContent = `${auto ? 'Auto cashed out' : 'Cashed out'} at ${Number(res.multiplier).toFixed(2)}x for ${money(res.payout)}.`;
                multEl.textContent = Number(res.multiplier).toFixed(2) + 'x';
                cashEl.textContent = money(res.payout);
                crossBtn.disabled = true;
                cashBtn.disabled = true;
                cashBtn.innerHTML = `Cashed out <small>${money(res.payout)}</small>`;
                burstConfetti(root);
                settle(res, true);
                stopKeys();
            } catch (error) {
                caption.textContent = error.message || 'Cash out failed. Try again.';
            } finally {
                busy = false;
            }
        };

        cashBtn.addEventListener('click', () => cashOut(false));

        const cross = async () => {
            if (busy || step >= total || settled) return;
            busy = true;
            paint();
            caption.textContent = 'Crossing\u2026';
            try {
                const res = await api('/api/user/casino/cross-road/step', {
                    method: 'POST',
                    body: JSON.stringify({ roundId: start.roundId })
                });
                if (res.safe) {
                    const laneNode = laneEls[step];
                    laneNode.classList.add('is-safe');
                    step = Number(res.step) || step + 1;
                    placeChicken(step, false);
                    chicken.classList.remove('is-hop');
                    void chicken.offsetWidth;
                    chicken.classList.add('is-hop');
                    const cleared = multOf(step - 1);
                    caption.textContent = `Lane ${step} clear at ${cleared.toFixed(2)}x. ${step >= total ? 'Take the money.' : 'Cross again or cash out.'}`;
                    paint();
                    busy = false;
                    const target = autoTargetValue();
                    if (autoBox.checked && target && cleared >= target) {
                        await cashOut(true);
                    } else if (step >= total) {
                        cashBtn.focus({ preventScroll: true });
                    }
                } else {
                    const laneIndex = Math.max(0, Math.min(total - 1, (Number(res.lane) || step + 1) - 1));
                    laneEls[laneIndex].classList.add('is-hazard');
                    root.classList.add('is-bust', 'is-stop');
                    hitcar.style.bottom = 9 + ((laneIndex + 0.5) / total) * 83 + '%';
                    hitcar.classList.add('is-shown');
                    chicken.classList.add('is-hit');
                    stamp.classList.add('is-shown');
                    caption.textContent = `Hit at lane ${res.lane}. The round is over.`;
                    crossBtn.disabled = true;
                    cashBtn.disabled = true;
                    settle(res, false);
                    stopKeys();
                }
            } catch (error) {
                caption.textContent = error.message || 'That step could not be taken.';
            } finally {
                busy = false;
                paint();
            }
        };
        crossBtn.addEventListener('click', cross);

        const onKey = (event) => {
            if (event.defaultPrevented) return;
            const tag = String(event.target?.tagName || '').toLowerCase();
            if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
            if (event.code === 'Space' || event.code === 'ArrowUp') {
                event.preventDefault();
                cross();
            } else if (event.key === 'c' || event.key === 'C') {
                event.preventDefault();
                cashBtn.click();
            }
        };
        document.addEventListener('keydown', onKey);

        return new Promise((resolve) => {
            const observer = new MutationObserver(() => {
                if (settled) {
                    observer.disconnect();
                    stopKeys();
                    resolve();
                }
            });
            observer.observe(root, { attributes: true, subtree: true, attributeFilter: ['class', 'disabled'] });
        });
    }

function animateSlots(data, host, slug) {
        const r = data.result || {};
        const grid = Array.isArray(r.grid) ? r.grid : [];
        const reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        if (!grid.length) {
            host.append(resultBadge('Round complete', data.win ? 'win' : 'loss'));
            return Promise.resolve();
        }

        const theme = slug === 'slots_outlaw' ? 'outlaw' : slug === 'slots_candy' ? 'candy' : 'bandit';
        const themeCopy = slotThemeCopy(theme);
        const machine = el('div', `slot-machine is-${theme}` + (data.win ? ' is-win' : ''));
        const cabinet = el('div', 'slot-cabinet');
        const marquee = el('div', 'slot-marquee');
        const brand = theme === 'outlaw' ? 'OUTLAW HOODIES' : theme === 'candy' ? 'CANDYHOOD' : 'LE BANDIT';
        marquee.innerHTML = `<span class="slot-brand">${brand}</span>`
            + '<span class="slot-marquee-tag">5 \u00D7 3 \u00B7 10 PAYLINES</span>'
            + `<span class="slot-marquee-rtp">${theme === 'candy' ? 'SWEET WILDS' : theme === 'outlaw' ? 'OUTLAW WILDS' : 'STICKY WILDS'} \u00B7 1% HOUSE EDGE</span>`;
        const hud = el('div', 'slot-bonus-hud');
        hud.hidden = true;
        const frame = el('div', 'slot-frame');
        const gridWrap = el('div', 'slot-grid');
        const lineLayer = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        lineLayer.setAttribute('class', 'slot-lines');
        lineLayer.setAttribute('viewBox', '0 0 100 100');
        lineLayer.setAttribute('preserveAspectRatio', 'none');
        lineLayer.setAttribute('aria-hidden', 'true');
        const winbar = el('div', 'slot-winbar');
        const reels = [];
        for (let i = 0; i < 5; i += 1) {
            const reel = el('div', 'slot-reel');
            const strip = el('div', 'slot-strip');
            reel.append(strip);
            gridWrap.append(reel);
            reels.push({ reel, strip, visible: [] });
        }
        gridWrap.append(lineLayer);
        frame.append(gridWrap);
        cabinet.append(marquee, hud, frame, winbar);
        machine.append(cabinet);
        host.append(machine);

        const baseRows = grid.map((column) => column.slice());

        function fillReel(rf, column, loops) {
            rf.strip.innerHTML = '';
            for (let loop = 0; loop < loops; loop += 1) {
                for (let row = 0; row < 3; row += 1) rf.strip.append(slotSymbolNode(slotRandomSymbol(), theme));
            }
            for (let row = 0; row < 3; row += 1) rf.strip.append(slotSymbolNode(column[row], theme));
            const cellHeight = Math.max(40, Math.round(rf.reel.clientHeight / 3) || 78);
            for (const cell of rf.strip.children) cell.style.height = cellHeight + 'px';
            rf.visible = Array.from(rf.strip.children).slice(-3);
            return { land: loops * 3 * cellHeight };
        }

        function drop(reelGrid, fast, instant) {
            const promises = [];
            reels.forEach((rf, i) => {
                const { land } = fillReel(rf, reelGrid[i], fast ? 3 : 6);
                rf.reel.classList.remove('is-stopped');
                rf.reel.classList.add('is-spinning');
                rf.strip.style.transition = 'none';
                rf.strip.style.transform = 'translateY(0)';
                void rf.strip.offsetHeight;
                if (instant || reduce) {
                    rf.strip.style.transition = reduce ? 'transform 320ms cubic-bezier(.2,.7,.3,1)' : 'none';
                    rf.strip.style.transform = `translateY(-${land}px)`;
                    promises.push(wait(instant ? 0 : 340).then(() => {
                        rf.reel.classList.remove('is-spinning');
                        rf.reel.classList.add('is-stopped');
                    }));
                    return;
                }
                const duration = fast ? 190 + i * 40 : 640 + i * 150;
                const delay = fast ? i * 30 : i * 80;
                rf.strip.style.transition = `transform ${duration}ms cubic-bezier(.14,.72,.16,1)`;
                rf.strip.style.transform = `translateY(-${land}px)`;
                promises.push(wait(delay + duration).then(() => {
                    rf.reel.classList.remove('is-spinning');
                    rf.reel.classList.add('is-stopped');
                    rf.strip.style.transition = 'transform 220ms cubic-bezier(.34,1.5,.64,1)';
                    rf.strip.style.transform = `translateY(-${land - 3}px)`;
                    return wait(90).then(() => { rf.strip.style.transform = `translateY(-${land}px)`; });
                }));
            });
            return Promise.all(promises);
        }

        function clearMarks() {
            lineLayer.innerHTML = '';
            for (const rf of reels) for (const cell of rf.visible) cell.classList.remove('is-win', 'is-sticky', 'is-scatter');
        }

        function paintLines(lines, layout) {
            clearMarks();
            const safeCells = [];
            for (let reel = 0; reel < 5; reel += 1) {
                for (let row = 0; row < 3; row += 1) {
                    const cell = reels[reel].visible[row];
                    if (!cell) continue;
                    if (layout[reel][row] === 'safe') { cell.classList.add('is-scatter'); safeCells.push(cell); }
                    if (layout[reel][row] === 'wild') cell.classList.add('is-sticky');
                }
            }
            const wins = Array.isArray(lines) ? lines : [];
            wins.forEach((win, index) => {
                const color = SLOT_LINE_COLORS[win.line % SLOT_LINE_COLORS.length];
                const points = [];
                (win.positions || []).forEach(([reel, row]) => {
                    points.push(`${(reel + 0.5) * 20},${(row + 0.5) * (100 / 3)}`);
                    const cell = reels[reel]?.visible?.[row];
                    if (cell) cell.classList.add('is-win');
                });
                if (points.length) {
                    const line = document.createElementNS('http://www.w3.org/2000/svg', 'polyline');
                    line.setAttribute('points', points.join(' '));
                    line.setAttribute('fill', 'none');
                    line.setAttribute('stroke', color);
                    line.setAttribute('stroke-width', '1.1');
                    line.setAttribute('stroke-linecap', 'round');
                    line.setAttribute('stroke-linejoin', 'round');
                    line.setAttribute('opacity', '0.92');
                    line.style.filter = `drop-shadow(0 0 2px ${color})`;
                    line.style.animationDelay = `${index * 70}ms`;
                    line.classList.add('slot-line');
                    lineLayer.append(line);
                }
            });
            if (!wins.length && safeCells.length < 3) {
                winbar.innerHTML = '<span class="slot-winbar-idle">No payline this drop \u00B7 spin again</span>';
            } else if (wins.length) {
                const total = wins.reduce((sum, w) => sum + Number(w.bet || 0), 0);
                winbar.innerHTML = `<span class="slot-winbar-total">${wins.length} line${wins.length === 1 ? '' : 's'} \u00B7 ${total.toFixed(2)}x</span>`
                    + wins.slice(0, 4).map((w) => `<span class="slot-line-chip">L${w.line + 1} ${slotSymbolLabel(w.symbol, theme)} \u00D7${w.count}</span>`).join('');
            } else if (safeCells.length >= 3) {
                winbar.innerHTML = `<span class="slot-winbar-total">${safeCells.length} ${themeCopy.scatters} \u00B7 ${themeCopy.bonusTitle}</span>`
                    + '<span class="slot-line-chip">Free spins incoming</span>';
            }
            return safeCells.length;
        }

        async function bonusRound(bonus) {
            const intro = el('div', 'slot-bonus-intro');
            intro.innerHTML = `<span class="slot-bonus-kicker">${themeCopy.scatterTitle} UNLOCKED</span>`
                + `<strong class="slot-bonus-title">${themeCopy.bonus}</strong>`
                + `<span class="slot-bonus-award">${bonus.awarded} FREE SPINS</span>`
                + `<span class="slot-bonus-copy">Every wild sticks \u00B7 3 ${themeCopy.scatters} add 2 more spins</span>`;
            frame.append(intro);
            cabinet.classList.add('is-bonus');
            await wait(reduce ? 500 : 1500);
            intro.classList.add('is-leaving');
            await wait(reduce ? 80 : 450);
            intro.remove();

            let skipped = false;
            hud.hidden = false;
            const spinLabel = el('strong', 'slot-hud-spin', '');
            const totalLabel = el('strong', 'slot-hud-total', '0.00x');
            const stickyLabel = el('span', 'slot-hud-sticky', 'Sticky wilds \u00B7 0');
            const skip = el('button', 'slot-hud-skip', 'Skip bonus');
            skip.type = 'button';
            skip.addEventListener('click', () => { skipped = true; skip.disabled = true; skip.textContent = 'Finishing\u2026'; });
            hud.innerHTML = `<span class="slot-hud-kicker">${themeCopy.bonus}</span>`;
            const stats = el('div', 'slot-hud-stats');
            stats.append(spinLabel, stickyLabel, totalLabel, skip);
            hud.append(stats);

            let won = 0;
            for (const spin of bonus.spins) {
                const instant = skipped;
                spinLabel.textContent = `SPIN ${spin.index} / ${bonus.awarded}`;
                await drop(spin.grid, true, instant);
                paintLines(spin.lines, spin.grid);
                won = Math.round((won + Number(spin.win || 0)) * 100) / 100;
                totalLabel.textContent = won.toFixed(2) + 'x';
                stickyLabel.textContent = `Sticky wilds \u00B7 ${spin.stickyWilds || 0}`;
                frame.classList.toggle('is-retrigger', !!spin.retriggered);
                cabinet.classList.toggle('has-line-win', (spin.lines || []).length > 0);
                if (!instant) await wait(reduce ? 100 : 260);
            }
            skip.remove();
            spinLabel.textContent = 'BONUS COMPLETE';
            totalLabel.textContent = won.toFixed(2) + 'x';
            stickyLabel.textContent = 'Wilds collected';
            cabinet.classList.remove('is-bonus');
            cabinet.classList.add('is-bonus-done');
            if (won > 0) {
                winbar.innerHTML = `<span class="slot-winbar-total">Bonus paid ${won.toFixed(2)}x</span>`
                    + `<span class="slot-line-chip">${bonus.awarded} free spins</span>`;
            }
            await wait(reduce ? 160 : 650);
            return won;
        }

        return drop(baseRows, false, false).then(() => {
            paintLines(r.lines, baseRows);
            cabinet.classList.toggle('has-line-win', (r.lines || []).length > 0);
            if (data.win) cabinet.classList.add('is-celebrate');
            if (r.freeSpins && r.freeSpins.triggered && Array.isArray(r.freeSpins.spins) && r.freeSpins.spins.length) {
                return wait(420).then(() => bonusRound(r.freeSpins));
            }
            return wait(300);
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
        // Pocket ring so the ball visibly sits in a slot, not on a flat disc.
        const ring = el('div', 'casino-wheel-ring');
        const pointer = el('div', 'casino-wheel-pointer');
        const ball = el('div', 'casino-ball');
        const wrap = el('div', 'casino-roulette');
        wrap.append(wheel, ring, pointer, ball);
        host.append(wrap);
        void wheel.offsetWidth;

        const reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        const seg = 360 / segs;
        // The pocket's *centre* goes under the pointer, not its leading edge. The conic
        // gradient paints pocket i from i*seg to (i+1)*seg, so rotating by -i*seg stops the
        // boundary between two pockets at the top -- the ball then sits half in each. The half
        // segment is what puts it in the middle of the pocket it settled on.
        const landing = (360 - (r.spin + 0.5) * seg + 360) % 360;
        // Each spin starts from where the last one stopped and adds five full turns on top.
        // Before this, every spin transitioned to the same absolute angle, so the second spin
        // of a session moved the wheel by a few degrees (or backwards) and the ball, whose
        // target never changed at all after the first round, did not move.
        const wheelFrom = Number(wheel.dataset.spinAngle || 0);
        const wheelTarget = wheelFrom + 360 * 5 + (((landing - ((wheelFrom + 360 * 5) % 360)) % 360) + 360) % 360;
        wheel.dataset.spinAngle = String(wheelTarget);
        // Ball orbits counter-clockwise several turns, then settles at the top.
        const ballOrbit = Number(ball.dataset.spinAngle || 0) - 360 * 7;
        ball.dataset.spinAngle = String(ballOrbit);

        if (reduce) {
            // Still spin, just shorter and gentler — never a hard jump.
            wheel.style.transition = 'transform 1.4s cubic-bezier(.2,.7,.3,1)';
            ball.style.transition = 'transform 1.2s cubic-bezier(.2,.7,.3,1)';
            wheel.style.transform = `rotate(${wheelTarget}deg)`;
            ball.style.transform = `rotate(${ballOrbit}deg) translateY(-84px)`;
            return wait(1200).then(() => {
                ball.style.transition = 'transform 0.6s cubic-bezier(.34,1.4,.64,1)';
                ball.style.transform = `rotate(${ballOrbit}deg) translateY(-30px) scale(.92)`;
                return wait(650);
            }).then(() => {
                const color = r.spin === 0 ? 'green' : RED.has(r.spin) ? 'red' : 'black';
                wrap.append(resultBadge(`${r.spin} ${color}`, color));
            });
        }

        // Phase 1: wheel spins clockwise, ball orbits counter-clockwise at the rim.
        wheel.style.transition = 'transform 4s cubic-bezier(.12,.62,.05,1)';
        ball.style.transition = 'transform 3.6s cubic-bezier(.2,.7,.3,1)';
        wheel.style.transform = `rotate(${wheelTarget}deg)`;
        ball.style.transform = `rotate(${ballOrbit}deg) translateY(-84px)`;

        // Phase 2: ball drops off the rim into the pocket with a bounce.
        return wait(3650).then(() => {
            ball.style.transition = 'transform 0.7s cubic-bezier(.34,1.56,.64,1)';
            ball.style.transform = `rotate(${ballOrbit}deg) translateY(-30px) scale(.92)`;
            return wait(750);
        }).then(() => {
            const color = r.spin === 0 ? 'green' : RED.has(r.spin) ? 'red' : 'black';
            wrap.append(resultBadge(`${r.spin} ${color}`, color));
        });
    }

    // ------------------------------------------------- Auto Roulette — Horizontal Reel Live Table
const AR_RED = new Set([1, 3, 5, 7, 9, 12, 14, 16, 18, 19, 21, 23, 25, 27, 30, 32, 34, 36]);
const REEL_NUMBERS = [0, 32, 15, 19, 4, 21, 2, 25, 17, 34, 6, 27, 13, 36, 11, 30, 8, 23, 10, 5, 24, 16, 33, 1, 20, 14, 31, 9, 22, 18, 29, 7, 28, 12, 35, 3, 26];
const TILES_PER_LOOP = 37;
const REEL_LOOP_COUNT = 6;

function arColor(n) { return n === 0 ? "green" : [1,3,5,7,9,12,14,16,18,19,21,23,25,27,30,32,34,36].includes(n) ? "red" : "black"; }

// The green pocket has no number on the wheel, so its tiles carry the emblem
// instead of a zero, the same as the wheel's own green pocket.
const AR_TILE_EMBLEM = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4.5 19V9.6c0-1.1.8-1.8 1.8-1.5L12 10l5.7-1.9c1-.3 1.8.4 1.8 1.5V19l-4.1-1.5L12 20l-3.4-2.5z" fill="#04130d"/><path d="M9 8.3V6.6a3 3 0 0 1 6 0v1.7" fill="none" stroke="#04130d" stroke-width="2" stroke-linecap="round"/></svg>';

function arTileFace(number) {
  return number === 0 ? '<span class="ar-tile-emblem" aria-hidden="true">' + AR_TILE_EMBLEM + '</span>' : String(number);
}

function buildReelTrack() {
  let html = "";
  for (let loop = 0; loop < REEL_LOOP_COUNT; loop++) {
    for (const n of REEL_NUMBERS) {
      const cls = n === 0 ? "is-green" : AR_RED.has(n) ? "is-red" : "is-black";
      if (n === 0) {
        html += '<div class="ar-tile ' + cls + '" data-number="0"><span class="ar-tile-emblem" aria-hidden="true">' + AR_TILE_EMBLEM + '</span></div>';
      } else {
        html += '<div class="ar-tile ' + cls + '" data-number="' + n + '"><span class="ar-tile-num">' + n + '</span></div>';
      }
    }
  }
  return { innerHTML: html };
}

// Tiles are separated by a small gap, so the distance between two tile stops is
// the tile width plus that gap. Passing only the width would land every spin a
// few pixels further off for each tile that was skipped.
function getTileCenterScroll(targetNumber, containerWidth, tileWidth, loopOffset, tileStride) {
  const baseIndex = REEL_NUMBERS.indexOf(targetNumber);
  if (baseIndex === -1 || !Number.isFinite(tileWidth) || tileWidth <= 0) return 0;
  const stride = Number.isFinite(tileStride) && tileStride > 0 ? tileStride : tileWidth;
  const targetIndex = baseIndex + TILES_PER_LOOP * loopOffset;
  return targetIndex * stride - (containerWidth / 2) + (tileWidth / 2);
}

function renderAutoRoulette(root, m) {
  // Auto Roulette is one of the 18 games, so it mounts in the same shared GameShell as
  // every other table. It keeps its own arena and betting footer inside the shell stage.
  const shell = window.HoodbitsGameShell.mount(root, {
    slug: "auto_roulette",
    name: m.name,
    desc: m.desc,
    art: GAME_ART.auto_roulette || "",
    variant: "casino-ar-new",
    includeRoundbar: false,
    includeHistory: false,
    onFair: () => openFairnessSheet(),
    howItWorks: () => openHowItWorks()
  });
  const wrap = shell.wrap;
  shell.stage.innerHTML = `
    <main class="ar-arena">
      <div class="ar-status-bar">
        <div class="ar-control-bar">
          <button class="ar-sound-btn" id="ar-sound-btn" aria-label="Toggle sound">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14M15.54 8.46a5 5 0 0 1 0 7.07"/></svg>
          </button>
          <button class="ar-fair-btn-small" id="ar-fair-btn-small" aria-label="Fairness" title="Fairness">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l7 3v5c0 4.5-3 8-7 10-4-2-7-5.5-7-10V6l7-3z"/><path d="M9 12l2 2 4-4"/></svg>
            <span>Fairness</span>
          </button>
        </div>
        <div class="ar-status-center">
          <span class="ar-status-label" id="ar-status-label">ROLLING IN</span>
          <span class="ar-countdown" id="ar-countdown">15.00</span>
          <div class="ar-result" id="ar-result-display" hidden>
            <span class="ar-result-tile" id="ar-result-number">0</span>
            <span class="ar-result-color" id="ar-result-color">HOOD</span>
          </div>
        </div>
        <button class="ar-previous" id="ar-previous-btn" type="button" aria-label="Open the roll history">
          <span class="ar-previous-label">Previous Rolls</span>
          <span class="ar-previous-rolls" id="ar-previous-rolls"></span>
        </button>
      </div>

      <div class="ar-reel-container" id="ar-reel-container">
        <div class="ar-glowing-bar" id="ar-glowing-bar">
          <span class="ar-glowing-bar-fill" id="ar-glowing-bar-fill" aria-hidden="true"></span>
        </div>
        <div class="ar-reel-track" id="ar-reel-track"></div>
        <div class="ar-center-pointer" id="ar-center-pointer" aria-hidden="true">
          <span class="ar-pointer-line"></span>
          <span class="ar-pointer-cap"></span>
          <span class="ar-pointer-cap"></span>
        </div>
      </div>

      <div class="ar-provably" id="ar-provably" hidden>
        <span class="ar-provably-label" id="ar-provably-label">Seed locked</span>
        <code class="ar-provably-hash" id="ar-provably-hash"></code>
      </div>

    </main>

    <footer class="ar-betting">
      <div class="ar-mode-tabs" role="tablist">
        <button role="tab" class="ar-mode-tab is-active" data-mode="manual" aria-selected="true">Manual</button>
        <button role="tab" class="ar-mode-tab" data-mode="auto" aria-selected="false" title="Repeat your last colour and amount every round">Auto</button>
      </div>

      <div class="ar-bet-input-row">
        <label class="ar-bet-label">Bet Amount (USD value)</label>
        <div class="ar-bet-wrap">
          <span class="ar-bet-coin" aria-hidden="true"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#16d96b" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M12 6v12M6 12h12"/></svg></span>
          <input class="ar-bet-input" id="ar-amount" type="number" min="${MIN_BET}" max="${MAX_BET}" step="0.1" value="1.00" inputmode="decimal">
          <div class="ar-bet-chips">
            <button class="ar-chip" data-action="half" type="button">½</button>
            <button class="ar-chip" data-action="double" type="button">2x</button>
            <button class="ar-chip" data-action="max" type="button">Max</button>
          </div>
        </div>
        <p class="ar-bet-limits">${BET_LIMITS_COPY}</p>
        <p class="ar-bet-currency" id="ar-bet-currency"></p>
      </div>

      <div class="ar-bet-cards" role="group" aria-label="Color bets">
        <button class="ar-bet-card is-red" data-pick="color" data-value="red" data-multiplier="2.04">
          <span class="ar-bet-card-indicator" aria-hidden="true"></span>
          <span class="ar-bet-card-label">Red</span>
          <span class="ar-bet-card-mult">x2.04</span>
          <div class="ar-bet-card-stats">
            <span class="ar-bet-players">0 players</span>
            <span class="ar-bet-wagered">$0.00</span>
          </div>
        </button>
        <button class="ar-bet-card is-green" data-pick="color" data-value="green" data-multiplier="36.63">
          <span class="ar-bet-card-indicator" aria-hidden="true">${AR_TILE_EMBLEM}</span>
          <span class="ar-bet-card-label">Hood</span>
          <span class="ar-bet-card-mult">x36.63</span>
          <div class="ar-bet-card-stats">
            <span class="ar-bet-players">0 players</span>
            <span class="ar-bet-wagered">$0.00</span>
          </div>
        </button>
        <button class="ar-bet-card is-black" data-pick="color" data-value="black" data-multiplier="2.04">
          <span class="ar-bet-card-indicator" aria-hidden="true"></span>
          <span class="ar-bet-card-label">Black</span>
          <span class="ar-bet-card-mult">x2.04</span>
          <div class="ar-bet-card-stats">
            <span class="ar-bet-players">0 players</span>
            <span class="ar-bet-wagered">$0.00</span>
          </div>
        </button>
      </div>

      <div class="ar-bet-error" id="ar-bet-error" role="alert"></div>
    </footer>
  `;
  // Currency belongs under the bets, where it reads as context for the whole footer
  // instead of squeezing the amount field into a second row.
  const bettingFooter = wrap.querySelector('.ar-betting');
  const movedCurrency = wrap.querySelector('#ar-bet-currency');
  if (bettingFooter && movedCurrency) bettingFooter.append(movedCurrency);

  const reelTrack = wrap.querySelector("#ar-reel-track");
  const reelContainerEl = wrap.querySelector("#ar-reel-container");
  const centerPointer = wrap.querySelector("#ar-center-pointer");
  const glowingBar = wrap.querySelector("#ar-glowing-bar");
  const glowingBarFill = wrap.querySelector("#ar-glowing-bar-fill");
  const resultDisplay = wrap.querySelector("#ar-result-display");
  const resultNumber = wrap.querySelector("#ar-result-number");
  const resultColor = wrap.querySelector("#ar-result-color");
  const provablyEl = wrap.querySelector("#ar-provably");
  const provablyLabel = wrap.querySelector("#ar-provably-label");
  const provablyHash = wrap.querySelector("#ar-provably-hash");
  const previousRollsEl = wrap.querySelector("#ar-previous-rolls");
  const previousBtnEl = wrap.querySelector("#ar-previous-btn");
  const statusLabel = wrap.querySelector("#ar-status-label");
  const countdownEl = wrap.querySelector("#ar-countdown");
  const betInput = wrap.querySelector("#ar-amount");
  const currencyEl = wrap.querySelector("#ar-bet-currency");
  const paintCurrency = () => {
    const code = activeCurrency();
    const available = playableBalance();
    if (currencyEl) {
      currencyEl.textContent = `Playing in ${code}`;
      currencyEl.classList.toggle('is-empty', available < 0.1);
    }
    if (available < 0.1) lockBettingControls(true);
  };
  currencyRepaintHandlers.add(paintCurrency);
  const betError = wrap.querySelector("#ar-bet-error");
  const betCards = wrap.querySelectorAll(".ar-bet-card");
  const modeTabs = wrap.querySelectorAll(".ar-mode-tab");
  const betChips = wrap.querySelectorAll(".ar-chip");
  const soundBtn = wrap.querySelector("#ar-sound-btn");
  const fairBtnSmall = wrap.querySelector("#ar-fair-btn-small");

  // Build reel track
  const trackHtml = buildReelTrack().innerHTML;
  reelTrack.innerHTML = trackHtml;

  // Back, Favorite, How It Works and Fairness come from the shared GameShell. The small
  // shield beside the sound button still opens the live round history for this table.
  if (fairBtnSmall) fairBtnSmall.addEventListener("click", () => { openFairnessSheet(); });
  // The previous rolls are the way into the full history: the pill shows the
  // last few, the sheet shows the last hundred.
  previousBtnEl.addEventListener("click", () => { openHistorySheet(); });

  // The last table state, so a sheet opened between polls still has the rounds
  // and the commitment it needs.
  let lastState = null;
  // The round whose wheel has already stopped on screen. Until the next round
  // opens, the status slot says what the wheel landed on instead of ticking.
  let landedRoundId = null;
  // Where the strip is currently resting, in pixels. The reel used to snap back to
  // 0 at the start of every round, which threw the landed number off screen before
  // the next spin. It now keeps its position and each spin travels forward from it.
  let reelPosition = 0;
  let spinCount = 0;

  // Three table states, each with its own guide:
  //   betting - the green rail, no needle;
  //   spinning - the needle, no rail;
  //   landed   - neither, so the lit pocket is the only thing in the strip.
  function setGuide({ bar, pointer }) {
    if (glowingBar) glowingBar.hidden = !bar;
    if (centerPointer) centerPointer.hidden = !pointer;
    if (glowingBar) glowingBar.classList.remove("is-rolling");
    if (glowingBarFill) glowingBarFill.style.display = "none";
  }
  function showBettingGuide() { setGuide({ bar: true, pointer: false }); }
  function showSpinGuide() { setGuide({ bar: false, pointer: true }); }
  function hideGuides() { setGuide({ bar: false, pointer: false }); }
  showBettingGuide();

  // ---------------------------------------------------------------------
  // Sound: the spin, the ticks as the pockets pass the pointer, and the pocket
  // the wheel stops on. Synthesised with Web Audio, so there is no asset to
  // download and nothing to autoplay before the first tap.
  // ---------------------------------------------------------------------
  let audioCtx = null;
  let soundOn = true;
  try { soundOn = localStorage.getItem("ar-sound") !== "off"; } catch (error) { soundOn = true; }

  function soundContext() {
    if (!soundOn) return null;
    try {
      if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      if (audioCtx.state === "suspended") audioCtx.resume().catch(() => {});
      return audioCtx;
    } catch (error) {
      return null;
    }
  }

  function soundTone({ freq, endFreq = freq, type = "triangle", gain = 0.05, attack = 0.006, hold = 0, release = 0.16, delay = 0 }) {
    const ctx = soundContext();
    if (!ctx) return;
    const t0 = ctx.currentTime + delay;
    const osc = ctx.createOscillator();
    const amp = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, t0);
    if (endFreq !== freq) osc.frequency.exponentialRampToValueAtTime(Math.max(20, endFreq), t0 + attack + hold + release);
    amp.gain.setValueAtTime(0.0001, t0);
    amp.gain.exponentialRampToValueAtTime(Math.max(0.0002, gain), t0 + attack);
    if (hold > 0) amp.gain.setValueAtTime(gain, t0 + attack + hold);
    amp.gain.exponentialRampToValueAtTime(0.0001, t0 + attack + hold + release);
    osc.connect(amp).connect(ctx.destination);
    osc.start(t0);
    osc.stop(t0 + attack + hold + release + 0.03);
  }

  function soundNoise({ duration = 0.5, gain = 0.05, from = 400, to = 1600 }) {
    const ctx = soundContext();
    if (!ctx) return;
    const frames = Math.max(1, Math.floor(ctx.sampleRate * duration));
    const buffer = ctx.createBuffer(1, frames, ctx.sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < frames; i++) data[i] = Math.random() * 2 - 1;
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    const filter = ctx.createBiquadFilter();
    filter.type = "bandpass";
    filter.Q.value = 0.8;
    const t0 = ctx.currentTime;
    filter.frequency.setValueAtTime(from, t0);
    filter.frequency.exponentialRampToValueAtTime(to, t0 + duration);
    const amp = ctx.createGain();
    amp.gain.setValueAtTime(0.0001, t0);
    amp.gain.exponentialRampToValueAtTime(gain, t0 + 0.06);
    amp.gain.exponentialRampToValueAtTime(0.0001, t0 + duration);
    src.connect(filter).connect(amp).connect(ctx.destination);
    src.start(t0);
    src.stop(t0 + duration + 0.05);
  }

  function playTick(strength = 1) {
    soundTone({ freq: 1600 + Math.random() * 600, type: "square", gain: 0.008 + 0.016 * strength, attack: 0.002, release: 0.026 });
  }

  function playSpinSound() {
    soundNoise({ duration: 0.8, gain: 0.05, from: 260, to: 1500 });
    soundTone({ freq: 80, endFreq: 150, type: "sine", gain: 0.045, hold: 0.2, release: 0.55 });
  }

  // The pocket thud, then a rising three-note chime on a win, a falling pair
  // on a loss, and nothing more when the spin was only watched.
  function playLandSound(color, won) {
    soundTone({ freq: 170, endFreq: 55, type: "sine", gain: 0.14, attack: 0.003, release: 0.24 });
    soundNoise({ duration: 0.16, gain: 0.04, from: 2200, to: 500 });
    if (won === true) {
      soundTone({ freq: 523.25, type: "sine", gain: 0.5, attack: 0.004, hold: 0.09, release: 0.24 });
      soundTone({ freq: 659.25, type: "sine", gain: 0.5, attack: 0.004, hold: 0.09, release: 0.24, delay: 0.1 });
      soundTone({ freq: 783.99, type: "sine", gain: 0.5, attack: 0.004, hold: 0.12, release: 0.38, delay: 0.2 });
    } else if (won === false) {
      soundTone({ freq: 330, endFreq: 240, type: "sine", gain: 0.35, attack: 0.005, hold: 0.1, release: 0.28, delay: 0.08 });
      soundTone({ freq: 240, endFreq: 150, type: "sine", gain: 0.35, attack: 0.005, hold: 0.12, release: 0.4, delay: 0.22 });
    }
  }

  function showToast(message, tone) {
    document.querySelector(".ar-toast")?.remove();
    const toast = document.createElement("div");
    toast.className = "ar-toast is-" + tone;
    toast.textContent = message;
    document.body.append(toast);
    requestAnimationFrame(() => toast.classList.add("is-in"));
    setTimeout(() => {
      toast.classList.remove("is-in");
      setTimeout(() => toast.remove(), 240);
    }, 2600);
  }

  // The pocket the wheel stopped on stays lit until the next round opens.
  function markWinnerTile(number) {
    for (const tile of reelTrack.querySelectorAll(".ar-tile")) {
      tile.classList.toggle("is-winner", tile.dataset.number === String(number));
    }
  }

  function clearWinnerTile() {
    for (const tile of reelTrack.querySelectorAll(".ar-tile.is-winner")) {
      tile.classList.remove("is-winner");
    }
  }

  // The winning card gets the white outline and the profit line the reference
  // shows; the other two step back. The previous amount is kept so the next
  // betting window gets its player counts and totals back untouched.
  function clearRoundResult() {
    for (const card of betCards) {
      card.classList.remove("is-round-winner", "is-round-loser");
      const wageredEl = card.querySelector(".ar-bet-wagered");
      if (!wageredEl) continue;
      if (wageredEl.dataset.roundValue !== undefined) {
        wageredEl.textContent = wageredEl.dataset.roundValue;
        delete wageredEl.dataset.roundValue;
      }
      wageredEl.classList.remove("is-win");
    }
  }

  function paintRoundResult(color) {
    const won = Boolean(userPlacedBet) && userPlacedBet.value === color;
          const payout = won ? Math.min(MAX_WIN, userPlacedBet.amount * userPlacedBet.multiplier) : 0;
    for (const card of betCards) {
      const isWinner = card.dataset.value === color;
      card.classList.toggle("is-round-winner", isWinner);
      card.classList.toggle("is-round-loser", !isWinner);
      const wageredEl = card.querySelector(".ar-bet-wagered");
      if (!wageredEl) continue;
      if (wageredEl.dataset.roundValue === undefined) {
        wageredEl.dataset.roundValue = wageredEl.textContent;
      }
      if (isWinner) {
        wageredEl.textContent = "+$" + payout.toFixed(2);
        wageredEl.classList.add("is-win");
      }
    }
  }

  // Easing that keeps most of the movement early and crawls in at the end, so
  // the wheel visibly slows over the last pocket instead of stopping dead.
  function easeOutQuint(t) { return 1 - Math.pow(1 - t, 5); }
  function easeInOutCubic(t) { return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2; }

  // Sound on by default; the choice survives a reload. The first tap on this
  // button is also what unlocks audio in browsers that start suspended.
  function paintSoundIcon() {
    const svg = soundBtn.querySelector("svg");
    if (!svg) return;
    svg.innerHTML = soundOn
      ? '<polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14M15.54 8.46a5 5 0 0 1 0 7.07"/>'
      : '<path d="M19.07 4.93a10 10 0 0 1 0 14.14M15.54 8.46a5 5 0 0 1 0 7.07"/><line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/>';
  }
  soundBtn.classList.toggle("is-muted", !soundOn);
  soundBtn.setAttribute("aria-pressed", String(soundOn));
  paintSoundIcon();
  soundBtn.addEventListener("click", () => {
    soundOn = !soundOn;
    try { localStorage.setItem("ar-sound", soundOn ? "on" : "off"); } catch (error) { /* private mode */ }
    soundBtn.classList.toggle("is-muted", !soundOn);
    soundBtn.setAttribute("aria-pressed", String(soundOn));
    paintSoundIcon();
    if (soundOn) soundTone({ freq: 880, gain: 0.03, release: 0.09 });
  });

  const REEL_SPIN_MS = 4200;

  async function animateReel(fromScroll, targetScroll, tileWidth, tileStride) {
    const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    const total = reduced ? 1400 : REEL_SPIN_MS;
    reelTrack.style.transition = "none";
    return new Promise(resolve => {
      const startedAt = performance.now();
      let lastTile = 0;
      let lastTickAt = 0;
      function frame(now) {
        const t = Math.min(1, (now - startedAt) / total);
        // Speed: a short push up, a cruise, then a long slow finish.
        let eased;
        if (reduced) eased = easeOutQuint(t);
        else if (t < 0.06) eased = 0.03 * easeInOutCubic(t / 0.06);
        else if (t < 0.36) eased = 0.03 + 0.60 * ((t - 0.06) / 0.30);
        else eased = 0.63 + 0.37 * easeOutQuint((t - 0.36) / 0.64);
        const position = fromScroll + (targetScroll - fromScroll) * eased;
        reelTrack.style.transform = "translateX(" + (-position) + "px)";
        const tile = Math.floor(position / tileStride);
        if (!reduced && tile !== lastTile) {
          lastTile = tile;
          if (now - lastTickAt > 34) {
            lastTickAt = now;
            playTick(t < 0.36 ? 1 : Math.max(0.18, 1 - (t - 0.36) * 1.45));
          }
        }
        if (t < 1) {
          requestAnimationFrame(frame);
          return;
        }
        // The wheel settles: a few pixels past the pocket, then back into it.
        const overshoot = reduced ? 0 : Math.min(8, tileWidth * 0.065);
        reelTrack.style.transition = "transform 300ms cubic-bezier(0.16, 1, 0.3, 1)";
        reelTrack.style.transform = "translateX(" + (-(targetScroll + overshoot)) + "px)";
        setTimeout(() => {
          reelTrack.style.transform = "translateX(" + (-targetScroll) + "px)";
          setTimeout(() => {
            reelTrack.style.transition = "none";
            resolve();
          }, 300);
        }, 140);
      }
      requestAnimationFrame(frame);
    });
  }

  function closeModal(overlay) {
    if (!overlay) return;
    overlay.remove();
    const opener = document.getElementById("casino-fair-btn") || document.getElementById("ar-fair-btn-small") || document.getElementById("ar-previous-btn");
    if (opener) opener.focus();
  }

  function openModal(title, body) {
    const overlay = el("div", "ar-modal");
    overlay.innerHTML = `
      <div class="ar-modal-panel" role="dialog" aria-modal="true" aria-labelledby="ar-modal-title">
        <div class="ar-modal-head">
          <h2 class="ar-modal-title" id="ar-modal-title">${title}</h2>
          <button class="ar-modal-close" type="button" aria-label="Close">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>
          </button>
        </div>
        <div class="ar-modal-body">${body}</div>
      </div>`;
    overlay.addEventListener("click", (event) => {
      if (event.target === overlay) closeModal(overlay);
    });
    overlay.querySelector(".ar-modal-close").addEventListener("click", () => closeModal(overlay));
    overlay.addEventListener("keydown", (event) => {
      if (event.key === "Escape") closeModal(overlay);
    });
    document.body.append(overlay);
    overlay.querySelector(".ar-modal-close").focus();
    return overlay;
  }

  // Four steps, one line each, the way the table actually works: everyone bets
  // the same round, a chip rides one spin, the wheel stops on one pocket.
  function openHowItWorks() {
    const steps = [
      ["Set your bet", "Everyone bets on the same round. A round is 15 seconds, then the wheel spins."],
      ["Pick a colour", "Red and Black pay 2.04×, Hood pays 36.63×. You can back one colour per round."],
      ["The wheel spins", "When the timer ends, the wheel stops on one of 37 pockets: 18 red, 18 black and one Hood pocket."],
      ["Win on your colour", "If the wheel stops on the colour you backed, the bet is paid at once, straight into your balance."]
    ];
    openModal("How it works", `
      <p class="ar-modal-lead">Roulette · one wheel for everyone</p>
      <ol class="ar-how-steps">
        ${steps.map(([title, copy], i) => `
          <li class="ar-how-card">
            <span class="ar-how-num" aria-hidden="true">${i + 1}</span>
            <div><strong class="ar-how-card-title">${title}</strong><p class="ar-how-card-copy">${copy}</p></div>
          </li>`).join("")}
      </ol>
      <p class="ar-modal-edge"><strong>1% house edge</strong> · every payout is the fair multiplier × 0.99</p>
      <button class="ar-how-done" type="button">Got it</button>
    `).querySelector(".ar-how-done").addEventListener("click", (event) => {
      closeModal(event.target.closest(".ar-modal"));
    });
  }

  // The round history, with the number, its colour and the commitment hash of
  // every round. The round still spinning carries its lock, not its number.
  function openFairnessSheet() {
    const s = lastState || {};
    const rounds = Array.isArray(s.recent) ? s.recent.slice(0, 12) : [];
    const lockHash = s.serverSeedHash || "";
    const colorOf = (n) => (n === 0 ? "green" : AR_RED.has(n) ? "red" : "black");
    const show = (text, len) => String(text || "").slice(0, len || 22) + (String(text || "").length > (len || 22) ? "…" : "");
    openModal("Roulette fairness", `
      <p class="ar-modal-lead">Every round locks its seed before the bets close and reveals it after the wheel stops.</p>
      ${s.roundId ? `<div class="ar-lock-row">
        <span class="ar-lock-round">Round #${s.roundId} ${s.phase === "betting" ? "lock" : "revealed"}</span>
        <code class="ar-lock-hash" title="${lockHash}">${show(lockHash, 40)}</code>
      </div>` : ""}
      ${s.roundId && s.serverSeed ? `<div class="ar-lock-row">
        <span class="ar-lock-round">Seed</span>
        <code class="ar-lock-hash" title="${String(s.serverSeed)}">${show(s.serverSeed, 40)}</code>
      </div>` : ""}
      ${rounds.length ? `<ol class="ar-round-list">
        ${rounds.map((r) => `
          <li class="ar-round-row">
            <span class="ar-round-tile is-${colorOf(Number(r.number))}">${r.number}</span>
            <span class="ar-round-main"><strong class="ar-round-id">#${r.id}</strong><span class="ar-round-color">${colorOf(Number(r.number)) === 'green' ? 'Hood' : colorOf(Number(r.number))}</span></span>
            <code class="ar-round-hash" title="${r.hash || ""}">${show(r.hash, 18)}</code>
            <span class="ar-round-badge">${r.hash ? "Verified" : "Proof ready"}</span>
          </li>`).join("")}
      </ol>` : `<p class="ar-modal-empty">No rounds have finished yet. Play one and it will appear here.</p>`}
      <p class="ar-modal-edge">The number is <code>HMAC_SHA256(seed, "roulette:&lt;round id&gt;")</code>, reduced to 0–36.</p>
      <a class="ar-modal-link" href="/fairness">Open the full verifier</a>
    `);
  }

  // Mode tabs. Auto repeats the colour and amount you last placed at the start
  // of every round, until you switch back to Manual or run out of balance.
  let betMode = "manual";
  let autoBetEnabled = false;
  let autoAttemptRound = null;
  modeTabs.forEach(tab => {
    tab.addEventListener("click", () => {
      modeTabs.forEach(t => { t.classList.remove("is-active"); t.setAttribute("aria-selected", "false"); });
      tab.classList.add("is-active");
      tab.setAttribute("aria-selected", "true");
      betMode = tab.dataset.mode;
      if (betMode === "manual") autoBetEnabled = false;
      else autoBetEnabled = Boolean(selectedBet);
      try { localStorage.setItem('hoodbits:roulette-mode', betMode); } catch { /* storage blocked */ }
    });
  });

  // Bet chips (one listener, so "2x" doubles once and "Max" fills once)
  betChips.forEach(chip => {
    chip.addEventListener("click", () => {
      if (phase !== "betting" || performance.now() >= closesAt) return;
      const val = Number(betInput.value);
      const clamp = (value) => Math.min(MAX_BET, Math.max(MIN_BET, value));
      if (chip.dataset.action === "half") betInput.value = clamp(val / 2).toFixed(2);
      else if (chip.dataset.action === "double") betInput.value = clamp(val * 2).toFixed(2);
      else if (chip.dataset.action === "max") betInput.value = clamp(Math.min(playableBalance(), MAX_BET)).toFixed(2);
      try { localStorage.setItem('hoodbits:roulette-bet', betInput.value); } catch { /* storage blocked */ }
    });
  });

  let selectedBet = null;
  try {
    const savedAmount = Number(localStorage.getItem('hoodbits:roulette-bet'));
    if (Number.isFinite(savedAmount) && savedAmount >= MIN_BET) betInput.value = Math.min(MAX_BET, savedAmount).toFixed(2);
    const savedMode = localStorage.getItem('hoodbits:roulette-mode');
    if (savedMode === 'auto' || savedMode === 'manual') {
      betMode = savedMode;
      const savedTab = Array.from(modeTabs).find(t => t.dataset.mode === savedMode);
      modeTabs.forEach(t => { t.classList.remove("is-active"); t.setAttribute("aria-selected", "false"); });
      if (savedTab) { savedTab.classList.add("is-active"); savedTab.setAttribute("aria-selected", "true"); }
    }
  } catch { /* storage blocked */ }
  let userPlacedBet = null; // { pick, value, amount, multiplier }

  // Restore user's bet from localStorage (persists across refreshes)
  function loadUserBet() {
    try {
      const stored = localStorage.getItem('ar_user_bet');
      if (stored) {
        const bet = JSON.parse(stored);
        // Only restore if it's for the current round
        if (bet.roundId && bet.roundId === lastRoundId) {
          userPlacedBet = bet;
          // Update UI to show the bet
          updateBetCardsForUserBet();
        } else {
          // Old round, clear it
          localStorage.removeItem('ar_user_bet');
        }
      }
    } catch (e) {
      localStorage.removeItem('ar_user_bet');
    }
  }

  function saveUserBet() {
    if (userPlacedBet && lastRoundId) {
      localStorage.setItem('ar_user_bet', JSON.stringify({ ...userPlacedBet, roundId: lastRoundId }));
    }
  }

  // State
  let closesAt = 0;
  let phase = "connecting";
  let lastRoundId = null;
  let animatedRound = null;
  let busy = false;
  let controlsLocked = null;
  let pollInFlight = false;
  let connectionHealthy = false;
  let previousRolls = [];
  // Every roll this page has seen, newest first, for the history sheet. The
  // server sends a short recent list, so the sheet collects rounds as they
  // arrive and keeps the last hundred of them.
  let rollHistory = [];
  // The number the wheel just stopped on, held at the front of the strip until
  // the server has finished the round's spin window and lists it itself.
  let pendingRoll = null;
  // A balance the server has already credited for the bets on this round, held
  // until the wheel stops so a win cannot appear in the header mid-spin.
  let deferredBalance = null;

  // The pill keeps only the last few rolls: it is a glance, not the history.
  const PREVIOUS_ROLLS_SHOWN = 4;

  function updatePreviousRollsDisplay() {
    previousRollsEl.innerHTML = "";
    previousRolls.slice(0, PREVIOUS_ROLLS_SHOWN).forEach(r => {
      const color = arColor(r.number);
      const tile = document.createElement("span");
      tile.className = "ar-previous-roll-tile is-" + color;
      tile.innerHTML = '<span class="ar-previous-roll-num">' + arTileFace(r.number) + '</span>';
      previousRollsEl.append(tile);
    });
  }

  // Merge rounds by id, newest first, keeping the last hundred. A restored
  // round updates an existing row instead of being added twice.
  function rememberRolls(rows) {
    for (const row of rows || []) {
      if (!Number.isInteger(row?.number) || row.number < 0 || row.number > 36) continue;
      const id = row.id == null ? null : String(row.id);
      const existing = id ? rollHistory.findIndex(r => r.id === id) : -1;
      if (existing !== -1) {
        rollHistory[existing].number = row.number;
        continue;
      }
      rollHistory.push({ id, number: row.number });
    }
    rollHistory.sort((a, b) => {
      const na = Number(a.id);
      const nb = Number(b.id);
      if (Number.isFinite(na) && Number.isFinite(nb)) return nb - na;
      return 0;
    });
    rollHistory = rollHistory.slice(0, 100);
  }

  // The history sheet: the last hundred rolls as a grid, with the count of
  // each colour on top, the newest rolls first and a legend at the bottom.
  function openHistorySheet() {
    const rows = rollHistory.slice(0, 100);
    const counts = { red: 0, black: 0, green: 0 };
    rows.forEach(r => { counts[arColor(r.number)] += 1; });
    const chip = (color, label, count) => `
      <div class="ar-history-chip is-${color}">
        <span class="ar-history-chip-dot" aria-hidden="true"></span>
        <span class="ar-history-chip-label">${label}</span>
        <strong class="ar-history-chip-count">${count}</strong>
      </div>`;
    openModal("History", `
      <p class="ar-modal-lead">The last 100 rolls, the newest first</p>
      <div class="ar-history-stats">
        ${chip("red", "Red", counts.red)}
        ${chip("green", "Hood", counts.green)}
        ${chip("black", "Black", counts.black)}
      </div>
      ${rows.length ? `<ol class="ar-history-grid">
        ${rows.map(r => `<li class="ar-history-tile is-${arColor(r.number)}" title="Roll ${r.number === 0 ? "Hood zero" : r.number}">${arTileFace(r.number)}</li>`).join("")}
      </ol>` : `<p class="ar-modal-empty">No rolls are recorded yet. The first round you watch will appear here.</p>`}
      <div class="ar-history-foot"><span>Newest</span><span>Oldest</span></div>
    `);
  }

  async function spinToReel(winningNumber, roundId) {
    if (!Number.isInteger(winningNumber) || winningNumber < 0 || winningNumber > 36) {
      throw new Error("Auto Roulette received an invalid winning number.");
    }
    const first = reelTrack.firstElementChild;
    const second = reelTrack.children[1];
    const tileWidth = first?.getBoundingClientRect().width;
    const tileStride = first && second
      ? second.getBoundingClientRect().left - first.getBoundingClientRect().left
      : tileWidth;
    // Spin forward from wherever the strip is resting, at least four full loops
    // ahead of it. This keeps the previous number on screen through the betting
    // window and avoids the jump-to-zero that used to happen every round.
    const perLoop = TILES_PER_LOOP * tileStride;
    let currentLoop = Math.floor(reelPosition / perLoop);
    let loopOffset = currentLoop + 4 + (spinCount % 3);
    spinCount++;

    // The track holds only `REEL_LOOP_COUNT` copies of the wheel. Each spin
    // travels four or more loops forward, so without this rebase the second
    // round asked for a tile past the end of the strip and the wheel stopped on
    // empty space instead of the result. Because every loop is identical,
    // shifting the strip back a whole number of loops is visually free: the
    // same pockets stay under the same pixels.
    const lastSafeLoop = REEL_LOOP_COUNT - 2;
    if (loopOffset > lastSafeLoop) {
      const shift = loopOffset - lastSafeLoop;
      reelPosition = Math.max(0, reelPosition - shift * perLoop);
      currentLoop -= shift;
      loopOffset -= shift;
      reelTrack.style.transition = "none";
      reelTrack.style.transform = "translateX(" + (-reelPosition) + "px)";
    }

    const targetScroll = getTileCenterScroll(
      winningNumber,
      reelContainerEl.clientWidth,
      tileWidth,
      loopOffset,
      tileStride
    );
    if (targetScroll <= reelPosition) throw new Error("Auto Roulette reel is not measurable.");

    // A new spin: needle only, old pocket glow and winner ring cleared.
    showSpinGuide();
    clearWinnerTile();
    reelTrack.classList.remove("has-winner");
    clearRoundResult();

    reelTrack.style.transition = "none";
    reelTrack.style.transform = "translateX(" + (-reelPosition) + "px)";
    void reelTrack.offsetWidth;
    playSpinSound();
    reelContainerEl.classList.add("is-spinning");
    await animateReel(reelPosition, targetScroll, tileWidth, tileStride);
    reelPosition = targetScroll;
    reelContainerEl.classList.remove("is-spinning");

    // Landed: no rail, no needle - only the pocket that won stays lit.
    hideGuides();

    // The wheel has stopped: the slot that counted down becomes the call
    // ("BLACK WINS"), the pocket lights up, and the matching bet card is
    // outlined. The number stays in the strip rather than repeating up here.
    const color = arColor(winningNumber);
    landedRoundId = roundId;
    reelTrack.classList.add("has-winner");
    markWinnerTile(winningNumber);
    resultNumber.textContent = winningNumber;
    resultColor.textContent = color === 'green' ? 'HOOD WINS' : color.toUpperCase() + ' WINS';
    resultColor.className = "ar-result-color is-" + color;
    resultDisplay.className = "ar-result is-" + color;
    statusLabel.hidden = true;
    statusLabel.textContent = "LANDED ON";
    countdownEl.hidden = true;
    resultDisplay.hidden = false;
    resultDisplay.classList.remove("is-in");
    void resultDisplay.offsetWidth;
    resultDisplay.classList.add("is-in");
    paintRoundResult(color);
    playLandSound(color, userPlacedBet ? color === userPlacedBet.value : null);

    // Check if user won and show notification
    if (userPlacedBet) {
      const userColor = userPlacedBet.value;
      const win = (color === "green" && userColor === "green") || 
                  (color === "red" && userColor === "red") || 
                  (color === "black" && userColor === "black");
      const payout = win ? Math.min(MAX_WIN, userPlacedBet.amount * userPlacedBet.multiplier) : 0;
      
      // Show win/loss in the page's own toast style, not an inline-styled box.
      showToast(
        win ? `YOU WON! +$${payout.toFixed(2)}` : `YOU LOST -$${userPlacedBet.amount.toFixed(2)}`,
        win ? "win" : "lose"
      );
    }

    // Add to previous rolls, and hold it there until the server lists the round
    // itself: a round enters the server's list only when its spin window is over,
    // three seconds after this wheel stops.
    pendingRoll = { id: roundId, number: winningNumber };
    previousRolls.unshift({ number: winningNumber });
    rememberRolls([{ id: roundId, number: winningNumber }]);
    updatePreviousRollsDisplay();

    // The bets were credited when the betting window closed, eight seconds
    // before this wheel stopped. The header waited for the wheel, so apply the
    // balance now that the number is on screen.
    if (deferredBalance != null) {
      state.balance = deferredBalance;
      setBalance(deferredBalance);
      deferredBalance = null;
    }
  }

  function paintRecent(recent) {
    rememberRolls((recent || []).map(r => ({ number: r.number, id: r.id })));
    const rows = (recent || []).slice(0, 12).map(r => ({ number: r.number, id: r.id }));
    previousRolls = rows.map(r => ({ number: r.number }));
    // Keep the number this wheel stopped on at the front until the round's spin
    // window ends and the server lists it, instead of letting the next poll wipe
    // it and the poll after that bring it back.
    if (pendingRoll && !rows.some(r => String(r.id) === String(pendingRoll.id))) {
      previousRolls.unshift({ number: pendingRoll.number });
    } else if (pendingRoll) {
      pendingRoll = null;
    }
    updatePreviousRollsDisplay();
  }

  /**
   * The round's commitment, before the spin and after it.
   *
   * While the bets are open the bar carries the hash of the round's seed, which
   * is what makes the number impossible to choose after seeing the bets. Once the
   * betting window closes the seed itself replaces it, so a player can replay the
   * round (HMAC of that seed and `roulette:<round id>`) instead of trusting the
   * number on screen.
   */
  function paintProvably(state) {
    if (!provablyEl || !provablyHash || !provablyLabel) return;
    const hash = state && state.serverSeedHash;
    const seed = state && state.serverSeed;
    if (!hash) {
      provablyEl.hidden = true;
      return;
    }
    // The seed is revealed on screen only once the wheel has stopped: a player
    // could recompute the number from it, and doing that while the reel is still
    // moving would spoil the round just as the result display would.
    const wheelStopped = state.phase === "ended"
      || (pendingRoll && String(pendingRoll.id) === String(state.roundId));
    const revealed = !!seed && wheelStopped;
    provablyEl.hidden = false;
    provablyEl.classList.toggle("is-revealed", revealed);
    provablyLabel.textContent = revealed ? "Seed revealed" : "Seed locked";
    const text = revealed ? seed : hash;
    provablyHash.textContent = revealed ? text : text.slice(0, 16) + "\u2026";
    provablyHash.title = text;
  }

  function updateCountdown() {
    const now = performance.now();
    // After the wheel stops the slot keeps the landed pocket until the next
    // round opens, instead of going back to a countdown that no longer runs.
    if (landedRoundId != null) {
      if (statusLabel.textContent !== "LANDED ON") statusLabel.textContent = "LANDED ON";
      if (!statusLabel.classList.contains("is-landed")) statusLabel.classList.add("is-landed");
      countdownEl.hidden = true;
      hideGuides();
      lockBettingControls(true);
      return;
    }
    countdownEl.hidden = false;
    if (phase === "betting") showBettingGuide();
    statusLabel.classList.remove("is-landed");
    let text = "--";
    let countdownClass = null;
    let statusText = null;
    let statusClass = null;
    let locked = true;

    if (phase === "betting") {
      const ms = Math.max(0, closesAt - now);
      text = (ms / 1000).toFixed(2);
      if (ms <= 0) {
        countdownClass = "is-red";
        statusText = "BETS ARE CLOSED";
        statusClass = "is-locked";
      } else if (ms <= 5000) {
        // The table has exactly two timer states: white while there is time, red in the
        // last five seconds. An amber middle state added a third answer to "can I still bet?"
        countdownClass = "is-red";
        statusText = "BETS ARE OPEN";
        statusClass = "is-urgent";
        locked = false;
      } else {
        countdownClass = "is-white";
        statusText = "BETS ARE OPEN";
        statusClass = "is-betting";
        locked = false;
      }
    } else if (phase === "spinning") {
      text = "Rolling";
      countdownClass = "is-spinning";
      statusText = "BETS ARE CLOSED";
      statusClass = "is-spinning";
    }

    if (countdownEl.textContent !== text) countdownEl.textContent = text;
    for (const className of ["is-white", "is-red", "is-spinning"]) {
      const shouldHave = className === countdownClass;
      if (countdownEl.classList.contains(className) !== shouldHave) {
        countdownEl.classList.toggle(className, shouldHave);
      }
    }
    if (statusText && statusLabel.textContent !== statusText) statusLabel.textContent = statusText;
    for (const className of ["is-betting", "is-urgent", "is-locked", "is-spinning"]) {
      const shouldHave = className === statusClass;
      if (statusLabel.classList.contains(className) !== shouldHave) {
        statusLabel.classList.toggle(className, shouldHave);
      }
    }
    lockBettingControls(locked || !connectionHealthy || playableBalance() < 0.1);
  }

  function lockBettingControls(locked) {
    if (controlsLocked === locked) return;
    controlsLocked = locked;
    betCards.forEach(c => {
      c.classList.toggle("is-locked", locked);
      c.disabled = locked;
    });
    betChips.forEach(c => { c.disabled = locked; });
    betInput.disabled = locked;
    // The Manual/Auto switch is a view preference, not a wager. It stays usable
    // while the wheel rolls so the player can line up the next round's mode.
    modeTabs.forEach(t => { t.disabled = false; });
  }

  async function poll() {
    if (pollInFlight) return;
    pollInFlight = true;
    try {
      if (!token()) {
        connectionHealthy = false;
        statusLabel.textContent = "Sign in to play";
        lockBettingControls(true);
        return;
      }
      const s = await api("/api/user/casino/auto-roulette?currency=" + encodeURIComponent(activeCurrency()));
      connectionHealthy = true;
      lastState = s;

      const newRound = s.roundId !== lastRoundId;
      if (newRound) {
        lastRoundId = s.roundId;
        autoAttemptRound = null;
        resultDisplay.hidden = true;
        countdownEl.hidden = false;
        statusLabel.hidden = false;
        statusLabel.classList.remove("is-landed");
        landedRoundId = null;
        clearWinnerTile();
        reelTrack.classList.remove("has-winner");
        clearRoundResult();
        // Deliberately no reset of the reel here: the landed number stays centred
        // until the next spin starts, then `spinToReel` travels forward from it.
        reelTrack.style.transition = "none";
        reelTrack.style.transform = "translateX(" + (-reelPosition) + "px)";
        showBettingGuide();
        // Clear the previous round's card state, then restore a bet that was saved
        // for THIS round (a reload mid-round). Calling clearUserBet() here deleted
        // the stored bet first, so Auto mode placed a second bet on the same round.
        userPlacedBet = null;
        betCards.forEach(card => card.classList.remove("is-user-bet", "is-locked-other", "is-selected"));
        loadUserBet();
      } else {
        // Same round - try to restore user's bet
        loadUserBet();
      }

      phase = s.phase;
      paintProvably(s);
      // The round's bets are settled when the betting window closes, eight seconds
      // before the wheel stops, so `balance` already carries the payout. Applying
      // it during the spin put the win in the header before the ball had crossed
      // the pocket; it waits for `spinToReel` to finish instead.
      if (phase === "spinning" && userPlacedBet) {
        deferredBalance = s.playBalance ?? s.balance ?? deferredBalance;
      } else {
        deferredBalance = null;
        state.balance = s.playBalance ?? s.balance ?? state.balance;
        setBalance(state.balance);
        // Refreshing the header from `/api/user/balance` while the wheel is
        // spinning fetches the credited balance, which would put the win back in
        // the header immediately. It refreshes only with the balance applied.
        if (typeof window.refreshBalance === "function") window.refreshBalance({ silent: true });
      }

      const closesInMs = Number(s.closesInMs);
      const endsInMs = Number(s.endsInMs);
      if (!["betting", "spinning", "ended"].includes(phase) ||
          !Number.isFinite(closesInMs) || closesInMs < 0 ||
          !Number.isFinite(endsInMs) || endsInMs < 0) {
        throw new Error("Auto Roulette received invalid round timing.");
      }
      closesAt = performance.now() + closesInMs;

      if (s.recent && s.recent.length) {
        paintRecent(s.recent);
      }

      // Update bet card stats if available
      if (s.betStats) {
        betCards.forEach(card => {
          const value = card.dataset.value;
          const stats = s.betStats[value];
          if (stats) {
            const playersEl = card.querySelector(".ar-bet-players");
            const wageredEl = card.querySelector(".ar-bet-wagered");
            if (playersEl) playersEl.textContent = stats.players + " player" + (stats.players !== 1 ? "s" : "");
            // The winning card's line is the round's profit until the next betting
            // window; a poll during the result must not overwrite it with the pool.
            if (wageredEl && !card.classList.contains("is-round-winner")) {
              wageredEl.textContent = "$" + stats.wagered.toFixed(2);
            }
          }
        });
      }

      if (phase === "spinning" && s.resultNumber != null && animatedRound !== s.roundId) {
        animatedRound = s.roundId;
        spinToReel(Number(s.resultNumber), s.roundId).catch(error => {
          console.error("[AutoRoulette] spinToReel error:", error);
        });
      }
      updateCountdown();
      if (phase === "betting" && betMode === "auto" && autoBetEnabled && selectedBet &&
          !userPlacedBet && autoAttemptRound !== lastRoundId) {
        autoAttemptRound = lastRoundId;
        setTimeout(() => {
          if (betMode === "auto" && autoBetEnabled && phase === "betting" &&
              !userPlacedBet && performance.now() < closesAt) placeBet();
        }, 400);
      }
    } catch (err) {
      connectionHealthy = false;
      statusLabel.hidden = false;
      statusLabel.textContent = "Reconnecting";
      lockBettingControls(true);
      if (err && err.status === 401) {
        // A poll on an expired session used to just relabel the table. The page-owning
        // handler signs out and replaces the document with the sign-in page; fall back to
        // the gate when this file is loaded without it.
        if (typeof window.handleUnauthorized === 'function') {
          window.handleUnauthorized(err);
          return;
        }
        if (window.HoodbitsSession) {
          window.HoodbitsSession.goToLogin(window.HoodbitsSession.currentReturnPath());
          return;
        }
        statusLabel.textContent = "Sign in to play";
      } else console.error("[AutoRoulette] state poll failed:", err);
    } finally {
      pollInFlight = false;
    }
  }

  async function placeBet() {
    if (busy || phase !== "betting") return;
    if (performance.now() >= closesAt) return;
    if (userPlacedBet) return; // Already placed a bet this round
    const amount = Number(betInput.value);
    if (!selectedBet) {
      betError.textContent = "Choose Red, Hood or Black.";
      betError.style.display = "block";
      return;
    }
    const showError = (msg) => { betError.textContent = msg; betError.style.display = "block"; };
    const clearError = () => { betError.textContent = ""; betError.style.display = "none"; };

    if (!Number.isFinite(amount) || amount < 0.1) { showError("Enter a valid bet."); return; }
    if (amount > MAX_BET) { showError(`The maximum bet is $${MAX_BET.toLocaleString("en-US")}.`); return; }
    if (amount > playableBalance()) {
      showError(activeCurrency() === 'USD' ? "Insufficient balance." : `Insufficient ${activeCurrency()} balance.`);
      return;
    }
    clearError();
    busy = true;
    betInput.classList.add("is-loading");
    try {
      const res = await api("/api/user/casino/auto-roulette/bet", {
        method: "POST",
        body: JSON.stringify({ amount, pick: selectedBet.pick, value: selectedBet.value, currency: activeCurrency() })
      });
      state.balance = Number(res.playBalance ?? res.balance ?? 0);
      setBalance(state.balance);
      
      // Track user's bet
      const selectedCard = Array.from(betCards).find(card => card.dataset.value === selectedBet.value);
      const betMultiplier = Number(selectedCard.dataset.multiplier);
      userPlacedBet = { pick: selectedBet.pick, value: selectedBet.value, amount, multiplier: betMultiplier };
      if (betMode === "auto") autoBetEnabled = true;
      
      // Update bet cards to show user's bet
      updateBetCardsForUserBet();
      saveUserBet(); // Persist to localStorage
      
      await poll();
    } catch (err) {
      betError.textContent = err.message || "Bet failed.";
      betError.style.display = "block";
    } finally {
      busy = false;
      betInput.classList.remove("is-loading");
    }
  }

  function updateBetCardsForUserBet() {
    if (!userPlacedBet) return;
    betCards.forEach(card => {
      const value = card.dataset.value;
      const isUserBet = value === userPlacedBet.value;
      if (isUserBet) {
        card.classList.add("is-user-bet");
        // Update stats to show user's bet
        const playersEl = card.querySelector(".ar-bet-players");
        const wageredEl = card.querySelector(".ar-bet-wagered");
        if (playersEl) playersEl.textContent = "Your bet";
        if (wageredEl) {
          const pays = Math.min(MAX_WIN, userPlacedBet.amount * userPlacedBet.multiplier);
          wageredEl.textContent = "$" + userPlacedBet.amount.toFixed(2) + " (pays $" + pays.toFixed(2) + ")";
        }
      } else {
        card.classList.add("is-locked-other");
      }
    });
  }

  function clearUserBet() {
    userPlacedBet = null;
    try { localStorage.removeItem("ar_user_bet"); } catch { /* storage blocked */ }
    betCards.forEach(card => {
      card.classList.remove("is-user-bet", "is-locked-other");
    });
  }

  // Click on bet card places bet directly (or could use a place bet button)
  betCards.forEach(card => {
    card.addEventListener("click", () => {
      if (phase !== "betting" || performance.now() >= closesAt) return;
      if (userPlacedBet) return;
      betCards.forEach(c => c.classList.remove("is-selected"));
      card.classList.add("is-selected");
      selectedBet = { pick: card.dataset.pick, value: card.dataset.value };
      placeBet();
    });
  });

  // The timer is text, not an animation; 10 updates per second is smooth and
  // avoids mutating layout and control state on every display refresh.
  updateCountdown();
  setInterval(updateCountdown, 100);

  paintCurrency();
  poll();
  // The table state changes on a 15-second clock. A one-second poll was three identical
  // answers per betting window in the network tab; `updateCountdown` still paints at 10fps
  // because it is local text, not a request.
  setInterval(poll, 3000);
}
function animateWheel(data, host) {
        const segs = 16;
        // Mirrors WHEEL in src/services/casino.js: eight zero segments and eight pays.
        const payBySegment = [0, 1.03, 0, 1.38, 0, 1.03, 0, 2.07, 0, 1.03, 0, 1.38, 0, 1.03, 0, 6.89];
        const colorByPay = (pay) => pay >= 6 ? '#f472b6' : pay >= 2 ? '#fbbf24' : pay >= 1.3 ? '#22d3ee' : pay > 0 ? '#10b981' : '#0b1020';
        const wheel = el('div', 'casino-wheel');
        wheel.style.background = `conic-gradient(${Array.from({ length: segs }, (_, i) => `${colorByPay(payBySegment[i])} ${(360 / segs) * i}deg ${(360 / segs) * (i + 1)}deg`).join(',')})`;
        const pointer = el('div', 'casino-wheel-pointer');
        const wrap = el('div', 'casino-roulette');
        wrap.append(wheel, pointer);
        host.append(wrap);
        const reduceMotion = window.matchMedia
            && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        const idx = data.result?.segment ?? 0;
        if (reduceMotion) {
            wrap.append(resultBadge(`${data.multiplier}x · segment ${idx}`, data.win ? 'win' : 'loss'));
            return Promise.resolve();
        }
        void wheel.offsetWidth;
        const seg = 360 / segs;
        // Same two corrections as the roulette wheel: the segment's centre faces the pointer,
        // and the rotation accumulates so every spin is a full spin rather than the short hop
        // back to a fixed angle.
        const landing = (360 - (idx + 0.5) * seg + 360) % 360;
        const from = Number(wheel.dataset.spinAngle || 0);
        const target = from + 360 * 6 + (((landing - ((from + 360 * 6) % 360)) % 360) + 360) % 360;
        wheel.dataset.spinAngle = String(target);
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
            // Delta-time driven rather than a fixed increment per frame: on a 30 Hz or 144 Hz
            // display the chart takes the same wall-clock time, and the result never appears
            // on the first frame. The duration is deliberately long enough to read the curve.
            const startedAt = performance.now();
            const duration = 1800;
            const draw = (now = performance.now()) => {
                const p = Math.min(1, Math.max(0, (now - startedAt) / duration));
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
            requestAnimationFrame(draw);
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
            const startedAt = performance.now();
            const duration = 2600;
            const draw = (now = performance.now()) => {
                const p = Math.min(1, Math.max(0, (now - startedAt) / duration));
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
                    ctx.fillStyle = win ? (r.push ? '#38bdf8' : r.win ? '#10b981' : '#ef4444') : 'rgba(71,85,105,0.85)';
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
            requestAnimationFrame(draw);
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
                if (i >= order.length) {
                    clearInterval(iv);
                    host.append(resultBadge(`Matched ${r.hit || 0} of ${r.need || picks.size} picks`, r.win ? 'win' : 'loss'));
                    resolve();
                    return;
                }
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

    function animateBaccarat(data, host, params) {
        const r = data.result || {};
        const reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        const stepMs = reduce ? 40 : (Number(params && params.revealMs) > 0 ? Number(params.revealMs) : 350);
        const wrap = el('div', 'casino-baccarat');
        // A deck the cards are dealt from, so the reveal reads as dealing, not popping in.
        const deck = el('div', 'casino-deck');
        for (let i = 0; i < 3; i += 1) deck.append(el('span', 'casino-deck-card'));
        wrap.append(deck);
        const baccaratValue = (cards) => cards.reduce((sum, label) => {
            const rank = String(label).slice(0, -1);
            return sum + (rank === 'A' ? 1 : ['10', 'J', 'Q', 'K'].includes(rank) ? 0 : Number(rank));
        }, 0) % 10;
        const hand = (name) => {
            const box = el('div', 'casino-baccarat-hand ' + name);
            const labelEl = el('span', 'casino-hand-label', name === 'player' ? 'Player' : 'Banker');
            const row = el('div', 'casino-hand-cards');
            // Total stays empty until two cards are down, so the number never
            // appears before the cards it counts.
            const totalEl = el('span', 'casino-hand-total', '');
            box.append(labelEl, row, totalEl);
            box.totalEl = totalEl;
            box.labelEl = labelEl;
            box.cards = [];
            return box;
        };
        const ph = hand('player');
        const bh = hand('banker');
        wrap.append(ph, bh);
        host.append(wrap);
        const pCards = Array.isArray(r.playerHand) ? r.playerHand.slice() : [];
        const bCards = Array.isArray(r.bankerHand) ? r.bankerHand.slice() : [];
        // Real baccarat order: player, banker, player, banker, then the third cards.
        const order = [];
        for (let i = 0; i < 2; i += 1) {
            if (pCards[i]) order.push(['player', pCards[i]]);
            if (bCards[i]) order.push(['banker', bCards[i]]);
        }
        if (pCards[2]) order.push(['player', pCards[2]]);
        if (bCards[2]) order.push(['banker', bCards[2]]);
        const paintTotal = (box) => {
            if (box.cards.length < 2) return;
            box.totalEl.textContent = String(baccaratValue(box.cards));
            box.totalEl.classList.add('is-live');
        };
        return order.reduce((chain, [side, label]) => chain.then(() => {
            const box = side === 'player' ? ph : bh;
            box.row.append(cardNode(label));
            box.cards.push(label);
            paintTotal(box);
            return wait(stepMs);
        }), Promise.resolve()).then(() => {
            const pTotal = r.playerTotal != null ? r.playerTotal : baccaratValue(pCards);
            const bTotal = r.bankerTotal != null ? r.bankerTotal : baccaratValue(bCards);
            ph.totalEl.textContent = String(pTotal);
            bh.totalEl.textContent = String(bTotal);
            ph.totalEl.classList.remove('is-live');
            bh.totalEl.classList.remove('is-live');
            // A two-card 8 or 9 is a natural: neither side draws a third card.
            if (pCards.length === 2 && pTotal >= 8) ph.labelEl.textContent = 'Player \u00B7 Natural';
            if (bCards.length === 2 && bTotal >= 8) bh.labelEl.textContent = 'Banker \u00B7 Natural';
            if (r.outcome === 'player') ph.classList.add('is-win');
            else if (r.outcome === 'banker') bh.classList.add('is-win');
            else { ph.classList.add('is-tie'); bh.classList.add('is-tie'); }
            wrap.append(resultBadge(`${r.outcome} \u00B7 ${pTotal}\u2013${bTotal}`, r.win ? 'win' : 'loss'));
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
    //
    // This panel refreshes every five seconds instead of every fifteen, and pauses
    // while the tab is in the background -- a hidden tab polling the API was a request
    // every fifteen seconds that nobody could see, and fifteen seconds was slow enough
    // that a player watching their own bet land had to sit through two or three polls
    // for it. The rows carry their age so "how fresh is this" is visible rather than
    // assumed, and the header says what the list is counting.
    //
    // The rows are only replaced when the bets themselves change: re-rendering an
    // unchanged table threw away the reader's horizontal scroll and made every row
    // flicker on each poll. "My Bets" and "My Trades" were public requests against an
    // endpoint that only ever answered an empty list, so those tabs were dead; when
    // signed in they read the player's own history, and when signed out they say why.
    let liveBetsTimer = null;
    let liveBetsClock = null;
    let liveBetsActiveTab = 'all-bets';
    let liveBetsSignature = '';
    let liveBetsLastAt = 0;
    let liveBetsLoading = false;
    let liveBetsWatching = false;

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
            liveBetsSignature = '';
            fetchLiveBets(tab);
        });
        fetchLiveBets('all-bets');
        if (liveBetsTimer) clearInterval(liveBetsTimer);
        liveBetsTimer = setInterval(() => {
            if (document.hidden) return;
            fetchLiveBets(liveBetsActiveTab);
        }, 15000);
        if (liveBetsClock) clearInterval(liveBetsClock);
        liveBetsClock = setInterval(updateLiveBetsMeta, 1000);
        if (!liveBetsWatching) {
            liveBetsWatching = true;
            document.addEventListener('visibilitychange', () => {
                if (!document.hidden && document.getElementById('live-bets-body')) {
                    fetchLiveBets(liveBetsActiveTab);
                }
            });
        }
    }

    function isOwnTab(tab) { return tab === 'my-bets' || tab === 'my-trades'; }

    function updateLiveBetsMeta(extra) {
        const text = document.getElementById('live-bets-meta-text');
        if (!text) return;
        if (extra) { text.textContent = extra; return; }
        if (!liveBetsLastAt) return;
        const seconds = Math.max(0, Math.round((Date.now() - liveBetsLastAt) / 1000));
        text.textContent = seconds < 3 ? 'Updated just now' : `Updated ${seconds}s ago`;
    }

    function liveAge(iso) {
        if (!iso) return '';
        const then = new Date(iso).getTime();
        if (!Number.isFinite(then)) return '';
        const seconds = Math.max(0, Math.round((Date.now() - then) / 1000));
        if (seconds < 45) return 'just now';
        if (seconds < 3600) return `${Math.round(seconds / 60)}m ago`;
        return `${Math.round(seconds / 3600)}h ago`;
    }

    async function fetchLiveBets(tab) {
        const body = document.getElementById('live-bets-body');
        if (!body || liveBetsLoading) return;

        // A round of your own is still on screen. It is already settled on the
        // server, so the feed lists it with its result; waiting for the animation
        // to finish keeps the feed from spoiling your own round.
        if (state.busy) return;

        if (isOwnTab(tab) && !token()) {
            liveBetsSignature = '';
            body.innerHTML = '<tr><td colspan="6" class="casino-empty">Sign in to see your own settled bets.</td></tr>';
            updateLiveBetsMeta('Sign in to see your bets');
            return;
        }

        liveBetsLoading = true;
        try {
            let bets;
            if (isOwnTab(tab)) {
                const data = await api('/api/user/casino/history?limit=20');
                bets = (data.history || []).map((h) => ({ ...h, player: 'You' }));
                if (tab === 'my-trades') {
                    bets = bets.filter((h) => h.game === 'crash' || h.game === 'limbo');
                }
            } else {
                const res = await api(`/api/casino/live-bets?tab=${tab}&limit=20`);
                bets = res.bets || [];
            }
            renderLiveBets(body, bets, tab);
        } catch {
            liveBetsSignature = '';
            body.innerHTML = '<tr><td colspan="6" class="casino-empty">Could not load live bets. Retrying in a few seconds.</td></tr>';
            updateLiveBetsMeta('Connection lost');
        } finally {
            liveBetsLoading = false;
        }
    }

    function renderLiveBets(body, bets, tab) {
        const kind = tab || liveBetsActiveTab;
        const signature = kind + '|' + bets.map((b) => `${b.betNumber}:${b.payout}:${b.multiplier}`).join('|');
        if (signature === liveBetsSignature) {
            liveBetsLastAt = Date.now();
            return;
        }
        const firstNew = liveBetsSignature.split('|').slice(1).join('|').split('|')[0];
        liveBetsSignature = signature;
        liveBetsLastAt = Date.now();

        if (!bets.length) {
            body.innerHTML = `<tr><td colspan="6" class="casino-empty">${isOwnTab(kind)
                ? 'No settled bets yet.'
                : 'No bets in this list yet.'}</td></tr>`;
            updateLiveBetsMeta('Nothing to show yet');
            return;
        }

        body.innerHTML = '';
        bets.forEach((bet, index) => {
            const row = document.createElement('tr');
            // A settled bet's `win` is the truth; `multiplier > 1` painted a
            // losing 36.63x roulette number bet green as if it had won. On a
            // settled row it is already the multiplier actually paid, and the
            // payout check keeps old rows honest too: only a bet that paid
            // something shows its multiplier, a $0 payout shows 0.00x.
            const isWin = !!bet.win;
            const paidMultiplier = Number(bet.payout) > 0 ? Number(bet.multiplier) : 0;
            const meta = gameMeta(bet.game);
            const gameIcon = meta.icon || '\u{1F3B2}';
            const betNum = bet.betNumber != null ? `#${bet.betNumber}` : '&mdash;';
            const when = liveAge(bet.createdAt);
            if (index === 0 && firstNew && String(bet.betNumber) !== firstNew) {
                row.className = 'is-new';
            }
            row.innerHTML =
                `<td class="casino-live-betnum"><span class="casino-live-betnum-id">${betNum}</span>` +
                (when ? `<span class="casino-live-betnum-time">${when}</span>` : '') + '</td>' +
                `<td class="casino-live-game"><span class="casino-live-game-icon">${gameIcon}</span><span>${escapeHtml(meta.name || bet.game)}</span></td>` +
                `<td class="casino-live-player">${escapeHtml(bet.player)}</td>` +
                `<td class="casino-live-bet">${money(bet.bet)}</td>` +
                `<td class="casino-live-multiplier ${isWin ? 'is-win' : 'is-loss'}">${paidMultiplier.toFixed(2)}x</td>` +
                `<td class="casino-live-payout ${isWin ? 'is-win' : ''}">${money(bet.payout)}</td>`;
            body.append(row);
        });

        const counts = {};
        for (const bet of bets) counts[bet.game] = (counts[bet.game] || 0) + 1;
        const top = Object.entries(counts)
            .sort((a, b) => b[1] - a[1])
            .slice(0, 2)
            .map(([game, count]) => `${gameMeta(game).name || game} ${count}`)
            .join(' \u00B7 ');
        const scope = isOwnTab(kind) ? 'your last' : 'the last';
        updateLiveBetsMeta(`Updated just now${top ? ` \u00B7 ${top} of ${scope} ${bets.length} bets` : ''}`);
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
                const meta = gameMeta(h.game);
                const g = { name: meta.name || h.game, icon: meta.icon || '\u{1F3B2}' };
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

    // -------------------------------------------------------- weekly race board
    //
    // The race is the lobby's other half: the promos advertise a $500 pool, and this is the
    // page that proves it. It lives in this shell rather than its own document so the board
    // arrives with the same header, account menu and rail as the games it ranks.

    function raceMoney(value) {
        const amount = Number(value) || 0;
        return amount % 1 === 0 ? `$${amount.toLocaleString('en-US')}` : `$${amount.toFixed(2)}`;
    }

    /**
     * "112 more points to pass #2 for $100" -- what the reader does next.
     *
     * A rank on its own says where you are and nothing about whether another session changes
     * it. The gap to the place directly above turns the board into a target, and the prize on
     * that place is the reason it is worth chasing.
     */
    function raceGapCopy(data) {
        const me = data?.me;
        const entries = Array.isArray(data?.entries) ? data.entries : [];
        if (!me) return 'Sign in to keep your place in the race.';
        if (!me.rank) return 'Wager $1 to put your first point on the board.';
        if (me.rank === 1) return 'You are leading the race — keep every point ahead.';
        const ahead = entries.find((entry) => entry.rank === me.rank - 1);
        if (!ahead) return `${Number(me.points).toLocaleString('en-US')} race points this week.`;
        const behind = Math.max(0, Number(ahead.points) - Number(me.points));
        const prizeCopy = ahead.prize > 0 ? ` for ${raceMoney(ahead.prize)}` : '';
        return `${behind.toLocaleString('en-US')} more points to pass #${ahead.rank}${prizeCopy}.`;
    }

    function leaderboardRowHtml(entry, myId) {
        const top = entry.rank <= 3 ? ` is-top is-top-${entry.rank}` : '';
        const mine = myId && entry.userId === myId ? ' is-me' : '';
        return '<div class="lb-row' + top + mine + '">'
            + `<span class="lb-rank">${entry.rank}</span>`
            + `<span class="lb-player"><span class="lb-name">${escapeHtml(entry.name || 'Player')}</span>`
            + `<span class="lb-level">Level ${Number(entry.level) || 1}</span></span>`
            + `<span class="lb-points">${Number(entry.points).toLocaleString('en-US')}<small> pts</small></span>`
            + `<span class="lb-prize">${entry.prize > 0 ? raceMoney(entry.prize) : '—'}</span>`
            + '</div>';
    }

    async function loadLeaderboard() {
        const headers = { Accept: 'application/json' };
        if (token()) headers.Authorization = `Bearer ${token()}`;
        const res = await fetch(token() ? '/api/user/leaderboard' : '/api/leaderboard?limit=100', {
            headers,
            cache: 'no-store'
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || 'The leaderboard could not be loaded.');
        return data;
    }

    function renderLeaderboard(root) {
        const page = el('div', 'casino-lobby lb-page');
        page.innerHTML = `
            <section class="lb-hero">
                <div class="lb-hero-copy">
                    <p class="lb-eyebrow"><i class="lb-dot" aria-hidden="true"></i> Weekly race</p>
                    <h1 class="lb-title" id="lb-title">Weekly Race</h1>
                    <p class="lb-copy">Earn <strong>1 race point</strong> for every <strong>$1</strong> you wager. The top ten players split the prize pool when the week closes, paid straight into their balance.</p>
                    <div class="lb-actions">
                        <a class="lb-cta" href="/casino/originals">Play now</a>
                        <a class="lb-cta is-ghost" href="/account/rewards">All rewards</a>
                    </div>
                    <p class="lb-next" id="lb-next">—</p>
                </div>
                <dl class="lb-hero-stats">
                    <div class="lb-stat"><dt>Prize pool</dt><dd id="lb-pool">—</dd></div>
                    <div class="lb-stat"><dt>Ends in</dt><dd id="lb-ends">—</dd></div>
                    <div class="lb-stat"><dt>Your place</dt><dd id="lb-rank">—</dd></div>
                </dl>
            </section>
            <section class="lb-prizes" id="lb-prizes" aria-label="Prize breakdown"></section>
            <section class="lb-board" aria-labelledby="lb-board-title">
                <div class="lb-board-head">
                    <h2 class="lb-board-title" id="lb-board-title">Top players</h2>
                    <span class="lb-board-count" id="lb-count">This week</span>
                </div>
                <div class="lb-rows-head" aria-hidden="true">
                    <span>#</span><span>Player</span><span>Points</span><span>Prize</span>
                </div>
                <div class="lb-rows" id="lb-rows"><p class="lb-empty">Loading the leaderboard…</p></div>
            </section>
            <section class="lb-last" id="lb-last" hidden></section>
        `;
        root.replaceChildren(page);

        const helper = window.hoodbitsWeeklyRace;
        const endsEl = document.getElementById('lb-ends');
        let endsAt = 0;
        const paintEnds = () => {
            if (!endsAt || !endsEl) return;
            endsEl.textContent = helper ? helper.formatEndsIn(endsAt - Date.now()) : '—';
        };
        const endsTimer = window.setInterval(paintEnds, 60_000);
        window.addEventListener('pagehide', () => window.clearInterval(endsTimer), { once: true });

        const paintBoard = (data) => {
            const period = data?.period || {};
            const poolLabel = raceMoney(period.prizePool);
            const title = document.getElementById('lb-title');
            if (title) title.textContent = `${poolLabel} Weekly Race`;
            const pool = document.getElementById('lb-pool');
            if (pool) pool.textContent = poolLabel;
            endsAt = new Date(period.end).getTime() || 0;
            paintEnds();

            const myId = Number(data?.me?.userId) || 0;
            const myRank = document.getElementById('lb-rank');
            if (myRank) {
                myRank.textContent = data?.me?.rank
                    ? `#${data.me.rank}`
                    : token() ? 'Unranked' : 'Sign in';
            }
            const count = document.getElementById('lb-count');
            if (count) {
                count.textContent = `${Number(period.players) || 0} players · ${Number(period.pointsPerDollar) || 1} pt per $1`;
            }

            const prizeBox = document.getElementById('lb-prizes');
            const prizes = Array.isArray(period.prizes) ? period.prizes : [];
            if (prizeBox) {
                prizeBox.innerHTML = prizes.map((prize) => (
                    `<div class="lb-prize${prize.rank === 1 ? ' is-first' : ''}">`
                    + `<span class="lb-prize-rank">#${prize.rank}</span>`
                    + `<strong class="lb-prize-amount">${raceMoney(prize.amount)}</strong></div>`
                )).join('');
            }

            const rowsBox = document.getElementById('lb-rows');
            const rows = Array.isArray(data?.entries) ? data.entries : [];
            if (rowsBox) {
                if (!rows.length) {
                    rowsBox.innerHTML = '<p class="lb-empty">Nobody has scored yet this week. The first wager takes first place.</p>';
                } else {
                    let html = rows.map((entry) => leaderboardRowHtml(entry, myId)).join('');
                    // A reader outside the top hundred still gets to see where they are, at
                    // the bottom of the board, instead of scrolling a list they are not on.
                    if (data?.me?.rank && data.me.rank > rows.length) {
                        html += leaderboardRowHtml(data.me, myId);
                    }
                    rowsBox.innerHTML = html;
                }
            }

            const lastBox = document.getElementById('lb-last');
            const last = data?.lastSettled;
            if (lastBox && last && Array.isArray(last.entries) && last.entries.length) {
                lastBox.hidden = false;
                lastBox.innerHTML = '<div class="lb-board-head">'
                    + '<h2 class="lb-board-title">Last week paid out</h2>'
                    + `<span class="lb-board-count">${raceMoney(last.prizePool)} · week of ${escapeHtml(last.periodKey)}</span>`
                    + '</div>'
                    + last.entries.map((entry) => (
                        '<div class="lb-last-row">'
                        + `<span class="lb-rank">${entry.rank}</span>`
                        + `<span class="lb-name">${escapeHtml(entry.name || 'Player')}</span>`
                        + `<span class="lb-last-points">${Number(entry.points).toLocaleString('en-US')} pts</span>`
                        + `<strong class="lb-prize">${raceMoney(entry.prize)}</strong>`
                        + '</div>'
                    )).join('');
            }

            const gap = document.getElementById('lb-next');
            if (gap) gap.textContent = raceGapCopy(data);
        };

        // A board that only changes on reload is a board people stop reloading. One quiet
        // refresh a minute keeps the ordering honest while somebody plays from the lobby in
        // another tab, and it is skipped entirely while the page is hidden.
        const refreshTimer = window.setInterval(() => {
            if (document.hidden) return;
            loadLeaderboard().then(paintBoard).catch(() => {});
        }, 60_000);
        window.addEventListener('pagehide', () => window.clearInterval(refreshTimer), { once: true });

        loadLeaderboard().then(paintBoard).catch((error) => {
            const rowsBox = document.getElementById('lb-rows');
            if (rowsBox) {
                rowsBox.innerHTML = `<p class="lb-empty">${escapeHtml(error.message || 'The leaderboard could not be loaded.')}</p>`;
            }
            const gap = document.getElementById('lb-next');
            if (gap) gap.textContent = '';
        });
    }

    async function init() {
        const root = document.getElementById('casino-root');
        if (!root) return;
        const slug = currentGame();
        const isLeaderboardPage = /^\/leaderboard\/?$/.test(window.location.pathname || '');

        if (slug) {
            const verdict = await fastStatusCheck();
            if (verdict && verdict.restricted) {
                // Do not announce here. app.js already shows the restriction once per page
                // (and at most every five minutes), and a toast fired immediately before this
                // redirect was never read anyway -- it went away with the page. The player is
                // sent back to the games they can browse, and the notice is still on screen
                // from the page load if it was due.
                window.location.replace('/casino/originals');
                return;
            }
        }

        try {
            if (window.accountState && Array.isArray(window.accountState.coins) && window.accountState.coins.length) {
                state.balance = playableBalance();
            } else if (token()) {
                const bal = await api('/api/user/balance');
                if (window.accountState) {
                    window.accountState.balance = Number(bal.balance ?? 0);
                    window.accountState.coins = Array.isArray(bal.coins) ? bal.coins : [];
                }
                state.balance = playableBalance();
            }
        } catch {
            state.balance = playableBalance();
        }
        if (isLeaderboardPage) {
            renderLeaderboard(root);
        } else if (slug) {
            renderGame(root, slug);
        } else {
            renderLobby(root);
        }
        // The pointer tilt lives in app.js, which every page with a lobby loads.
        if (typeof window.initCasinoTileMotion === 'function') window.initCasinoTileMotion();
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();