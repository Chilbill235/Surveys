const test = require('node:test');
const assert = require('node:assert/strict');
const { depositLifecycleStage } = require('../src/services/depositCredit');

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
