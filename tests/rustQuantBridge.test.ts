/**
 * rustQuantBridge: the Rust answer when the command answers, the TypeScript
 * core when it rejects - and the rejection is recorded, never swallowed.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { installDocumentShim, installStorageShim, installWindowShim } from './helpers/testEnvironment';

// Same shims as the other suites that import the signal services.
installStorageShim();
installWindowShim({ timers: true, forwardTimerArgs: true, intervals: true });
installDocumentShim();

const bridge = await import('../src/services/trade/rustQuantBridge');
const { resolveSignal, SIGNAL_BAR_MS } = await import('../src/services/signals/signalResolver');

const T0 = 2_000_000_000_000;
const bracket = {
    direction: 'long' as const,
    entry: 100,
    stop: 99,
    target: 101,
    emittedAt: T0,
    expiresAt: T0 + 2 * SIGNAL_BAR_MS,
};
const winningTape = [{ time: T0, open: 100, high: 101.2, low: 99.5, close: 101 }];
const NOW = T0 + 10 * SIGNAL_BAR_MS;

test('a rejected invoke is recorded and the TypeScript result is still returned', async () => {
    bridge.__resetRustQuantStatusForTests();
    const calls: Array<{ command: string; args?: Record<string, unknown> }> = [];
    bridge.__setRustQuantInvokeForTests(async (command, args) => {
        calls.push({ command, args });
        throw new Error('no rust here');
    });
    const seen: string[] = [];
    const unsubscribe = bridge.subscribeRustQuantFailures(failure => seen.push(failure.command));
    try {
        const result = await bridge.resolveSignal(bracket, winningTape, [], NOW);
        assert.deepEqual(result, resolveSignal(bracket, winningTape, [], NOW));
        assert.equal(calls.length, 1);
        assert.equal(calls[0].command, 'quant_resolve_signal');
        assert.deepEqual(calls[0].args, { signal: bracket, coarse: winningTape, drill: [], now: NOW });
        const failure = bridge.getRustQuantFailure();
        assert.ok(failure, 'the failed call is recorded');
        assert.equal(failure.command, 'quant_resolve_signal');
        assert.match(failure.error, /no rust here/);
        assert.deepEqual(seen, ['quant_resolve_signal']);
    } finally {
        unsubscribe();
        bridge.__setRustQuantInvokeForTests(null);
        bridge.__resetRustQuantStatusForTests();
    }
});

test('a Rust answer is returned as-is and records no failure', async () => {
    bridge.__resetRustQuantStatusForTests();
    const sentinel = {
        status: 'won', grossR: 1, feeR: 0.1, outcomeR: 0.9,
        usedBarTimes: [T0], path: 'bar', ambiguous: false,
    };
    let seenCommand = '';
    bridge.__setRustQuantInvokeForTests(async (command) => {
        seenCommand = command;
        return sentinel as never;
    });
    try {
        const result = await bridge.resolveSignal(bracket, winningTape, [], NOW);
        assert.deepEqual(result, sentinel);
        assert.equal(seenCommand, 'quant_resolve_signal');
        assert.equal(bridge.getRustQuantFailure(), null);
    } finally {
        bridge.__setRustQuantInvokeForTests(null);
        bridge.__resetRustQuantStatusForTests();
    }
});
