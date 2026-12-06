const crypto = require('crypto');

/**
 * Server seeds are readable, identifiable, and still unpredictable.
 *
 * The format is `HoodBit-<Game>-<HouseEdge>-<random>`. The first three segments say which
 * game produced the round and what edge the payout table carries, which is what a player
 * checking a result needs to see; the random tail is what makes the seed unrepeatable.
 * A fully deterministic `HoodBit-Game-HouseEdge` value would be the same seed for every
 * round, and a seed every player can predict is not a provably-fair seed at all.
 */
const HOUSE_EDGE_PERCENT = 1;

const GAME_NAMES = {
    auto_roulette: 'AutoRoulette',
    baccarat: 'Baccarat',
    blackjack: 'Blackjack',
    candyhood: 'CandyHood',
    coin_flip: 'CoinFlip',
    crash: 'Crash',
    cross_road: 'CrossRoad',
    dice: 'Dice',
    dragon_tiger: 'DragonTiger',
    keno: 'Keno',
    limbo: 'Limbo',
    mines: 'Mines',
    outlaw_hoodies: 'OutlawHoodies',
    plinko: 'Plinko',
    roulette: 'Roulette',
    sic_bo: 'SicBo',
    slots: 'Slots'
};

function gameNameFor(game) {
    const key = String(game || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
    const known = GAME_NAMES[key];
    if (known) return known;
    if (!key) return 'Casino';
    return key
        .split('_')
        .filter(Boolean)
        .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
        .join('');
}

/** A fresh seed for one round. Never reuse the value returned here. */
function createServerSeed(game) {
    return `HoodBit-${gameNameFor(game)}-${HOUSE_EDGE_PERCENT}%-${crypto.randomBytes(16).toString('hex')}`;
}

module.exports = {
    createServerSeed,
    gameNameFor,
    HOUSE_EDGE_PERCENT
};
