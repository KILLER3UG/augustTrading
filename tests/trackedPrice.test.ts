import assert from 'node:assert/strict';
import test from 'node:test';
import { trackedPrice } from '../src/utils/trackingLabels';

test('a cheap coin keeps its price in the journal', () => {
    assert.equal(trackedPrice(0.00001234), (0.00001234).toLocaleString(undefined, { maximumFractionDigits: 8 }));
    assert.notEqual(trackedPrice(0.00001234), trackedPrice(0));
    assert.notEqual(trackedPrice(0.4512), trackedPrice(0.4534));
});

test('a price from 10 up still has at most two decimals', () => {
    assert.equal(trackedPrice(64250.129), (64250.13).toLocaleString());
});
