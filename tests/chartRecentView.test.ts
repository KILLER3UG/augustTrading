/** Switching timeframe opens on the newest bars, whatever was on screen before. */
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { openOnRecentBars, recentBarsRange } from '../src/components/trade/chartRecentView';

it('the view ends at the newest bar and fills the width', () => {
    assert.deepEqual(recentBarsRange(500, 600), { from: 395, to: 502 });
});

it('the range left on screen by the old timeframe is never read', () => {
    let set: { from: number; to: number } | null = null;
    const scale = {
        width: () => 600,
        getVisibleLogicalRange: () => { throw new Error('the old view was read'); },
        setVisibleLogicalRange: (range: { from: number; to: number }) => { set = range; },
    };
    openOnRecentBars(scale, () => 500);
    assert.deepEqual(set, { from: 395, to: 502 });
    openOnRecentBars(undefined, () => 500);
    openOnRecentBars({}, () => 0);
});

/** A chart the trader can hide and show: it has no width while hidden. */
const hiddenScale = () => {
    const listeners = new Set<() => void>();
    const applied: Array<{ from: number; to: number }> = [];
    let width = 0;
    return {
        applied,
        listeners,
        resize: (px: number) => { width = px; for (const fn of [...listeners]) fn(); },
        scale: {
            width: () => width,
            setVisibleLogicalRange: (range: { from: number; to: number }) => { applied.push(range); },
            subscribeSizeChange: (fn: () => void) => { listeners.add(fn); },
            unsubscribeSizeChange: (fn: () => void) => { listeners.delete(fn); },
        },
    };
};

it('a chart loaded behind the Chat page waits for its width, then opens on the bars it has by then', () => {
    const { scale, applied, listeners, resize } = hiddenScale();
    let bars = 1000;
    openOnRecentBars(scale, () => bars);
    assert.deepEqual(applied, [], 'a range set at width 0 squeezes every candle to the thinnest size');
    resize(0);
    assert.deepEqual(applied, []);
    bars = 1003;
    resize(870);
    assert.deepEqual(applied, [recentBarsRange(1003, 870)]);
    resize(500);
    assert.equal(applied.length, 1, 'a later resize keeps the trader\'s own zoom');
    assert.equal(listeners.size, 0);
});

it('a load that is replaced before the chart is shown never moves the view', () => {
    const { scale, applied, listeners, resize } = hiddenScale();
    const stop = openOnRecentBars(scale, () => 1000);
    stop?.();
    resize(870);
    assert.deepEqual(applied, []);
    assert.equal(listeners.size, 0);
});

// The defect this pins: the caller said whether a load was the first one, so when
// the first download failed the retry never opened the view, and the chart sat on
// its oldest bar looking empty.
it('any load that succeeds first opens the view, a retry included', () => {
    const chart = readFileSync(new URL('../src/components/trade/TradingChart.tsx', import.meta.url), 'utf8');
    const load = chart.slice(chart.indexOf('const load = async ('), chart.indexOf('void load(fittedViewRef.current'));
    assert.match(load, /if \(fittedViewRef\.current !== view\) \{ fittedViewRef\.current = view; setLoadSeq\(/);
    assert.equal(chart.match(/setLoadSeq\(/g)?.length, 1, 'one place opens the view');
});
