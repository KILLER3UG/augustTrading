/**
 * O-162: the prose plausibility check. A local model ran its tools and still
 * wrote "Buy short", a stop on the wrong side and a target 90% below price;
 * nothing on the row said so. The check flags that answer and stays silent on
 * a clean one, on levels for another coin, and on counts that are not prices.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { labelledLevels, plausibilityIssues, plausibilityNotice, PLAUSIBILITY_NOTICE_PREFIX } from '../src/services/trade/replyPlausibility';
import { isHarnessNoticeLine } from '../src/utils/turnStatus';

// The answer lfm3-vl-2b-trading-v4_sft_mm gave on 2026-12-04, mark ≈ 51,240.
const BAD = 'Buy short: entry 52,100.00, stop 51,830.10, target 5,273.75 (1.25:1). Confidence: 0.65';

test('the real bad answer is flagged on direction, geometry and scale', () => {
    const issues = plausibilityIssues({ answer: BAD, mark: 51240, symbol: 'BTCUSDT' });
    assert.equal(issues.length, 3);
    assert.match(issues[0], /buy short/i);
    assert.match(issues.join(' '), /90% below the live price/);
    const notice = plausibilityNotice({ answer: BAD, mark: 51240, symbol: 'BTCUSDT' });
    assert.ok(notice?.startsWith(PLAUSIBILITY_NOTICE_PREFIX));
    assert.ok(isHarnessNoticeLine(notice ?? ''), 'the row reads it as a harness notice');
});

test('a wrong-side stop is caught by the canonical R:R, with no other issue', () => {
    const issues = plausibilityIssues({ answer: 'Short from entry 51,300, stop 51,100, target 50,600.', mark: 51240, symbol: 'BTCUSDT' });
    assert.equal(issues.length, 1);
    assert.match(issues[0], /for a short, the stop 51,100/);
});

test('a clean plan is silent', () => {
    const clean = [
        'Long on a reclaim of 51,000. Entry 51,050, stop 50,700 (below the 4h low), TP1: 51,800, TP2: 52,400.',
        'Target 1: 51,800 is 2.1R; risk 0.7%. Confidence: Medium. Support at 50,700 held for 3 sessions on the 4h.',
    ].join('\n');
    assert.deepEqual(plausibilityIssues({ answer: clean, mark: 51240, symbol: 'BTCUSDT' }), []);
    assert.equal(plausibilityNotice({ answer: clean, mark: 51240, symbol: 'BTCUSDT' }), null);
});

test('ordinals, counts, percentages and R multiples are not read as prices', () => {
    const levels = labelledLevels('Target 1: 53,000. Target 2R. Stop 0.5 ATR. Entry after 2 closes. Support on the 4h. TP2 3%.');
    assert.deepEqual(levels, [{ label: 'target', value: 53000 }]);
});

test('levels for another coin, a missing mark, a stopped turn and "short-term" stay silent', () => {
    const eth = 'ETH looks weaker: short ETHUSDT, entry 2,410, stop 2,460, target 2,300.';
    assert.deepEqual(plausibilityIssues({ answer: eth, mark: 51240, symbol: 'BTCUSDT' }), []);
    assert.deepEqual(plausibilityIssues({ answer: 'Support 5,000.', mark: null, symbol: 'BTCUSDT' }), []);
    assert.equal(plausibilityNotice({ answer: BAD, mark: 51240, symbol: 'BTCUSDT', interrupted: true }), null);
    const horizon = 'Long, short-term: entry 51,200, stop 50,900, target 51,900.';
    assert.deepEqual(plausibilityIssues({ answer: horizon, mark: 51240, symbol: 'BTCUSDT' }), []);
});

test('a bare confidence number is flagged; with a ladder word it is not', () => {
    assert.match(plausibilityIssues({ answer: 'Confidence 65%.', mark: null })[0], /bare 65%/);
    assert.deepEqual(plausibilityIssues({ answer: 'Confidence: Low (35%).', mark: null }), []);
});

test('a drawing id and a distance in points are not read as prices', () => {
    // Both came from real answers on 2026-12-25, with BTC at 50,061: "stop 20 is
    // 100% below" and "entry 5,250 is 89% below" the live price.
    const id = 'The sentinel flagged my own stop line, #D20 at 50,200, being crossed from below.';
    const distance = 'Rejected (45k VWAP-fade short, entry 5,250 pts below price).';
    for (const answer of [id, distance]) {
        assert.deepEqual(plausibilityIssues({ answer, mark: 50061.36, symbol: 'BTCUSDT' }), [], answer);
    }
    assert.deepEqual(labelledLevels('Stop #D20 is at 50,200. Stop: $49,690.'), [{ label: 'stop', value: 49690 }]);
    // A currency code or a bare "#" in front of a number is still a price.
    assert.deepEqual(labelledLevels('Entry USD49,960. Target USDT5,180. Stop #5,250.').map(l => l.value), [49960, 5180, 5250]);
});
