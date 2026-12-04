const crypto = require('crypto');
const pool = require('../config/db');

/**
 * RewardZone Originals " crypto-casino game engine.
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
    dice: { name: 'Dice', min: 0.1, max: 1000 },
    coinflip: { name: 'Coinflip', min: 0.1, max: 1000 },
    limbo: { name: 'Limbo', min: 0.1, max: 1000 },
    crash: { name: 'Crash', min: 0.1, max: 1000 },
    plinko: { name: 'Plinko', min: 0.1, max: 1000 },
    slots: { name: 'Slots', min: 0.1, max: 1000 },
    roulette: { name: 'Roulette', min: 0.1, max: 1000 },
    wheel: { name: 'Wheel', min: 0.1, max: 1000 },
    keno: { name: 'Keno', min: 0.1, max: 1000 },
    dragon_tiger: { name: 'Dragon Tiger', min: 0.1, max: 1000 },
    sic_bo: { name: 'Sic Bo', min: 0.1, max: 1000 },
    baccarat: { name: 'Baccarat', min: 0.1, max: 1000 },
    rps: { name: 'Rock Paper Scissors', min: 0.1, max: 1000 }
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

const SLOT_SYMBOLS = ['\u{1F352}', '\u{1F34B}', '\u{1F34A}', '\u{1F349}', '\u{2B50}', '7\u{FE0F}\u{20E3}', '\u{1F48E}'];
const SLOT_WEIGHTS = [24, 22, 20, 16, 10, 5, 3];
function pickWeighted(f) {
    let r = f * 100;
    for (let i = 0; i < SLOT_SYMBOLS.length; i += 1) {
        r -= SLOT_WEIGHTS[i];
        if (r < 0) return i;
    }
    return SLOT_SYMBOLS.length - 1;
}
// Base three-of-a-kind pays (index-aligned to SLOT_SYMBOLS); pairs pay 1.5x.
const SLOT_TRIPLE_BASE = [5, 5, 5, 8, 10, 20, 50];
const SLOT_TRIPLE = (() => {
    // Probability of each exact triple and of "any pair" under the weighted reels.
    const total = SLOT_WEIGHTS.reduce((a, b) => a + b, 0);
    const probs = SLOT_WEIGHTS.map((w) => w / total);
    const tripleProb = probs.map((p) => p * p * p);
    let pairProb = 0;
    for (let a = 0; a < 7; a += 1) {
        for (let b = 0; b < 7; b += 1) {
            for (let c = 0; c < 7; c += 1) {
                const matches = (a === b ? 1 : 0) + (b === c ? 1 : 0) + (a === c ? 1 : 0);
                if (matches === 1) pairProb += probs[a] * probs[b] * probs[c];
            }
        }
    }
    // Pairs pay a fixed 1.5x; scale the three-of-a-kind pays so the TOTAL RTP is 99%.
    const pairReturn = pairProb * 1.5;
    const tripleEV = tripleProb.reduce((s, p, i) => s + p * SLOT_TRIPLE_BASE[i], 0);
    const scale = tripleEV > 0 ? (EDGE_KEEP - pairReturn) / tripleEV : 1;
    return SLOT_TRIPLE_BASE.map((m) => Math.max(1, round(m * scale)));
})();
function playSlots(fair, params, nonce, serverSeed) {
    const stream = fairStream(serverSeed, nonce, 3);
    const idx = stream.map(pickWeighted);
    const reels = idx.map((i) => SLOT_SYMBOLS[i]);
    const [a, b, c] = idx;
    let multiplier = 0;
    if (a === b && b === c) multiplier = SLOT_TRIPLE[a];
    else if (a === b || b === c || a === c) multiplier = 1.5;
    const win = multiplier > 0;
    return { win, reels, multiplier, payout: win ? multiplier : 0 };
}

const ROULETTE_RED = new Set([1, 3, 5, 7, 9, 12, 14, 16, 18, 19, 21, 23, 25, 27, 30, 32, 34, 36]);
const ROULETTE_NUMBER = round(EDGE_KEEP * 37); // 36.63 (P = 1/37)
const ROULETTE_EVEN = round((EDGE_KEEP * 37) / 18); // 2.04 (P = 18/37, the zero loses)
function playRoulette(fair, params) {
    const pick = String(params.pick || '').toLowerCase();
    const spin = Math.floor(fair * 37);
    let win = false;
    let multiplier = 0;
    if (pick === 'number') {
        const number = Number(params.number);
        if (!Number.isInteger(number) || number < 0 || number > 36) return { error: 'Pick a number 0-36.' };
        win = spin === number;
        multiplier = ROULETTE_NUMBER;
        return { win, spin, pick, number, multiplier, payout: win ? multiplier : 0 };
    }
    if (pick === 'color') {
        const color = String(params.color || '').toLowerCase();
        if (color !== 'red' && color !== 'black') return { error: 'Choose red or black.' };
        win = spin !== 0 && ((color === 'red') === ROULETTE_RED.has(spin));
        multiplier = ROULETTE_EVEN;
        return { win, spin, pick, color, multiplier, payout: win ? multiplier : 0 };
    }
    if (pick === 'parity') {
        const parity = String(params.parity || '').toLowerCase();
        if (parity !== 'even' && parity !== 'odd') return { error: 'Choose even or odd.' };
        win = spin !== 0 && ((parity === 'even') === (spin % 2 === 0));
        multiplier = ROULETTE_EVEN;
        return { win, spin, pick, parity, multiplier, payout: win ? multiplier : 0 };
    }
    return { error: 'Unknown roulette pick.' };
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

// ------------------------------------------------------------------ play

async function playGame(userId, { game, bet, params = {}, clientSeed, commitId }) {
    const config = GAMES[game];
    if (!config) return { error: 'Unknown game.' };
    const wager = Number(bet);
    if (!Number.isFinite(wager) || wager < config.min || wager > config.max) {
        return { error: `Bet must be between $${config.min} and $${config.max}.` };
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
            serverSeed = crypto.randomBytes(32).toString('hex');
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
        else result = { error: 'Unknown game.' };

        if (result.error) {
            await client.query('ROLLBACK');
            return result;
        }

        const payout = round(wager * result.payout);
        const net = round(payout - wager);

        const debit = await client.query(
            'UPDATE users SET balance = balance - $1 WHERE id = $2 AND balance >= $1 RETURNING balance',
            [wager, userId]
        );
        if (!debit.rows.length) {
            await client.query('ROLLBACK');
            return { error: 'Insufficient balance.' };
        }
        let balance = Number(debit.rows[0].balance);
        if (payout > 0) {
            const credit = await client.query(
                'UPDATE users SET balance = balance + $1 WHERE id = $2 RETURNING balance',
                [payout, userId]
            );
            balance = Number(credit.rows[0].balance);
        }
        const insertResult = await client.query(
            `INSERT INTO casino_bets
                (user_id, game, bet, payout, multiplier, win, detail, server_seed, server_seed_hash, client_seed, nonce)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
             RETURNING bet_number`,
            [userId, game, wager, payout, result.multiplier, result.win, JSON.stringify(result),
                serverSeed, serverSeedHash, finalClientSeed, nonce]
        );
        const betNumber = insertResult.rows[0].bet_number;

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
            multiplier: result.multiplier,
            balance: round(balance),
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
async function createCommit(userId, clientSeed) {
    const serverSeed = crypto.randomBytes(32).toString('hex');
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

module.exports = { playGame, createCommit, betByNumber, history, GAMES };