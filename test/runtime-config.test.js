'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const runtimeConfig = require('../src/services/runtimeConfig');

test('runtime config lists all 18 Originals with display names and no raw slugs as names', () => {
    const config = runtimeConfig.buildConfig(1234567890);
    assert.equal(config.games.length, 18);
    const slugs = new Set(config.games.map((g) => g.slug));
    for (const slug of ['cross_road', 'rps', 'dice', 'coinflip', 'crash', 'wheel', 'roulette', 'auto_roulette', 'plinko', 'limbo', 'keno', 'blackjack', 'baccarat', 'dragon_tiger', 'sic_bo', 'slots_outlaw']) {
        assert.ok(slugs.has(slug), `missing game ${slug}`);
    }
    for (const game of config.games) {
        assert.ok(!/[_]/.test(game.displayName), `${game.slug} has a raw-looking display name`);
    }
    assert.equal(config.games.find((g) => g.slug === 'rps').displayName, 'Rock Paper Scissors');
    assert.equal(config.games.find((g) => g.slug === 'dragon_tiger').displayName, 'Dragon Tiger');
});

test('runtime config carries economics, assets, flags and ETag caching', () => {
    const config = runtimeConfig.buildConfig(1234567890);
    assert.equal(config.economics.houseEdgeBps, 100);
    assert.equal(config.economics.rtpBps, 9900);
    assert.equal(config.economics.minBetUsdCents, 10);
    assert.ok(Array.isArray(config.assets) && config.assets.length >= 10);
    const sol = config.assets.find((a) => a.symbol === 'SOL');
    assert.equal(sol.networks[0].walletConnectType, 'solana');
    assert.equal(sol.networks[0].addressFormat, 'base58');
    const eth = config.assets.find((a) => a.symbol === 'ETH');
    assert.equal(eth.networks[0].walletConnectType, 'evm');
    assert.equal(eth.networks[0].addressFormat, 'evm_hex');
    assert.equal(config.features.ENABLE_AUTOBET, true);

    const first = runtimeConfig.getPublicConfig();
    const second = runtimeConfig.getPublicConfig();
    assert.equal(first.etag, second.etag);
    assert.ok(first.etag.startsWith('"') && first.etag.endsWith('"'));
    assert.doesNotThrow(() => JSON.parse(first.body));
});
