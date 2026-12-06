const test = require('node:test');
const assert = require('node:assert/strict');
const { phaseOf, settlePick } = require('../src/services/autoRoulette');

test('green color bets win only on zero at the displayed multiplier', () => {
    assert.deepEqual(settlePick('color', 'green', 0), { win: true, multiplier: 36.63 });
    assert.deepEqual(settlePick('color', 'green', 1), { win: false, multiplier: 0 });
});

test('red and black bets settle against roulette pocket colors', () => {
    assert.deepEqual(settlePick('color', 'red', 1), { win: true, multiplier: 2.04 });
    assert.deepEqual(settlePick('color', 'black', 2), { win: true, multiplier: 2.04 });
    assert.deepEqual(settlePick('color', 'red', 0), { win: false, multiplier: 0 });
});

test('settled rounds never return to betting', () => {
    const row = {
        bet_closes_at: new Date(15000).toISOString(),
        round_ends_at: new Date(23000).toISOString(),
        settled: true
    };

    assert.equal(phaseOf(row, 12000), 'spinning');
    assert.equal(phaseOf(row, 24000), 'ended');
});
