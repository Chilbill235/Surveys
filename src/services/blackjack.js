'use strict';

/**
 * Blackjack: a playable single-player shoe.
 *
 * Every other casino game here is a single bet -> one settled result. Blackjack is not:
 * the player hits, stands, doubles and splits after seeing the cards. This module keeps
 * the in-flight hand in `casino_blackjack_hands` so the shoe survives those requests, and
 * writes the settled result to `casino_bets` with the same seed/hash/nonce verification
 * data as every other game.
 *
 * A round can contain several hands after a split. `hands` is the source of truth for a
 * new round; `player`/`dealer` remain as a compact copy of the first hand and the dealer
 * so older rows and the history page keep working.
 *
 * Provable fairness: the whole shoe is shuffled deterministically from the committed
 * server seed and the nonce. The player's actions are stored on the settled round, so the
 * verifier can rebuild the same shoe and replay the same decisions. Nothing about the
 * cards depends on the balance or on when a button was pressed.
 */

const crypto = require('crypto');
const pool = require('../config/db');
const levels = require('./levels');
const limits = require('./casinoLimits');
const { createServerSeed } = require('./serverSeed');
const casinoWallet = require('./casinoWallet');

const EDGE_KEEP = 0.99;
const WIN_MULT = 2 * EDGE_KEEP;          // 1.98
const BLACKJACK_MULT = 2.5 * EDGE_KEEP;  // 2.475
const PUSH_MULT = 1;
const MIN_BET = limits.MIN_BET;
const MAX_BET = limits.MAX_BET;
const MAX_HANDS = 4;
const DECKS = 8;
const SHOE_CARDS = DECKS * 52;

const RANKS = ['2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K', 'A'];
const SUITS = ['\u2660', '\u2665', '\u2666', '\u2663'];

function round(n) { return Math.round(n * 100) / 100; }
function seedHash(serverSeed) { return crypto.createHash('sha256').update(String(serverSeed)).digest('hex'); }
function fairFloat(serverSeed, nonce) {
    const hmac = crypto.createHmac('sha256', serverSeed).update(String(nonce)).digest('hex');
    return parseInt(hmac.slice(0, 8), 16) / 0x100000000;
}
function fairStream(serverSeed, nonce, count) {
    const out = [];
    for (let i = 0; i < count; i += 1) out.push(fairFloat(serverSeed, `${nonce}:${i}`));
    return out;
}

