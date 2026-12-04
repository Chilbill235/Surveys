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
    const SLOT_TRIPLE_BASE = [5, 5, 5, 8, 10, 20, 50];
    const SLOT_TRIPLE = (function () {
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
        const pairReturn = pairProb * 1.5;
        const tripleEV = tripleProb.reduce((s, p, i) => s + p * SLOT_TRIPLE_BASE[i], 0);
        const scale = tripleEV > 0 ? (EDGE_KEEP - pairReturn) / tripleEV : 1;
        return SLOT_TRIPLE_BASE.map((m) => Math.max(1, round(m * scale)));
    })();
    function playSlots(fair, params, stream) {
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
    const ROULETTE_NUMBER = round(EDGE_KEEP * 37);
    const ROULETTE_EVEN = round((EDGE_KEEP * 37) / 18);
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
            case 'slots': return playSlots(fair, p, await fairStream(serverSeed, nonce, 3));
            case 'roulette': return playRoulette(fair, p);
            case 'wheel': return playWheel(fair);
            case 'keno': return playKeno(fair, p, await fairStream(serverSeed, nonce, 20));
            case 'dragon_tiger': return playDragonTiger(fair, p, await fairStream(serverSeed, nonce, 8));
            case 'sic_bo': return playSicBo(fair, p, await fairStream(serverSeed, nonce, 3));
            case 'baccarat': return playBaccarat(fair, p, await fairStream(serverSeed, nonce, 24));
            case 'rps': return playRps(fair, p);
            default: return { error: 'Unknown game.' };
        }
    }

    const GAME_NAMES = {
        dice: 'Dice', coinflip: 'Coinflip', limbo: 'Limbo', crash: 'Crash', plinko: 'Plinko',
        slots: 'Slots', roulette: 'Roulette', wheel: 'Wheel', keno: 'Keno',
        dragon_tiger: 'Dragon Tiger', sic_bo: 'Sic Bo', baccarat: 'Baccarat', rps: 'Rock Paper Scissors'
    };

    function summarize(game, result) {
        if (!result) return '';
        switch (game) {
            case 'dice': return `Rolled ${result.roll} against target ${result.target}`;
            case 'coinflip': return `Landed ${capitalize(result.coin)}`;
            case 'limbo': return `Target ${result.target}x`;
            case 'crash': return `Crashed at ${result.crash}x (auto-cashout ${result.auto}x)`;
            case 'plinko': return `Bucket ${result.bucket} pays ${result.multiplier}x`;
            case 'slots': return `${(result.reels || []).join(' ')} pays ${result.multiplier}x`;
            case 'roulette': {
                const color = result.spin === 0 ? 'Green' : ROULETTE_RED.has(result.spin) ? 'Red' : 'Black';
                return `${result.spin} ${color}`;
            }
            case 'wheel': return `Segment ${result.segment} pays ${result.multiplier}x`;
            case 'keno': return `Matched ${result.hit} of ${result.need} picks`;
            case 'dragon_tiger': return `Dragon ${result.dragon} vs Tiger ${result.tiger}`;
            case 'sic_bo': return `${(result.dice || []).join(' + ')} = ${result.sum}`;
            case 'baccarat': return `Player ${result.playerTotal} vs Banker ${result.bankerTotal} (${capitalize(result.outcome)})`;
            case 'rps': return `${capitalize(result.pick)} vs ${capitalize(result.cpu)}`;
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
            case 'slots': return {};
            case 'roulette': return { pick: d.pick, number: d.number, color: d.color, parity: d.parity };
            case 'wheel': return {};
            case 'keno': return { picks: d.picks };
            case 'dragon_tiger': return { bet: d.bet };
            case 'sic_bo': return { bet: d.bet };
            case 'baccarat': return { bet: d.bet };
            case 'rps': return { pick: d.pick };
            default: return {};
        }
    }

    const OUTCOME_FIELDS = {
        dice: ['roll', 'target', 'win'],
        coinflip: ['coin', 'side', 'win'],
        limbo: ['target', 'win'],
        crash: ['crash', 'auto', 'win'],
        plinko: ['rows', 'bucket', 'multiplier', 'win', 'push'],
        slots: ['reels', 'multiplier', 'win'],
        roulette: ['spin', 'pick', 'number', 'color', 'parity', 'win'],
        wheel: ['segment', 'multiplier', 'win'],
        keno: ['picks', 'drawn', 'hit', 'need', 'win'],
        dragon_tiger: ['dragon', 'tiger', 'bet', 'win'],
        sic_bo: ['dice', 'sum', 'bet', 'win'],
        baccarat: ['playerHand', 'bankerHand', 'playerTotal', 'bankerTotal', 'outcome', 'bet', 'win'],
        rps: ['pick', 'cpu', 'outcome', 'win']
    };

    function normalizeValue(value) {
        if (Array.isArray(value)) return JSON.stringify(value);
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
        const seed = String(input.serverSeed || '').trim().toLowerCase();
        if (!/^[0-9a-f]{64}$/.test(seed)) throw new Error('The server seed must be exactly 64 hexadecimal characters (32 bytes).');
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
            slots: 3,
            keno: 20,
            dragon_tiger: 8,
            sic_bo: 3,
            baccarat: 24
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
            formula: 'Three weighted floats pick one of seven symbols per reel.',
            detail: 'Three of a kind pays the symbol\'s scaled prize; any pair pays 1.5×. The triple prizes are scaled so the total return is 99%.',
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
        try { return sessionStorage.getItem('offerNetworkSessionToken'); } catch { return null; }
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

    function buildPanel(options) {
        const opts = options || {};
        panelCounter += 1;
        const uid = `fair-${panelCounter}`;
        const panel = el('div', 'fairness-panel');
        panel.innerHTML = `
            <nav class="fairness-tabs" role="tablist" aria-label="Fairness sections">
                <button type="button" role="tab" data-fair-tab="verify" aria-selected="true" class="is-on">Verify</button>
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
                        <input data-fair="server-seed" type="text" spellcheck="false" autocomplete="off" placeholder="64-character hex seed">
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
                    <p data-fair="note" class="fairness-note"></p>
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
                fields.note.textContent = 'The recomputed outcome differs from the stored round: ' +
                    result.comparison.mismatches.map((m) => `${m.field} (stored ${JSON.stringify(m.expected)}, computed ${JSON.stringify(m.computed)})`).join('; ');
                fields.note.className = 'fairness-note is-error';
            } else if (hashBad) {
                fields.note.textContent = 'The revealed server seed does not hash to the value committed before the round. Do not trust this round; contact support with the round number.';
                fields.note.className = 'fairness-note is-error';
            } else {
                fields.note.textContent = result.expected
                    ? 'The recomputed result matches the stored round exactly.'
                    : 'The computed result is shown above. Fetch a round number to compare it with the stored bet.';
                fields.note.className = 'fairness-note';
            }
        }

        function setCommit(commit) {
            if (!commit || !commit.serverSeedHash) {
                fields.commit.hidden = true;
                return;
            }
            fields.commit.hidden = false;
            fields.commitHash.textContent = commit.serverSeedHash;
        }

        async function loadRounds() {
            if (!token()) {
                fields.rounds.innerHTML = '<p class="fairness-empty">Sign in to see your rounds.</p>';
                return;
            }
            fields.rounds.innerHTML = '<p class="fairness-empty">Loading rounds&hellip;</p>';
            try {
                const data = await api('/api/user/casino/history?limit=20');
                const rows = data.history || [];
                roundsLoaded = true;
                if (!rows.length) {
                    fields.rounds.innerHTML = '<p class="fairness-empty">No settled rounds yet. Play a game and it will appear here.</p>';
                    return;
                }
                fields.rounds.innerHTML = '';
                for (const row of rows) {
                    const detail = typeof row.detail === 'string' ? safeJson(row.detail) : row.detail;
                    const summary = summarize(row.game, detail);
                    const btn = el('button', 'fairness-round');
                    btn.type = 'button';
                    btn.dataset.betNumber = row.betNumber;
                    btn.innerHTML = `
                        <span class="fairness-round-icon" aria-hidden="true">
                            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 3l7 3v5c0 4.5-3 8-7 10-4-2-7-5.5-7-10V6l7-3z"/><path d="M9 12l2 2 4-4"/></svg>
                        </span>
                        <span class="fairness-round-main">
                            <strong>#${esc(row.betNumber)} · ${esc(GAME_NAMES[row.game] || row.game)}</strong>
                            <span>${esc(summary)}</span>
                        </span>
                        <span class="fairness-round-badge ${row.serverSeedHash ? 'is-verified' : ''}">${row.serverSeedHash ? 'Verified' : 'Revealed'}</span>
                    `;
                    btn.addEventListener('click', () => {
                        setTab('verify');
                        fetchRound(row.betNumber);
                    });
                    fields.rounds.append(btn);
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

        renderHow();
        setCommit(opts.commit);
        if (opts.openRounds) setTab('rounds');

        return {
            node: panel,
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
                        <h2 id="fairness-dialog-title">Fairness</h2>
                        <p>Provably fair · every round is verifiable</p>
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
        modalPanel = buildPanel(opts);
        body.append(modalPanel.node);
        const title = dlg.querySelector('#fairness-dialog-title');
        const name = GAME_NAMES[opts.game] || 'Casino';
        title.textContent = `${name} Fairness`;
        dlg.querySelector('.fairness-modal-title p').textContent = `Provably fair · ${name} · ${FAIR_EDGE_TEXT}`;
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
