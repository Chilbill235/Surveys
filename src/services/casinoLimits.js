'use strict';

/**
 * The table limits every casino game shares.
 *
 * These used to be written inside each service -- 0.1/1000 in the originals engine, in
 * blackjack, and in auto roulette -- so "raise the max bet" was three edits and a client
 * change, and the three could disagree without anything reporting it. One module is the
 * single answer to "what may be staked", read by the server that enforces it and by the
 * page that has to show the same number.
 *
 * `MAX_WIN` is a cap on a *single settled round*, applied to the payout after the game's
 * multiplier. It is not a withdrawal limit and not a balance limit: it stops a 36x roulette
 * number on a $5,000 bet from crediting $180,000, which is a payout no house needs to
 * discover it offered. When the cap bites the round records that it did, so a receipt and a
 * fairness replay can both explain the difference between the multiplier and the money.
 */

const MIN_BET = 0.1;
const MAX_BET = 25000;
const MAX_WIN = 250000;

/** Money, to the cent. Kept here so every cap and every payout rounds the same way. */
function roundMoney(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return 0;
    return Math.round(n * 100) / 100;
}

/** A payout after the per-round win cap. */
function capWin(payout) {
    const amount = roundMoney(payout);
    return amount > MAX_WIN ? MAX_WIN : amount;
}

/** Whether `payout` would have paid more than the cap. */
function isCapped(payout) {
    return roundMoney(payout) > MAX_WIN;
}

/** The limits as the client renders them, so the page cannot hardcode a different number. */
function describeLimits() {
    return { minBet: MIN_BET, maxBet: MAX_BET, maxWin: MAX_WIN };
}

module.exports = {
    MIN_BET,
    MAX_BET,
    MAX_WIN,
    roundMoney,
    capWin,
    isCapped,
    describeLimits
};