/** A deterministic shoe of decks, drawn by float. Labels are rank+suit, e.g. "10♠". */
function makeShoe(stream, decks = DECKS) {
    const cards = [];
    for (let d = 0; d < decks; d += 1) {
        for (let s = 0; s < 4; s += 1) {
            for (let r = 0; r < 13; r += 1) cards.push(`${RANKS[r]}${SUITS[s]}`);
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

function cardValue(label) {
    const rank = String(label).slice(0, -1);
    if (rank === 'A') return 11;
    if (rank === 'K' || rank === 'Q' || rank === 'J' || rank === '10') return 10;
    return Number(rank);
}

function rankOf(label) { return String(label).slice(0, -1); }

function handTotal(hand) {
    let total = 0;
    let aces = 0;
    for (const card of hand) {
        const value = cardValue(card);
        total += value;
        if (value === 11) aces += 1;
    }
    while (total > 21 && aces > 0) { total -= 10; aces -= 1; }
    return total;
}

function isSoft(hand) {
    let total = 0;
    let aces = 0;
    for (const card of hand) {
        const value = cardValue(card);
        total += value;
        if (value === 11) aces += 1;
    }
    // Soft means an ace is *still* counted as 11 after the reductions. Testing the
    // count before the loop marked A-10-10 as soft when both aces had to drop to 1.
    while (total > 21 && aces > 0) { total -= 10; aces -= 1; }
    return aces > 0 && total <= 21;
}

function isBlackjack(hand) {
    return hand.length === 2 && handTotal(hand) === 21;
}

/** Dealer stands on all 17 (including soft 17). */
function dealerPlay(dealer, shoe) {
    const cards = dealer.slice();
    while (handTotal(cards) < 17) cards.push(shoe.draw());
    return cards;
}

function makeHand(cards, bet, { fromSplit = false, fromSplitAces = false } = {}) {
    return { cards, bet: round(bet), doubled: false, done: false, fromSplit, fromSplitAces };
}

/**
 * Reads the source-of-truth hands from a row. Rows written before splits existed only
 * have `player`, so they are lifted into a one-hand round rather than being orphaned.
 */
function handsFromRow(row) {
    if (Array.isArray(row.hands) && row.hands.length) {
        return row.hands.map((hand) => ({
            cards: Array.isArray(hand.cards) ? hand.cards.slice() : [],
            bet: round(Number(hand.bet) || 0),
            doubled: hand.doubled === true,
            done: hand.done === true,
            fromSplit: hand.fromSplit === true,
            fromSplitAces: hand.fromSplitAces === true
        }));
    }
    return [makeHand(Array.isArray(row.player) ? row.player.slice() : [], Number(row.bet) || 0)];
}

function activeIndexFor(row, hands) {
    const requested = Number.isInteger(Number(row.active_index)) ? Number(row.active_index) : 0;
    if (requested >= 0 && requested < hands.length) return requested;
    const next = hands.findIndex((hand) => !hand.done);
    return next === -1 ? 0 : next;
}

/** Compare a finished hand with the dealer. Split hands are 21, never a natural. */
function settleHand(player, dealer, { naturalAllowed = true } = {}) {
    const p = handTotal(player);
    const d = handTotal(dealer);
    const naturalP = naturalAllowed && isBlackjack(player);
    const naturalD = isBlackjack(dealer);
    let outcome;
    let multiplier;
    if (p > 21) { outcome = 'bust'; multiplier = 0; }
    else if (naturalP && naturalD) { outcome = 'push'; multiplier = PUSH_MULT; }
    else if (naturalP) { outcome = 'blackjack'; multiplier = BLACKJACK_MULT; }
    else if (naturalD) { outcome = 'loss'; multiplier = 0; }
    else if (d > 21) { outcome = 'win'; multiplier = WIN_MULT; }
    else if (p > d) { outcome = 'win'; multiplier = WIN_MULT; }
    else if (p < d) { outcome = 'loss'; multiplier = 0; }
    else { outcome = 'push'; multiplier = PUSH_MULT; }
    return {
        playerTotal: p,
        dealerTotal: d,
        outcome,
        natural: naturalP || (naturalAllowed && naturalD),
        win: multiplier > 1,
        push: multiplier === 1,
        multiplier
    };
}

function totalWagerOf(hands) {
    return round(hands.reduce((sum, hand) => sum + Number(hand.bet || 0), 0));
}

function normalizeHandForClient(hand, active) {
    return {
        cards: hand.cards.slice(),
        bet: round(hand.bet),
        total: handTotal(hand.cards),
        soft: isSoft(hand.cards),
        doubled: hand.doubled === true,
        done: hand.done === true,
        active,
        fromSplit: hand.fromSplit === true,
        blackjack: !hand.fromSplit && isBlackjack(hand.cards)
    };
}

function ongoing(handId, row, walletState, hands, dealer, activeIndex, extra = {}) {
    const active = hands[activeIndex] || hands[0];
    const total = handTotal(active.cards);
    const cash = round(walletState.cashBalance);
    const available = round(walletState.fiatBalance);
    const sameRank = active.cards.length === 2 && rankOf(active.cards[0]) === rankOf(active.cards[1]);
    const canSplit = !active.done
        && sameRank
        && hands.length < MAX_HANDS
        && !(rankOf(active.cards[0]) === 'A' && hands.length > 1)
        && available >= active.bet;
    return {
        handId,
        status: 'player',
        active: true,
        bet: totalWagerOf(hands),
        balance: cash,
        playBalance: available,
        currency: walletState.currency,
        currencyBalance: walletState.coinBalance,
        currencyFiatBalance: walletState.fiatBalance,
        player: active.cards.slice(),
        dealer: [dealer[0]],
        dealerHidden: dealer.length > 1,
        playerTotal: total,
        dealerTotal: handTotal([dealer[0]]),
        hands: hands.map((hand, index) => normalizeHandForClient(hand, index === activeIndex)),
        activeIndex,
        activeHandTotal: total,
        canDouble: !active.done && active.cards.length === 2 && available >= active.bet,
        canHit: !active.done && total < 21,
        canStand: !active.done,
        canSplit,
        actions: Array.isArray(row.actions) ? row.actions.slice() : [],
        ...extra
    };
}

/**
 * Writes the settled round: credit the total return, record it in `casino_bets`, and mark
 * every hand settled. Runs inside the caller's transaction.
 */
async function finalize(client, o) {
    const settledHands = o.hands.map((hand) => {
        const result = settleHand(hand.cards, o.dealer, { naturalAllowed: !hand.fromSplit });
        const handPayout = round(hand.bet * result.multiplier);
        return {
            cards: hand.cards.slice(),
            bet: round(hand.bet),
            doubled: hand.doubled === true,
            fromSplit: hand.fromSplit === true,
            total: result.playerTotal,
            outcome: result.outcome,
            natural: result.natural,
            win: result.win,
            push: result.push,
            multiplier: result.multiplier,
            payout: handPayout
        };
    });
    const totalWager = totalWagerOf(settledHands);
    const uncappedPayout = round(settledHands.reduce((sum, hand) => sum + hand.payout, 0));
    const payout = limits.capWin(uncappedPayout);
    const capped = payout < uncappedPayout;
    const net = round(payout - totalWager);
    const won = net > 0;
    const push = net === 0;
    const paidMultiplier = totalWager > 0 ? round(payout / totalWager) : 0;
    const coinRate = Number(o.coinRate) || 1;

    let walletState = o.walletState;
    let coinPayout = 0;
    if (payout > 0) {
        coinPayout = casinoWallet.roundCoin(payout * coinRate);
        walletState = await casinoWallet.credit(client, o.userId, o.currency, payout, coinRate);
    }

    const detail = {
        player: o.hands[0]?.cards || [],
        dealer: o.dealer,
        hands: settledHands,
        actions: o.actions,
        playerTotal: settledHands[0]?.total || 0,
        dealerTotal: handTotal(o.dealer),
        outcome: settledHands.length === 1 ? settledHands[0].outcome : (won ? 'win' : push ? 'push' : 'loss'),
        natural: settledHands.some((hand) => hand.natural),
        ...(capped ? { capped: true, maxWin: limits.MAX_WIN, uncappedPayout } : {})
    };

    const insert = await client.query(
        `INSERT INTO casino_bets
            (user_id, game, bet, payout, multiplier, win, detail, server_seed, server_seed_hash,
             client_seed, nonce, currency, coin_bet, coin_payout)
         VALUES ($1,'blackjack',$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
         RETURNING bet_number`,
        [o.userId, totalWager, payout, paidMultiplier, won, JSON.stringify(detail),
            o.serverSeed, o.serverSeedHash, o.clientSeed, o.nonce,
            o.currency, casinoWallet.roundCoin(totalWager * coinRate), coinPayout]
    );
    const betNumber = insert.rows[0].bet_number;

    // 1 XP per $1 staked, counted once per settled round (doubles and splits included).
    const wagerXp = Math.floor(totalWager);
    await levels.awardXp(
        o.userId,
        levels.XP_SOURCES.WAGER,
        wagerXp,
        `bet:${betNumber}`,
        `Wagered $${Number(totalWager).toFixed(2)} on Blackjack`,
        client,
        Number(totalWager)
    );

    await client.query(
        `UPDATE casino_blackjack_hands
            SET status='settled', player=$1, dealer=$2, hands=$3, actions=$4, deck_index=$5,
                active_index=$6, bet_number=$7, payout=$8, multiplier=$9, win=$10, push=$11,
                total_wager=$12, updated_at=NOW()
          WHERE id=$13`,
        [JSON.stringify(settledHands[0]?.cards || []), JSON.stringify(o.dealer),
            JSON.stringify(settledHands), JSON.stringify(o.actions), o.deckIndex,
            Number.isInteger(o.activeIndex) ? o.activeIndex : 0,
            betNumber, payout, paidMultiplier, won, push, totalWager, o.handId]
    );

    if (o.usedCommitId) {
        await client.query(
            'UPDATE casino_seed_commits SET used_bet_number=$1, revealed_at=NOW() WHERE id=$2',
            [betNumber, o.usedCommitId]
        );
    }

    return {
        handId: o.handId,
        status: 'settled',
        active: false,
        bet: totalWager,
        balance: round(walletState.cashBalance),
        playBalance: round(walletState.fiatBalance),
        currency: walletState.currency,
        currencyBalance: walletState.coinBalance,
        currencyFiatBalance: walletState.fiatBalance,
        coinPayout,
        betNumber,
        player: settledHands[0]?.cards || [],
        dealer: o.dealer,
        hands: settledHands,
        activeIndex: null,
        playerTotal: settledHands[0]?.total || 0,
        dealerTotal: handTotal(o.dealer),
        outcome: detail.outcome,
        natural: detail.natural,
        win: won,
        push,
        multiplier: settledHands.length === 1 ? settledHands[0].multiplier : paidMultiplier,
        payout,
        net,
        actions: o.actions,
        capped,
        maxWin: limits.MAX_WIN,
        verification: {
            serverSeed: o.serverSeed,
            serverSeedHash: o.serverSeedHash,
            clientSeed: o.clientSeed,
            nonce: o.nonce,
            betNumber
        }
    };
}

async function resume(userId) {
    const found = await pool.query(
        `SELECT * FROM casino_blackjack_hands
          WHERE user_id = $1 AND status = 'player'
          ORDER BY id DESC LIMIT 1`,
        [userId]
    );
    if (!found.rows.length) return null;
    const row = found.rows[0];
    const client = await pool.connect();
    try {
        const currency = casinoWallet.normalizeCurrency(row.currency || 'USD') || 'USD';
        const walletState = await casinoWallet.readState(client, userId, currency);
        const hands = handsFromRow(row);
        const dealer = Array.isArray(row.dealer) ? row.dealer : [];
        return ongoing(Number(row.id), row, walletState, hands, dealer, activeIndexFor(row, hands));
    } finally {
        client.release();
    }
}

async function deal(userId, { bet, clientSeed, commitId, currency = 'USD' } = {}) {
    const wager = Number(bet);
    if (!Number.isFinite(wager) || wager < MIN_BET || wager > MAX_BET) {
        return {
            error: `Bet must be between $${MIN_BET} and $${MAX_BET}.`,
            limits: limits.describeLimits()
        };
    }
    const hasCommit = commitId !== undefined && commitId !== null && commitId !== '';
    const commitNumber = hasCommit ? Number(commitId) : null;
    if (hasCommit && (!Number.isInteger(commitNumber) || commitNumber <= 0)) {
        return { error: 'Invalid seed commitment.' };
    }
    const walletCurrency = casinoWallet.normalizeCurrency(currency);
    if (!walletCurrency) return { error: 'That currency is not available for play.' };

    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        // Reloading the page must not abandon a hand and open a second one. If a hand is
        // already live, that hand is what the table shows.
        const existing = await client.query(
            `SELECT * FROM casino_blackjack_hands
              WHERE user_id = $1 AND status = 'player'
              ORDER BY id DESC LIMIT 1 FOR UPDATE`,
            [userId]
        );
        if (existing.rows.length) {
            const row = existing.rows[0];
            const currency = casinoWallet.normalizeCurrency(row.currency || 'USD') || 'USD';
            const walletState = await casinoWallet.readState(client, userId, currency);
            const hands = handsFromRow(row);
            const dealer = Array.isArray(row.dealer) ? row.dealer : [];
            await client.query('COMMIT');
            return ongoing(Number(row.id), row, walletState, hands, dealer, activeIndexFor(row, hands), {
                resumed: true
            });
        }

        let serverSeed;
        let nonce;
        let finalClientSeed;
        let serverSeedHash;
        let usedCommitId = null;

        if (hasCommit) {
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
            serverSeed = createServerSeed('blackjack');
            nonce = crypto.randomBytes(8).toString('hex');
            finalClientSeed = clientSeed && typeof clientSeed === 'string' && clientSeed.length > 0
                ? clientSeed
                : crypto.randomBytes(16).toString('hex');
            serverSeedHash = seedHash(serverSeed);
        }

        const debit = await casinoWallet.debit(client, userId, walletCurrency, wager);
        if (!debit.ok) {
            await client.query('ROLLBACK');
            return { error: debit.error };
        }
        let walletState = debit.state;
        const coinRate = debit.rate;

        const shoe = makeShoe(fairStream(serverSeed, nonce, 48), DECKS);
        const player = [shoe.draw(), shoe.draw()];
        const dealer = [shoe.draw(), shoe.draw()];
        const hands = [makeHand(player, wager)];
        const actions = [];

        const inserted = await client.query(
            `INSERT INTO casino_blackjack_hands
                (user_id, bet, total_wager, server_seed, server_seed_hash, client_seed, nonce,
                 commit_id, deck_index, player, dealer, hands, actions, status, currency, coin_rate, active_index)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'player',$14,$15,0)
             RETURNING id, bet, actions, currency, created_at`,
            [userId, wager, wager, serverSeed, serverSeedHash, finalClientSeed, nonce,
                usedCommitId, 4, JSON.stringify(player), JSON.stringify(dealer),
                JSON.stringify(hands), JSON.stringify(actions), walletCurrency, coinRate]
        );
        const handId = Number(inserted.rows[0].id);

        // A natural ends the round immediately, before the player can act. Both sides are
        // revealed so a player natural against a dealer natural is a push, not a win.
        if (isBlackjack(player) || isBlackjack(dealer)) {
            const settled = await finalize(client, {
                userId, handId, totalWager: wager, serverSeed, serverSeedHash,
                clientSeed: finalClientSeed, nonce, usedCommitId, hands, dealer, actions,
                walletState, currency: walletCurrency, coinRate, deckIndex: 4, activeIndex: 0
            });
            await client.query('COMMIT');
            return settled;
        }

        await client.query('COMMIT');
        return ongoing(handId, { ...inserted.rows[0], actions }, walletState, hands, dealer, 0);
    } catch (error) {
        await client.query('ROLLBACK');
        throw error;
    } finally {
        client.release();
    }
}

async function action(userId, { handId, action: move } = {}) {
    const id = Number(handId);
    if (!Number.isInteger(id) || id <= 0) return { error: 'Invalid hand.' };
    const step = String(move || '').toLowerCase();
    if (!['hit', 'stand', 'double', 'split'].includes(step)) {
        return { error: 'Choose hit, stand, double or split.' };
    }

    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const found = await client.query(
            `SELECT * FROM casino_blackjack_hands
              WHERE id = $1 AND user_id = $2 AND status = 'player'
              FOR UPDATE`,
            [id, userId]
        );
        if (!found.rows.length) {
            await client.query('ROLLBACK');
            return { error: 'That hand is no longer active. Deal a new one.', code: 'hand_closed' };
        }
        const row = found.rows[0];
        const currency = casinoWallet.normalizeCurrency(row.currency || 'USD') || 'USD';
        const coinRate = Number(row.coin_rate) || 1;
        let hands = handsFromRow(row);
        let dealer = Array.isArray(row.dealer) ? row.dealer.slice() : [];
        const actions = Array.isArray(row.actions) ? row.actions.slice() : [];
        let activeIndex = activeIndexFor(row, hands);
        let active = hands[activeIndex];
        const totalBefore = totalWagerOf(hands);

        if (!active || active.done) {
            await client.query('ROLLBACK');
            return { error: 'That hand has finished. Deal a new one.', code: 'hand_closed' };
        }

        // Rebuild the deterministic shoe and fast-forward past every card already drawn.
        // `deck_index` is the total count, not the cards in view, which is what makes a
        // split hand's extra cards reproducible as well.
        const shoe = makeShoe(fairStream(row.server_seed, row.nonce, 48), DECKS);
        let deckIndex = Number(row.deck_index);
        if (!Number.isFinite(deckIndex) || deckIndex < 0) {
            deckIndex = hands.reduce((sum, hand) => sum + hand.cards.length, dealer.length);
        }
        for (let i = 0; i < deckIndex; i += 1) shoe.draw();
        const draw = () => { deckIndex += 1; return shoe.draw(); };

        let walletState = await casinoWallet.readState(client, userId, currency);

        if (step === 'double') {
            if (active.cards.length !== 2) {
                await client.query('ROLLBACK');
                return { error: 'Double is only allowed on your first two cards.' };
            }
            const extra = await casinoWallet.debit(client, userId, currency, active.bet);
            if (!extra.ok) {
                await client.query('ROLLBACK');
                return { error: extra.error || 'Insufficient balance to double.' };
            }
            walletState = extra.state;
            active.bet = round(active.bet * 2);
            active.doubled = true;
            active.cards.push(draw());
            active.done = true;
            actions.push('double');
        } else if (step === 'split') {
            if (active.cards.length !== 2 || rankOf(active.cards[0]) !== rankOf(active.cards[1])) {
                await client.query('ROLLBACK');
                return { error: 'Split is only allowed on two cards of the same rank.' };
            }
            if (hands.length >= MAX_HANDS) {
                await client.query('ROLLBACK');
                return { error: `You can split into at most ${MAX_HANDS} hands.` };
            }
            if (rankOf(active.cards[0]) === 'A' && hands.length > 1) {
                await client.query('ROLLBACK');
                return { error: 'Split aces cannot be split again.' };
            }
            const extra = await casinoWallet.debit(client, userId, currency, active.bet);
            if (!extra.ok) {
                await client.query('ROLLBACK');
                return { error: extra.error || 'Insufficient balance to split.' };
            }
            walletState = extra.state;
            const [firstCard, secondCard] = active.cards;
            const fromSplitAces = rankOf(firstCard) === 'A';
            const first = makeHand([firstCard, draw()], active.bet, { fromSplit: true, fromSplitAces });
            const second = makeHand([secondCard, draw()], active.bet, { fromSplit: true, fromSplitAces });
            // A split ace gets one card and no more; a split hand that makes 21 is done.
            if (fromSplitAces) {
                first.done = true;
                second.done = true;
            } else {
                if (handTotal(first.cards) >= 21) first.done = true;
                if (handTotal(second.cards) >= 21) second.done = true;
            }
            hands.splice(activeIndex, 1, first, second);
            // Leave activeIndex on the first new hand. The shared check below moves on
            // when that hand is already done (a split ace or a split 21).
            actions.push('split');
        } else if (step === 'hit') {
            active.cards.push(draw());
            if (handTotal(active.cards) >= 21) active.done = true;
            actions.push('hit');
        } else {
            active.done = true;
            actions.push('stand');
        }

        // Move to the next hand that still needs a decision. Read the fresh hand at
        // activeIndex: after a split, `active` points at the hand that was replaced,
        // so testing its `.done` skipped a finished split hand and could leave the
        // game waiting on a hand that was already complete.
        if (hands[activeIndex] && hands[activeIndex].done) {
            const next = hands.findIndex((hand, index) => index >= activeIndex && !hand.done);
            if (next !== -1) activeIndex = next;
        }
        const allDone = hands.every((hand) => hand.done);

        if (!allDone) {
            active = hands[activeIndex];
            await client.query(
                `UPDATE casino_blackjack_hands
                    SET player=$1, dealer=$2, hands=$3, actions=$4, deck_index=$5,
                        active_index=$6, total_wager=$7, updated_at=NOW()
                  WHERE id=$8`,
                [JSON.stringify(active.cards), JSON.stringify(dealer), JSON.stringify(hands),
                    JSON.stringify(actions), deckIndex, activeIndex, totalWagerOf(hands), id]
            );
            await client.query('COMMIT');
            return ongoing(id, { ...row, actions }, walletState, hands, dealer, activeIndex);
        }

        // Every hand has finished: the dealer draws once, then each hand is compared.
        dealer = dealerPlay(dealer, shoe);
        deckIndex += dealer.length - (Array.isArray(row.dealer) ? row.dealer.length : 0);
        const settled = await finalize(client, {
            userId, handId: id, totalWager: totalWagerOf(hands),
            serverSeed: row.server_seed,
            serverSeedHash: row.server_seed_hash,
            clientSeed: row.client_seed,
            nonce: row.nonce,
            usedCommitId: row.commit_id ? Number(row.commit_id) : null,
            hands, dealer, actions, walletState, currency, coinRate,
            deckIndex, activeIndex: null
        });
        await client.query('COMMIT');
        return settled;
    } catch (error) {
        await client.query('ROLLBACK');
        throw error;
    } finally {
        client.release();
    }
}

module.exports = {
    deal,
    action,
    resume,
    handTotal,
    isBlackjack,
    makeShoe,
    settleHand,
    MIN_BET,
    MAX_BET
};
