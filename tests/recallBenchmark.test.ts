/**
 * recallBenchmarkCore — the pure half of `npm run bench:learning`. The pins that
 * make the benchmark honest: no look-ahead into the record, the SAME hold
 * threshold and text the desk ships, and revisions classified exactly.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

const rb = await import('../src/services/learning/recallBenchmarkCore');
const cb = await import('../src/services/learning/caseBook');
const H = 3_600_000;
const T = Date.UTC(2026, 10, 10, 3);

const hist = (i: number, over: { resolvedAt?: number; netR?: number; dir?: 'long' | 'short'; symbol?: string } = {}) => rb.historyCaseFrom({
    id: `h${i}`, symbol: over.symbol ?? 'SOLUSDT', decisionTime: T - 10 * 24 * H + i * H, direction: over.dir ?? 'long',
    netR: over.netR ?? -1, resolvedAt: over.resolvedAt ?? T - 5 * 24 * H, situation: { regime: 'range', session: 'Asia' }, outcome: 'lost',
});
const long = { direction: 'long' as const, entry: 100, stop: 98, target: 104, confidence: 3 };

test('the record at a decision holds only cases RESOLVED before it — no look-ahead', () => {
    const history = [hist(1), hist(2), hist(3, { resolvedAt: T + H })];
    assert.equal(rb.recordAsOf(history, T).length, 2);
    assert.equal(rb.recordAsOf(history, T + 2 * H).length, 3);
});

test('the hold uses the shipped threshold: 2 similar cases do not hold, 3 do', () => {
    const sit = { regime: 'range' as const, session: 'Asia' as const };
    const two = rb.recordAsOf([hist(1), hist(2)], T);
    assert.equal(rb.planHold(long, 'SOLUSDT', sit, two).held, false);
    const three = rb.recordAsOf([hist(1), hist(2), hist(3)], T);
    const plan = rb.planHold(long, 'SOLUSDT', sit, three);
    assert.equal(cb.RECALL_HOLD_MIN_CASES, 3);
    assert.equal(plan.held, true);
    assert.equal(plan.summary?.worked, 0);
    // An abstain, the other direction, or another coin's record does not hold.
    assert.equal(rb.planHold({ ...long, direction: 'abstain' }, 'SOLUSDT', sit, three).held, false);
    assert.equal(rb.planHold({ ...long, direction: 'short' }, 'SOLUSDT', sit, three).held, false);
    assert.equal(rb.planHold(long, 'BTCUSDT', { session: 'London' }, three).held, false);
});

test('the hold message is the shipped head + the shipped record block', () => {
    const three = rb.recordAsOf([hist(1), hist(2), hist(3, { netR: 1.4 })], T);
    const plan = rb.planHold(long, 'SOLUSDT', { regime: 'range', session: 'Asia' }, three);
    assert.ok(plan.query && plan.summary);
    const msg = rb.holdMessage(plan.query, plan.summary);
    assert.ok(msg.startsWith(cb.recallHoldHead('your decision')));
    assert.ok(msg.includes(cb.recallBlock(plan.query, plan.summary)));
    assert.match(msg, /3 similar case\(s\), 1 went the called way/);
});

test('revisions: kept within float noise, revised, abstained, flipped, unparseable, not held', () => {
    assert.equal(rb.classifyRevision(long, { ...long, entry: 100.0000001 }, true), 'kept');
    assert.equal(rb.classifyRevision(long, { ...long, stop: 97 }, true), 'revised');
    assert.equal(rb.classifyRevision(long, { ...long, direction: 'abstain' }, true), 'abstained');
    assert.equal(rb.classifyRevision(long, { ...long, direction: 'short' }, true), 'flipped');
    assert.equal(rb.classifyRevision(long, null, true), 'unparseable');
    assert.equal(rb.classifyRevision(long, long, false), 'not_held');
});

test('the situation comes from the as-of closes and the decision clock only', () => {
    const rising = Array.from({ length: 60 }, (_, i) => 100 + i);
    assert.deepEqual(rb.benchSituation(rising, T), { regime: 'up', session: 'Asia' });
    assert.deepEqual(rb.benchSituation(rising.slice(0, 10), Date.UTC(2026, 10, 10, 14)), { session: 'NewYork' });
});
