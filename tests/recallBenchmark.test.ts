/**
 * recallBenchmarkCore — the pure half of `npm run bench:learning`. The pins that
 * make the benchmark honest: no look-ahead into the record, the SAME hold
 * threshold and text the desk ships, and revisions classified exactly.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

const rb = await import('../src/services/learning/recallBenchmarkCore');
const cb = await import('../src/services/learning/caseBook/recallHold');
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

const DAY = 24 * H;
const mk = (i: number, opts: {
    symbol?: string; dir?: 'long' | 'short'; netR?: number;
    regime?: 'up' | 'down' | 'range'; session?: 'Asia' | 'London' | 'NewYork';
} = {}) => rb.historyCaseFrom({
    id: `m${i}`,
    symbol: opts.symbol ?? 'SOLUSDT',
    decisionTime: T - 10 * DAY + i * H,
    direction: opts.dir ?? 'long',
    netR: opts.netR ?? -1,
    resolvedAt: T - 5 * DAY,
    situation: { regime: opts.regime ?? 'range', session: opts.session ?? 'Asia' },
    outcome: (opts.netR ?? -1) > 0 ? 'won' : 'lost',
});

/** A base book that does NOT match the query's situation: another coin,
 *  another regime, another session — scored 0 on similarity, counted in the
 *  direction base rate. */
const baseBook = (wins: number, total = 20) => Array.from({ length: total }, (_, i) => mk(100 + i, {
    symbol: 'ETHUSDT', regime: 'up', session: 'NewYork', netR: i < wins ? 1 : -1,
}));

test('the hold needs the shipped floor AND a bucket that separates from the base rate', () => {
    const sit = { regime: 'range' as const, session: 'Asia' as const };
    assert.equal(cb.RECALL_HOLD_MIN_CASES, 6);
    // Five similar winners: below the floor, so no hold even though they diverge.
    const five = rb.recordAsOf([...baseBook(0), ...Array.from({ length: 5 }, (_, i) => mk(i, { netR: 1 }))], T);
    assert.equal(rb.planHold(long, 'SOLUSDT', sit, five).held, false);
    // Six similar winners against a 6/26 base: Wilson separates → hold.
    const six = rb.recordAsOf([...baseBook(0), ...Array.from({ length: 6 }, (_, i) => mk(i, { netR: 1 }))], T);
    const plan = rb.planHold(long, 'SOLUSDT', sit, six);
    assert.equal(plan.held, true);
    assert.equal(plan.summary?.worked, 6);
    // An abstain, the other direction, or another coin's record does not hold.
    assert.equal(rb.planHold({ ...long, direction: 'abstain' }, 'SOLUSDT', sit, six).held, false);
    assert.equal(rb.planHold({ ...long, direction: 'short' }, 'SOLUSDT', sit, six).held, false);
    assert.equal(rb.planHold(long, 'BTCUSDT', { session: 'London' }, six).held, false);
});

test('a large bucket indistinguishable from the base rate does NOT hold', () => {
    // Six similar cases at 3/6; the base book runs 15/30 in the same direction.
    // Wilson [0.19, 0.81] contains 0.5 → "not evidence either way", no hold.
    const record = rb.recordAsOf([
        ...baseBook(15, 30),
        ...Array.from({ length: 6 }, (_, i) => mk(i, { netR: i < 3 ? 1 : -1 })),
    ], T);
    const plan = rb.planHold(long, 'SOLUSDT', { regime: 'range', session: 'Asia' }, record);
    assert.ok(plan.summary && plan.summary.n >= cb.RECALL_HOLD_MIN_CASES);
    assert.equal(plan.summary.base.worked / plan.summary.base.n, 0.5);
    assert.equal(plan.held, false);
});

test('the hold message is the shipped head + the shipped record block', () => {
    const six = rb.recordAsOf([hist(1), hist(2), hist(3), hist(4), hist(5), hist(6, { netR: 1.4 })], T);
    const plan = rb.planHold(long, 'SOLUSDT', { regime: 'range', session: 'Asia' }, six);
    assert.ok(plan.query && plan.summary);
    const msg = rb.holdMessage(plan.query, plan.summary);
    assert.ok(msg.startsWith(cb.recallHoldHead('your decision')));
    assert.ok(msg.includes(cb.recallBlock(plan.query, plan.summary)));
    assert.match(msg, /6 similar case\(s\), 1 went the called way/);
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
