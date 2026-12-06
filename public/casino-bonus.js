/* Crypto bonus hub.
   Twenty working casino features in one lobby section: daily streak, free spin, rain,
   lucky number, missions, cashback, jackpot, VIP, race, referrals, live prices, a
   converter, personal stats, hot games, big wins, RTP, CSV export, fairness and support.

   Every claim is a real POST and the server's answer is the only thing that decides
   whether a button becomes "Claimed". Nothing here credits a balance locally. */
(function () {
    'use strict';

    const TOKEN_KEY = 'hoodbitsCasinoSession';
    const state = {
        mounted: false,
        hub: null,
        prices: null,
        pricesAt: 0,
        stats: null,
        hot: null,
        bigWins: null,
        busy: false,
        tickerTimer: null,
        lastHubAt: 0
    };

    const COIN_ORDER = ['BTC', 'ETH', 'SOL', 'XRP', 'DOGE', 'LTC', 'BCH', 'BNB', 'TON', 'TRX'];

    function token() {
        try { return sessionStorage.getItem(TOKEN_KEY); } catch { return null; }
    }

    function money(value) {
        const n = Number(value);
        return Number.isFinite(n) ? `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : '$0.00';
    }

    function escapeHtml(value) {
        return String(value == null ? '' : value)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    }

    function toast(title, message, tone) {
        if (typeof window.showToast === 'function') {
            window.showToast(title, message, { tone: tone || 'info' });
        }
    }

    async function api(path, options = {}) {
        const response = await fetch(path, {
            ...options,
            headers: {
                'Content-Type': 'application/json',
                ...(token() ? { Authorization: `Bearer ${token()}` } : {}),
                ...(options.headers || {})
            }
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) {
            const error = new Error(data.error || 'Request failed.');
            error.status = response.status;
            throw error;
        }
        return data;
    }

    function hubRoot() {
        return document.getElementById('casino-bonus-hub');
    }

    /* ------------------------------------------------------------------ mount */

    function tryMount() {
        if (state.mounted) return;
        const lobby = document.querySelector('.casino-lobby');
        if (!lobby) return;
        const section = document.createElement('section');
        section.className = 'casino-bonus-hub';
        section.id = 'casino-bonus-hub';
        section.setAttribute('aria-labelledby', 'cbh-title');
        section.innerHTML = `
            <div class="cbh-head">
                <div>
                    <h2 id="cbh-title">Bonus Hub</h2>
                    <p>Crypto rewards, live prices and your casino numbers in one place.</p>
                </div>
                <div class="cbh-head-actions">
                    <span class="cbh-balance" id="cbh-balance">Balance <strong>--</strong></span>
                    <button type="button" class="cbh-refresh" id="cbh-refresh" aria-label="Refresh bonus hub" title="Refresh">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.6-6.4"/><path d="M21 3v6h-6"/></svg>
                    </button>
                </div>
            </div>
            <div class="cbh-grid" id="cbh-grid"></div>`;
        // After the games, promos and race strip, and before the fairness note. Mounting it
        // before `.casino-originals` put twenty reward cards between the player and the games.
        const fair = lobby.querySelector('.casino-fair');
        if (fair) lobby.insertBefore(section, fair);
        else lobby.append(section);
        state.mounted = true;

        section.addEventListener('click', onClick);
        loadHub();
        loadPrices();

        if (state.tickerTimer) clearInterval(state.tickerTimer);
        state.tickerTimer = window.setInterval(() => {
            if (document.hidden) return;
            // One refresh per 90 seconds, matching the server cache. A hidden tab does nothing.
            if (Date.now() - state.pricesAt > 85_000) loadPrices();
        }, 90_000);
    }

    function startObserver() {
        const root = document.getElementById('casino-root');
        if (!root) return;
        const observer = new MutationObserver(() => {
            if (document.querySelector('.casino-lobby')) {
                tryMount();
                if (state.mounted) observer.disconnect();
            }
        });
        observer.observe(root, { childList: true, subtree: true });
        if (document.querySelector('.casino-lobby')) tryMount();
    }

    /* ------------------------------------------------------------------ paint */

    const FEATURE_TILES = [
        { icon: '🎁', title: 'Daily bonus', copy: 'A streak that grows every day you return.' },
        { icon: '🎡', title: 'Free spin', copy: 'One spin a day. Up to $10, instantly credited.' },
        { icon: '🌧️', title: 'Crypto rain', copy: 'A shared $25 pot every half hour.' },
        { icon: '🎯', title: 'Lucky number', copy: 'Pick 1-100. The daily draw splits $100.' },
        { icon: '💎', title: 'Jackpot', copy: 'The pool grows with every settled bet.' },
        { icon: '🏅', title: 'VIP level', copy: 'Wager to climb tiers and unlock rewards.' },
        { icon: '🏁', title: 'Weekly race', copy: 'Climb the board before the week resets.' },
        { icon: '🤝', title: 'Referrals', copy: 'Earn when a friend you invited gets verified.' },
        { icon: '🔁', title: 'Cashback', copy: '5% of a losing week, up to $50.' }
    ];

    function paintHub() {
        const hub = state.hub;
        const grid = document.getElementById('cbh-grid');
        if (!grid) return;
        if (!hub || !hub.daily) {
            grid.innerHTML = signedOutCard();
            return;
        }

        const balance = document.getElementById('cbh-balance');
        if (balance) balance.innerHTML = `Balance <strong>${money(hub.balance)}</strong>`;

        const dailyButton = hub.daily.claimed
            ? `<button type="button" class="cbh-btn is-done" disabled>Claimed ${money(hub.daily.claimedAmount)}</button>`
            : `<button type="button" class="cbh-btn" data-cbh-action="daily">Claim ${money(hub.daily.nextAmount)}</button>`;

        const spinButton = hub.spin.used
            ? `<button type="button" class="cbh-btn is-done" disabled>Won ${money(hub.spin.won)}</button>`
            : `<button type="button" class="cbh-btn" data-cbh-action="spin">Spin the wheel</button>`;

        const rainButton = hub.rain.claimed
            ? `<button type="button" class="cbh-btn is-done" disabled>Caught ${money(hub.rain.claimedAmount)}</button>`
            : `<button type="button" class="cbh-btn" data-cbh-action="rain" ${hub.rain.remaining < hub.rain.share ? 'disabled' : ''}>${hub.rain.remaining < hub.rain.share ? 'Pot empty' : `Catch ${money(hub.rain.share)}`}</button>`;

        const lotteryButton = hub.lottery.number
            ? `<button type="button" class="cbh-btn is-done" disabled>Ticket #${hub.lottery.number}</button>`
            : `<button type="button" class="cbh-btn" data-cbh-action="lottery">Get a free ticket</button>`;

        const missionRows = hub.missions.map((mission) => `
            <div class="cbh-mission">
                <div class="cbh-mission-head">
                    <strong>${escapeHtml(mission.title)}</strong>
                    <span>${mission.progress}/${mission.target}</span>
                </div>
                <div class="cbh-progress" style="--cbh-progress:${mission.percent}%"><span></span></div>
                <div class="cbh-mission-head">
                    <span>${escapeHtml(mission.description)} · ${money(mission.reward)}</span>
                    <button type="button" data-cbh-action="mission" data-code="${escapeHtml(mission.code)}"
                        ${mission.claimed ? 'disabled' : (mission.complete ? '' : 'disabled')}>
                        ${mission.claimed ? 'Claimed' : (mission.complete ? 'Claim' : 'Locked')}
                    </button>
                </div>
            </div>`).join('');

        const cashbackButton = hub.cashback.claimed
            ? `<button type="button" class="cbh-btn is-done" disabled>Claimed this week</button>`
            : `<button type="button" class="cbh-btn" data-cbh-action="cashback" ${hub.cashback.claimable ? '' : 'disabled'}>${hub.cashback.claimable ? `Claim ${money(hub.cashback.amount)}` : 'No cashback yet'}</button>`;

        const lastDraw = hub.lottery.lastDraw
            ? `<div class="cbh-meta"><span class="cbh-chip">Last draw #${hub.lottery.lastDraw.winningNumber}</span><span class="cbh-chip">${hub.lottery.lastDraw.winners} winner(s)</span></div>`
            : '<div class="cbh-meta"><span class="cbh-chip">First draw settles at midnight UTC</span></div>';

        grid.innerHTML = `
            ${card('🎁', 'Daily bonus', 'A streak that grows every day you return.',
                `<div class="cbh-figure">${money(hub.daily.nextAmount)}</div>
                 <div class="cbh-meta"><span class="cbh-chip is-live">Day ${hub.daily.streak} streak</span></div>`,
                dailyButton)}
            ${card('🎡', 'Free spin', 'One spin a day. Up to $10, instantly credited.',
                `<div class="cbh-figure">${money(hub.spin.topPrize)} <small>top prize</small></div>
                 <div class="cbh-spin-result" id="cbh-spin-result"></div>`,
                spinButton)}
            ${card('🌧️', 'Crypto rain', 'A shared $25 pot every half hour.',
                `<div class="cbh-figure">${money(hub.rain.remaining)} <small>left</small></div>
                 <div class="cbh-meta"><span class="cbh-chip">${money(hub.rain.share)} each</span><span class="cbh-chip">Next in ${Math.ceil(hub.rain.nextRoundInSeconds / 60)}m</span></div>`,
                rainButton)}
            ${card('🎯', 'Lucky number', 'Pick 1-100. The daily draw splits $100.',
                `<div class="cbh-figure">${money(hub.lottery.pool)} <small>pool</small></div>${lastDraw}
                 <input class="cbh-input" id="cbh-lottery-number" type="number" min="1" max="100" step="1" inputmode="numeric" placeholder="Pick 1-100" ${hub.lottery.number ? 'disabled' : ''}>`,
                lotteryButton)}
            ${card('🐋', 'Jackpot', 'The pool grows with every settled bet.',
                `<div class="cbh-figure" id="cbh-jackpot">${money(hub.jackpot.pool)}</div>
                 <div class="cbh-meta"><span class="cbh-chip">${(hub.jackpot.rate * 100).toFixed(0)}% of every wager</span></div>`,
                '<button type="button" class="cbh-btn is-quiet" data-cbh-action="jackpot">How it works</button>')}
            ${card('🏅', 'VIP level', 'Wager to climb tiers and unlock rewards.',
                `<div class="cbh-figure">Level ${hub.level.level}</div>
                 <div class="cbh-meta"><span class="cbh-chip">${money(hub.level.totalWagered)} wagered</span></div>`,
                '<a class="cbh-btn is-quiet" href="/account/rewards">View benefits</a>')}
            ${card('🏁', 'Weekly race', 'Climb the board before the week resets.',
                `<div class="cbh-figure">${hub.race.rank ? `#${hub.race.rank}` : '--'} <small>rank</small></div>
                 <div class="cbh-meta"><span class="cbh-chip">${money(hub.race.points)} points</span></div>`,
                '<a class="cbh-btn is-quiet" href="/leaderboard">Open board</a>')}
            ${card('🤝', 'Referrals', 'Earn when a friend you invited gets verified.',
                `<div class="cbh-figure">${money(hub.referrals.earnings)}</div>
                 <div class="cbh-meta"><span class="cbh-chip">${hub.referrals.count} referred</span></div>`,
                '<a class="cbh-btn is-quiet" href="/referral">Invite friends</a>')}
            ${card('🔁', 'Cashback', '5% of a losing week, up to $50.',
                `<div class="cbh-figure">${money(hub.cashback.amount)}</div>
                 <div class="cbh-meta"><span class="cbh-chip">Wagered ${money(hub.cashback.wagered)}</span><span class="cbh-chip">Net ${money(hub.cashback.net)}</span></div>`,
                cashbackButton)}
            ${card('💰', 'Missions', 'Five daily challenges. Finish one, claim it.',
                `<div>${missionRows}</div>`, '', 'cbh-full')}
            ${card('📈', 'Live crypto prices', 'Shared, cached once every 90 seconds.',
                `<div class="cbh-ticker" id="cbh-ticker"><span class="cbh-empty">Loading prices…</span></div>`, '', 'cbh-full')}
            ${card('🔁', 'Crypto converter', 'USD to coin and back at the live ticker.',
                `<div class="cbh-convert">
                    <div class="cbh-convert-row"><input class="cbh-input" id="cbh-convert-amount" type="number" min="0" step="any" value="100" inputmode="decimal"><select id="cbh-convert-coin"></select></div>
                    <div class="cbh-convert-row"><button type="button" class="cbh-btn" data-cbh-action="convert">Convert</button></div>
                    <div class="cbh-convert-out" id="cbh-convert-out">Pick a coin and an amount.</div>
                 </div>`, '', 'cbh-full')}
            ${card('📊', 'Your statistics', 'Wagered, RTP, biggest win and favourite game.',
                `<div class="cbh-table" id="cbh-stats"><p class="cbh-empty">Load your numbers.</p></div>`,
                '<button type="button" class="cbh-btn" data-cbh-action="stats">Load stats</button>')}
            ${card('🔥', 'Hot games', 'What the whole site is playing right now.',
                `<div class="cbh-table" id="cbh-hot"><p class="cbh-empty">Load the last 24 hours.</p></div>`,
                '<button type="button" class="cbh-btn" data-cbh-action="hot">Show hot games</button>')}
            ${card('🐋', 'Big wins', 'The latest payouts over $50, across every game.',
                `<div class="cbh-table" id="cbh-wins"><p class="cbh-empty">Load the feed.</p></div>`,
                '<button type="button" class="cbh-btn" data-cbh-action="wins">Show big wins</button>')}
            ${card('🧮', 'RTP & house edge', 'Every original settles at the same published rate.',
                `<div class="cbh-table">
                    <div class="cbh-table-row"><span>Return to player</span><strong>99.00%</strong></div>
                    <div class="cbh-table-row"><span>House edge</span><strong>1.00%</strong></div>
                    <div class="cbh-table-row"><span>Max win</span><strong>$10,000</strong></div>
                    <div class="cbh-table-row"><span>Min / max bet</span><strong>$0.10 / $5,000</strong></div>
                 </div>`, '', '')}
            ${card('📤', 'Export history', 'Download your last 5,000 settled bets as CSV.',
                `<p class="cbh-copy">A spreadsheet of game, stake, multiplier, payout and time.</p>`,
                '<button type="button" class="cbh-btn" data-cbh-action="export">Download CSV</button>')}
            ${card('🔐', 'Verify a round', 'Every seed commitment is checkable on your own device.',
                `<p class="cbh-copy">Open the verifier to check a round against its published hash.</p>`,
                '<a class="cbh-btn is-quiet" href="/fairness">Open verifier</a>')}
            ${card('🛟', 'Play it safe', 'Set deposit, wager and session limits in one place.',
                `<p class="cbh-copy">Limits apply immediately and cannot be raised on a whim.</p>`,
                '<a class="cbh-btn is-quiet" href="/account/settings">Open limits</a>')}
            ${card('💬', 'Need a hand?', 'Support can see the same transaction you can.',
                `<p class="cbh-copy">Open a ticket from the help desk, or send a message.</p>`,
                '<div class="cbh-links"><a href="/contact">Contact</a><a href="#" data-cbh-action="help">Help desk</a></div>')}`;

        const select = document.getElementById('cbh-convert-coin');
        if (select) {
            select.innerHTML = '<option value="USD">USD</option>' + Object.keys(state.prices?.assets || {})
                .map((code) => `<option value="${escapeHtml(code)}">${escapeHtml(code)}</option>`).join('');
            select.value = 'BTC';
        }
        paintTicker();
        fillConverter();
    }

    function card(icon, title, copy, body, action, extraClass = '') {
        return `<article class="cbh-card ${extraClass}">
            <div class="cbh-card-top">
                <span class="cbh-icon" aria-hidden="true">${icon}</span>
                <h3 class="cbh-title">${escapeHtml(title)}</h3>
            </div>
            <p class="cbh-copy">${escapeHtml(copy)}</p>
            ${body}
            ${action || ''}
        </article>`;
    }

    function signedOutCard() {
        return `<article class="cbh-card cbh-full">
            <div class="cbh-card-top"><span class="cbh-icon" aria-hidden="true">🔐</span><h3 class="cbh-title">Sign in for bonuses</h3></div>
            <p class="cbh-copy">Daily bonuses, spins, rain, missions, cashback and the rest of the hub are tied to your account.</p>
            <a class="cbh-btn" href="/identity/u/login">Sign in</a>
        </article>`;
    }

    /* ---------------------------------------------------------------- ticker */

    async function loadPrices() {
        try {
            const data = await api('/api/casino/prices');
            state.prices = data;
            state.pricesAt = Date.now();
            paintTicker();
            const select = document.getElementById('cbh-convert-coin');
            if (select && select.options.length <= 1) {
                select.innerHTML = '<option value="USD">USD</option>' + Object.entries(data.assets || {})
                    .map(([code]) => `<option value="${escapeHtml(code)}">${escapeHtml(code)}</option>`).join('');
                select.value = 'BTC';
            }
            fillConverter();
        } catch {
            const ticker = document.getElementById('cbh-ticker');
            if (ticker) ticker.innerHTML = '<span class="cbh-empty">Prices are unavailable right now.</span>';
        }
    }

    function paintTicker() {
        const ticker = document.getElementById('cbh-ticker');
        if (!ticker) return;
        const assets = state.prices?.assets;
        if (!assets || Object.keys(assets).length === 0) {
            ticker.innerHTML = '<span class="cbh-empty">Loading prices…</span>';
            return;
        }
        ticker.innerHTML = COIN_ORDER
            .filter((code) => Number(assets[code]) > 0)
            .map((code) => {
                const price = Number(assets[code]);
                const digits = price < 1 ? 4 : price < 100 ? 2 : 0;
                return `<span class="cbh-coin is-up"><b>${code}</b><span>$${price.toLocaleString('en-US', { maximumFractionDigits: digits, minimumFractionDigits: Math.min(2, digits) })}</span></span>`;
            }).join('') || '<span class="cbh-empty">No prices available.</span>';
    }

    /* ------------------------------------------------------------- converter */

    function fillConverter() {
        const amount = Number(document.getElementById('cbh-convert-amount')?.value);
        const coin = document.getElementById('cbh-convert-coin')?.value || 'BTC';
        const out = document.getElementById('cbh-convert-out');
        if (!out) return;
        const price = Number(state.prices?.assets?.[coin]);
        if (!Number.isFinite(amount) || amount <= 0 || !Number.isFinite(price) || price <= 0) {
            out.textContent = 'Pick a coin and an amount.';
            return;
        }
        out.innerHTML = `${money(amount)} USD ≈ <strong>${(amount / price).toLocaleString('en-US', { maximumFractionDigits: 8 })} ${escapeHtml(coin)}</strong>`;
    }

    function runConvert() {
        fillConverter();
        toast('Converted', 'The conversion uses the live ticker price.', 'info');
    }

    /* ----------------------------------------------------------------- stats */

    function renderTable(host, rows) {
        if (!host) return;
        if (!rows.length) { host.innerHTML = '<p class="cbh-empty">Nothing to show yet.</p>'; return; }
        host.innerHTML = rows.join('');
    }

    function tableRow(label, value) {
        return `<div class="cbh-table-row"><span>${escapeHtml(label)}</span><strong>${escapeHtml(value)}</strong></div>`;
    }

    async function loadStats() {
        const host = document.getElementById('cbh-stats');
        if (host) host.innerHTML = '<p class="cbh-empty">Loading…</p>';
        try {
            state.stats = state.stats || await api('/api/user/casino/stats');
            const s = state.stats;
            renderTable(host, [
                tableRow('Bets settled', String(s.bets)),
                tableRow('Wagered', money(s.wagered)),
                tableRow('Paid out', money(s.paid)),
                tableRow('Net', money(s.net)),
                tableRow('Wins / losses', `${s.wins} / ${s.losses}`),
                tableRow('RTP', `${s.rtp.toFixed(2)}%`),
                tableRow('Biggest win', money(s.biggestWin)),
                tableRow('Best multiplier', `${s.bestMultiplier.toFixed(2)}x`),
                tableRow('Favourite game', s.favouriteGame || '—')
            ]);
        } catch {
            if (host) host.innerHTML = '<p class="cbh-empty">Stats could not be loaded.</p>';
        }
    }

    async function loadHot() {
        const host = document.getElementById('cbh-hot');
        if (host) host.innerHTML = '<p class="cbh-empty">Loading…</p>';
        try {
            state.hot = state.hot || (await api('/api/casino/hot-games')).games || [];
            renderTable(host, state.hot.map((entry) => tableRow(
                `${entry.game} · ${entry.bets} bets`, money(entry.volume)
            )));
        } catch {
            if (host) host.innerHTML = '<p class="cbh-empty">Hot games could not be loaded.</p>';
        }
    }

    async function loadBigWins() {
        const host = document.getElementById('cbh-wins');
        if (host) host.innerHTML = '<p class="cbh-empty">Loading…</p>';
        try {
            state.bigWins = state.bigWins || (await api('/api/casino/big-wins')).wins || [];
            renderTable(host, state.bigWins.map((entry) => tableRow(
                `${entry.player} · ${entry.game}`, `${money(entry.payout)} (${Number(entry.multiplier).toFixed(2)}x)`
            )));
        } catch {
            if (host) host.innerHTML = '<p class="cbh-empty">Big wins could not be loaded.</p>';
        }
    }

    /* ----------------------------------------------------------------- claims */

    async function loadHub() {
        if (!token()) { state.hub = null; paintHub(); return; }
        if (state.busy) return;
        state.busy = true;
        const refresh = document.getElementById('cbh-refresh');
        if (refresh) refresh.classList.add('is-busy');
        try {
            const data = await api('/api/user/bonus/hub');
            // A partial body -- a proxy error page with a 200, an API that grew a field but
            // lost another -- must not throw halfway through painting and leave the lobby
            // with half a hub. Treat a shape that cannot be rendered as a failed read.
            if (!data || !data.daily || !data.spin || !data.rain || !data.lottery
                || !Array.isArray(data.missions) || !data.cashback) {
                throw new Error('The bonus hub returned an unexpected shape.');
            }
            state.hub = data;
            state.lastHubAt = Date.now();
            paintHub();
        } catch (error) {
            if (error.status === 401) {
                // The session is gone. The rest of the page already routes this through
                // `handleUnauthorized`; doing it here too means the expiry is acted on at
                // once instead of leaving an empty hub behind until the next poll.
                if (typeof window.handleUnauthorized === 'function') {
                    window.handleUnauthorized(error);
                } else if (window.HoodbitsSession) {
                    window.HoodbitsSession.goToLogin(window.HoodbitsSession.currentReturnPath());
                }
                state.hub = null;
                paintHub();
            } else {
                toast('Bonus hub', error.message || 'Could not load rewards.', 'error');
            }
        } finally {
            state.busy = false;
            if (refresh) refresh.classList.remove('is-busy');
        }
    }

    async function claim(path, body, successMessage) {
        if (!token()) { toast('Sign in', 'Sign in to claim this reward.', 'warning'); return null; }
        try {
            const result = await api(path, {
                method: 'POST',
                ...(body ? { body: JSON.stringify(body) } : {})
            });
            toast('Claimed', typeof successMessage === 'function' ? successMessage(result) : successMessage, 'success');
            state.stats = null;
            await loadHub();
            if (typeof window.refreshBalance === 'function') window.refreshBalance({ silent: true });
            return result;
        } catch (error) {
            toast('Not claimed', error.message || 'That reward is not available.', 'error');
            return null;
        }
    }

    async function exportCsv() {
        if (!token()) { toast('Sign in', 'Sign in to download your history.', 'warning'); return; }
        try {
            const response = await fetch('/api/user/casino/export', {
                headers: { Authorization: `Bearer ${token()}` }
            });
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
            toast('Export ready', 'Your bet history has been downloaded.', 'success');
        } catch {
            toast('Export failed', 'Could not build the file right now.', 'error');
        }
    }

    function spinAnimation() {
        const result = document.getElementById('cbh-spin-result');
        if (!result) return;
        result.classList.add('is-visible', 'is-spinning');
        result.textContent = 'Spinning…';
    }

    async function onClick(event) {
        const target = event.target.closest('[data-cbh-action]');
        if (target) {
            const action = target.dataset.cbhAction;
            if (action === 'daily') { await claim('/api/user/bonus/daily', null, (r) => `Day ${r.streak} bonus: ${money(r.amount)}.`); return; }
            if (action === 'spin') {
                spinAnimation();
                const result = await claim('/api/user/bonus/spin', null, (r) => `You spun ${money(r.amount)}.`);
                const box = document.getElementById('cbh-spin-result');
                if (box) {
                    box.classList.remove('is-spinning');
                    if (result) box.textContent = `+${money(result.amount)}`;
                }
                return;
            }
            if (action === 'rain') { await claim('/api/user/bonus/rain', null, (r) => `Caught ${money(r.amount)} of rain.`); return; }
            if (action === 'lottery') {
                const input = document.getElementById('cbh-lottery-number');
                const number = Number(input?.value);
                if (!Number.isInteger(number) || number < 1 || number > 100) {
                    toast('Lucky number', 'Pick a whole number between 1 and 100.', 'warning');
                    input?.focus();
                    return;
                }
                await claim('/api/user/bonus/lottery', { number }, `Ticket #${number} is in. Draws settle at midnight UTC.`);
                return;
            }
            if (action === 'mission') {
                const code = target.dataset.code;
                await claim(`/api/user/bonus/missions/${encodeURIComponent(code)}`, null, (r) => `Mission paid ${money(r.amount)}.`);
                return;
            }
            if (action === 'cashback') { await claim('/api/user/bonus/cashback', null, (r) => `Cashback paid ${money(r.amount)}.`); return; }
            if (action === 'stats') { await loadStats(); return; }
            if (action === 'hot') { await loadHot(); return; }
            if (action === 'wins') { await loadBigWins(); return; }
            if (action === 'export') { await exportCsv(); return; }
            if (action === 'convert') { runConvert(); return; }
            if (action === 'jackpot') {
                toast('Jackpot', 'The pool is 1% of every settled wager, funded by the house. It is a shared figure, not a bet.', 'info');
                return;
            }
            if (action === 'help') {
                event.preventDefault();
                const trigger = document.querySelector('[data-helpdesk-trigger]');
                if (trigger) trigger.click();
                else window.location.href = '/contact';
                return;
            }
        }
        if (event.target.closest('#cbh-refresh')) { await loadHub(); await loadPrices(); }
    }

    function observeInputs() {
        document.addEventListener('input', (event) => {
            if (event.target?.id === 'cbh-convert-amount') fillConverter();
        });
        document.addEventListener('change', (event) => {
            if (event.target?.id === 'cbh-convert-coin') fillConverter();
        });
    }

    function init() {
        startObserver();
        observeInputs();
        window.addEventListener('wallet:balance-changed', () => {
            // Coalesced: the wallet can fire several times in a second after a credit, and the
            // hub does not need a fresh read for each one.
            if (Date.now() - state.lastHubAt < 4000) return;
            if (state.mounted) loadHub();
        });
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();
