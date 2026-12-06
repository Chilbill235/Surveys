const test = require('node:test');
const assert = require('node:assert/strict');
const { customerNameFor } = require('../src/services/nowPaymentsCustomers');

test('a customer name is stable, short, and not an email', () => {
    assert.equal(customerNameFor(4005), 'hb-4005');
    assert.equal(customerNameFor('4005'), 'hb-4005');
    // The provider caps the name at 30 characters, and the longest id this accepts still fits.
    assert.ok(customerNameFor(Number.MAX_SAFE_INTEGER).length <= 30);
    // Explicitly rejected by the provider, so it must never be produced here.
    assert.equal(customerNameFor(4005).includes('@'), false);
});

test('no customer name is produced for an invalid account id', () => {
    for (const value of [0, -1, 'abc', null, undefined, Number.NaN, 1.5]) {
        assert.equal(customerNameFor(value), null);
    }
});
