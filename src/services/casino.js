const crypto = require('crypto');
const pool = require('../config/db');
const levels = require('./levels');
const limits = require('./casinoLimits');
const casinoWallet = require('./casinoWallet');
const { createServerSeed } = require('./serverSeed');

/**
 * HoodBits Originals " crypto-casino game engine.
 *
 * Every game is provably fair: the outcome is derived from an HMAC of a per-round
 * server seed and a nonce, so any round can be replayed and verified after the fact.
 * The house edge is a flat 1%: every payout is the game's true (fair) multiplier
 * scaled by EDGE_KEEP = 0.99, so the expected return to the player is 99% and the
 * house keeps exactly 1% on every bet, on every game.
 *
 * All games are single-shot (one bet -> one settled result) so the balance mutation
 * is one atomic transaction and there is no half-finished state to recover.
 */

const EDGE_KEEP = 0.99; // player keeps 99% of fair value -> 1% house edge

const GAMES = {
    dice: { name: 'Dice', min: limits.MIN_BET, max: limits.MAX_BET },
    coinflip: { name: 'Coinflip', min: limits.MIN_BET, max: limits.MAX_BET },
    limbo: { name: 'Limbo', min: limits.MIN_BET, max: limits.MAX_BET },
    crash: { name: 'Crash', min: limits.MIN_BET, max: limits.MAX_BET },
    plinko: { name: 'Plinko', min: limits.MIN_BET, max: limits.MAX_BET },
    slots: { name: 'Slots', min: limits.MIN_BET, max: limits.MAX_BET },
    roulette: { name: 'Roulette', min: limits.MIN_BET, max: limits.MAX_BET },
    wheel: { name: 'Wheel', min: limits.MIN_BET, max: limits.MAX_BET },
    keno: { name: 'Keno', min: limits.MIN_BET, max: limits.MAX_BET },
    dragon_tiger: { name: 'Dragon Tiger', min: limits.MIN_BET, max: limits.MAX_BET },
    sic_bo: { name: 'Sic Bo', min: limits.MIN_BET, max: limits.MAX_BET },
    baccarat: { name: 'Baccarat', min: limits.MIN_BET, max: limits.MAX_BET },
    rps: { name: 'Rock Paper Scissors', min: limits.MIN_BET, max: limits.MAX_BET },
    cross_road: { name: 'Cross the Road', min: limits.MIN_BET, max: limits.MAX_BET },
    // Themed five-reel slots. They share the audited slots engine and paytable, so the math
    // is one implementation; the theme is presentation only.
    outlaw_hoodies: { name: 'Outlaw Hoodies', min: limits.MIN_BET, max: limits.MAX_BET },
    candyhood: { name: 'Candyhood', min: limits.MIN_BET, max: limits.MAX_BET }
};

// ------------------------------------------------------------------ fairness

function fairFloat(serverSeed, nonce) {
    const hmac = crypto.createHmac('sha256', serverSeed).update(String(nonce)).digest('hex');
    return parseInt(hmac.slice(0, 8), 16) / 0x100000000;
}

/**
 * The commitment shown to the player before a round.
 *
 * A hash of the server seed, not the seed. The player can keep the hash while the bet is
 * open; when the seed is revealed afterwards, hashing it again must produce this exact
 * value. That is what makes it impossible to pick a favourable seed after seeing the bet.
 */
function seedHash(serverSeed) {
    return crypto.createHash('sha256').update(String(serverSeed)).digest('hex');
}

function fairStream(serverSeed, nonce, count) {
    const out = [];
    for (let i = 0; i < count; i += 1) out.push(fairFloat(serverSeed, `${nonce}:${i}`));
    return out;
}

function round(n) {
    return Math.round(n * 100) / 100;
}

/** Scale a set of win multipliers so the overall expected return is exactly 99%. */
function normalizeTable(baseMultipliers, probabilities) {
    let ev = 0;
    for (let i = 0; i < baseMultipliers.length; i += 1) ev += baseMultipliers[i] * probabilities[i];
    if (ev <= 0) return baseMultipliers;
    const scale = EDGE_KEEP / ev;
    return baseMultipliers.map((m) => round(m * scale));
}

function choose(n, k) {
    if (k < 0 || k > n) return 0;
    let c = 1;
    for (let i = 1; i <= k; i += 1) c = (c * (n - k + i)) / i;
    return c;
}

// ------------------------------------------------------------------ card shoe

const SUITS = ['\u{2660}', '\u{2665}', '\u{2666}', '\u{2663}'];
const RANKS = ['2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K', 'A'];

