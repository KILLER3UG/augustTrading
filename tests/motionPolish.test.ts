import test from 'node:test';
import assert from 'node:assert/strict';
import { nextRevealLength } from '../src/utils/revealPacing';
import { flipDeltas } from '../src/utils/motion';
import { ARMED_LEVEL_BPS, isLevelArmed } from '../src/utils/levelProximity';

test('the reveal never overshoots and always reaches the end', () => {
    const text = 'Bias stays long above the value area high.';
    let n = 0;
    let guard = 0;
    while (n < text.length && guard++ < 200) {
        const next = nextRevealLength(n, text);
        assert.ok(next > n, 'the reveal must advance');
        assert.ok(next <= text.length);
        n = next;
    }
    assert.equal(n, text.length);
    assert.equal(nextRevealLength(text.length, text), text.length);
});

test('the reveal snaps forward to whole words', () => {
    const text = 'liquidity sweep then reclaim';
    // From 0 the base step lands mid-"liquidity"; it must finish the word.
    assert.equal(nextRevealLength(0, text), 'liquidity'.length);
    // A word longer than the snap window is not waited for.
    const long = `${'x'.repeat(40)} tail`;
    assert.ok(nextRevealLength(0, long) < 40);
});

test('a large backlog eases in over several ticks, not one', () => {
    const text = 'a '.repeat(1000);
    const first = nextRevealLength(0, text);
    assert.ok(first < text.length / 4, `revealed ${first} of ${text.length} in one tick`);
});

test('flipDeltas inverts only rows that moved and existed before', () => {
    const before = new Map([['a', { top: 0, left: 0 }], ['b', { top: 30, left: 0 }], ['gone', { top: 60, left: 0 }]]);
    const after = new Map([['b', { top: 0, left: 0 }], ['a', { top: 30, left: 0 }], ['new', { top: 60, left: 0 }]]);
    const d = flipDeltas(before, after);
    assert.deepEqual(d.get('a'), { dx: 0, dy: -30 });
    assert.deepEqual(d.get('b'), { dx: 0, dy: 30 });
    assert.equal(d.has('gone'), false);
    assert.equal(d.has('new'), false);
    assert.equal(flipDeltas(new Map([['s', { top: 10, left: 0 }]]), new Map([['s', { top: 10.4, left: 0 }]])).size, 0);
    assert.equal(flipDeltas(new Map([['f', { top: 0, left: 0 }]]), new Map([['f', { top: 5000, left: 0 }]])).size, 0);
});

test('a level is armed only inside the bps band, and never without a mark', () => {
    assert.equal(ARMED_LEVEL_BPS, 15);
    assert.equal(isLevelArmed(100.1, 100), true);   // 10 bps
    assert.equal(isLevelArmed(100.15, 100), true);  // 15 bps, inclusive
    assert.equal(isLevelArmed(100.3, 100), false);  // 30 bps
    assert.equal(isLevelArmed(99.9, 100), true);
    assert.equal(isLevelArmed(100, null), false);
    assert.equal(isLevelArmed(100, Number.NaN), false);
    assert.equal(isLevelArmed(0, 100), false);
});
