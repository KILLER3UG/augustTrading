import test from 'node:test';
import assert from 'node:assert/strict';
import { describeLevelDistance, formatLevel } from '../src/utils/verdictLevels';

test('a plain number is grouped at the house precision', () => {
    assert.equal(formatLevel('84210.5'), '84,210.50');
    assert.equal(formatLevel('$83,100'), '83,100.00');
    assert.equal(formatLevel('1234567'), '1,234,567.00');
});

// A six-decimal cap printed both of these as 0.000012: an entry equal to its stop.
test('a sub-cent level keeps every digit the plan wrote', () => {
    assert.equal(formatLevel('0.00001234'), '0.00001234');
    assert.equal(formatLevel('0.00001180'), '0.00001180');
    assert.equal(formatLevel(0.0000001), '1e-7');
});

test('a zone or an annotated level is shown as the plan wrote it', () => {
    assert.equal(formatLevel('84,200 - 84,300'), '84,200 - 84,300');
    assert.equal(formatLevel('94500 4h'), '94500 4h');
    assert.equal(formatLevel('1,23'), '1,23');
});

test('a missing level is a dash', () => {
    for (const none of [undefined, null, '', '  ']) assert.equal(formatLevel(none), '—');
});

test('a level reads as its signed percent from entry', () => {
    assert.equal(describeLevelDistance('Long', 84000, 83000, 'stop'), '−1.19%');
    assert.equal(describeLevelDistance('Long', 84000, 88000, 'target'), '+4.76%');
    assert.equal(describeLevelDistance('Short', 84000, 85000, 'stop'), '+1.19%');
    assert.equal(describeLevelDistance('Short', 84000, 80000, 'target'), '−4.76%');
});

test('a scalp stop and a very cheap coin keep a readable distance', () => {
    assert.equal(describeLevelDistance('Long', 64100, 64074, 'stop'), '−0.04%');
    assert.equal(describeLevelDistance('Long', 0.00001234, 0.0000118, 'stop'), '−4.38%');
    // Two decimals would print this one as "−0.00%", which reads as no distance.
    assert.equal(describeLevelDistance('Long', 64100, 64099, 'stop'), 'under 0.01%');
});

// A bare "+1.19%" beside a Long's stop looks like an ordinary number.
test('a level on the wrong side of entry says so', () => {
    assert.equal(describeLevelDistance('Long', 84000, 85000, 'stop'), 'wrong side');
    assert.equal(describeLevelDistance('Long', 84000, 80000, 'target'), 'wrong side');
    assert.equal(describeLevelDistance('Short', 84000, 83000, 'stop'), 'wrong side');
    assert.equal(describeLevelDistance('Short', 84000, 88000, 'target'), 'wrong side');
});

test('a level equal to the entry is named, not given a sign', () => {
    assert.equal(describeLevelDistance('Long', 84000, 84000, 'stop'), 'at entry');
});

test('no distance is printed without a direction and two real prices', () => {
    assert.equal(describeLevelDistance('Neutral', 84000, 83000, 'stop'), null);
    assert.equal(describeLevelDistance(undefined, 84000, 83000, 'stop'), null);
    assert.equal(describeLevelDistance('Long', NaN, 83000, 'stop'), null);
    assert.equal(describeLevelDistance('Long', 84000, NaN, 'target'), null);
    assert.equal(describeLevelDistance('Long', 0, 83000, 'stop'), null);
    assert.equal(describeLevelDistance('Long', 84000, 0, 'stop'), null);
});
