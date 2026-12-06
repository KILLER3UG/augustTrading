/**
 * deskLoop — the four Claude-Code-style desk behaviours, pinned.
 *
 * The desk should (1) keep a tool-verified number apart from its own read,
 * (2) end a setup turn with ONE next step it can do itself, (3) arm an alert
 * instead of asking the trader to watch, and (4) record WHAT a signal waits for,
 * so the card shows the trigger instead of a placeholder. A prompt edit that
 * drops any of these, or a signal parse that drops the trigger, fails here.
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

const { buildKernelForProfile, buildTradeChatSystemPrompt } = await import('../src/constants/prompts/tradingKernel');
const { HARNESS_CONTRACT_PROMPT } = await import('../src/constants/prompts/harnessContract');
const { emitSignal } = await import('../src/services/signals/signalService');

test('every prompt profile tells the desk to close the loop', () => {
    for (const profile of ['reasoning', 'standard', 'compact_local'] as const) {
        const kernel = buildKernelForProfile(profile);
        assert.match(kernel, /ONE next step/, `${profile}: no next-step offer`);
        assert.match(kernel, /yes\/no/, `${profile}: the offer is not a yes/no question`);
        assert.match(kernel, /verified|checked/, `${profile}: no verified-vs-inferred rule`);
    }
    assert.match(buildKernelForProfile('standard'), /alert so you come back yourself/);
    assert.match(buildTradeChatSystemPrompt('standard'), /watch_price` at the trigger/);
});

test('the harness contract names the live memory tool, not the retired alias', () => {
    assert.doesNotMatch(HARNESS_CONTRACT_PROMPT, /\bwith remember\b/);
    assert.match(HARNESS_CONTRACT_PROMPT, /memory_add/);
});

test('a signal keeps its trigger, clipped and whitespace-folded; a plain limit has none', () => {
    const base = {
        coin: 'ETHUSDT', direction: 'Long', entry: 100, stop: 98, target: 106,
        expiresInMinutes: 60, thesis: 'Reclaim of the 1h shelf.', evidence: ['get_key_levels'],
    };
    const armed = emitSignal({ ...base, trigger: '  15m close back\n above 100   after the sweep ' }, { defaultSymbol: 'ETHUSDT', user: 'desk-loop-test' });
    assert.ok(armed.ok, armed.ok ? '' : armed.error);
    if (armed.ok) {
        assert.equal(armed.signal.trigger, '15m close back above 100 after the sweep');
        assert.equal(armed.signal.promptVersion, 'emit-signal-v2');
    }
    const plain = emitSignal({ ...base, coin: 'SOLUSDT' }, { defaultSymbol: 'SOLUSDT', user: 'desk-loop-test' });
    assert.ok(plain.ok && plain.signal.trigger === undefined);
    const long = emitSignal({ ...base, coin: 'XRPUSDT', trigger: 'x'.repeat(400) }, { defaultSymbol: 'XRPUSDT', user: 'desk-loop-test' });
    assert.ok(long.ok && (long.signal.trigger ?? '').length === 158);
});

test('a level alert waits on the side of the mark the level sits on, for 24h, in the thread that asked', async () => {
    const { buildLevelWatch, LEVEL_WATCH_TTL_MS } = await import('../src/services/trade/watchService');
    const below = buildLevelWatch({ symbol: 'btcusdt', price: 99_000, liveMark: 100_000, note: 'S1', sid: 's-1', nowMs: 1_000 });
    assert.ok(below);
    assert.equal(below.condition, 'below');
    assert.equal(below.symbol, 'BTCUSDT');
    assert.equal(below.sid, 's-1');
    assert.equal(below.expiresAt, 1_000 + LEVEL_WATCH_TTL_MS);
    assert.equal(buildLevelWatch({ symbol: 'BTCUSDT', price: 101_000, liveMark: 100_000, note: 'R1' })?.condition, 'above');
    // No mark yet: default to waiting for price to rise to it.
    assert.equal(buildLevelWatch({ symbol: 'BTCUSDT', price: 101_000, liveMark: null, note: 'R1' })?.condition, 'above');
    assert.equal(buildLevelWatch({ symbol: 'BTCUSDT', price: 0, liveMark: 100, note: 'x' }), null);
    assert.equal(buildLevelWatch({ symbol: 'BTCUSDT', price: Number.NaN, liveMark: 100, note: 'x' }), null);
});
