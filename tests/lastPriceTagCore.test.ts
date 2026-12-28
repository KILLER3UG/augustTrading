import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { nextLastPriceTag } from '../src/utils/lastPriceTagCore';

const bar = { time: 100, open: 10, close: 12 };

test('the tag carries the bar it was placed for', () => {
    assert.deepEqual(nextLastPriceTag(null, bar, 40), { y: 40, price: 12, up: true, barTime: 100 });
});

test('a pan within a pixel keeps the same state, so the chart does not re-render', () => {
    const prev = nextLastPriceTag(null, bar, 40);
    assert.equal(nextLastPriceTag(prev, bar, 40.6), prev);
});

test('the same price at a new height moves the tag (a rescale with no tick)', () => {
    const prev = nextLastPriceTag(null, bar, 40);
    assert.equal(nextLastPriceTag(prev, bar, 90)?.y, 90);
});

test('a new bar at the same close restarts the countdown and recolours the tag', () => {
    const prev = nextLastPriceTag(null, bar, 40);
    const next = nextLastPriceTag(prev, { time: 200, open: 13, close: 12 }, 40);
    assert.equal(next?.barTime, 200);
    assert.equal(next?.up, false);
});

test('a price the chart cannot place drops the tag instead of leaving it behind', () => {
    const prev = nextLastPriceTag(null, bar, 40);
    assert.equal(nextLastPriceTag(prev, bar, null), null);
    assert.equal(nextLastPriceTag(prev, undefined, 40), null);
    assert.equal(nextLastPriceTag(prev, bar, Number.NaN), null);
});

// The tag must be placed before any early return, or it would follow a pan but not the price.
test('the last-price effect places the tag before any early return, and a resize places it too', () => {
    const read = (name: string): string => readFileSync(new URL(`../src/components/trade/chart/hooks/${name}`, import.meta.url), 'utf8');
    const lines = read('useLevelLines.ts');
    const effect = lines.slice(lines.indexOf('/** The dotted last-price line'));
    const sync = effect.indexOf('syncLastTag();');
    assert.ok(sync > 0 && sync < effect.indexOf('applyOptions(opts); return;'));
    const overlay = read('useOverlayPaint.ts');
    assert.match(overlay, /const handler = \(\): void => \{ scheduleRepaint\(\); syncLastTag\(\); \};/);
    assert.match(overlay, /new ResizeObserver\(handler\)/);
});