/** A fresh shoe of `decks` standard 52-card decks, drawn deterministically by floats. */
function makeShoe(stream, decks = 8) {
    const cards = [];
    for (let d = 0; d < decks; d += 1) {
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

function cardLabel(c) {
    return `${RANKS[c.rank - 2]}${SUITS[c.suit]}`;
}

function baccaratValue(hand) {
    return hand.reduce((sum, c) => sum + (c.rank === 14 ? 1 : c.rank >= 10 ? 0 : c.rank), 0) % 10;
}

// ------------------------------------------------------------------ originals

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
    // Round first: the rounded target is what is stored in `detail`, so the verifier can
    // reproduce the win/loss from the stored round alone.
    const target = round(raw);
    const win = fair < EDGE_KEEP / target;
    const multiplier = target;
    return { win, target: multiplier, multiplier, payout: win ? multiplier : 0 };
}

function crashPoint(fair) {
    // 1% of rounds crash instantly at 1.00x; the rest follow a house-edged curve.
    if (fair < 0.01) return 1.0;
    return Math.max(1.0, round(EDGE_KEEP / (1 - fair)));
}

function playCrash(fair, params) {
    const raw = Number(params.autoCashout);
    if (!Number.isFinite(raw) || raw < 1.01 || raw > 100000) return { error: 'Auto-cashout must be between 1.01 and 100000.' };
    // The rounded cashout is the stored value, so use it for the decision as well.
    const auto = round(raw);
    const crash = crashPoint(fair);
    const win = auto <= crash;
    const multiplier = auto;
    return { win, crash, auto: multiplier, multiplier, payout: win ? multiplier : 0 };
}

const PLINKO_ROWS = [8, 12, 16];
// Base multipliers rise toward the edges; normalized so the overall RTP is exactly 99%.
function plinkoTable(rows) {
    const base = [];
    for (let b = 0; b <= rows; b += 1) {
        const d = b - rows / 2;
        base.push(round(1 + d * d * 0.55));
    }
    const prob = base.map((_, b) => choose(rows, b) / Math.pow(2, rows));
    return normalizeTable(base, prob);
}
function playPlinko(fair, params, nonce, serverSeed) {
    const rows = Number(params.rows);
    if (!PLINKO_ROWS.includes(rows)) return { error: 'Rows must be 8, 12 or 16.' };
    const stream = fairStream(serverSeed, nonce, rows);
    let rights = 0;
    for (const f of stream) if (f < 0.5) rights += 1;
    const bucket = rights;
    const table = plinkoTable(rows);
    const multiplier = table[bucket];
    // Every bucket pays its multiplier (center can be a partial loss, as in real plinko).
    const win = multiplier > 1;
    const push = multiplier === 1;
    return { win, push, rows, bucket, multiplier, payout: multiplier };
}

/*
 * Le Bandit-style video slot: five reels, three rows, ten fixed paylines.
 *
 * Pays are quoted in line-bet units. The line bet is a tenth of the total bet, so a
 * 40-unit line win pays 4x the stake. Wilds substitute for every paying symbol; three
 * safes (scatters) trigger eight free spins, and every wild that lands during the bonus
 * stays on the reels for the rest of it. The whole bonus is resolved here, from the same
 * committed seed, and returned as a sequence. The browser only plays that sequence back,
 * so refreshing mid-bonus cannot reroll it and the verifier can reproduce every spin.
 */
const SLOT_REELS = 5;
const SLOT_ROWS = 3;
const SLOT_LINES = [
    [1, 1, 1, 1, 1],
    [0, 0, 0, 0, 0],
    [2, 2, 2, 2, 2],
    [0, 1, 2, 1, 0],
    [2, 1, 0, 1, 2],
    [1, 0, 0, 0, 1],
    [1, 2, 2, 2, 1],
    [0, 0, 1, 2, 2],
    [2, 2, 1, 0, 0],
    [0, 1, 2, 2, 1]
];
const SLOT_SYMBOLS = [
    { id: 'ten', label: '10', type: 'royal', weight: 22, pays: [4, 12, 40] },
    { id: 'jack', label: 'J', type: 'royal', weight: 19, pays: [5, 15, 50] },
    { id: 'queen', label: 'Q', type: 'royal', weight: 17, pays: [6, 20, 60] },
    { id: 'king', label: 'K', type: 'royal', weight: 15, pays: [8, 25, 80] },
    { id: 'ace', label: 'A', type: 'royal', weight: 13, pays: [10, 35, 110] },
    { id: 'whiskey', label: '\u{1F943}', type: 'premium', weight: 9, pays: [15, 60, 250] },
    { id: 'money', label: '\u{1F4B0}', type: 'premium', weight: 6, pays: [25, 120, 500] },
    { id: 'dynamite', label: '\u{1F9E8}', type: 'premium', weight: 4, pays: [40, 250, 1200] },
    { id: 'bandit', label: '\u{1F920}', type: 'premium', weight: 2.5, pays: [80, 500, 3000] },
    { id: 'wild', label: 'WILD', type: 'wild', weight: 2.5, pays: [150, 900, 6000] },
    { id: 'safe', label: '\u{1F512}', type: 'scatter', weight: 2.5, pays: [0, 0, 0] }
];
const SLOT_BY_ID = Object.fromEntries(SLOT_SYMBOLS.map((s) => [s.id, s]));
const SLOT_WEIGHT_TOTAL = SLOT_SYMBOLS.reduce((sum, s) => sum + s.weight, 0);
const SLOT_SCATTER_PAYS = [0, 0, 0, 2, 5, 12];
// Calibrated with scripts/slot-rtp.js so the base game plus the bonus returns ~99%.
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
    const def = SLOT_BY_ID[base];
    return { symbol: base, count, pay: round(def.pays[count - 3] * SLOT_PAY_SCALE) };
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
        const line = {
            line: index,
            symbol: win.symbol,
            count: win.count,
            pay: win.pay,
            bet: round(win.pay / SLOT_LINES.length),
            positions
        };
        lines.push(line);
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

function playSlots(fair, params, nonce, serverSeed) {
    // A normal spin needs fifteen cells. The remaining floats are only drawn when the
    // base game actually triggers a bonus; the indices are the same because every float
    // is addressed as `nonce:i`.
    const base = drawSlotGrid(fairStream(serverSeed, nonce, 15), 0);
    const baseEval = evaluateSlotGrid(base.grid);
    const scatters = slotScatterCount(base.grid);
    const scatterPay = SLOT_SCATTER_PAYS[Math.min(scatters, 5)] || 0;
    const baseMultiplier = round(baseEval.multiplier + scatterPay);

    const freeSpins = { triggered: scatters >= 3, awarded: 0, spins: [], totalMultiplier: 0, stickyWilds: 0 };
    if (scatters >= 3) {
        const stream = fairStream(serverSeed, nonce, 15 * (SLOT_FREE_SPIN_CAP + 1));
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
    const win = multiplier > 0;
    return {
        win,
        // Kept for older receipts: the middle row is the old three-reel display.
        reels: base.grid.map((column) => column[1]),
        grid: base.grid,
        lines: baseEval.lines,
        scatterCount: scatters,
        scatterPay,
        baseMultiplier,
        freeSpins: freeSpins.triggered ? freeSpins : { triggered: false },
        multiplier,
        payout: win ? multiplier : 0
    };
}

const ROULETTE_RED = new Set([1, 3, 5, 7, 9, 12, 14, 16, 18, 19, 21, 23, 25, 27, 30, 32, 34, 36]);
const ROULETTE_NUMBER = round(EDGE_KEEP * 37); // 36.63 (P = 1/37)
const ROULETTE_EVEN = round((EDGE_KEEP * 37) / 18); // 2.04 (P = 18/37, the zero loses)

// Hood roulette: the fast 15-pocket reel shown on the roulette page. One green "Hood"
// pocket and fourteen numbered pockets (odds red, evens black) chosen by one float.
// Payouts are 0.99 / probability, so the wheel keeps the same 1% edge.
const HOOD_POCKETS = 15;
const HOOD_RED = new Set([1, 3, 5, 7, 9, 11, 13]); // 7 red, 7 black
const HOOD_RED_MULT = round(EDGE_KEEP * HOOD_POCKETS / 7); // 2.12
const HOOD_HOOD_MULT = round(EDGE_KEEP * HOOD_POCKETS); // 14.85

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
    return {
        win,
        wheel: 'hood',
        spin,
        number: spin,
        pick,
        color,
        multiplier,
        payout: win ? multiplier : 0
    };
}

/** One chip's outcome against a spun number: what it pays and whether it won. */
function rouletteChip(pick, value, spin) {
    if (pick === 'number') {
        const n = Number(value);
        if (!Number.isInteger(n) || n < 0 || n > 36) return { error: 'Pick a number 0-36.' };
        return { win: spin === n, multiplier: ROULETTE_NUMBER };
    }
    if (pick === 'color') {
        if (value !== 'red' && value !== 'black') return { error: 'Choose red or black.' };
        const win = spin !== 0 && ((value === 'red') === ROULETTE_RED.has(spin));
        return { win, multiplier: ROULETTE_EVEN };
    }
    if (pick === 'parity') {
        if (value !== 'even' && value !== 'odd') return { error: 'Choose even or odd.' };
        const win = spin !== 0 && ((value === 'even') === (spin % 2 === 0));
        return { win, multiplier: ROULETTE_EVEN };
    }
    return { error: 'Unknown roulette pick.' };
}

/**
 * One roulette spin, with one chip or many.
 *
 * A real board takes chips on several numbers and outside bets and spins once, so
 * `params.bets` is a list of `{ pick, value, amount }`. `staked` and `return` are
 * the chips' totals; `payout` is what the whole spin returned per dollar staked,
 * which is what `playGame` books. The old one-chip shape (`pick`/`number`/`color`/
 * `parity`) still settles, so rounds placed before this still verify.
 */
function playRoulette(fair, params) {
    if (params && params.wheel === 'hood') return playHoodRoulette(fair, params);
    const spin = Math.floor(fair * 37);
    const list = Array.isArray(params && params.bets) ? params.bets : null;

    if (!list || !list.length) {
        const pick = String(params.pick || '').toLowerCase();
        if (pick === 'number') {
            const outcome = rouletteChip(pick, params.number, spin);
            if (outcome.error) return outcome;
            const number = Number(params.number);
            return { win: outcome.win, spin, pick, number, multiplier: outcome.multiplier, payout: outcome.win ? outcome.multiplier : 0 };
        }
        if (pick === 'color') {
            const outcome = rouletteChip(pick, String(params.color || '').toLowerCase(), spin);
            if (outcome.error) return outcome;
            const color = String(params.color || '').toLowerCase();
            return { win: outcome.win, spin, pick, color, multiplier: outcome.multiplier, payout: outcome.win ? outcome.multiplier : 0 };
        }
        if (pick === 'parity') {
            const outcome = rouletteChip(pick, String(params.parity || '').toLowerCase(), spin);
            if (outcome.error) return outcome;
            const parity = String(params.parity || '').toLowerCase();
            return { win: outcome.win, spin, pick, parity, multiplier: outcome.multiplier, payout: outcome.win ? outcome.multiplier : 0 };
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
        const payout = outcome.win ? round(amount * outcome.multiplier) : 0;
        staked = round(staked + amount);
        paid = round(paid + payout);
        bets.push({ pick, value, amount, win: outcome.win, multiplier: outcome.multiplier, payout });
    }
    // A chip on red and a chip on black covers every non-zero pocket (18/37 each
    // pays as though 18/37 of the wheel were certain), which is a no-risk bet at
    // these multipliers. One colour per spin fixes that.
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

// 16-segment wheel; zero segments are losses. Non-zero pays are scaled to a 1% edge.
const WHEEL_BASE = [0, 1.5, 0, 2, 0, 1.5, 0, 3, 0, 1.5, 0, 2, 0, 1.5, 0, 10];
const WHEEL = (() => {
    const prob = WHEEL_BASE.map(() => 1 / WHEEL_BASE.length);
    return normalizeTable(WHEEL_BASE, prob);
})();
function playWheel(fair) {
    const idx = Math.floor(fair * WHEEL.length);
    const multiplier = WHEEL[idx];
    const win = multiplier > 0;
    return { win, segment: idx, multiplier, payout: win ? multiplier : 0 };
}

// Keno: pick `k` numbers (1-10) from 1-80; 20 are drawn; you win if every pick is hit.
function playKeno(fair, params, nonce, serverSeed) {
    const picks = Array.isArray(params.picks) ? params.picks.map(Number) : [];
    const k = picks.length;
    if (k < 1 || k > 10) return { error: 'Pick between 1 and 10 numbers.' };
    if (new Set(picks).size !== k || picks.some((n) => !Number.isInteger(n) || n < 1 || n > 80)) {
        return { error: 'Picks must be unique whole numbers from 1 to 80.' };
    }
    const stream = fairStream(serverSeed, nonce, 20);
    const pool = [];
    for (let n = 1; n <= 80; n += 1) pool.push(n);
    const drawn = [];
    for (let i = 0; i < 20; i += 1) {
        const j = Math.floor(stream[i] * pool.length);
        drawn.push(pool.splice(j, 1)[0]);
    }
    const hit = picks.filter((n) => drawn.includes(n)).length;
    const win = hit === k;
    // P(all k picks among 20 drawn from 80).
    const prob = choose(20, k) / choose(80, k);
    const multiplier = round(EDGE_KEEP / prob);
    return { win, picks, drawn, hit, need: k, multiplier, payout: win ? multiplier : 0 };
}

// Dragon Tiger: one card each; Dragon/Tiger bet pays even (house-edged), Tie pays big.
function playDragonTiger(fair, params, nonce, serverSeed) {
    const bet = String(params.bet || '').toLowerCase();
    if (!['dragon', 'tiger', 'tie'].includes(bet)) return { error: 'Choose dragon, tiger or tie.' };
    const shoe = makeShoe(fairStream(serverSeed, nonce, 8), 1);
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

// Sic Bo: three dice. Big (11-17) / Small (4-10) lose on any triple; exact-sum and single bets too.
function playSicBo(fair, params, nonce, serverSeed) {
    const bet = String(params.bet || '').toLowerCase();
    const stream = fairStream(serverSeed, nonce, 3);
    const dice = stream.map((f) => Math.floor(f * 6) + 1);
    const sum = dice.reduce((a, b) => a + b, 0);
    const isTriple = dice[0] === dice[1] && dice[1] === dice[2];
    let win = false;
    let multiplier = 0;
    if (bet === 'big' || bet === 'small') {
        const p = 105 / 216; // P(big) = P(small), triples excluded
        win = !isTriple && (bet === 'big' ? sum >= 11 && sum <= 17 : sum >= 4 && sum <= 10);
        multiplier = round(EDGE_KEEP / p);
    } else if (bet === 'any_triple') {
        const p = 6 / 216;
        win = isTriple;
        multiplier = round(EDGE_KEEP / p);
    } else if (bet.startsWith('sum:')) {
        const target = Number(bet.slice(4));
        if (!Number.isInteger(target) || target < 3 || target > 18) return { error: 'Sum must be 3-18.' };
        // Number of ordered triples summing to `target`.
        let ways = 0;
        for (let a = 1; a <= 6; a += 1) for (let b = 1; b <= 6; b += 1) for (let c = 1; c <= 6; c += 1) if (a + b + c === target) ways += 1;
        const p = ways / 216;
        win = sum === target;
        multiplier = round(EDGE_KEEP / p);
    } else if (bet.startsWith('single:')) {
        const face = Number(bet.slice(7));
        if (!Number.isInteger(face) || face < 1 || face > 6) return { error: 'Single must be 1-6.' };
        const hits = dice.filter((d) => d === face).length;
        // Traditional pays: 1 hit = 1:1 (2x), 2 hits = 2:1 (3x), 3 hits = 3:1 (4x)
        const pay = hits === 3 ? 4 : hits === 2 ? 3 : hits === 1 ? 2 : 0;
        const p1 = 75 / 216; // exactly 1 hit
        const p2 = 15 / 216; // exactly 2 hits
        const p3 = 1 / 216;  // exactly 3 hits
        // Base EV with traditional pays: p1*2 + p2*3 + p3*4 = 199/216
        const baseEV = (p1 * 2 + p2 * 3 + p3 * 4);
        // Scale to 99% RTP
        const scale = EDGE_KEEP / baseEV;
        win = hits > 0;
        multiplier = round(pay * scale);
        return { win, bet, dice, sum, hits, multiplier, payout: win ? multiplier : 0 };
    } else {
        return { error: 'Unknown sic bo bet.' };
    }
    return { win, bet, dice, sum, isTriple, multiplier, payout: win ? multiplier : 0 };
}

// Baccarat (8-deck, standard third-card rules). Player/Banker/Tie.
function playBaccarat(fair, params, nonce, serverSeed) {
    const bet = String(params.bet || '').toLowerCase();
    if (!['player', 'banker', 'tie'].includes(bet)) return { error: 'Choose player, banker or tie.' };
    const shoe = makeShoe(fairStream(serverSeed, nonce, 24), 8);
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
        if (p3 === null) {
            bankerDraws = bTotal <= 5;
        } else if (bTotal <= 2) bankerDraws = true;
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
    // 8-deck outcome probabilities.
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

// Rock Paper Scissors: win pays 1.97x, tie refunds the stake, loss loses it.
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
    if (outcome === 'tie') {
        return { win: false, push: true, pick, cpu, outcome, multiplier: 1, payout: 1 };
    }
    const win = outcome === 'win';
    // P(win)=1/3, P(tie)=1/3 refunded: EV = (1/3)m + 1/3 = 0.99 -> m = 1.97.
    const m = round((EDGE_KEEP - 1 / 3) * 3);
    return { win, pick, cpu, outcome, multiplier: m, payout: win ? m : 0 };
}

// Cross the Road: cross up to ten lanes, one hazard per lane, and cash out at a chosen
// lane. Each lane survives with probability p and pays (1/p) per lane, with the 1% edge
// applied once at cash-out, so every cash-out lane has the same 99% return. Pre-committing
// to a lane is what makes this a single-shot round: the server still resolves every lane
// up to the target, and the player keeps the payout only if all of them were safe.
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

function playCrossRoad(fair, params, nonce, serverSeed) {
    const modeKey = String(params.mode || 'medium').toLowerCase();
    const mode = CROSS_ROAD_MODES[modeKey] || CROSS_ROAD_MODES.medium;
    const requested = Number(params.cashoutAt);
    const target = Number.isFinite(requested)
        ? Math.min(CROSS_ROAD_LANES, Math.max(1, Math.round(requested)))
        : CROSS_ROAD_LANES;
    const floats = fairStream(serverSeed, nonce, target);
    const lanes = [];
    let bustedAt = null;
    for (let i = 0; i < target; i += 1) {
        const safe = floats[i] < mode.p;
        lanes.push({
            lane: i + 1,
            safe,
            hazard: !safe,
            multiplier: crossRoadMultiplier(mode.p, i + 1)
        });
        if (!safe) {
            bustedAt = i + 1;
            break;
        }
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

// ------------------------------------------------------------------ play

async function playGame(userId, { game, bet, params = {}, clientSeed, commitId, currency = 'USD' }) {
    const config = GAMES[game];
    if (!config) return { error: 'Unknown game.' };
    const walletCurrency = casinoWallet.normalizeCurrency(currency);
    if (!walletCurrency) return { error: 'That currency is not available for play.' };
    const wager = Number(bet);
    if (!Number.isFinite(wager) || wager < config.min || wager > config.max) {
        return {
            error: `Bet must be between $${config.min} and $${config.max}.`,
            limits: limits.describeLimits()
        };
    }
    const hasCommit = commitId !== undefined && commitId !== null && commitId !== '';
    const commitNumber = hasCommit ? Number(commitId) : null;
    if (hasCommit && (!Number.isInteger(commitNumber) || commitNumber <= 0)) {
        return { error: 'Invalid seed commitment.' };
    }

    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        let serverSeed;
        let nonce;
        let finalClientSeed;
        let serverSeedHash;
        let usedCommitId = null;

        if (hasCommit) {
            // Lock the commitment for the duration of the bet so a second request cannot
            // spend the same seed. The row is only usable once, and only by its owner.
            const committed = await client.query(
                `SELECT id, server_seed, server_seed_hash, client_seed, nonce
                   FROM casino_seed_commits
                  WHERE id = $1 AND user_id = $2 AND used_bet_number IS NULL
                  FOR UPDATE`,
                [commitNumber, userId]
            );
            if (!committed.rows.length) {
                await client.query('ROLLBACK');
                return { error: 'That seed commitment is no longer available. Please try again.', code: 'seed_commit_spent' };
            }
            const row = committed.rows[0];
            serverSeed = row.server_seed;
            nonce = row.nonce;
            finalClientSeed = row.client_seed;
            serverSeedHash = row.server_seed_hash;
            usedCommitId = Number(row.id);
        } else {
            serverSeed = createServerSeed(game);
            nonce = crypto.randomBytes(8).toString('hex');
            finalClientSeed = clientSeed && typeof clientSeed === 'string' && clientSeed.length > 0
                ? clientSeed
                : crypto.randomBytes(16).toString('hex');
            serverSeedHash = seedHash(serverSeed);
        }

        const fair = fairFloat(serverSeed, nonce);

        let result;
        if (game === 'dice') result = playDice(fair, params);
        else if (game === 'coinflip') result = playCoinflip(fair, params);
        else if (game === 'limbo') result = playLimbo(fair, params);
        else if (game === 'crash') result = playCrash(fair, params);
        else if (game === 'plinko') result = playPlinko(fair, params, nonce, serverSeed);
        else if (game === 'slots') result = playSlots(fair, params, nonce, serverSeed);
        else if (game === 'roulette') result = playRoulette(fair, params);
        else if (game === 'wheel') result = playWheel(fair);
        else if (game === 'keno') result = playKeno(fair, params, nonce, serverSeed);
        else if (game === 'dragon_tiger') result = playDragonTiger(fair, params, nonce, serverSeed);
        else if (game === 'sic_bo') result = playSicBo(fair, params, nonce, serverSeed);
        else if (game === 'baccarat') result = playBaccarat(fair, params, nonce, serverSeed);
        else if (game === 'rps') result = playRps(fair, params);
        else if (game === 'cross_road') result = playCrossRoad(fair, params, nonce, serverSeed);
        else if (game === 'outlaw_hoodies' || game === 'candyhood') result = playSlots(fair, params, nonce, serverSeed);
        else result = { error: 'Unknown game.' };

        if (result.error) {
            await client.query('ROLLBACK');
            return result;
        }

        // A multi-chip roulette spin returns what its chips add up to, so the total
        // sent has to be the total on the table: a mismatch would debit one amount
        // and book the result of another.
        if (game === 'roulette' && Array.isArray(result.bets)) {
            if (Math.abs(round(result.staked) - wager) > 0.009) {
                await client.query('ROLLBACK');
                return { error: 'The chips do not add up to the bet total.' };
            }
        }
        // The cap is applied to the money, not to the multiplier: a $5,000 spin at 36x pays
        // the $10,000 maximum, and the round records that it was capped so the receipt can
        // say so instead of appearing to have miscalculated the multiplier.
        const uncappedPayout = round(wager * result.payout);
        const payout = limits.capWin(uncappedPayout);
        const capped = payout < uncappedPayout;
        const net = round(payout - wager);

        const debit = await casinoWallet.debit(client, userId, walletCurrency, wager);
        if (!debit.ok) {
            await client.query('ROLLBACK');
            return { error: debit.error };
        }
        let walletState = debit.state;
        let coinPayout = 0;
        if (payout > 0) {
            coinPayout = casinoWallet.roundCoin(payout * debit.rate);
            walletState = await casinoWallet.credit(client, userId, walletCurrency, payout, debit.rate);
        }
        // `multiplier` on a settled bet is what the bet actually paid, which is
        // `result.payout` (plinko pays a sub-1 bucket, a push pays 1x, a loss pays
        // 0x). It used to store the game's *potential* multiplier, so a losing
        // 36.63x number bet sat in "High wins" at 36.63x with a $0 payout and the
        // live table painted it green. `detail` keeps the game's own multiplier,
        // which is what the verifier recomputes, so proofs are unchanged.
        const paidMultiplier = round(capped && wager > 0 ? payout / wager : result.payout);
        const insertResult = await client.query(
            `INSERT INTO casino_bets
                (user_id, game, bet, payout, multiplier, win, detail, server_seed, server_seed_hash, client_seed, nonce, currency, coin_bet, coin_payout)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
             RETURNING bet_number`,
            [userId, game, wager, payout, paidMultiplier, result.win,
                JSON.stringify(capped
                    ? { ...result, capped: true, maxWin: limits.MAX_WIN, uncappedPayout }
                    : result),
                serverSeed, serverSeedHash, finalClientSeed, nonce,
                walletCurrency, debit.coinAmount, coinPayout]
        );
        const betNumber = insertResult.rows[0].bet_number;

        // Wagering is what levels are built on. Every settled bet awards 1 XP per $1
        // staked (floor), keyed to the bet number so a retried request cannot double it.
        // Without this, XP only ever came from deposits and the level bar never moved.
        const wagerXp = Math.floor(wager);
        await levels.awardXp(
            userId,
            levels.XP_SOURCES.WAGER,
            wagerXp,
            `bet:${betNumber}`,
            `Wagered $${wager.toFixed(2)} on ${config.name}`,
            client,
            wager
        );

        if (usedCommitId) {
            await client.query(
                `UPDATE casino_seed_commits
                    SET used_bet_number = $1, revealed_at = NOW()
                  WHERE id = $2`,
                [betNumber, usedCommitId]
            );
        }

        await client.query('COMMIT');
        return {
            game,
            bet: wager,
            payout,
            net,
            win: result.win,
            push: result.push || false,
            multiplier: paidMultiplier,
            // `balance` stays the cash figure the rest of the app has always read. The game
            // also receives the ledger it actually staked, which is what its header shows when
            // the player selected a coin.
            balance: walletState.cashBalance,
            playBalance: walletState.fiatBalance,
            currency: walletState.currency,
            currencyBalance: walletState.coinBalance,
            currencyFiatBalance: walletState.fiatBalance,
            coinPayout,
            capped,
            maxWin: limits.MAX_WIN,
            result,
            verification: {
                serverSeed,
                serverSeedHash,
                clientSeed: finalClientSeed,
                nonce,
                betNumber,
                commitId: usedCommitId
            }
        };
    } catch (err) {
        await client.query('ROLLBACK');
        throw err;
    } finally {
        client.release();
    }
}

/**
 * Creates the next round's seed commitment.
 *
 * The server seed never leaves this process until the bet that uses the commitment has
 * settled. The caller gets its hash, which is what the player sees (and can keep) before
 * wagering.
 */
async function createCommit(userId, clientSeed, game) {
    const serverSeed = createServerSeed(game || 'casino');
    const serverSeedHash = seedHash(serverSeed);
    const nonce = crypto.randomBytes(8).toString('hex');
    const finalClientSeed = clientSeed && typeof clientSeed === 'string' && clientSeed.length > 0
        ? clientSeed
        : crypto.randomBytes(16).toString('hex');

    // Abandoned commitments (a tab closed before playing) are harmless, but they should not
    // accumulate forever. One day is long enough for a player to come back to an open tab.
    await pool.query(
        `DELETE FROM casino_seed_commits
          WHERE user_id = $1 AND used_bet_number IS NULL
            AND created_at < NOW() - INTERVAL '1 day'`,
        [userId]
    );

    const result = await pool.query(
        `INSERT INTO casino_seed_commits (user_id, server_seed, server_seed_hash, client_seed, nonce)
         VALUES ($1,$2,$3,$4,$5)
         RETURNING id, server_seed_hash, client_seed, nonce`,
        [userId, serverSeed, serverSeedHash, finalClientSeed, nonce]
    );
    const row = result.rows[0];
    return {
        commitId: Number(row.id),
        serverSeedHash: row.server_seed_hash,
        clientSeed: row.client_seed,
        nonce: row.nonce
    };
}

/**
 * One settled round, including the seeds needed to verify it.
 *
 * Restricted to the owner: the client seed and stake are personal, and the fairness page
 * is signed in. Anyone can still verify a round whose seeds they were given.
 */
async function betByNumber(userId, betNumber) {
    const result = await pool.query(
        `SELECT game, bet, payout, multiplier, win, detail, created_at,
                server_seed, server_seed_hash, client_seed, nonce, bet_number
           FROM casino_bets
          WHERE bet_number = $1 AND user_id = $2`,
        [betNumber, userId]
    );
    if (!result.rows.length) return null;
    const row = result.rows[0];
    return {
        game: row.game,
        bet: Number(row.bet),
        payout: Number(row.payout),
        multiplier: Number(row.multiplier),
        win: row.win,
        detail: row.detail,
        createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
        serverSeed: row.server_seed,
        serverSeedHash: row.server_seed_hash,
        clientSeed: row.client_seed,
        nonce: row.nonce,
        betNumber: row.bet_number
    };
}

async function history(userId, limit = 20, offset = 0) {
    const safeLimit = Math.min(Number(limit) || 20, 100);
    const safeOffset = Math.max(Number(offset) || 0, 0);

    const [rows, countResult] = await Promise.all([
        pool.query(
            `SELECT game, bet, payout, multiplier, win, created_at, bet_number, detail, server_seed_hash
               FROM casino_bets WHERE user_id = $1
              ORDER BY created_at DESC LIMIT $2 OFFSET $3`,
            [userId, safeLimit, safeOffset]
        ),
        pool.query(
            `SELECT COUNT(*) as total FROM casino_bets WHERE user_id = $1`,
            [userId]
        )
    ]);

    return {
        history: rows.rows.map((r) => ({
            game: r.game,
            bet: Number(r.bet),
            payout: Number(r.payout),
            multiplier: Number(r.multiplier),
            win: r.win,
            betNumber: r.bet_number,
            detail: r.detail,
            serverSeedHash: r.server_seed_hash,
            createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : r.created_at
        })),
        total: Number(countResult.rows[0].total)
    };
}

// ------------------------------------------------------------------ Cross the Road rounds
//
// The single-shot path above cannot be played the way the game is actually played: the
// player crosses one lane at a time and decides at each step whether to keep going. That
// needs the stake held from the first click until the player stops, which is this small
// round state machine. The lane sequence is still fixed from one seed before the first
// step, so the outcome never depends on when the player cashes out.

const CROSS_ROAD_ABANDON_MS = 15 * 60 * 1000;

function crossRoadMode(modeKey) {
    const key = String(modeKey || 'medium').toLowerCase();
    return { key: CROSS_ROAD_MODES[key] ? key : 'medium', ...(CROSS_ROAD_MODES[key] || CROSS_ROAD_MODES.medium) };
}

function crossRoadLadder(p) {
    return Array.from({ length: CROSS_ROAD_LANES }, (_, i) => ({
        lane: i + 1,
        multiplier: crossRoadMultiplier(p, i + 1)
    }));
}

function crossRoadBalance(state) {
    return {
        balance: state.cashBalance,
        playBalance: state.fiatBalance,
        currency: state.currency,
        currencyBalance: state.coinBalance,
        currencyFiatBalance: state.fiatBalance
    };
}

async function recordCrossRoadSettlement(client, row, { payout, multiplier, win, detail }) {
    const bet = Number(row.bet);
    const rate = Number(row.rate);
    const coinPayout = payout > 0 ? casinoWallet.roundCoin(payout * rate) : 0;
    const inserted = await client.query(
        `INSERT INTO casino_bets
            (user_id, game, bet, payout, multiplier, win, detail, server_seed, server_seed_hash, client_seed, nonce, currency, coin_bet, coin_payout)
         VALUES ($1,'cross_road',$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
         RETURNING bet_number`,
        [row.user_id, bet, payout, multiplier, win, JSON.stringify(detail),
            row.server_seed, row.server_seed_hash, row.client_seed, row.nonce,
            row.currency, Number(row.coin_bet), coinPayout]
    );
    const betNumber = inserted.rows[0].bet_number;
    await levels.awardXp(
        row.user_id,
        levels.XP_SOURCES.WAGER,
        Math.floor(bet),
        `bet:${betNumber}`,
        `Wagered $${bet.toFixed(2)} on Cross the Road`,
        client,
        bet
    );
    return betNumber;
}

/** Settles a round the player walked away from: cash out the lanes already crossed, or
 *  refund an untouched stake. Never silently keeps the money. */
async function settleAbandonedRound(client, row) {
    const bet = Number(row.bet);
    const step = Number(row.step);
    const mode = crossRoadMode(row.mode);
    if (step < 1) {
        const state = await casinoWallet.credit(client, row.user_id, row.currency, bet, Number(row.rate));
        await client.query(
            `UPDATE casino_cross_road_rounds SET status='cancelled', payout=0, updated_at=NOW() WHERE id=$1`,
            [row.id]
        );
        return { refunded: true, ...crossRoadBalance(state) };
    }
    const multiplier = crossRoadMultiplier(mode.p, step);
    const payout = limits.capWin(round(bet * multiplier));
    const detail = {
        mode: mode.key, modeLabel: mode.label, survival: mode.p, step, target: step,
        survived: step, abandoned: true, ladder: crossRoadLadder(mode.p)
    };
    const betNumber = await recordCrossRoadSettlement(client, row, {
        payout, multiplier: round(payout / bet), win: true, detail
    });
    const state = await casinoWallet.credit(client, row.user_id, row.currency, payout, Number(row.rate));
    await client.query(
        `UPDATE casino_cross_road_rounds SET status='cashed', payout=$2, bet_number=$3, updated_at=NOW() WHERE id=$1`,
        [row.id, payout, betNumber]
    );
    return { payout, betNumber, ...crossRoadBalance(state) };
}

async function settleOpenRounds(client, userId, { force = false } = {}) {
    const result = await client.query(
        `SELECT * FROM casino_cross_road_rounds
          WHERE user_id = $1 AND status = 'active'
          FOR UPDATE`,
        [userId]
    );
    let settled = null;
    for (const row of result.rows) {
        const age = Date.now() - new Date(row.updated_at).getTime();
        if (!force && age < CROSS_ROAD_ABANDON_MS) continue;
        settled = await settleAbandonedRound(client, row);
    }
    return settled;
}

async function startCrossRoad(userId, { bet, mode = 'medium', currency = 'USD', clientSeed } = {}) {
    const config = GAMES.cross_road;
    const walletCurrency = casinoWallet.normalizeCurrency(currency);
    if (!walletCurrency) return { error: 'That currency is not available for play.' };
    const wager = Number(bet);
    if (!Number.isFinite(wager) || wager < config.min || wager > config.max) {
        return { error: `Bet must be between $${config.min} and $${config.max}.`, limits: limits.describeLimits() };
    }
    const picked = crossRoadMode(mode);
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        // A second round cannot open on top of one still in flight: the open stake is
        // settled at the lanes it reached first, which is also what a player who closed
        // the tab gets when they come back and start again.
        await settleOpenRounds(client, userId, { force: true });
        const debit = await casinoWallet.debit(client, userId, walletCurrency, wager);
        if (!debit.ok) {
            await client.query('ROLLBACK');
            return { error: debit.error };
        }
        const serverSeed = createServerSeed('cross_road');
        const nonce = crypto.randomBytes(8).toString('hex');
        const finalClientSeed = typeof clientSeed === 'string' && clientSeed.length > 0
            ? clientSeed
            : crypto.randomBytes(16).toString('hex');
        const serverSeedHash = seedHash(serverSeed);
        const inserted = await client.query(
            `INSERT INTO casino_cross_road_rounds
                (user_id, bet, currency, rate, coin_bet, mode, server_seed, server_seed_hash, client_seed, nonce)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
             RETURNING id`,
            [userId, wager, walletCurrency, debit.rate, debit.coinAmount,
                picked.key, serverSeed, serverSeedHash, finalClientSeed, nonce]
        );
        await client.query('COMMIT');
        const ladder = crossRoadLadder(picked.p);
        return {
            roundId: Number(inserted.rows[0].id),
            game: 'cross_road',
            bet: wager,
            mode: picked.key,
            modeLabel: picked.label,
            survival: picked.p,
            step: 0,
            multiplier: 1,
            cashoutValue: 0,
            ladder,
            serverSeedHash,
            clientSeed: finalClientSeed,
            ...crossRoadBalance(debit.state)
        };
    } catch (error) {
        await client.query('ROLLBACK');
        throw error;
    } finally {
        client.release();
    }
}

async function crossRoadStep(userId, roundId) {
    const id = Number(roundId);
    if (!Number.isInteger(id) || id <= 0) return { error: 'That round is not open.' };
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const result = await client.query(
            `SELECT * FROM casino_cross_road_rounds
              WHERE id = $1 AND user_id = $2 AND status = 'active'
              FOR UPDATE`,
            [id, userId]
        );
        if (!result.rows.length) {
            await client.query('ROLLBACK');
            return { error: 'That round is already settled.' };
        }
        const row = result.rows[0];
        const step = Number(row.step);
        if (step >= CROSS_ROAD_LANES) {
            await client.query('ROLLBACK');
            return { error: 'You have crossed every lane. Cash out.' };
        }
        const mode = crossRoadMode(row.mode);
        const lane = step + 1;
        // Lane `n` uses the n-th float of the seed stream, so the sequence is the same no
        // matter how many requests it takes to reveal it.
        const safe = fairStream(row.server_seed, row.nonce, lane)[step] < mode.p;
        const bet = Number(row.bet);

        if (!safe) {
            const detail = {
                mode: mode.key, modeLabel: mode.label, survival: mode.p,
                target: lane, bustedAt: lane, survived: step, ladder: crossRoadLadder(mode.p)
            };
            const betNumber = await recordCrossRoadSettlement(client, row, {
                payout: 0, multiplier: 0, win: false, detail
            });
            await client.query(
                `UPDATE casino_cross_road_rounds SET status='busted', payout=0, bet_number=$2, updated_at=NOW() WHERE id=$1`,
                [row.id, betNumber]
            );
            const state = await casinoWallet.credit(client, userId, row.currency, 0, Number(row.rate));
            await client.query('COMMIT');
            return {
                safe: false,
                busted: true,
                lane,
                step,
                multiplier: 0,
                cashoutValue: 0,
                ...crossRoadBalance(state),
                verification: {
                    serverSeed: row.server_seed,
                    serverSeedHash: row.server_seed_hash,
                    clientSeed: row.client_seed,
                    nonce: row.nonce,
                    betNumber
                }
            };
        }

        const multiplier = crossRoadMultiplier(mode.p, lane);
        await client.query(
            `UPDATE casino_cross_road_rounds SET step = $2, updated_at = NOW() WHERE id = $1`,
            [row.id, lane]
        );
        const state = await casinoWallet.credit(client, userId, row.currency, 0, Number(row.rate));
        await client.query('COMMIT');
        return {
            safe: true,
            lane,
            step: lane,
            multiplier,
            cashoutValue: round(bet * multiplier),
            ...crossRoadBalance(state)
        };
    } catch (error) {
        await client.query('ROLLBACK');
        throw error;
    } finally {
        client.release();
    }
}

async function cashOutCrossRoad(userId, roundId) {
    const id = Number(roundId);
    if (!Number.isInteger(id) || id <= 0) return { error: 'That round is not open.' };
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const result = await client.query(
            `SELECT * FROM casino_cross_road_rounds
              WHERE id = $1 AND user_id = $2 AND status = 'active'
              FOR UPDATE`,
            [id, userId]
        );
        if (!result.rows.length) {
            await client.query('ROLLBACK');
            return { error: 'That round is already settled.' };
        }
        const row = result.rows[0];
        const step = Number(row.step);
        if (step < 1) {
            await client.query('ROLLBACK');
            return { error: 'Cross at least one lane before cashing out.' };
        }
        const mode = crossRoadMode(row.mode);
        const bet = Number(row.bet);
        const raw = round(bet * crossRoadMultiplier(mode.p, step));
        const payout = limits.capWin(raw);
        const capped = payout < raw;
        const paidMultiplier = round(payout / bet);
        const detail = {
            mode: mode.key, modeLabel: mode.label, survival: mode.p,
            target: step, step, survived: step, cashout: true,
            ...(capped ? { capped: true, maxWin: limits.MAX_WIN, uncappedPayout: raw } : {}),
            ladder: crossRoadLadder(mode.p)
        };
        const betNumber = await recordCrossRoadSettlement(client, row, {
            payout, multiplier: paidMultiplier, win: true, detail
        });
        const state = await casinoWallet.credit(client, userId, row.currency, payout, Number(row.rate));
        await client.query(
            `UPDATE casino_cross_road_rounds SET status='cashed', payout=$2, bet_number=$3, updated_at=NOW() WHERE id=$1`,
            [row.id, payout, betNumber]
        );
        await client.query('COMMIT');
        return {
            win: true,
            step,
            lane: step,
            payout,
            net: round(payout - bet),
            multiplier: paidMultiplier,
            cashoutValue: payout,
            capped,
            ...crossRoadBalance(state),
            verification: {
                serverSeed: row.server_seed,
                serverSeedHash: row.server_seed_hash,
                clientSeed: row.client_seed,
                nonce: row.nonce,
                betNumber
            }
        };
    } catch (error) {
        await client.query('ROLLBACK');
        throw error;
    } finally {
        client.release();
    }
}

async function activeCrossRoad(userId) {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const settled = await settleOpenRounds(client, userId);
        const result = await client.query(
            `SELECT * FROM casino_cross_road_rounds
              WHERE user_id = $1 AND status = 'active'`,
            [userId]
        );
        await client.query('COMMIT');
        if (!result.rows.length) return { round: null, settled };
        const row = result.rows[0];
        const mode = crossRoadMode(row.mode);
        const bet = Number(row.bet);
        const step = Number(row.step);
        return {
            round: {
                roundId: Number(row.id),
                bet,
                mode: mode.key,
                modeLabel: mode.label,
                survival: mode.p,
                step,
                multiplier: crossRoadMultiplier(mode.p, Math.max(1, step)),
                cashoutValue: step > 0 ? round(bet * crossRoadMultiplier(mode.p, step)) : 0,
                ladder: crossRoadLadder(mode.p),
                serverSeedHash: row.server_seed_hash,
                clientSeed: row.client_seed
            },
            settled
        };
    } catch (error) {
        await client.query('ROLLBACK');
        throw error;
    } finally {
        client.release();
    }
}

module.exports = {
    playGame, createCommit, betByNumber, history, GAMES,
    startCrossRoad, crossRoadStep, cashOutCrossRoad, activeCrossRoad
};