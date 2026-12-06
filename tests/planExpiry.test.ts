/**
 * O-26: a presented plan's entry has a window. Untouched by its deadline, the
 * watch disarms it, records a no-fill and tells the thread — so the fill rate
 * counts the plans that never triggered, not only the ones that did.
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';

const g = globalThis as unknown as Record<string, unknown>;
if (!g.localStorage) {
    const backing = new Map<string, string>();
    g.localStorage = {
        getItem: (k: string) => (backing.has(k) ? backing.get(k) as string : null),
        setItem: (k: string, v: string) => { backing.set(k, String(v)); },
        removeItem: (k: string) => { backing.delete(k); },
        clear: () => backing.clear(),
        key: (i: number) => Array.from(backing.keys())[i] ?? null,
        get length() { return backing.size; },
    };
}

if (!g.window) {
    g.window = {
        setTimeout, clearTimeout, setInterval, clearInterval,
        addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => true,
    };
}

const levels = await import('../src/services/trade/tradePlanLevels');
const watch = await import('../src/services/trade/levelWatchService');
const chatStore = await import('../src/services/trade/chatStore');

after(() => { watch.__resetForTests(); });

const plan = (id: string, extra: Partial<import('../src/services/trade/tradePlanLevels').WatchPlan> = {}) => ({
    planId: id, symbol: 'ZZZUSDT', direction: 'Long' as const, entry: 100, stopLoss: 95, takeProfits: [110], ...extra,
});

test('the entry window follows the timeframe, floored and capped', () => {
    assert.equal(levels.planValidityMs('15m'), 6 * 3_600_000, '24 bars of 15m = 6 h');
    assert.equal(levels.planValidityMs('1h'), 24 * 3_600_000);
    assert.equal(levels.planValidityMs('1m'), 2 * 3_600_000, 'floored at 2 h');
    assert.equal(levels.planValidityMs('1d'), 7 * 86_400_000, 'capped at 7 days');
    assert.equal(levels.planValidityMs(undefined), 86_400_000, 'unknown → 24 h');
});

test('an untouched plan past its window expires as a no-fill and tells its thread', () => {
    watch.__resetForTests();
    chatStore.takeHarnessSignals();
    const now = Date.now();
    watch.arm(plan('p-expire', { armedAt: now - 7_200_000, validUntil: now - 1 }), null);
    assert.equal(watch.getArmedPlans().some(p => p.planId === 'p-expire'), false, 'the expired plan is disarmed');
    const row = watch.readPlanFills().find(r => r.planId === 'p-expire');
    assert.equal(row?.kind, 'expired');
    const notes = chatStore.takeHarnessSignals().map(s => s.text);
    assert.ok(notes.some(t => /p-expire/.test(t) && /never reached/.test(t)), notes.join('\n'));
});

test('a plan whose entry fired is a position and is never expired by the window', () => {
    watch.__resetForTests();
    const now = Date.now();
    watch.arm(plan('p-filled', { validUntil: now + 60_000 }), 104);
    watch.tick('ZZZUSDT', 104);
    watch.tick('ZZZUSDT', 99.5); // touches the long entry at 100
    assert.equal(watch.readPlanFills().find(r => r.planId === 'p-filled')?.kind, 'filled');
    // Move the deadline into the past via a re-arm with an explicit window.
    watch.arm({ ...watch.getArmedPlans().find(p => p.planId === 'p-filled')!, validUntil: now - 1 }, null);
    assert.equal(watch.getArmedPlans().some(p => p.planId === 'p-filled'), true, 'a filled plan stays armed for its SL/TP');
});

test('a re-arm keeps the original deadline: editing a plan cannot extend its life', () => {
    watch.__resetForTests();
    watch.arm(plan('p-edit'), null);
    const first = watch.getArmedPlans().find(p => p.planId === 'p-edit')!;
    assert.ok(typeof first.validUntil === 'number' && typeof first.armedAt === 'number');
    const { validUntil: _v, armedAt: _a, ...bare } = first;
    watch.arm({ ...bare, stopLoss: 96 }, null);
    const second = watch.getArmedPlans().find(p => p.planId === 'p-edit')!;
    assert.equal(second.validUntil, first.validUntil);
    assert.equal(second.stopLoss, 96);
});

test('the model reads the deadline while the entry is open, and the fill stats refuse a thin rate', () => {
    const text = levels.describePlanForModel({ ...plan('p-doc'), validUntil: Date.now() + 3_600_000 }, []);
    assert.match(text, /Entry valid until .* no-fill/);
    const after = levels.describePlanForModel({ ...plan('p-doc'), validUntil: Date.now() + 3_600_000 }, ['p-doc:ENTRY']);
    assert.doesNotMatch(after, /valid until/, 'a filled entry has no window to quote');
    const stats = watch.planFillStats();
    assert.equal(stats.fillRate, stats.filled + stats.expired >= 5 ? stats.fillRate : null);
});
