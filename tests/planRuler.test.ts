import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planRuler } from '../src/utils/planRuler';
import { parsePrice } from '../src/utils/parsePrice';

test('a long reads stop to target, with the entry placed to scale', () => {
    const r = planRuler('Long', 110, 100, 140);
    assert.deepEqual(r?.order, ['stop', 'entry', 'target']);
    assert.equal(r?.entryPct, 25);
    assert.deepEqual(r?.ticks, [50, 75, 100]);
});

test('a short is the same plan mirrored, still low price on the left', () => {
    const r = planRuler('Short', 130, 140, 100);
    assert.deepEqual(r?.order, ['target', 'entry', 'stop']);
    assert.equal(r?.entryPct, 75);
    assert.deepEqual(r?.ticks, [50, 25, 0]);
});

test('a partial R gets no tick, and too many to count get none', () => {
    assert.equal(planRuler('Long', 110, 100, 135)?.ticks.length, 2);
    assert.deepEqual(planRuler('Long', 101, 100, 140)?.ticks, []);
});

test('a plan that cannot be drawn honestly is not drawn', () => {
    assert.equal(planRuler('Long', 110, 120, 140), null, 'stop above a long entry');
    assert.equal(planRuler('Short', 110, 100, 90), null, 'stop below a short entry');
    assert.equal(planRuler('Long', 110, 110, 140), null, 'no risk to measure');
    assert.equal(planRuler('Long', NaN, 100, 140), null);
    assert.equal(planRuler('Neutral', 110, 100, 140), null);
});

test('an entry zone is drawn from its middle, whichever dash it was written with', () => {
    for (const zone of ['100-102', '100 – 102', '100–102', '100—102', '100 to 102']) assert.equal(parsePrice(zone), 101, zone);
    assert.equal(parsePrice('94500 – 4h'), 94500, 'a timeframe is not the far side of a zone');
    assert.equal(planRuler('Long', parsePrice('100–102'), 98, 110)?.ticks.length, 3);
});
