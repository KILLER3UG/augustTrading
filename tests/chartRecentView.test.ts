/** Switching timeframe opens on the newest bars, whatever was on screen before. */
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { recentBarsRange, showRecentBars } from '../src/components/trade/chartRecentView';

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
    showRecentBars(scale, 500);
    assert.deepEqual(set, { from: 395, to: 502 });
    showRecentBars(undefined, 500);
    showRecentBars({}, 0);
});
