const test = require('node:test');
const assert = require('node:assert/strict');
const { depositLifecycleStage, incrementalCreditAmount } = require('../src/services/depositCredit');

test('zero-valued provider callbacks are not deposit detections', () => {
    assert.equal(depositLifecycleStage('waiting', { actually_paid: 0 }), null);
    assert.equal(depositLifecycleStage('confirming', { actually_paid: '0' }), null);
    assert.equal(depositLifecycleStage('confirming', {}), null);
});

test('a positive confirming callback is detected, not confirmed', () => {
    assert.equal(depositLifecycleStage('confirming', { actually_paid: '0.005' }), 'detected');
    assert.equal(depositLifecycleStage('partially_paid', { actually_paid: '0.002' }), 'detected');
});

test('on-chain provider states are the chain-confirmed stage', () => {
    assert.equal(depositLifecycleStage('confirmed', { actually_paid: '0.005' }), 'chain_confirmed');
    assert.equal(depositLifecycleStage('sending', { actually_paid: '0.005' }), 'chain_confirmed');
});

test('finished is the credit event, not a progress stage', () => {
    assert.equal(depositLifecycleStage('finished', { actually_paid: '0.005' }), null);
    assert.equal(depositLifecycleStage('failed', { actually_paid: '0.005' }), null);
});

test('spending is a chain confirmation, not a detection', () => {
    // The provider publishes this status but the app did not know it, so the IPN handler refused
    // it with a 400 and the provider retried it forever. Same stage as `sending`.
    assert.equal(depositLifecycleStage('spending', { actually_paid: '0.005' }), 'chain_confirmed');
});

test('a permanent address credits only what has not been paid out yet', () => {
    assert.equal(incrementalCreditAmount(25, 0), 25);
    // A top-up: the provider reports the cumulative total, so only the increase is credited.
    assert.equal(incrementalCreditAmount(25, 10), 15);
    // A redelivered callback of a total already credited writes nothing.
    assert.equal(incrementalCreditAmount(10, 10), 0);
    // A provider that reports less than before can never claw a balance back.
    assert.equal(incrementalCreditAmount(10, 25), 0);
    // Sub-cent movement is not a new credit.
    assert.equal(incrementalCreditAmount(10.001, 10), 0);
    assert.equal(incrementalCreditAmount('9.999', '9.99'), 0.01);
    // Nothing usable is not a credit, rather than the quote by default.
    assert.equal(incrementalCreditAmount(0, 0), 0);
    assert.equal(incrementalCreditAmount(null, 5), 0);
    assert.equal(incrementalCreditAmount(Number.NaN, 5), 0);
});
