/**
 * Agent access usage (O-158 follow-up): every bridge request is counted
 * locally, and `usageReport` judges the feature by lines declared before any
 * data existed — active days, and the share of requests refused.
 */
import test from 'node:test';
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

const fu = await import('../src/services/learning/featureUsage');
const DAY = 86_400_000;
const USER = 'agent-usage-test';
const row = (t: Record<string, number>) => fu.usageReport(t as Record<import('../src/services/learning/featureUsage').UsageEvent, number>).find(r => r.feature === 'agent access')!;

test('requests are counted, and the first of a day is an active day', () => {
    const t0 = Date.UTC(2026, 11, 1, 9);
    fu.noteAgentRequest('call', { ok: true }, USER, t0);
    fu.noteAgentRequest('call', { ok: true, write: true }, USER, t0 + 60_000);
    fu.noteAgentRequest('ask', { ok: false }, USER, t0 + 120_000);
    fu.noteAgentRequest('call', { ok: true }, USER, t0 + DAY);
    const t = fu.usageTotals(fu.readUsage(USER));
    assert.equal(t['agent.day'], 2);
    assert.equal(t['agent.call'], 3);
    assert.equal(t['agent.ask'], 1);
    assert.equal(t['agent.write'], 1);
    assert.equal(t['agent.refused'], 1);
});

test('the keep/cut line: unused, too few days, mostly refused, keep', () => {
    const zero = Object.fromEntries(fu.USAGE_EVENTS.map(e => [e, 0]));
    assert.equal(row(zero).verdict, 'UNUSED');
    assert.equal(row({ ...zero, 'agent.call': 9, 'agent.day': 3 }).verdict, 'NOT ENOUGH USE');
    assert.equal(row({ ...zero, 'agent.call': 10, 'agent.day': 5, 'agent.refused': 6 }).verdict, 'ENHANCE');
    assert.equal(row({ ...zero, 'agent.call': 10, 'agent.day': 5, 'agent.refused': 2 }).verdict, 'KEEP');
});
