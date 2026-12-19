/*
 * Hoodbits provably-fair verifier.
 *
 * This file is the client half of the fairness story. It mirrors the game engine in
 * `src/services/casino.js` exactly: the same HMAC stream, the same card shoe, the same
 * paytables. The point is that a player can recompute a settled round without asking the
 * server to do it for them.
 *
 * It also builds the verifier UI. The same panel is used by the "Fairness" button on every
 * game page and by the standalone fairness page, so the two can never drift apart.
 */
(function () {
    'use strict';

    const EDGE_KEEP = 0.99;
    const FAIR_EDGE_TEXT = '1% house edge';

    // ------------------------------------------------------------------ crypto
    function hexToBytes(hex) {
        if (typeof hex !== 'string' || hex.length % 2 !== 0 || !/^[0-9a-f]*$/i.test(hex)) {
            throw new Error('That is not a valid hexadecimal value.');
        }
        const bytes = new Uint8Array(hex.length / 2);
        for (let i = 0; i < hex.length; i += 2) bytes[i / 2] = parseInt(hex.slice(i, i + 2), 16);
        return bytes;
    }

    function bytesToHex(bytes) {
        return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    }

    function subtle() {
        const c = window.crypto || window.msCrypto;
        if (!c || !c.subtle) throw new Error('This browser cannot verify rounds because the Web Crypto API is unavailable. Open the site over HTTPS or localhost.');
        return c.subtle;
    }

    async function sha256Hex(text) {
        // The server hashes the *string* form of the seed (64 ASCII hex characters), not the
        // 32 decoded bytes. Hashing decoded bytes produces a different commitment hash.
        const digest = await subtle().digest('SHA-256', new TextEncoder().encode(String(text)));
        return bytesToHex(new Uint8Array(digest));
    }

    async function hmacSha256Hex(keyText, message) {
        // `crypto.createHmac('sha256', serverSeed)` on the server uses the seed string as the
        // key bytes. Decoding the hex first would produce a completely different float stream.
        const key = await subtle().importKey(
            'raw',
            new TextEncoder().encode(String(keyText)),
            { name: 'HMAC', hash: 'SHA-256' },
            false,
            ['sign']
        );
        const sig = await subtle().sign('HMAC', key, new TextEncoder().encode(String(message)));
        return bytesToHex(new Uint8Array(sig));
    }

    async function fairFloat(serverSeed, nonce) {
        const hmac = await hmacSha256Hex(serverSeed, String(nonce));
        return parseInt(hmac.slice(0, 8), 16) / 0x100000000;
    }

    async function fairStream(serverSeed, nonce, count) {
        const out = [];
        for (let i = 0; i < count; i += 1) out.push(await fairFloat(serverSeed, `${nonce}:${i}`));
        return out;
    }

    // ------------------------------------------------------------------ helpers
    function round(n) { return Math.round(n * 100) / 100; }
    function choose(n, k) {
        if (k < 0 || k > n) return 0;
        let c = 1;
        for (let i = 1; i <= k; i += 1) c = (c * (n - k + i)) / i;
        return c;
    }
    function normalizeTable(baseMultipliers, probabilities) {
        let ev = 0;
        for (let i = 0; i < baseMultipliers.length; i += 1) ev += baseMultipliers[i] * probabilities[i];
        if (ev <= 0) return baseMultipliers;
        const scale = EDGE_KEEP / ev;
        return baseMultipliers.map((m) => round(m * scale));
    }
    function capitalize(text) {
        const s = String(text || '');
        return s.charAt(0).toUpperCase() + s.slice(1);
    }
    function esc(text) {
        return String(text == null ? '' : text)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }

    // ------------------------------------------------------------------ card shoe
    const SUITS = ['\u2660', '\u2665', '\u2666', '\u2663'];
    const RANKS = ['2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K', 'A'];

    function makeShoe(stream, decks) {
        const cards = [];
        for (let d = 0; d < (decks || 8); d += 1) {
            for (let s = 0; s < 4; s += 1) {
                for (let r = 0; r < 13; r += 1) cards.push({ rank: r + 2, suit: s });
            }
        }
        let idx = 0;
        return {
            draw() {
                const f = stream[idx % stream.length];
                idx += 1;
                const j = Math.floor(f * cards.length);
                return cards.splice(j, 1)[0];
            }
        };
    }
    function cardLabel(c) { return `${RANKS[c.rank - 2]}${SUITS[c.suit]}`; }
    function baccaratValue(hand) {
        return hand.reduce((sum, c) => sum + (c.rank === 14 ? 1 : c.rank >= 10 ? 0 : c.rank), 0) % 10;
    }

    // ------------------------------------------------------------------ games (mirrors)
    function playDice(fair, params) {
        const target = Number(params.target);
        if (!Number.isFinite(target) || target < 2 || target > 98) return { error: 'Target must be between 2 and 98.' };
        const roll = round(fair * 100);
        const win = roll < target;
        const multiplier = round((EDGE_KEEP * 100) / target);
        return { win, roll, target, multiplier, payout: win ? multiplier : 0 };
    }

    function playCoinflip(fair, params) {
        const side = String(params.side || '').toLowerCase();
        if (side !== 'heads' && side !== 'tails') return { error: 'Choose heads or tails.' };
        const coin = fair < 0.5 ? 'heads' : 'tails';
        const win = coin === side;
        const multiplier = round(EDGE_KEEP / 0.5);
        return { win, coin, side, multiplier, payout: win ? multiplier : 0 };
    }

    function playLimbo(fair, params) {
        const raw = Number(params.target);
        if (!Number.isFinite(raw) || raw < 1.01 || raw > 100000) return { error: 'Target must be between 1.01 and 100000.' };
        const target = round(raw);
        const win = fair < EDGE_KEEP / target;
        const multiplier = target;
        return { win, target: multiplier, multiplier, payout: win ? multiplier : 0 };
    }

    function crashPoint(fair) {
        if (fair < 0.01) return 1.0;
        return Math.max(1.0, round(EDGE_KEEP / (1 - fair)));
    }
    function playCrash(fair, params) {
        const raw = Number(params.autoCashout);
        if (!Number.isFinite(raw) || raw < 1.01 || raw > 100000) return { error: 'Auto-cashout must be between 1.01 and 100000.' };
        const auto = round(raw);
        const crash = crashPoint(fair);
        const win = auto <= crash;
        const multiplier = auto;
        return { win, crash, auto: multiplier, multiplier, payout: win ? multiplier : 0 };
    }

    const PLINKO_ROWS = [8, 12, 16];
    function plinkoTable(rows) {
        const base = [];
        for (let b = 0; b <= rows; b += 1) {
            const d = b - rows / 2;
            base.push(round(1 + d * d * 0.55));
        }
        const prob = base.map((_, b) => choose(rows, b) / Math.pow(2, rows));
        return normalizeTable(base, prob);
    }
    function playPlinko(fair, params, stream) {
        const rows = Number(params.rows);
        if (!PLINKO_ROWS.includes(rows)) return { error: 'Rows must be 8, 12 or 16.' };
        let rights = 0;
        for (const f of stream) if (f < 0.5) rights += 1;
        const bucket = rights;
        const table = plinkoTable(rows);
        const multiplier = table[bucket];
        const win = multiplier > 1;
        const push = multiplier === 1;
        return { win, push, rows, bucket, multiplier, payout: multiplier };
    }

    // Mirrors src/services/casino.js SLOT_* exactly. Any change there must be copied here,
    // otherwise an honest round fails verification.
    const SLOT_REELS = 5;
    const SLOT_ROWS = 3;
    const SLOT_LINES = [
        [1, 1, 1, 1, 1], [0, 0, 0, 0, 0], [2, 2, 2, 2, 2], [0, 1, 2, 1, 0], [2, 1, 0, 1, 2],
        [1, 0, 0, 0, 1], [1, 2, 2, 2, 1], [0, 0, 1, 2, 2], [2, 2, 1, 0, 0], [0, 1, 2, 2, 1]
    ];
    const SLOT_SYMBOLS = [
        { id: 'ten', weight: 22, pays: [4, 12, 40] },
        { id: 'jack', weight: 19, pays: [5, 15, 50] },
        { id: 'queen', weight: 17, pays: [6, 20, 60] },
        { id: 'king', weight: 15, pays: [8, 25, 80] },
        { id: 'ace', weight: 13, pays: [10, 35, 110] },
        { id: 'whiskey', weight: 9, pays: [15, 60, 250] },
        { id: 'money', weight: 6, pays: [25, 120, 500] },
        { id: 'dynamite', weight: 4, pays: [40, 250, 1200] },
        { id: 'bandit', weight: 2.5, pays: [80, 500, 3000] },
        { id: 'wild', weight: 2.5, pays: [150, 900, 6000] },
        { id: 'safe', weight: 2.5, pays: [0, 0, 0] }
    ];
    const SLOT_BY_ID = Object.fromEntries(SLOT_SYMBOLS.map((s) => [s.id, s]));
    const SLOT_WEIGHT_TOTAL = SLOT_SYMBOLS.reduce((sum, s) => sum + s.weight, 0);
    const SLOT_SCATTER_PAYS = [0, 0, 0, 2, 5, 12];
    const SLOT_PAY_SCALE = 2.59;
    const SLOT_FREE_SPINS = 8;
    const SLOT_FREE_SPIN_CAP = 40;

    function pickSlotSymbol(f) {
        let r = f * SLOT_WEIGHT_TOTAL;
        for (let i = 0; i < SLOT_SYMBOLS.length; i += 1) {
            r -= SLOT_SYMBOLS[i].weight;
            if (r < 0) return SLOT_SYMBOLS[i].id;
        }
        return SLOT_SYMBOLS[SLOT_SYMBOLS.length - 1].id;
    }

    function slotLineWin(symbols) {
        let base = symbols.find((id) => id !== 'wild' && id !== 'safe');
        if (!base) base = 'wild';
        if (base === 'safe') return null;
        let count = 0;
        for (const id of symbols) {
            if (id === base || id === 'wild') count += 1;
            else break;
        }
        if (count < 3) return null;
        return { symbol: base, count, pay: round(SLOT_BY_ID[base].pays[count - 3] * SLOT_PAY_SCALE) };
    }

    function evaluateSlotGrid(grid) {
        const lines = [];
        let total = 0;
        SLOT_LINES.forEach((rows, index) => {
            const symbols = rows.map((row, reel) => grid[reel][row]);
            const win = slotLineWin(symbols);
            if (!win) return;
            const positions = [];
            for (let reel = 0; reel < win.count; reel += 1) positions.push([reel, rows[reel]]);
            lines.push({ line: index, symbol: win.symbol, count: win.count, pay: win.pay, bet: round(win.pay / SLOT_LINES.length), positions });
            total += win.pay;
        });
        return { lines, multiplier: round(total / SLOT_LINES.length) };
    }

    function drawSlotGrid(stream, offset) {
        const grid = [];
        let i = offset;
        for (let reel = 0; reel < SLOT_REELS; reel += 1) {
            const column = [];
            for (let row = 0; row < SLOT_ROWS; row += 1) {
                column.push(pickSlotSymbol(stream[i % stream.length]));
                i += 1;
            }
            grid.push(column);
        }
        return { grid, next: i };
    }

    function slotScatterCount(grid) {
        let count = 0;
        for (const column of grid) for (const id of column) if (id === 'safe') count += 1;
        return count;
    }

    function playSlots(fair, params, stream) {
        const base = drawSlotGrid(stream, 0);
        const baseEval = evaluateSlotGrid(base.grid);
        const scatters = slotScatterCount(base.grid);
        const scatterPay = SLOT_SCATTER_PAYS[Math.min(scatters, 5)] || 0;
        const baseMultiplier = round(baseEval.multiplier + scatterPay);

        const freeSpins = { triggered: scatters >= 3, awarded: 0, spins: [], totalMultiplier: 0, stickyWilds: 0 };
        if (scatters >= 3) {
            freeSpins.awarded = SLOT_FREE_SPINS + Math.max(0, scatters - 3) * 2;
            let remaining = freeSpins.awarded;
            let played = 0;
            let cursor = base.next;
            const sticky = new Set();
            while (remaining > 0 && played < SLOT_FREE_SPIN_CAP) {
                const draw = drawSlotGrid(stream, cursor);
                cursor = draw.next;
                const grid = draw.grid.map((column) => column.slice());
                for (const key of sticky) {
                    const [reel, row] = key.split(':').map(Number);
                    grid[reel][row] = 'wild';
                }
                for (let reel = 0; reel < SLOT_REELS; reel += 1) {
                    for (let row = 0; row < SLOT_ROWS; row += 1) {
                        if (grid[reel][row] === 'wild') sticky.add(`${reel}:${row}`);
                    }
                }
                const evaluated = evaluateSlotGrid(grid);
                const extra = slotScatterCount(grid) >= 3 ? 2 : 0;
                if (extra) remaining = Math.min(SLOT_FREE_SPIN_CAP, remaining + extra);
                freeSpins.spins.push({
                    index: played + 1,
                    grid,
                    lines: evaluated.lines,
                    scatterCount: slotScatterCount(grid),
                    retriggered: extra > 0,
                    win: evaluated.multiplier,
                    stickyWilds: sticky.size
                });
                freeSpins.totalMultiplier = round(freeSpins.totalMultiplier + evaluated.multiplier);
                freeSpins.stickyWilds = sticky.size;
                remaining -= 1;
                played += 1;
            }
            freeSpins.awarded = freeSpins.spins.length;
        }

        const multiplier = round(baseMultiplier + freeSpins.totalMultiplier);
        return {
            win: multiplier > 0,
            reels: base.grid.map((column) => column[1]),
            grid: base.grid,
            lines: baseEval.lines,
            scatterCount: scatters,
            scatterPay,
            baseMultiplier,
            freeSpins: freeSpins.triggered ? freeSpins : { triggered: false },
            multiplier,
            payout: multiplier > 0 ? multiplier : 0
        };
    }

    const ROULETTE_RED = new Set([1, 3, 5, 7, 9, 12, 14, 16, 18, 19, 21, 23, 25, 27, 30, 32, 34, 36]);
    const ROULETTE_NUMBER = round(EDGE_KEEP * 37);
    const ROULETTE_EVEN = round((EDGE_KEEP * 37) / 18);

    // Hood roulette: the 15-pocket reel on the roulette page. One green "Hood" pocket and
    // fourteen numbered pockets (odd red, even black). The multiplier is 0.99 / probability.
    const HOOD_POCKETS = 15;
    const HOOD_RED = new Set([1, 3, 5, 7, 9, 11, 13]);
    const HOOD_RED_MULT = round(EDGE_KEEP * HOOD_POCKETS / 7);
    const HOOD_HOOD_MULT = round(EDGE_KEEP * HOOD_POCKETS);
    function hoodRouletteColor(pocket) {
        if (pocket === 0) return 'hood';
        return HOOD_RED.has(pocket) ? 'red' : 'black';
    }
    function playHoodRoulette(fair, params) {
        const pick = String(params.pick || '').toLowerCase();
        if (pick !== 'red' && pick !== 'black' && pick !== 'hood') {
            return { error: 'Choose red, black or hood.' };
        }
        const spin = Math.floor(fair * HOOD_POCKETS);
        const color = hoodRouletteColor(spin);
        const win = color === pick;
        const multiplier = pick === 'hood' ? HOOD_HOOD_MULT : HOOD_RED_MULT;
        return { win, wheel: 'hood', spin, number: spin, pick, color, multiplier, payout: win ? multiplier : 0 };
    }

    /** One chip's outcome against a spun number, mirrored from the server. */
    function rouletteChip(pick, value, spin) {
        if (pick === 'number') {
            const n = Number(value);
            if (!Number.isInteger(n) || n < 0 || n > 36) return { error: 'Pick a number 0-36.' };
            return { win: spin === n, multiplier: ROULETTE_NUMBER };
        }
        if (pick === 'color') {
            if (value !== 'red' && value !== 'black') return { error: 'Choose red or black.' };
            return { win: spin !== 0 && ((value === 'red') === ROULETTE_RED.has(spin)), multiplier: ROULETTE_EVEN };
        }
        if (pick === 'parity') {
            if (value !== 'even' && value !== 'odd') return { error: 'Choose even or odd.' };
            return { win: spin !== 0 && ((value === 'even') === (spin % 2 === 0)), multiplier: ROULETTE_EVEN };
        }
        return { error: 'Unknown roulette pick.' };
    }

    /** Multi-chip roulette, mirrored from the server. */
    function playRoulette(fair, params) {
        if (params && params.wheel === 'hood') return playHoodRoulette(fair, params);
        const spin = Math.floor(fair * 37);
        const list = Array.isArray(params && params.bets) ? params.bets : null;
        if (!list || !list.length) {
            const pick = String(params.pick || '').toLowerCase();
            if (pick === 'number') {
                const outcome = rouletteChip(pick, params.number, spin);
                if (outcome.error) return outcome;
                return { win: outcome.win, spin, pick, number: Number(params.number), multiplier: outcome.multiplier, payout: outcome.win ? outcome.multiplier : 0 };
            }
            if (pick === 'color' || pick === 'parity') {
                const value = String(params[pick] || '').toLowerCase();
                const outcome = rouletteChip(pick, value, spin);
                if (outcome.error) return outcome;
                return { win: outcome.win, spin, pick, [pick]: value, multiplier: outcome.multiplier, payout: outcome.win ? outcome.multiplier : 0 };
            }
            return { error: 'Unknown roulette pick.' };
        }
        if (list.length > 18) return { error: 'Place at most 18 chips on one spin.' };
        const seen = new Set();
        const bets = [];
        let staked = 0;
        let paid = 0;
        for (const raw of list) {
            const pick = String((raw && raw.pick) || '').toLowerCase();
            const value = String(raw && raw.value != null ? raw.value : '').toLowerCase();
            const amount = round(Number(raw && raw.amount));
            if (!(amount >= 0.1)) return { error: 'Every chip must be at least $0.10.' };
            const key = `${pick}:${value}`;
            if (seen.has(key)) return { error: 'Only one chip can sit on each bet.' };
            seen.add(key);
            const outcome = rouletteChip(pick, value, spin);
            if (outcome.error) return outcome;
            const chipPayout = outcome.win ? round(amount * outcome.multiplier) : 0;
            staked = round(staked + amount);
            paid = round(paid + chipPayout);
            bets.push({ pick, value, amount, win: outcome.win, multiplier: outcome.multiplier, payout: chipPayout });
        }
        if (seen.has('color:red') && seen.has('color:black')) {
            return { error: 'Back one colour per spin, red or black.' };
        }
        return {
            win: paid > staked,
            wheel: 'standard',
            spin,
            bets,
            staked,
            return: paid,
            multiplier: round(staked > 0 ? paid / staked : 0),
            payout: round(staked > 0 ? paid / staked : 0)
        };
    }

    const WHEEL_BASE = [0, 1.5, 0, 2, 0, 1.5, 0, 3, 0, 1.5, 0, 2, 0, 1.5, 0, 10];
    const WHEEL = (function () {
        const prob = WHEEL_BASE.map(() => 1 / WHEEL_BASE.length);
        return normalizeTable(WHEEL_BASE, prob);
    })();
    function playWheel(fair) {
        const idx = Math.floor(fair * WHEEL.length);
        const multiplier = WHEEL[idx];
        const win = multiplier > 0;
        return { win, segment: idx, multiplier, payout: win ? multiplier : 0 };
    }

    function playKeno(fair, params, stream) {
        const picks = Array.isArray(params.picks) ? params.picks.map(Number) : [];
        const k = picks.length;
        if (k < 1 || k > 10) return { error: 'Pick between 1 and 10 numbers.' };
        if (new Set(picks).size !== k || picks.some((n) => !Number.isInteger(n) || n < 1 || n > 80)) {
            return { error: 'Picks must be unique whole numbers from 1 to 80.' };
        }
        const pool = [];
        for (let n = 1; n <= 80; n += 1) pool.push(n);
        const drawn = [];
        for (let i = 0; i < 20; i += 1) {
            const j = Math.floor(stream[i] * pool.length);
            drawn.push(pool.splice(j, 1)[0]);
        }
        const hit = picks.filter((n) => drawn.includes(n)).length;
        const win = hit === k;
        const prob = choose(20, k) / choose(80, k);
        const multiplier = round(EDGE_KEEP / prob);
        return { win, picks, drawn, hit, need: k, multiplier, payout: win ? multiplier : 0 };
    }

    function playDragonTiger(fair, params, stream) {
        const bet = String(params.bet || '').toLowerCase();
        if (!['dragon', 'tiger', 'tie'].includes(bet)) return { error: 'Choose dragon, tiger or tie.' };
        const shoe = makeShoe(stream, 1);
        const dragon = shoe.draw();
        const tiger = shoe.draw();
        const pTie = 3 / 51;
        const pSide = (1 - pTie) / 2;
        let win;
        let multiplier;
        if (bet === 'tie') {
            win = dragon.rank === tiger.rank;
            multiplier = round(EDGE_KEEP / pTie);
        } else {
            const dHigh = dragon.rank > tiger.rank;
            win = bet === 'dragon' ? dHigh : !dHigh && dragon.rank !== tiger.rank;
            multiplier = round(EDGE_KEEP / pSide);
        }
        return {
            win, bet,
            dragon: cardLabel(dragon), tiger: cardLabel(tiger),
            dragonRank: dragon.rank, tigerRank: tiger.rank,
            multiplier, payout: win ? multiplier : 0
        };
    }

    function playSicBo(fair, params, stream) {
        const bet = String(params.bet || '').toLowerCase();
        const dice = stream.map((f) => Math.floor(f * 6) + 1);
        const sum = dice.reduce((a, b) => a + b, 0);
        const isTriple = dice[0] === dice[1] && dice[1] === dice[2];
        let win = false;
        let multiplier = 0;
        if (bet === 'big' || bet === 'small') {
            const p = 105 / 216;
            win = !isTriple && (bet === 'big' ? sum >= 11 && sum <= 17 : sum >= 4 && sum <= 10);
            multiplier = round(EDGE_KEEP / p);
        } else if (bet === 'any_triple') {
            const p = 6 / 216;
            win = isTriple;
            multiplier = round(EDGE_KEEP / p);
        } else if (bet.startsWith('sum:')) {
            const target = Number(bet.slice(4));
            if (!Number.isInteger(target) || target < 3 || target > 18) return { error: 'Sum must be 3-18.' };
            let ways = 0;
            for (let a = 1; a <= 6; a += 1) for (let b = 1; b <= 6; b += 1) for (let c = 1; c <= 6; c += 1) if (a + b + c === target) ways += 1;
            const p = ways / 216;
            win = sum === target;
            multiplier = round(EDGE_KEEP / p);
        } else if (bet.startsWith('single:')) {
            const face = Number(bet.slice(7));
            if (!Number.isInteger(face) || face < 1 || face > 6) return { error: 'Single must be 1-6.' };
            const hits = dice.filter((d) => d === face).length;
            const pay = hits === 3 ? 4 : hits === 2 ? 3 : hits === 1 ? 2 : 0;
            const p1 = 75 / 216;
            const p2 = 15 / 216;
            const p3 = 1 / 216;
            const baseEV = (p1 * 2 + p2 * 3 + p3 * 4);
            const scale = EDGE_KEEP / baseEV;
            win = hits > 0;
            multiplier = round(pay * scale);
            return { win, bet, dice, sum, hits, multiplier, payout: win ? multiplier : 0 };
        } else {
            return { error: 'Unknown sic bo bet.' };
        }
        return { win, bet, dice, sum, isTriple, multiplier, payout: win ? multiplier : 0 };
    }

    function playBaccarat(fair, params, stream) {
        const bet = String(params.bet || '').toLowerCase();
        if (!['player', 'banker', 'tie'].includes(bet)) return { error: 'Choose player, banker or tie.' };
        const shoe = makeShoe(stream, 8);
        const player = [shoe.draw(), shoe.draw()];
        const banker = [shoe.draw(), shoe.draw()];
        let pTotal = baccaratValue(player);
        let bTotal = baccaratValue(banker);
        const natural = pTotal >= 8 || bTotal >= 8;
        let p3 = null;
        if (!natural) {
            if (pTotal <= 5) {
                const c = shoe.draw();
                player.push(c);
                p3 = c.rank === 14 ? 1 : c.rank >= 10 ? 0 : c.rank;
                pTotal = baccaratValue(player);
            }
            let bankerDraws;
            if (p3 === null) bankerDraws = bTotal <= 5;
            else if (bTotal <= 2) bankerDraws = true;
            else if (bTotal === 3) bankerDraws = p3 !== 8;
            else if (bTotal === 4) bankerDraws = p3 >= 2 && p3 <= 7;
            else if (bTotal === 5) bankerDraws = p3 >= 4 && p3 <= 7;
            else if (bTotal === 6) bankerDraws = p3 === 6 || p3 === 7;
            else bankerDraws = false;
            if (bankerDraws) {
                banker.push(shoe.draw());
                bTotal = baccaratValue(banker);
            }
        }
        const outcome = pTotal > bTotal ? 'player' : bTotal > pTotal ? 'banker' : 'tie';
        const P = { player: 0.446247, banker: 0.458597, tie: 0.095156 };
        let win;
        let multiplier;
        if (bet === 'tie') {
            win = outcome === 'tie';
            multiplier = round(EDGE_KEEP / P.tie);
        } else {
            win = outcome === bet;
            multiplier = round(EDGE_KEEP / P[bet]);
        }
        return {
            win, bet, outcome,
            player, banker,
            playerHand: player.map(cardLabel), bankerHand: banker.map(cardLabel),
            playerTotal: pTotal, bankerTotal: bTotal,
            multiplier, payout: win ? multiplier : 0
        };
    }

    function playRps(fair, params) {
        const pick = String(params.pick || '').toLowerCase();
        if (!['rock', 'paper', 'scissors'].includes(pick)) return { error: 'Choose rock, paper or scissors.' };
        const options = ['rock', 'paper', 'scissors'];
        const cpu = options[Math.floor(fair * 3)];
        const beats = { rock: 'scissors', paper: 'rock', scissors: 'paper' };
        let outcome;
        if (cpu === pick) outcome = 'tie';
        else if (beats[pick] === cpu) outcome = 'win';
        else outcome = 'lose';
        if (outcome === 'tie') return { win: false, push: true, pick, cpu, outcome, multiplier: 1, payout: 1 };
        const win = outcome === 'win';
        const m = round((EDGE_KEEP - 1 / 3) * 3);
        return { win, pick, cpu, outcome, multiplier: m, payout: win ? m : 0 };
    }

    // ------------------------------------------------------------------ blackjack
    // The server stores the entire shoe's seed and the list of moves, so the verifier can
    // rebuild the same shoe and replay the hand. Cards are compared by their label
    // ("10♠", "A♥") so the stored detail and the replayed detail line up exactly.
    function bjValue(card) {
        if (card.rank === 14) return 11;
        if (card.rank >= 10) return 10;
        return card.rank;
    }
    function bjTotal(hand) {
        let total = 0;
        let aces = 0;
        for (const card of hand) {
            const value = bjValue(card);
            total += value;
            if (value === 11) aces += 1;
        }
        while (total > 21 && aces > 0) { total -= 10; aces -= 1; }
        return total;
    }
    function bjBlackjack(hand) { return hand.length === 2 && bjTotal(hand) === 21; }
    function bjDealer(dealer, shoe) {
        const cards = dealer.slice();
        while (bjTotal(cards) < 17) cards.push(shoe.draw());
        return cards;
    }
    function bjSettle(player, dealer, naturalAllowed = true) {
        const p = bjTotal(player);
        const d = bjTotal(dealer);
        const naturalP = naturalAllowed && bjBlackjack(player);
        const naturalD = bjBlackjack(dealer);
        let outcome;
        let multiplier;
        if (p > 21) { outcome = 'bust'; multiplier = 0; }
        else if (naturalP && naturalD) { outcome = 'push'; multiplier = 1; }
        else if (naturalP) { outcome = 'blackjack'; multiplier = round(2.5 * EDGE_KEEP); }
        else if (naturalD) { outcome = 'loss'; multiplier = 0; }
        else if (d > 21) { outcome = 'win'; multiplier = round(2 * EDGE_KEEP); }
        else if (p > d) { outcome = 'win'; multiplier = round(2 * EDGE_KEEP); }
        else if (p < d) { outcome = 'loss'; multiplier = 0; }
        else { outcome = 'push'; multiplier = 1; }
        return {
            player: player.map(cardLabel),
            dealer: dealer.map(cardLabel),
            playerTotal: p,
            dealerTotal: d,
            outcome,
            natural: naturalP || (naturalAllowed && naturalD),
            win: multiplier > 1,
            push: multiplier === 1,
            multiplier
        };
    }
    // The mirror deals card objects ({ rank, suit }), while the server deals labels
    // ("10♠"). Rank must come from the object's rank number; String(card) made every
    // rank "[object Objec", so any two cards looked like a pair and aces were not aces.
    function bjRank(card) {
        if (card && typeof card === 'object') {
            if (card.rank === 14) return 'A';
            if (card.rank === 13) return 'K';
            if (card.rank === 12) return 'Q';
            if (card.rank === 11) return 'J';
            return String(card.rank);
        }
        return String(card).slice(0, -1);
    }
    function playBlackjack(stream, params) {
        const actions = Array.isArray(params.actions) ? params.actions.map((a) => String(a).toLowerCase()) : [];
        const shoe = makeShoe(stream, 8);
        const player = [shoe.draw(), shoe.draw()];
        const dealer = [shoe.draw(), shoe.draw()];
        if (bjBlackjack(player) || bjBlackjack(dealer)) return bjSettle(player, dealer);
        // Mirror the server's hand list: splits create up to four hands, doubles add a
        // card and double the stake, and the dealer plays once when every hand is done.
        const hands = [{ cards: player, done: false, fromSplit: false, doubled: false }];
        let activeIndex = 0;
        const finish = () => {
            const fullDealer = bjDealer(dealer, shoe);
            const settled = hands.map((hand) => bjSettle(hand.cards, fullDealer, !hand.fromSplit));
            let totalStake = 0;
            let totalReturn = 0;
            hands.forEach((hand, index) => {
                const stake = hand.doubled ? 2 : 1;
                totalStake += stake;
                totalReturn += stake * settled[index].multiplier;
            });
            const net = round(totalReturn - totalStake);
            const first = settled[0];
            return {
                player: first.player,
                dealer: fullDealer.map(cardLabel),
                playerTotal: first.playerTotal,
                dealerTotal: first.dealerTotal,
                outcome: settled.length === 1 ? first.outcome : net > 0 ? 'win' : net === 0 ? 'push' : 'loss',
                natural: settled.some((result) => result.natural),
                hands: settled
            };
        };
        for (const step of actions) {
            const active = hands[activeIndex];
            if (!active || active.done) return { error: `Blackjack action applied to a finished hand: ${step}` };
            if (step === 'hit') {
                active.cards.push(shoe.draw());
                if (bjTotal(active.cards) >= 21) active.done = true;
            } else if (step === 'stand') {
                active.done = true;
            } else if (step === 'double') {
                if (active.cards.length !== 2) return { error: 'Blackjack double after a hit.' };
                active.cards.push(shoe.draw());
                active.doubled = true;
                active.done = true;
            } else if (step === 'split') {
                if (active.cards.length !== 2 || bjRank(active.cards[0]) !== bjRank(active.cards[1])) {
                    return { error: 'Blackjack split on cards that cannot split.' };
                }
                if (hands.length >= 4) return { error: 'Blackjack split into more than four hands.' };
                if (bjRank(active.cards[0]) === 'A' && hands.length > 1) {
                    return { error: 'Blackjack split of aces twice.' };
                }
                const [firstCard, secondCard] = active.cards;
                const fromSplitAces = bjRank(firstCard) === 'A';
                const first = { cards: [firstCard, shoe.draw()], done: false, fromSplit: true, doubled: false };
                const second = { cards: [secondCard, shoe.draw()], done: false, fromSplit: true, doubled: false };
                if (fromSplitAces) {
                    first.done = true;
                    second.done = true;
                } else {
                    if (bjTotal(first.cards) >= 21) first.done = true;
                    if (bjTotal(second.cards) >= 21) second.done = true;
                }
                hands.splice(activeIndex, 1, first, second);
            } else {
                return { error: `Unknown blackjack action: ${step}` };
            }
            if (hands[activeIndex] && hands[activeIndex].done) {
                const next = hands.findIndex((hand, index) => index >= activeIndex && !hand.done);
                if (next !== -1) activeIndex = next;
            }
            if (hands.every((hand) => hand.done)) return finish();
        }
        return { error: 'This blackjack hand has no completing action.' };
    }

    // Cross the Road. The server resolves one fair stream, one draw per lane, and pays the
    // lane the player committed to before the round. `stream[i] < p` is the whole rule.
    const CROSS_ROAD_MODES = {
        easy: { label: 'Easy', p: 0.9 },
        medium: { label: 'Medium', p: 0.8 },
        hard: { label: 'Hard', p: 0.65 },
        daredevil: { label: 'Daredevil', p: 0.45 }
    };
    const CROSS_ROAD_LANES = 10;
    function crossRoadMultiplier(p, lane) {
        return round(EDGE_KEEP * Math.pow(1 / p, lane));
    }
    function crossRoadTarget(params) {
        const requested = Number(params?.cashoutAt);
        return Number.isFinite(requested)
            ? Math.min(CROSS_ROAD_LANES, Math.max(1, Math.round(requested)))
            : CROSS_ROAD_LANES;
    }
    function playCrossRoad(params, stream) {
        const modeKey = String(params?.mode || 'medium').toLowerCase();
        const mode = CROSS_ROAD_MODES[modeKey] || CROSS_ROAD_MODES.medium;
        const target = crossRoadTarget(params);
        const lanes = [];
        let bustedAt = null;
        for (let i = 0; i < target; i += 1) {
            const safe = stream[i] < mode.p;
            lanes.push({ lane: i + 1, safe, hazard: !safe, multiplier: crossRoadMultiplier(mode.p, i + 1) });
            if (!safe) { bustedAt = i + 1; break; }
        }
        const crossed = bustedAt === null;
        const multiplier = crossed ? crossRoadMultiplier(mode.p, target) : 0;
        return {
            win: crossed,
            mode: modeKey,
            modeLabel: mode.label,
            survival: mode.p,
            target,
            lanes,
            bustedAt,
            survived: crossed ? target : Math.max(0, bustedAt - 1),
            multiplier,
            payout: multiplier,
            ladder: Array.from({ length: CROSS_ROAD_LANES }, (_, i) => ({
                lane: i + 1,
                multiplier: crossRoadMultiplier(mode.p, i + 1)
            }))
        };
    }

    /**
     * Auto Roulette: the live table's number is drawn from the round's committed seed
     * with the round id as the nonce, so the proof is reproducible even though the bet
     * was settled on a timer rather than on the player's click.
     */
    async function playAutoRoulette(serverSeed, params) {
        const p = params || {};
        const roundId = Number(p.roundId);
        if (!Number.isInteger(roundId) || roundId <= 0) {
            return { error: 'Auto Roulette needs the round id stored with the bet.' };
        }
        const number = Math.floor((await fairFloat(serverSeed, `roulette:${roundId}`)) * 37);
        const pick = p.pick;
        const value = p.value;
        let win = false;
        let multiplier = 0;
        if (pick === 'number') {
            win = number === Number(value);
            multiplier = round(0.99 * 37);
        } else if (pick === 'color') {
            win = value === 'green'
                ? number === 0
                : number !== 0 && ((value === 'red') === ROULETTE_RED.has(number));
            multiplier = round(value === 'green' ? 0.99 * 37 : (0.99 * 37) / 18);
        } else if (pick === 'parity') {
            win = number !== 0 && ((value === 'even') === (number % 2 === 0));
            multiplier = round((0.99 * 37) / 18);
        }
        return { number, pick, value, win, multiplier: win ? multiplier : 0, payout: win ? multiplier : 0 };
    }

    // ------------------------------------------------------------------ compute
    async function compute(game, serverSeed, nonce, params) {
        const p = params || {};
        const fair = await fairFloat(serverSeed, nonce);
        switch (game) {
            case 'dice': return playDice(fair, p);
            case 'coinflip': return playCoinflip(fair, p);
            case 'limbo': return playLimbo(fair, p);
            case 'crash': return playCrash(fair, p);
            case 'plinko': return playPlinko(fair, p, await fairStream(serverSeed, nonce, Number(p.rows) || 12));
            case 'slots':
            case 'outlaw_hoodies':
            case 'candyhood': return playSlots(fair, p, await fairStream(serverSeed, nonce, 615));
            case 'cross_road': return playCrossRoad(p, await fairStream(serverSeed, nonce, crossRoadTarget(p)));
            case 'roulette': return playRoulette(fair, p);
            case 'wheel': return playWheel(fair);
            case 'keno': return playKeno(fair, p, await fairStream(serverSeed, nonce, 20));
            case 'dragon_tiger': return playDragonTiger(fair, p, await fairStream(serverSeed, nonce, 8));
            case 'sic_bo': return playSicBo(fair, p, await fairStream(serverSeed, nonce, 3));
            case 'baccarat': return playBaccarat(fair, p, await fairStream(serverSeed, nonce, 24));
            case 'rps': return playRps(fair, p);
            case 'blackjack': return playBlackjack(await fairStream(serverSeed, nonce, 48), p);
            case 'auto_roulette': return playAutoRoulette(serverSeed, p);
            default: return { error: 'Unknown game.' };
        }
    }

    const GAME_NAMES = {
        dice: 'Dice', coinflip: 'Coinflip', limbo: 'Limbo', crash: 'Crash', plinko: 'Plinko',
        slots: 'Slots', roulette: 'Roulette', wheel: 'Wheel', keno: 'Keno',
        dragon_tiger: 'Dragon Tiger', sic_bo: 'Sic Bo', baccarat: 'Baccarat', rps: 'Rock Paper Scissors',
        blackjack: 'Blackjack', cross_road: 'Cross the Road', auto_roulette: 'Auto Roulette',
        outlaw_hoodies: 'Outlaw Hoodies', candyhood: 'Candyhood'
    };

    function summarize(game, result) {
        if (!result) return '';
        switch (game) {
            case 'dice': return `Rolled ${result.roll} against target ${result.target}`;
            case 'coinflip': return `Landed ${capitalize(result.coin)}`;
            case 'limbo': return `Target ${result.target}x`;
            case 'crash': return `Crashed at ${result.crash}x (auto-cashout ${result.auto}x)`;
            case 'plinko': return `Bucket ${result.bucket} pays ${result.multiplier}x`;
            case 'slots':
            case 'outlaw_hoodies':
            case 'candyhood': {
                const bonus = result.freeSpins && result.freeSpins.triggered
                    ? ` \u00B7 ${result.freeSpins.awarded} free spins`
                    : '';
                const hits = Array.isArray(result.lines) ? result.lines.length : 0;
                return `${hits} payline${hits === 1 ? '' : 's'}${bonus}`;
            }
            case 'cross_road': {
                const mode = capitalize(result.mode || 'medium');
                // The multiplier is printed by the result line itself, so the summary names
                // the lanes only; repeating it read as "at 1.24x \u00B7 1.24x".
                return result.win
                    ? `${mode} \u00B7 crossed ${result.survived}/${result.target} lanes`
                    : `${mode} \u00B7 crashed on lane ${result.bustedAt}`;
            }
            case 'roulette': {
                if (result.wheel === 'hood') {
                    const label = result.color === 'hood' ? 'Hood' : capitalize(result.color);
                    return `Pocket ${result.spin} \u00B7 ${label}`;
                }
                const color = result.spin === 0 ? 'Green' : ROULETTE_RED.has(result.spin) ? 'Red' : 'Black';
                if (Array.isArray(result.bets)) {
                    const won = result.bets.filter((b) => b.win).length;
                    return `${result.spin} ${color} \u00B7 ${result.bets.length} chip${result.bets.length === 1 ? '' : 's'}, ${won} won`;
                }
                return `${result.spin} ${color}`;
            }
            case 'wheel': return `Segment ${result.segment} pays ${result.multiplier}x`;
            case 'keno': return `Matched ${result.hit} of ${result.need} picks`;
            case 'dragon_tiger': return `Dragon ${result.dragon} vs Tiger ${result.tiger}`;
            case 'sic_bo': return `${(result.dice || []).join(' + ')} = ${result.sum}`;
            case 'baccarat': return `Player ${result.playerTotal} vs Banker ${result.bankerTotal} (${capitalize(result.outcome)})`;
            case 'rps': return `${capitalize(result.pick)} vs ${capitalize(result.cpu)}`;
            case 'blackjack': return `${capitalize(result.outcome)} \u00B7 ${result.playerTotal}\u2013${result.dealerTotal}`;
            case 'auto_roulette': {
                const color = result.number === 0 ? 'Green' : ROULETTE_RED.has(result.number) ? 'Red' : 'Black';
                return `${result.number} ${color} \u00B7 ${capitalize(result.pick || 'bet')}`;
            }
            default: return '';
        }
    }

    function paramsFromDetail(game, detail) {
        const d = detail || {};
        switch (game) {
            case 'dice': return { target: d.target };
            case 'coinflip': return { side: d.side };
            case 'limbo': return { target: d.target };
            case 'crash': return { autoCashout: d.auto };
            case 'plinko': return { rows: d.rows };
            case 'slots':
            case 'outlaw_hoodies':
            case 'candyhood': return {};
            case 'cross_road': return { mode: d.mode, cashoutAt: d.target };
            case 'roulette': {
                if (Array.isArray(d.bets)) {
                    return { bets: d.bets.map((b) => ({ pick: b.pick, value: b.value, amount: b.amount })) };
                }
                return { wheel: d.wheel, pick: d.pick, number: d.number, color: d.color, parity: d.parity };
            }
            case 'wheel': return {};
            case 'keno': return { picks: d.picks };
            case 'dragon_tiger': return { bet: d.bet };
            case 'sic_bo': return { bet: d.bet };
            case 'baccarat': return { bet: d.bet };
            case 'rps': return { pick: d.pick };
            case 'auto_roulette': return { roundId: d.roundId, pick: d.pick, value: d.value };
            case 'blackjack': return { actions: Array.isArray(d.actions) ? d.actions : [] };
            default: return {};
        }
    }

    const OUTCOME_FIELDS = {
        dice: ['roll', 'target', 'win'],
        coinflip: ['coin', 'side', 'win'],
        limbo: ['target', 'win'],
        crash: ['crash', 'auto', 'win'],
        plinko: ['rows', 'bucket', 'multiplier', 'win', 'push'],
        slots: ['reels', 'grid', 'lines', 'scatterCount', 'multiplier', 'win'],
        outlaw_hoodies: ['reels', 'grid', 'lines', 'scatterCount', 'multiplier', 'win'],
        candyhood: ['reels', 'grid', 'lines', 'scatterCount', 'multiplier', 'win'],
        cross_road: ['mode', 'target', 'lanes', 'bustedAt', 'survived', 'multiplier', 'win'],
        roulette: ['spin', 'pick', 'number', 'color', 'parity', 'wheel', 'win', 'bets'],
        auto_roulette: ['number', 'pick', 'win'],
        wheel: ['segment', 'multiplier', 'win'],
        keno: ['picks', 'drawn', 'hit', 'need', 'win'],
        dragon_tiger: ['dragon', 'tiger', 'bet', 'win'],
        sic_bo: ['dice', 'sum', 'bet', 'win'],
        baccarat: ['playerHand', 'bankerHand', 'playerTotal', 'bankerTotal', 'outcome', 'bet', 'win'],
        rps: ['pick', 'cpu', 'outcome', 'win'],
        blackjack: ['player', 'dealer', 'playerTotal', 'dealerTotal', 'outcome', 'natural']
    };

    /*
     * Key order must never decide a proof.
     *
     * A stored roulette round writes each chip as
     * `{win, pick, value, amount, payout, multiplier}` and the verifier rebuilds it as
     * `{pick, value, amount, win, multiplier, payout}`. `JSON.stringify` compares the
     * text, so the same chips in a different order read as two different bets -- every
     * multi-chip round ended in "Outcome mismatch" while both sides agreed on the money.
     * Comparing a canonical form (sorted keys, numeric normalisation) is what the field
     * list was always meant to do.
     */
    function stableJson(value) {
        if (Array.isArray(value)) return '[' + value.map(stableJson).join(',') + ']';
        if (value && typeof value === 'object') {
            return '{' + Object.keys(value).sort()
                .map((key) => JSON.stringify(key) + ':' + stableJson(value[key])).join(',') + '}';
        }
        if (typeof value === 'number') return String(Math.round(value * 1e8) / 1e8);
        if (value === undefined) return 'null';
        return JSON.stringify(value);
    }

    function normalizeValue(value) {
        if (Array.isArray(value)) return stableJson(value);
        if (typeof value === 'number') return Number(value);
        if (typeof value === 'boolean') return value;
        if (value == null) return value;
        return String(value);
    }

    function compareOutcome(game, computed, expected) {
        const fields = OUTCOME_FIELDS[game] || [];
        const mismatches = [];
        for (const field of fields) {
            if (expected[field] === undefined) continue;
            if (normalizeValue(computed[field]) !== normalizeValue(expected[field])) {
                mismatches.push({ field, computed: computed[field], expected: expected[field] });
            }
        }
        return { ok: mismatches.length === 0, mismatches };
    }

    async function verify(input) {
        // The seed is verified as published, not as this function would have written it.
        //
        // Rounds used to carry a 32-byte hex seed, and this check still required exactly 64
        // lowercase hex characters. Seeds are readable now -- `HoodBit-Blackjack-1%-<random>` --
        // so every real round failed here with "The server seed must be exactly 64 hexadecimal
        // characters (32 bytes)", which reads as though the player mistyped a seed they had
        // copied. Lowercasing it was a second bug: the HMAC key is the seed string itself, so
        // `HoodBit-...` and `hoodbit-...` hash and recompute differently.
        //
        // What actually decides a round is the SHA-256 commitment and the HMAC replay below.
        // An empty field is the only thing worth refusing here.
        const seed = String(input.serverSeed || '').trim();
        if (!seed) throw new Error('Paste the round\u2019s server seed to verify it.');
        const nonce = String(input.nonce || '').trim();
        if (!nonce) throw new Error('A nonce is required.');
        const game = input.game;
        const computed = await compute(game, seed, nonce, input.params || {});
        if (computed.error) throw new Error(computed.error);
        const hash = await sha256Hex(seed);
        const committed = input.serverSeedHash ? String(input.serverSeedHash).toLowerCase() : null;
        const hashMatches = committed ? hash === committed : null;
        const comparison = input.expected ? compareOutcome(game, computed, input.expected) : null;
        const multiFloat = {
            plinko: Number(input.params && input.params.rows) || 12,
            slots: 615,
            keno: 20,
            dragon_tiger: 8,
            sic_bo: 3,
            baccarat: 24,
            blackjack: 48
        };
        const count = multiFloat[game];
        const floats = count ? await fairStream(seed, nonce, count) : [await fairFloat(seed, nonce)];
        return {
            computed,
            expected: input.expected || null,
            hash,
            hashMatches,
            comparison,
            floats: floats.slice(0, 4),
            floatCount: floats.length,
            summary: summarize(game, computed)
        };
    }

    // ------------------------------------------------------------------ game copy
    const GAME_INFO = {
        dice: {
            formula: 'roll = round(float × 100, 2). You win when roll < target.',
            detail: 'The target is part of the bet, so the verifier reads it from the stored round. The multiplier is round(99 / target), which gives every target the same 1% house edge.',
            params: 'target'
        },
        coinflip: {
            formula: 'heads if float < 0.5, tails otherwise.',
            detail: 'One HMAC float decides the side. A correct call pays 1.98×.',
            params: 'side'
        },
        limbo: {
            formula: 'You win when float < 0.99 / target.',
            detail: 'The target multiplier is chosen before the round. A win pays the target; the 0.99 factor is the house edge.',
            params: 'target'
        },
        crash: {
            formula: 'crash = 0.99 / (1 − float), with a 1% chance of an instant 1.00× crash.',
            detail: 'You win when your auto-cashout is at or below the crash point. The crash point is derived from the committed seed, not from when you press the button.',
            params: 'autoCashout'
        },
        plinko: {
            formula: 'One float per row. float < 0.5 sends the ball left; the number of right moves is the bucket.',
            detail: 'Bucket multipliers are normalized so the whole table returns 99%. The verifier uses the same row count and the same normalization.',
            params: 'rows'
        },
        slots: {
            formula: 'Fifteen weighted floats fill five reels of three rows. Three or more safes trigger free spins from the same stream.',
            detail: 'Ten fixed paylines pay from the left; wilds substitute for every symbol except the safe scatter. Three safes award eight free spins, and wilds stick for the rest of the bonus. The whole bonus is resolved from the committed seed, so it can be replayed exactly.',
            params: 'none'
        },
        roulette: {
            formula: 'spin = floor(float × 37), so 0–36 is equally likely.',
            detail: 'A single number pays 36.63×, red/black and even/odd pay 2.04×. Zero loses the even-money bets, which is where the edge comes from.',
            params: 'pick, number/color/parity'
        },
        wheel: {
            formula: 'segment = floor(float × 16).',
            detail: 'The 16-segment wheel has a fixed, normalized prize table. Zero segments are losses; the non-zero segments are scaled to 99% RTP.',
            params: 'none'
        },
        keno: {
            formula: 'Twenty numbers are drawn from 1–80 without replacement using twenty floats.',
            detail: 'You win when every number you picked is drawn. The multiplier is round(0.99 / P(all picks hit)).',
            params: 'picks'
        },
        dragon_tiger: {
            formula: 'Two cards are drawn from a shuffled single deck. The higher rank wins.',
            detail: 'Dragon and Tiger pay 2.10×; Tie pays 16.83×. The deck is shuffled deterministically from the seed stream, so the same seed always deals the same cards.',
            params: 'bet'
        },
        sic_bo: {
            formula: 'Three dice are rolled from three floats. Big is 11–17, Small is 4–10; triples lose both.',
            detail: 'Big/Small pay 2.04×, Any Triple pays 35.64×. The verifier recomputes the exact dice and the bet\'s payout table.',
            params: 'bet'
        },
        baccarat: {
            formula: 'An eight-deck shoe is dealt with the standard third-card rules.',
            detail: 'Player pays 2.22×, Banker pays 2.16×, Tie pays 10.4×. The shoe is shuffled from the seed stream, so the hand is reproducible.',
            params: 'bet'
        },
        auto_roulette: {
            formula: 'number = floor(HMAC(serverSeed, "roulette:" + roundId) × 37).',
            detail: 'The live table draws its number from the seed committed for that round, not from the player\u2019s click. Number pays 36.63×, red/black and even/odd pay 2.04×, and zero loses the even-money bets.',
            params: 'roundId, pick, value'
        },
        rps: {
            formula: 'cpu = options[floor(float × 3)].',
            detail: 'A win pays 1.97×, a tie returns the stake, and a loss loses it. The CPU move is fixed by the committed seed before you choose.',
            params: 'pick'
        }
    };

    // ------------------------------------------------------------------ UI
    let panelCounter = 0;

    function el(tag, cls, html) {
        const node = document.createElement(tag);
        if (cls) node.className = cls;
        if (html != null) node.innerHTML = html;
        return node;
    }

    function token() {
        try { return sessionStorage.getItem('hoodbitsCasinoSession'); } catch { return null; }
    }

    async function api(path, options) {
        const res = await fetch(path, {
            ...options,
            headers: {
                'Content-Type': 'application/json',
                ...(token() ? { Authorization: `Bearer ${token()}` } : {}),
                ...(options && options.headers ? options.headers : {})
            }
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

    function gameOptions(selected) {
        return Object.keys(GAME_NAMES).map((slug) =>
            `<option value="${slug}"${slug === selected ? ' selected' : ''}>${GAME_NAMES[slug]}</option>`
        ).join('');
    }

    /*
     * The panel has two shapes, because it is opened from two places.
     *
     * On `/fairness` (`mode: 'full'`) it is the whole story: verify a round, read
     * how the proof works, and browse recent rounds. From the "Provably fair"
     * button on a game page (`mode: 'rounds'`) it is only what a player mid-session
     * actually wants: the hash committed for the next round, and their settled
     * rounds of that game -- click one to open its full proof, or copy its round
     * number and look it up themselves. The verify form and the how-it-works text
     * used to open from the game button too, which put a nine-field form and four
     * paragraphs between a player and the round they were checking.
     */
    function buildPanel(options) {
        const opts = options || {};
        const mode = opts.mode === 'rounds' ? 'rounds' : 'full';
        const gameFilter = mode === 'rounds' && GAME_NAMES[opts.game] ? opts.game : null;
        panelCounter += 1;
        const uid = `fair-${panelCounter}`;
        const panel = el('div', 'fairness-panel');
        panel.innerHTML = `
            <nav class="fairness-tabs" role="tablist" aria-label="Provably fair sections">
                <button type="button" role="tab" data-fair-tab="verify" aria-selected="true" class="is-on">Verify a round</button>
                <button type="button" role="tab" data-fair-tab="how" aria-selected="false">How it works</button>
                <button type="button" role="tab" data-fair-tab="rounds" aria-selected="false">Recent rounds</button>
            </nav>
            <section data-fair-panel="verify" class="fairness-section-panel">
                <div class="fairness-fetch">
                    <div class="fairness-fetch-copy">
                        <h3>Verify a past round</h3>
                        <p>Enter one of your round numbers to load its seeds, or paste the values by hand.</p>
                    </div>
                    <div class="fairness-fetch-row">
                        <input data-fair="bet-number" type="number" min="0" step="1" inputmode="numeric" placeholder="Round number" aria-label="Round number">
                        <button type="button" data-fair="fetch" class="button button-accent">Fetch round</button>
                    </div>
                    <p data-fair="fetch-status" class="fairness-status" role="status" aria-live="polite"></p>
                </div>
                <div class="fairness-grid">
                    <label class="fairness-field fairness-field-wide">Server seed (revealed)
                        <input data-fair="server-seed" type="text" spellcheck="false" autocomplete="off" placeholder="Paste the seed exactly as shown">
                    </label>
                    <label class="fairness-field">Client seed
                        <input data-fair="client-seed" type="text" spellcheck="false" autocomplete="off" placeholder="Your client seed">
                    </label>
                    <label class="fairness-field">Nonce
                        <input data-fair="nonce" type="text" spellcheck="false" autocomplete="off" placeholder="Round nonce">
                    </label>
                    <label class="fairness-field">Game
                        <select data-fair="game">${gameOptions(opts.game || 'dice')}</select>
                    </label>
                    <label class="fairness-field fairness-field-wide">Bet parameters (JSON, optional)
                        <textarea data-fair="params" rows="2" spellcheck="false" placeholder='{"target": 50}'></textarea>
                    </label>
                </div>
                <div class="fairness-actions">
                    <button type="button" data-fair="verify" class="button button-accent">Verify round</button>
                    <button type="button" data-fair="clear" class="button button-ghost">Clear</button>
                </div>
                <div data-fair="result" class="fairness-result" hidden>
                    <div class="fairness-result-head">
                        <span data-fair="badge" class="fairness-badge">Verified</span>
                        <strong data-fair="result-title">Round verified</strong>
                    </div>
                    <dl class="fairness-result-rows">
                        <div><dt>Seed hash</dt><dd data-fair="r-hash"></dd></div>
                        <div><dt>Computed outcome</dt><dd data-fair="r-computed"></dd></div>
                        <div><dt>Your bet outcome</dt><dd data-fair="r-expected"></dd></div>
                        <div><dt>HMAC float</dt><dd data-fair="r-floats"></dd></div>
                    </dl>
                    <div data-fair="note" class="fairness-note" role="status" aria-live="polite"></div>
                </div>
            </section>
            <section data-fair-panel="how" class="fairness-section-panel" hidden>
                <div data-fair="how"></div>
            </section>
            <section data-fair-panel="rounds" class="fairness-section-panel" hidden>
                <div class="fairness-rounds-head">
                    <div>
                        <h3>Recent rounds</h3>
                        <p>Your last 20 settled rounds. Every seed is revealed after settlement.</p>
                    </div>
                    <button type="button" data-fair="refresh-rounds" class="button button-ghost">Refresh</button>
                </div>
                <p class="fairness-rounds-hint">Click a round to open its full proof, or copy its number and look it up yourself later.</p>
                <div data-fair="commit" class="fairness-commit" hidden>
                    <span class="fairness-commit-lock" aria-hidden="true">
                        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="4" y="10" width="16" height="10" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/></svg>
                    </span>
                    <div class="fairness-commit-text">
                        <strong>Next round commitment</strong>
                        <code data-fair="commit-hash"></code>
                    </div>
                    <span class="fairness-commit-note">The seed behind this hash is revealed after the round settles.</span>
                </div>
                <div data-fair="rounds" class="fairness-rounds"><p class="fairness-empty">Loading rounds&hellip;</p></div>
            </section>
        `;

        const q = (name) => panel.querySelector(`[data-fair="${name}"]`);
        const fields = {
            betNumber: q('bet-number'), fetch: q('fetch'), fetchStatus: q('fetch-status'),
            serverSeed: q('server-seed'), clientSeed: q('client-seed'), nonce: q('nonce'),
            game: q('game'), params: q('params'), verify: q('verify'), clear: q('clear'),
            result: q('result'), badge: q('badge'), resultTitle: q('result-title'),
            rHash: q('r-hash'), rComputed: q('r-computed'), rExpected: q('r-expected'),
            rFloats: q('r-floats'), note: q('note'), how: q('how'),
            rounds: q('rounds'), refreshRounds: q('refresh-rounds'),
            commit: q('commit'), commitHash: q('commit-hash')
        };

        let expectedDetail = null;
        let loadedBetNumber = null;
        let loadedSeedHash = null;
        let activeGame = opts.game || 'dice';
        let roundsLoaded = false;

        function setGame(game) {
            activeGame = GAME_NAMES[game] ? game : 'dice';
            fields.game.value = activeGame;
            renderHow();
        }

        function renderHow() {
            const info = GAME_INFO[activeGame] || {};
            fields.how.innerHTML = `
                <div class="fairness-how">
                    <div class="fairness-how-head">
                        <span class="fairness-how-icon" aria-hidden="true">
                            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 3l7 3v5c0 4.5-3 8-7 10-4-2-7-5.5-7-10V6l7-3z"/><path d="M9 12l2 2 4-4"/></svg>
                        </span>
                        <div>
                            <h3>${esc(GAME_NAMES[activeGame])} fairness</h3>
                            <p>${esc(info.formula || '')}</p>
                        </div>
                    </div>
                    <p class="fairness-how-detail">${esc(info.detail || '')}</p>
                    <ol class="fairness-steps-list">
                        <li><strong>The seed is committed first.</strong> Before you bet, the server generates a 32-byte seed and shows you its SHA-256 hash. The seed itself stays hidden.</li>
                        <li><strong>Your bet is fixed.</strong> The client seed and nonce are stored with the round, so the inputs cannot change after the fact.</li>
                        <li><strong>The outcome is deterministic.</strong> <code>HMAC_SHA256(serverSeed, nonce)</code> produces the float stream. ${esc(info.formula || '')}</li>
                        <li><strong>The seed is revealed.</strong> After the round settles, the seed is published. Hashing it must reproduce the commitment, and replaying the HMAC must reproduce the outcome.</li>
                    </ol>
                    <div class="fairness-how-edge">
                        <strong>${FAIR_EDGE_TEXT}</strong>
                        <span>Every payout is the fair multiplier multiplied by 0.99, so the expected return is 99% on every game.</span>
                    </div>
                </div>
            `;
        }

        function setTab(name) {
            panel.querySelectorAll('[data-fair-tab]').forEach((btn) => {
                const on = btn.dataset.fairTab === name;
                btn.classList.toggle('is-on', on);
                btn.setAttribute('aria-selected', on ? 'true' : 'false');
            });
            panel.querySelectorAll('[data-fair-panel]').forEach((section) => {
                section.hidden = section.dataset.fairPanel !== name;
            });
            if (name === 'rounds' && !roundsLoaded) loadRounds();
        }

        panel.querySelectorAll('[data-fair-tab]').forEach((btn) => {
            btn.addEventListener('click', () => setTab(btn.dataset.fairTab));
        });

        function setStatus(text, tone) {
            fields.fetchStatus.textContent = text || '';
            fields.fetchStatus.className = 'fairness-status' + (tone ? ` is-${tone}` : '');
        }

        function clearResult() {
            fields.result.hidden = true;
            fields.badge.className = 'fairness-badge';
            fields.resultTitle.textContent = '';
            fields.rHash.textContent = '';
            fields.rComputed.textContent = '';
            fields.rExpected.textContent = '';
            fields.rFloats.textContent = '';
            fields.note.textContent = '';
        }

        function fillBet(bet) {
            const detail = typeof bet.detail === 'string' ? safeJson(bet.detail) : bet.detail;
            expectedDetail = detail || null;
            loadedBetNumber = bet.betNumber;
            loadedSeedHash = bet.serverSeedHash || null;
            fields.serverSeed.value = bet.serverSeed || '';
            fields.clientSeed.value = bet.clientSeed || '';
            fields.nonce.value = bet.nonce || '';
            fields.game.value = bet.game || activeGame;
            activeGame = fields.game.value;
            renderHow();
            const params = paramsFromDetail(activeGame, detail);
            fields.params.value = Object.keys(params).length ? JSON.stringify(params, null, 2) : '';
            fields.betNumber.value = bet.betNumber;
        }

        function safeJson(text) {
            try { return JSON.parse(text); } catch { return null; }
        }

        async function fetchRound(number) {
            const n = Number(number);
            if (!Number.isInteger(n) || n < 0) {
                setStatus('Enter a whole round number (0 or higher).', 'error');
                return;
            }
            if (!token()) {
                setStatus('Sign in to fetch one of your rounds.', 'error');
                return;
            }
            fields.fetch.disabled = true;
            // Show the number being loaded, so a failed fetch still leaves the
            // round the reader asked for in the field they can retry from.
            fields.betNumber.value = n;
            setStatus(`Loading round #${n}…`);
            try {
                const data = await api(`/api/user/casino/bet/${n}`);
                fillBet(data.bet);
                setStatus(`Round #${n} loaded. Recomputing the outcome…`, 'success');
                await doVerify();
            } catch (error) {
                if (error.status === 404) setStatus(`No round #${n} on this account.`, 'error');
                else setStatus(error.message || 'Could not load that round.', 'error');
            } finally {
                fields.fetch.disabled = false;
            }
        }

        async function doVerify() {
            clearResult();
            const game = fields.game.value;
            const paramsText = fields.params.value.trim();
            let params = {};
            if (paramsText) {
                const parsed = safeJson(paramsText);
                if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
                    setStatus('Bet parameters must be a JSON object, for example {"target": 50}.', 'error');
                    return;
                }
                params = parsed;
            }
            setStatus('Recomputing the round…');
            try {
                const result = await verify({
                    game,
                    serverSeed: fields.serverSeed.value,
                    nonce: fields.nonce.value,
                    params,
                    expected: expectedDetail,
                    serverSeedHash: loadedSeedHash
                });
                renderResult(game, result);
                setStatus('');
            } catch (error) {
                setStatus(error.message || 'Verification failed.', 'error');
            }
        }

        function renderResult(game, result) {
            fields.result.hidden = false;
            const mismatch = result.comparison && !result.comparison.ok;
            const hashBad = result.hashMatches === false;
            const ok = !mismatch && !hashBad;
            fields.result.dataset.verdict = ok ? 'verified' : 'mismatch';
            fields.badge.className = 'fairness-badge ' + (ok ? 'is-verified' : 'is-mismatch');
            fields.badge.textContent = ok ? 'Verified' : hashBad ? 'Seed mismatch' : 'Outcome mismatch';
            fields.resultTitle.textContent = ok
                ? (loadedBetNumber != null ? `Round #${loadedBetNumber} verified` : 'Round verified')
                : 'This round did not verify';
            fields.rHash.textContent = result.hash;
            if (result.hashMatches === true) fields.rHash.textContent += '  ✓ matches the committed hash';
            else if (result.hashMatches === false) fields.rHash.textContent += '  ✗ does not match the committed hash';
            else fields.rHash.textContent += '  (no pre-round hash stored for this older round)';
            fields.rComputed.textContent = result.summary;
            fields.rExpected.textContent = result.expected ? summarize(game, result.expected) : 'Paste a round or fill in the bet parameters to compare.';
            fields.rFloats.textContent = result.floats.map((f) => f.toFixed(10)).join(', ') +
                (result.floatCount > result.floats.length ? ` … (${result.floatCount} floats in this round)` : '');
            if (mismatch) {
                const mismatches = result.comparison.mismatches;
                fields.note.className = 'fairness-note is-error';
                fields.note.innerHTML =
                    `<strong class="fairness-note-title">${mismatches.length} field${mismatches.length === 1 ? '' : 's'} differ between the stored round and the recomputed one</strong>` +
                    '<span class="fairness-note-lead">The stored value is what the round was booked with; the computed value is what the revealed seed produces. Nothing on your account has changed.</span>' +
                    '<ul class="fairness-mismatches">' +
                    '<li class="fairness-mismatch-head"><span>Field</span><span>Stored</span><span>Computed</span></li>' +
                    mismatches.map((m) => {
                        const stored = shortProofValue(m.expected);
                        const computed = shortProofValue(m.computed);
                        return `<li><span class="fairness-mismatch-field">${esc(m.field)}</span>` +
                            `<code class="fairness-mismatch-value" title="${esc(JSON.stringify(m.expected))}">${esc(stored)}</code>` +
                            `<code class="fairness-mismatch-value is-computed" title="${esc(JSON.stringify(m.computed))}">${esc(computed)}</code></li>`;
                    }).join('') +
                    '</ul>';
            } else if (hashBad) {
                fields.note.className = 'fairness-note is-error';
                fields.note.innerHTML =
                    '<strong class="fairness-note-title">The seed does not match the pre-round commitment</strong>' +
                    '<span class="fairness-note-lead">The revealed server seed does not hash to the value committed before the round. Do not trust this round; contact support with the round number.</span>';
            } else {
                fields.note.textContent = result.expected
                    ? 'The recomputed result matches the stored round exactly.'
                    : 'The computed result is shown above. Fetch a round number to compare it with the stored bet.';
                fields.note.className = 'fairness-note';
            }
        }

        /** Long proof values are clipped for the row and kept whole in the tooltip. */
        function shortProofValue(value) {
            if (value === undefined) return '—';
            const text = typeof value === 'string' ? value : JSON.stringify(value);
            if (text === undefined || text === null) return '—';
            return text.length > 180 ? `${text.slice(0, 178)}\u2026` : text;
        }

        function setCommit(commit) {
            if (!commit || !commit.serverSeedHash) {
                fields.commit.hidden = true;
                return;
            }
            fields.commit.hidden = false;
            fields.commitHash.textContent = commit.serverSeedHash;
        }

        function relativeTime(iso) {
            if (!iso) return '';
            const then = new Date(iso).getTime();
            if (!Number.isFinite(then)) return '';
            const seconds = Math.max(0, Math.round((Date.now() - then) / 1000));
            if (seconds < 45) return 'just now';
            if (seconds < 3600) return `${Math.round(seconds / 60)}m ago`;
            if (seconds < 86400) return `${Math.round(seconds / 3600)}h ago`;
            return `${Math.round(seconds / 86400)}d ago`;
        }

        function notify(text, tone) {
            // `showToast` is the site's own toast, so the feedback appears where every
            // other message does. The bell is the fallback on a page that does not load
            // the handler, and the local region is the last resort.
            if (typeof window.showToast === 'function') {
                window.showToast('Provably fair', text, { tone: tone || 'info' });
                return;
            }
            if (typeof window.pushNotification === 'function') {
                window.pushNotification({ title: 'Provably fair', message: text, tone: tone || 'info' });
                return;
            }
            const region = document.getElementById('toast-region');
            if (!region) return;
            const toast = el('div', 'toast fairness-toast');
            toast.textContent = text;
            region.append(toast);
            setTimeout(() => toast.remove(), 3200);
        }

        async function copyRound(value) {
            const text = String(value == null ? '' : value);
            if (!text) return;
            let copied = false;
            try {
                if (navigator.clipboard && navigator.clipboard.writeText) {
                    await navigator.clipboard.writeText(text);
                    copied = true;
                }
            } catch (error) {
                copied = false;
            }
            if (!copied) {
                // Async clipboard is refused outside a secure context or without the
                // permission; the textarea selection still copies where it is allowed.
                const area = document.createElement('textarea');
                area.value = text;
                area.setAttribute('readonly', '');
                area.className = 'visually-hidden';
                document.body.append(area);
                area.select();
                try { copied = document.execCommand('copy'); } catch (error) { copied = false; }
                area.remove();
            }
            notify(copied
                ? `Round #${text} copied. Paste it into a chat, or open it on this page to verify it.`
                : `This browser blocked the copy. Select the round number #${text} from the list and copy it yourself.`,
            copied ? 'success' : 'error');
        }

        async function loadRounds() {
            if (!token()) {
                fields.rounds.innerHTML = mode === 'rounds'
                    ? `<p class="fairness-empty">Sign in to see your ${esc(GAME_NAMES[gameFilter])} rounds.</p>`
                    : '<p class="fairness-empty">Sign in to see your rounds.</p>';
                return;
            }
            fields.rounds.innerHTML = '<p class="fairness-empty">Loading rounds&hellip;</p>';
            try {
                // History only carries settled rounds, with the seed hash. The
                // hash is the commitment, not a verification: this list says the
                // proof is available (`Proof ready`), and the badge on the verify
                // tab claims `Verified` only after the seed is hashed here and the
                // outcome is recomputed from it.
                const data = await api('/api/user/casino/history?limit=20');
                const rows = (data.history || [])
                    .filter((row) => !gameFilter || row.game === gameFilter);
                roundsLoaded = true;
                if (!rows.length) {
                    fields.rounds.innerHTML = mode === 'rounds'
                        ? `<p class="fairness-empty">No settled ${esc(GAME_NAMES[gameFilter])} rounds yet. Play a round and it will appear here.</p>`
                        : '<p class="fairness-empty">No settled rounds yet. Play a game and it will appear here.</p>';
                    return;
                }
                fields.rounds.innerHTML = '';
                for (const row of rows) {
                    const detail = typeof row.detail === 'string' ? safeJson(row.detail) : row.detail;
                    const summary = summarize(row.game, detail);
                    const when = relativeTime(row.createdAt);
                    const item = el('article', 'fairness-round-row');
                    const btn = el('button', 'fairness-round');
                    btn.type = 'button';
                    btn.dataset.betNumber = row.betNumber;
                    btn.innerHTML = `
                        <span class="fairness-round-icon" aria-hidden="true">
                            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 3l7 3v5c0 4.5-3 8-7 10-4-2-7-5.5-7-10V6l7-3z"/><path d="M9 12l2 2 4-4"/></svg>
                        </span>
                        <span class="fairness-round-main">
                            <strong>#${esc(row.betNumber)} · ${esc(GAME_NAMES[row.game] || row.game)}</strong>
                            <span>${esc(summary)}${when ? ` · ${esc(when)}` : ''}</span>
                        </span>
                        <span class="fairness-round-badge ${row.serverSeedHash ? 'is-verified' : ''}">${row.serverSeedHash ? 'Proof ready' : 'No proof'}</span>
                    `;
                    btn.addEventListener('click', () => {
                        // In the game sheet there is no form to fill in, so the row
                        // opens the round on the page that can verify it.
                        if (mode === 'rounds') {
                            window.location.href = `/fairness?bet=${encodeURIComponent(row.betNumber)}`;
                            return;
                        }
                        setTab('verify');
                        fetchRound(row.betNumber);
                    });
                    const actions = el('div', 'fairness-round-actions');
                    actions.innerHTML = `
                        <a class="fairness-round-open" href="/fairness?bet=${encodeURIComponent(row.betNumber)}" aria-label="Open round ${esc(row.betNumber)} on the provably fair page">Open proof</a>
                        <button type="button" class="fairness-round-copy" data-copy-round="${esc(row.betNumber)}" aria-label="Copy round ${esc(row.betNumber)} number">Copy #${esc(row.betNumber)}</button>
                    `;
                    item.append(btn, actions);
                    fields.rounds.append(item);
                }
            } catch (error) {
                fields.rounds.innerHTML = `<p class="fairness-empty">Could not load rounds: ${esc(error.message)}</p>`;
            }
        }

        fields.fetch.addEventListener('click', () => fetchRound(fields.betNumber.value));
        fields.betNumber.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') { e.preventDefault(); fetchRound(fields.betNumber.value); }
        });
        fields.verify.addEventListener('click', doVerify);
        fields.game.addEventListener('change', () => { setGame(fields.game.value); clearResult(); });
        fields.clear.addEventListener('click', () => {
            fields.serverSeed.value = '';
            fields.clientSeed.value = '';
            fields.nonce.value = '';
            fields.params.value = '';
            fields.betNumber.value = '';
            expectedDetail = null;
            loadedBetNumber = null;
            loadedSeedHash = null;
            setStatus('');
            clearResult();
        });
        fields.refreshRounds.addEventListener('click', () => { roundsLoaded = false; loadRounds(); });

        // Delegated: every row is rebuilt on each refresh, so a listener bound to the
        // buttons would be a listener on buttons that no longer exist.
        fields.rounds.addEventListener('click', (event) => {
            const copy = event.target.closest('[data-copy-round]');
            if (!copy) return;
            event.preventDefault();
            copyRound(copy.dataset.copyRound);
        });

        renderHow();
        setCommit(opts.commit);
        if (opts.openRounds) setTab('rounds');

        if (mode === 'rounds') {
            // One section, no tabs: the game sheet is about this game's rounds and the
            // next commitment, and the full panel is one tap away. Every other section
            // is hidden explicitly -- removing the tab bar alone left the verify form
            // still visible above the rounds, because the panel had opened on it.
            const tabBar = panel.querySelector('.fairness-tabs');
            if (tabBar) tabBar.remove();
            panel.querySelectorAll('[data-fair-panel]').forEach((section) => {
                section.hidden = section.dataset.fairPanel !== 'rounds';
            });
            const roundsSection = panel.querySelector('[data-fair-panel="rounds"]');
            if (roundsSection) {
                roundsSection.hidden = false;
                const name = GAME_NAMES[gameFilter];
                const heading = roundsSection.querySelector('h3');
                const lead = roundsSection.querySelector('.fairness-rounds-head p');
                if (heading) heading.textContent = `${name} rounds`;
                if (lead) lead.textContent = `Your last settled ${name} rounds. Every seed is revealed after settlement.`;
            }
            const link = el('a', 'fairness-panel-link');
            link.href = '/fairness';
            link.innerHTML = '<span>Open the provably fair page</span><span aria-hidden="true">Verify any round &rarr;</span>';
            panel.append(link);
        }

        // `/fairness?bet=123` (or `?round=123`) opens with that round already
        // fetched and recomputed, which is what a shared proof link needs.
        if (mode === 'full' && opts.bet != null && opts.bet !== '') {
            setTab('verify');
            fetchRound(opts.bet);
        }

        return {
            node: panel,
            setTab,
            setGame,
            setCommit,
            loadRounds,
            fetchRound,
            get loadedBetNumber() { return loadedBetNumber; },
            get expectedDetail() { return expectedDetail; }
        };
    }

    // ------------------------------------------------------------------ modal
    let dialog = null;
    let modalPanel = null;

    function ensureDialog() {
        if (dialog) return dialog;
        dialog = document.createElement('dialog');
        dialog.className = 'fairness-dialog';
        dialog.setAttribute('aria-labelledby', 'fairness-dialog-title');
        dialog.innerHTML = `
            <div class="fairness-modal">
                <header class="fairness-modal-head">
                    <span class="fairness-shield" aria-hidden="true">
                        <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 3l7 3v5c0 4.5-3 8-7 10-4-2-7-5.5-7-10V6l7-3z"/><path d="M9 12l2 2 4-4"/></svg>
                    </span>
                    <div class="fairness-modal-title">
                        <h2 id="fairness-dialog-title">Provably fair</h2>
                        <p>Every round is verifiable</p>
                    </div>
                    <button type="button" class="fairness-close" data-fair-close aria-label="Close fairness panel">
                        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M6 6l12 12M18 6L6 18"/></svg>
                    </button>
                </header>
                <div class="fairness-modal-body" data-fair-modal-body></div>
            </div>
        `;
        document.body.append(dialog);
        dialog.querySelector('[data-fair-close]').addEventListener('click', () => dialog.close());
        dialog.addEventListener('click', (event) => {
            if (event.target === dialog) dialog.close();
        });
        dialog.addEventListener('close', () => {
            if (modalPanel && modalPanel.node.parentNode) modalPanel.node.parentNode.removeChild(modalPanel.node);
            modalPanel = null;
        });
        return dialog;
    }

    function open(options) {
        const opts = options || {};
        const dlg = ensureDialog();
        const body = dlg.querySelector('[data-fair-modal-body]');
        body.innerHTML = '';
        modalPanel = buildPanel({ ...opts, mode: opts.mode === 'rounds' ? 'rounds' : 'full' });
        body.append(modalPanel.node);
        const title = dlg.querySelector('#fairness-dialog-title');
        const name = GAME_NAMES[opts.game] || 'Casino';
        const mode = opts.mode === 'rounds' ? 'rounds' : 'full';
        title.textContent = 'Provably fair';
        dlg.querySelector('.fairness-modal-title p').textContent = mode === 'rounds'
            ? `Your ${name} rounds and the next commitment.`
            : `Verify any round · ${FAIR_EDGE_TEXT}`;
        modalPanel.setGame(opts.game || 'dice');
        modalPanel.setCommit(opts.commit);
        if (!dlg.open) dlg.showModal();
        // The rounds tab is the second click most players make; load it lazily but warm it
        // now so the tab is instant.
        modalPanel.loadRounds();
        return { close: () => dlg.close(), panel: modalPanel };
    }

    function mountStandalone(container, options) {
        if (!container) return null;
        const opts = options || {};
        const panel = buildPanel(opts);
        container.innerHTML = '';
        container.append(panel.node);
        panel.setGame(opts.game || 'dice');
        panel.setCommit(opts.commit);
        panel.loadRounds();
        if (opts.bet != null && opts.bet !== '') {
            panel.setTab('verify');
            panel.fetchRound(opts.bet);
        }
        return panel;
    }

    window.HoodbitsFairness = {
        open,
        mountStandalone,
        verify,
        compute,
        summarize,
        paramsFromDetail,
        sha256Hex,
        fairFloat,
        fairStream,
        plinkoTable,
        GAME_NAMES,
        GAME_INFO
    };
})();
