/**
 * The benchmarks' pure halves: harnessBenchCore (recall signal, the shadow
 * test over a stream, trigger replay, the digest) and featureUsage (the local
 * counters and the pre-declared keep / cut lines). These pins keep the
 * benchmarks honest: no look-ahead, the shipped decision code, and verdict
 * lines that cannot drift after a run.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

const hb = await import('../src/services/learning/harnessBenchCore');
const fu = await import('../src/services/learning/featureUsage');
const cc = await import('../src/services/providers/contextCompact');

const H = 3_600_000;
const DAY = 24 * H;
const T0 = Date.UTC(2026, 9, 1);

const sc = (i: number, worked: boolean, over: { at?: number; resolvedAt?: number; coin?: string; dir?: 'long' | 'short'; regime?: 'up' | 'down' | 'range'; session?: 'Asia' | 'London' | 'NewYork'; r?: number } = {}) => {
    const at = over.at ?? T0 + i * 4 * H;
    return {
        resolvedAt: over.resolvedAt ?? at + 48 * H,
        case: {
            id: `c${i}`, kind: 'signal' as const, coin: over.coin ?? 'BTC', dir: over.dir ?? 'long', at,
            situation: { regime: over.regime ?? 'range', session: over.session ?? 'Asia' },
            r: over.r ?? (worked ? 1.5 : -1), movePct: null, worked, note: '',
        },
    };
};

test('recall signal: the record holds only cases resolved before the decision', () => {
    // Six earlier cases resolve AFTER the 7th decision: nothing to show, no hold.
    const stream = [...Array.from({ length: 6 }, (_, i) => sc(i, true)), sc(6, false)];
    assert.equal(hb.recallSignal(stream).held, 0);
    // Resolved in time, the 7th case clears the shipped floor and is scored.
    const early = stream.map((s, i) => (i < 6 ? { ...s, resolvedAt: T0 + 23 * H } : s));
    const r = hb.recallSignal(early);
    assert.equal(r.held, 1);
    assert.equal(r.rows[0].n, 6);
    assert.equal(r.rows[0].worked, 0);
});

test('recall signal: a predictive situation beats the base rate; the stricter floor holds less', () => {
    // Asia always fails, London always works — a record that knows the
    // session predicts; the base rate (50%) does not.
    const stream = Array.from({ length: 80 }, (_, i) => sc(i, i % 2 === 1, { session: i % 2 === 1 ? 'London' : 'Asia', resolvedAt: T0 + i * 4 * H + 1 }));
    const shipped = hb.recallSignal(stream, 3);
    const strict = hb.recallSignal(stream, 4);
    assert.ok(shipped.held > 0);
    // At the shipped floor coin alone qualifies, so both sessions mix in.
    assert.ok(strict.brierRecord! < strict.brierBase!, 'coin+session record should beat the base rate');
    assert.ok(strict.held <= shipped.held);
});

test('rules over a stream: a reliably failing situation is adopted as a skip and removes losers', () => {
    const stream = Array.from({ length: 200 }, (_, i) => sc(i, i % 5 === 0, { session: 'Asia' }));
    const r = hb.simulateRules(stream);
    assert.ok(r.proposed >= 1);
    assert.ok(r.adopted >= 1, 'a 20%-hit situation must pass the shadow test');
    const removed = r.affected.filter(a => a.skipped);
    assert.ok(removed.length > 0);
    assert.ok(removed.filter(a => a.worked).length / removed.length < 0.5);
});

test('trigger replay: the first look only records, the cooldown suppresses chop, whipsaw is measured', () => {
    const bars = Array.from({ length: 48 }, (_, i) => {
        const c = i % 2 === 0 ? 99 : 101; // chops across 100 every bar
        return { time: T0 + i * 300_000, open: c, high: c + 0.5, low: c - 0.5, close: c };
    });
    // Touch: the chop test is about the cooldown, not the acceptance rule.
    const cond = { kind: 'price_cross' as const, symbol: 'BTCUSDT', level: 100, side: 'above' as const, confirm: 'touch' as const };
    const withCd = hb.replayTrigger(cond, bars, T0, T0 + DAY);
    const noCd = hb.replayTrigger(cond, bars, T0, T0 + DAY, { cooldown: false });
    assert.ok(noCd.length > withCd.length);
    assert.ok(withCd.length >= 1);
    const ft = hb.crossFollowThrough(bars, withCd[0], 100, 'above', 2);
    assert.equal(ft.whipsaw, true);
});

test('digest on vs off: the switch is real and the cache keys on it', () => {
    const conv = hb.syntheticConversation(24, 7);
    const ceiling = Math.round(cc.estimateMessagesTokens(conv.messages) * 0.15);
    cc.resetCompactResultCache();
    const on = cc.compactMessages({ messages: conv.messages, ceilingTokens: ceiling });
    const off = cc.compactMessages({ messages: conv.messages, ceilingTokens: ceiling, digest: false });
    assert.notEqual(on, off, 'a cached result must not answer for the other digest setting');
    const text = (r: typeof on) => JSON.stringify(r.messages);
    assert.match(text(on), /EARLIER IN THIS CONVERSATION/);
    assert.doesNotMatch(text(off), /EARLIER IN THIS CONVERSATION/);
    assert.ok(hb.factSurvival(on.messages, conv.facts) >= hb.factSurvival(off.messages, conv.facts));
});

test('feature usage: counts, follow-ups within 10 minutes, and the 120-day window', (t) => {
    const store = new Map<string, string>();
    const prev = (globalThis as { localStorage?: unknown }).localStorage;
    (globalThis as { localStorage?: unknown }).localStorage = {
        getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); }, removeItem: (k: string) => { store.delete(k); },
    };
    t.after(() => { (globalThis as { localStorage?: unknown }).localStorage = prev; });
    const now = Date.UTC(2026, 11, 3, 12);
    fu.recordUsage('trigger.created', 'u', now);
    fu.noteWake('trigger', 'u', now);
    fu.noteTraderTurn('u', now + 5 * 60_000);
    fu.noteWake('trigger', 'u', now + DAY);
    fu.noteTraderTurn('u', now + DAY + 20 * 60_000); // too late: not a follow-up
    const tot = fu.usageTotals(fu.readUsage('u'));
    assert.equal(tot['trigger.created'], 1);
    assert.equal(tot['trigger.fired'], 2);
    assert.equal(tot['trigger.followed'], 1);
    fu.recordUsage('next_step.shown', 'u', now + 130 * DAY);
    assert.ok(!Object.keys(fu.readUsage('u').days).includes('2026-12-03'), 'days older than 120 are pruned');
});

test('the keep / cut lines are fixed: thresholds and the not-enough-use floor', () => {
    const zero = fu.usageTotals({ v: 1, days: {}, lastWake: {} });
    const rows = (over: Partial<Record<string, number>>) => fu.usageReport({ ...zero, ...over } as typeof zero);
    const strip = (over: Partial<Record<string, number>>) => rows(over).find(r => r.feature === 'next-step strip')!;
    assert.equal(strip({}).verdict, 'UNUSED');
    assert.equal(strip({ 'next_step.shown': 10, 'next_step.reply': 9 }).verdict, 'NOT ENOUGH USE');
    assert.equal(strip({ 'next_step.shown': 100, 'next_step.reply': 15 }).verdict, 'KEEP');
    assert.equal(strip({ 'next_step.shown': 100, 'next_step.reply': 4 }).verdict, 'CUT');
    assert.equal(strip({ 'next_step.shown': 100, 'next_step.watch': 10 }).verdict, 'ENHANCE');
    const recall = (over: Partial<Record<string, number>>) => rows(over).find(r => r.feature === 'recall hold')!;
    // 20 held, 19 re-issued unchanged, 1 changed → 5%: ENHANCE, not CUT.
    assert.equal(recall({ 'recall_hold.held': 20, 'recall_hold.committed_same': 19, 'recall_hold.committed_changed': 1 }).verdict, 'ENHANCE');
    // A held call that never came back counts as changed (the hold stopped it).
    assert.equal(recall({ 'recall_hold.held': 20, 'recall_hold.committed_same': 14 }).verdict, 'KEEP');
    assert.equal(recall({ 'recall_hold.held': 40, 'recall_hold.committed_same': 39 }).verdict, 'CUT');
    assert.ok(fu.sameCommitArgs({ a: 1, b: [2, { c: 3, d: 4 }] }, '{"b":[2,{"d":4,"c":3}],"a":1}'));
    assert.ok(!fu.sameCommitArgs({ entry: 100 }, { entry: 101 }));
});
