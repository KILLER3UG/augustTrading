/**
 * empiricalTuning — the 2026-12-07 live-run corrections, pinned offline.
 *
 *  1. A recall hold needs an adopted desk rule OR a case bucket that clears
 *     the floor AND separates from the direction base rate. The shipped rule
 *     fired on 98% of stand-in decisions before this, for records that were
 *     within noise of the base rate.
 *  2. A close-confirmed price_cross must clear the level by a fraction of
 *     ATR(14); a grazing close is chop. No usable ATR falls back to the close
 *     rule exactly as before — never a fabricated distance.
 *
 * No provider, no network: every input is a literal.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const backing = new Map<string, string>();
const storageShim: Storage = {
    get length() { return backing.size; },
    clear: () => backing.clear(),
    getItem: (k: string) => (backing.has(k) ? (backing.get(k) as string) : null),
    key: (i: number) => Array.from(backing.keys())[i] ?? null,
    removeItem: (k: string) => { backing.delete(k); },
    setItem: (k: string, v: string) => { backing.set(k, String(v)); },
};
const g = globalThis as unknown as Record<string, unknown>;
if (!g.localStorage) g.localStorage = storageShim;
if (!g.window) g.window = { localStorage: storageShim };

const H = 3_600_000;
const T = Date.UTC(2026, 10, 10, 3);

describe('evidence-gated recall hold', () => {
    it('an adopted desk rule still holds at any bucket size', async (t) => {
        const user = 'tuning-rule-user';
        const previous = localStorage.getItem('last_active_user');
        t.after(() => {
            backing.delete('desk_rules_v1:tuning-rule-user');
            backing.delete('last_active_user');
            if (previous !== null) localStorage.setItem('last_active_user', previous);
        });
        localStorage.setItem('last_active_user', user);
        // A live adopted rule over every long case. No graded cases at all:
        // the rule is the trader's own decision, not a statistical one.
        localStorage.setItem('desk_rules_v1:tuning-rule-user', JSON.stringify({
            v: 1,
            rules: [{
                id: 'rule-1', situation: 'long', action: 'skip', why: 'down-regime longs failed',
                createdAt: T, status: 'adopted', adoptedAt: T, n: 10, worked: 2,
            }],
        }));
        const { recallHoldFor } = await import('../src/services/analysis/DeskToolsService');
        const call = { id: 'c1', name: 'emit_signal', arguments: { coin: 'ARBUSDT', direction: 'Long', entry: 1, stop: 0.9, target: 1.2 } };
        const held = await recallHoldFor(call, 'ARBUSDT', new Set(), undefined, []);
        assert.ok(held, 'the adopted rule holds even with 0 similar cases');
        assert.match(held.content, /adopted desk rule/);
    });

    it('a small bucket with no rule does NOT hold', async (t) => {
        const user = 'tuning-small-user';
        const previous = localStorage.getItem('last_active_user');
        t.after(() => {
            backing.delete('last_active_user');
            if (previous !== null) localStorage.setItem('last_active_user', previous);
        });
        localStorage.setItem('last_active_user', user);
        const { recallHoldFor } = await import('../src/services/analysis/DeskToolsService');
        const { recordDecline, writeDeclineGrades, listDeclines } = await import('../src/services/trade/declineLog');
        for (let i = 0; i < 3; i += 1) {
            recordDecline({ symbol: 'ARBUSDT', direction: 'Long', reason: `skip ${i}`, session: 'Asia', source: 'desk' }, user);
        }
        const grades = new Map(listDeclines(user).map(d => [d.id, { at: 1, kind: 'move' as const, verdict: 'skip_cost' as const, movePct: 1 }]));
        assert.ok(writeDeclineGrades(grades, user));
        const call = { id: 'c1', name: 'emit_signal', arguments: { coin: 'ARBUSDT', direction: 'Long', entry: 1, stop: 0.9, target: 1.2 } };
        assert.equal(await recallHoldFor(call, 'ARBUSDT', new Set(), undefined, []), null, 'three cases are an anecdote');
    });

    it('large but base-rate-indistinguishable buckets do not hold; separated ones do', async () => {
        const cb = await import('../src/services/learning/caseBook');
        const mk = (i: number, over: { worked?: boolean; match?: boolean } = {}) => ({
            id: `x${i}`, kind: 'signal' as const, coin: over.match === false ? 'ETH' : 'SOL', dir: 'long' as const,
            at: T - (100 - i) * H,
            situation: over.match === false
                ? { regime: 'up' as const, session: 'NewYork' as const }
                : { regime: 'range' as const, session: 'Asia' as const },
            r: over.worked ? 1 : -1, movePct: null, worked: over.worked === true, note: '',
        });
        const query = { coin: 'SOLUSDT', dir: 'long' as const, situation: { regime: 'range' as const, session: 'Asia' as const } };
        // 30 base cases at 15/30 (50%); 6 similar cases at 3/6 (50%) → noise.
        const mixed = [
            ...Array.from({ length: 30 }, (_, i) => mk(i, { worked: i < 15, match: false })),
            ...Array.from({ length: 6 }, (_, i) => mk(40 + i, { worked: i < 3 })),
        ];
        const noise = cb.similarCases(mixed, query);
        assert.ok(noise.n >= cb.RECALL_HOLD_MIN_CASES);
        assert.equal(cb.recallHoldPasses(noise), false);

        // Same shape, but the bucket runs 6/6 against a 0/30 base → separates.
        const separated = [
            ...Array.from({ length: 30 }, (_, i) => mk(i, { worked: false, match: false })),
            ...Array.from({ length: 6 }, (_, i) => mk(40 + i, { worked: true })),
        ];
        assert.equal(cb.recallHoldPasses(cb.similarCases(separated, query)), true);
    });
});

describe('ATR clearance on a close-confirmed cross', () => {
    const core = () => import('../src/services/trade/triggerCore');

    const trigger = (side: 'above' | 'below', confirm: 'close2' | 'close' = 'close2') => ({
        id: 't1',
        condition: { kind: 'price_cross' as const, symbol: 'BTCUSDT', level: 100, side, confirm },
        instruction: 'check', createdAt: T, expiresAt: T + 24 * H, fires: 0,
        state: { side: side === 'above' ? ('below' as const) : ('above' as const) },
    });

    const bar = (i: number, close: number) => ({ time: T + i * 300_000, close });

    it('a shallow close that only grazes the level does not fire', async () => {
        const c = await core();
        const t = trigger('above');
        // Two closes 0.1 and 0.2 above 100, ATR 2 → clearance 1.0 not met.
        const one = c.stepTrigger(t, { nowMs: T, close5m: bar(0, 100.1), atr5m: 2 });
        assert.equal(one.fire, null);
        const two = c.stepTrigger({ ...t, state: one.state }, { nowMs: T + 1, close5m: bar(1, 100.2), atr5m: 2 });
        assert.equal(two.fire, null, 'a grazing close is chop, not acceptance');
    });

    it('a grazing close never swallows the breakout that follows (close2 and close)', async () => {
        const c = await core();
        for (const confirm of ['close2', 'close'] as const) {
            const t = trigger('above', confirm);
            // Two grazing closes inside the deadband: no fire, and the armed
            // side must NOT move to the breakout side.
            const one = c.stepTrigger(t, { nowMs: T, close5m: bar(0, 100.1), atr5m: 2 });
            assert.equal(one.fire, null, `${confirm}: first grazing close records`);
            assert.equal(one.state.side, 'below', `${confirm}: the side stays armed after a graze`);
            const two = c.stepTrigger({ ...t, state: one.state }, { nowMs: T + 1, close5m: bar(1, 100.2), atr5m: 2 });
            assert.equal(two.fire, null, `${confirm}: a second graze is still chop`);
            assert.equal(two.state.side, 'below', `${confirm}: the graze did not consume the transition`);
            // The next bar genuinely clears 100 + 0.5 × 2 ATR and must fire.
            const three = c.stepTrigger({ ...t, state: two.state }, { nowMs: T + 2, close5m: bar(2, 101.6), atr5m: 2 });
            assert.ok(three.fire, `${confirm}: the decisive close fires after the grazes`);
        }
    });

    it('a decisive close beyond the clearance fires (up and down)', async () => {
        const c = await core();
        const up = trigger('above');
        const up1 = c.stepTrigger(up, { nowMs: T, close5m: bar(0, 101.4), atr5m: 2 });
        assert.equal(up1.fire, null, 'first close only records');
        const up2 = c.stepTrigger({ ...up, state: up1.state }, { nowMs: T + 1, close5m: bar(1, 101.6), atr5m: 2 });
        assert.ok(up2.fire, '1.6 >= 0.5 × 2 clears the level');
        assert.match(up2.fire.detail, /cleared 0\.80 ATR/);

        const down = trigger('below');
        const dn1 = c.stepTrigger(down, { nowMs: T, close5m: bar(0, 98.6), atr5m: 2 });
        assert.equal(dn1.fire, null);
        const dn2 = c.stepTrigger({ ...down, state: dn1.state }, { nowMs: T + 1, close5m: bar(1, 98.4), atr5m: 2 });
        assert.ok(dn2.fire, '1.6 below the level clears the same distance');
    });

    it('no usable ATR falls back to the close rule without inventing a distance', async () => {
        const c = await core();
        const t = trigger('above');
        const one = c.stepTrigger(t, { nowMs: T, close5m: bar(0, 100.1), atr5m: null });
        assert.equal(one.fire, null);
        const two = c.stepTrigger({ ...t, state: one.state }, { nowMs: T + 1, close5m: bar(1, 100.2), atr5m: null });
        assert.ok(two.fire, 'without ATR the old close confirmation still runs');
        assert.doesNotMatch(two.fire!.detail, /ATR/);
    });

    it('a short candle history (no ATR at all) is an absence, not a crash', async () => {
        const c = await core();
        const t = trigger('above');
        const one = c.stepTrigger(t, { nowMs: T, close5m: bar(0, 100.1) });
        assert.equal(one.fire, null);
        const two = c.stepTrigger({ ...t, state: one.state }, { nowMs: T + 1, close5m: bar(1, 100.2) });
        assert.ok(two.fire);
    });
});
