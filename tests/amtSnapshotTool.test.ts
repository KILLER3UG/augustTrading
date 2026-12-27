/**
 * amtSnapshotTool.test.ts — the in-app AMT read, offline:
 *  - the Rust snapshot reaches the audit card unchanged; no runtime is a refusal
 *  - the journal streak and the closed candles reach the detector
 *  - end to end: a chat turn that calls the tool stores the snapshot as evidence
 */

import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createStorageShim } from './helpers/testEnvironment';

const { storage } = createStorageShim();
const desktopStore = new Map<string, string>();
Object.assign(globalThis, {
    localStorage: storage,
    sessionStorage: storage,
    window: {
        localStorage: storage,
        setTimeout,
        clearTimeout,
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => true,
        electronAPI: {
            isElectron: true,
            store: {
                read: async (k: string) => ({ ok: true, value: desktopStore.get(k) }),
                write: async (k: string, v: unknown) => {
                    // Like the real store, which refuses anything but text.
                    if (typeof v !== 'string') throw new TypeError('expected a string');
                    desktopStore.set(k, v);
                    return { ok: true };
                },
            },
        },
    },
});

import { __futuresRateLimitTestHooks } from '../src/services/analysis/marketData/binanceFetch';
import { journalStreak, runAmtSnapshotTool } from '../src/services/trade/amtSnapshotTool';
import { __setRustQuantInvokeForTests, type AmtSnapshotInput } from '../src/services/trade/rustQuantBridge';
import { parseToolVisualsFromPayloads } from '../src/services/trade/toolVisualCore';
import { CHAT_SURFACE_TOOLS } from '../src/services/trade/chatSurface/surfaceTools';
import type { TrainingCaptureRecord } from '../src/services/learning/trainingData/captureRecord';
import { setCaptureEnabled, TRAINING_CAPTURE_KEY } from '../src/services/learning/trainingData/captureStore';
import { DESK_TOOL_NAMES, isBlockedInPlanMode } from '../src/utils/toolKinds';
import { TradeOutcome } from '../src/types/enums';
import type { Kline } from '../src/types/message';
import type { LoggedTrade } from '../src/types/trade';
import type { ProviderConfig } from '../src/types/provider';

const NOW = Date.UTC(2026, 0, 5, 12);
const SNAPSHOT = {
    ok: true, asset: 'SOLUSDT', session: 'london', timeframe_pair: '30m_setup_15m_trigger', price: 100.4,
    levels: { vah: 101.5, poc: 100, val: 98.5, swing_high: 104, weekly_pivot: 100.1 },
    zone: 'premium', next_lvn_zone: null, next_hvn_level: 100.9, event: 'none', vsa_tier: 'low', delta_sign: 'positive',
    effort_result: 'exhaustion', entry_gate_step1_anomaly: true, entry_gate_step2_confirm: false, distance_from_val_atr: 1.2,
    btc_state: 'range', coin_vs_btc_rs: 'neutral', btc_dominance_pct: null, streak_state: { consecutive_wins: 0, consecutive_losses: 2 },
    action: 'WATCH', bias: 'short', missing_feeds: ['btc_dominance_pct'], asof_ms: NOW,
};

const bars = async (_symbol: string, tf: string, limit: number): Promise<Kline[]> =>
    Array.from({ length: 3 }, (_, i) => ({
        time: NOW - (3 - i) * 900_000, open: 100, high: 101, low: 99, close: 100, volume: limit, takerBuyVolume: tf.length,
    }));

const trade = (outcome: TradeOutcome, closed: string): LoggedTrade =>
    ({ id: closed, outcome, timestamp: '2026-01-01T00:00:00Z', outcomeResolvedAt: closed }) as unknown as LoggedTrade;

/** Two losses in a row by close time, stored out of order on purpose. */
const JOURNAL = [
    trade(TradeOutcome.LOSS, '2026-01-05T00:00:00Z'),
    trade(TradeOutcome.WIN, '2026-01-02T00:00:00Z'),
    trade(TradeOutcome.PENDING, '2026-01-05T06:00:00Z'),
    trade(TradeOutcome.LOSS, '2026-01-03T00:00:00Z'),
];

/** The fake Rust runtime: records what it was sent and answers the snapshot. */
const stubRust = (): AmtSnapshotInput[] => {
    const seen: AmtSnapshotInput[] = [];
    __setRustQuantInvokeForTests(async <T,>(command: string, args?: Record<string, unknown>): Promise<T> => {
        assert.equal(command, 'quant_amt_snapshot');
        seen.push(args?.input as AmtSnapshotInput);
        return SNAPSHOT as T;
    });
    return seen;
};

const reasonOf = (text: string): string =>
    (JSON.parse(text) as { data_quality: { available: boolean; reason: string } }).data_quality.reason;

describe('amt_auction_snapshot', () => {
    beforeEach(() => __setRustQuantInvokeForTests(null));

    it('is granted to the desk, the chat and Plan Mode', () => {
        assert.ok(DESK_TOOL_NAMES.includes('amt_auction_snapshot'));
        assert.ok(CHAT_SURFACE_TOOLS.includes('amt_auction_snapshot'));
        assert.equal(isBlockedInPlanMode('amt_auction_snapshot'), false);
    });

    it('sends closed candles for the coin and BTC plus the journal streak, and returns the snapshot unchanged', async () => {
        const seen = stubRust();
        const fetched: string[] = [];
        const text = await runAmtSnapshotTool('sol', {
            trades: JOURNAL,
            asofMs: NOW,
            fetchCandles: (symbol, tf, limit) => { fetched.push(`${symbol} ${tf} ${limit}`); return bars(symbol, tf, limit); },
        });
        assert.deepEqual(JSON.parse(text), SNAPSHOT);
        assert.deepEqual(fetched.sort(), [
            'BTCUSDT 15m 500', 'BTCUSDT 30m 500', 'BTCUSDT 4h 200', 'SOLUSDT 15m 500', 'SOLUSDT 30m 500', 'SOLUSDT 4h 200',
        ]);
        assert.equal(seen[0].consecutiveLosses, 2);
        assert.equal(seen[0].consecutiveWins, 0);
        assert.equal(seen[0].candles.btc_setup.length, 3);

        const visuals = parseToolVisualsFromPayloads([{ toolCallId: 'c1', name: 'amt_auction_snapshot', text }]);
        assert.equal(visuals.length, 1);
        assert.equal(visuals[0].kind, 'amt_snapshot');
    });

    it('refuses, naming the desktop app, when there is no Rust runtime', async () => {
        const text = await runAmtSnapshotTool('SOLUSDT', { asofMs: NOW, fetchCandles: bars });
        assert.match(reasonOf(text), /desktop app/);
        assert.deepEqual(parseToolVisualsFromPayloads([{ toolCallId: 'c1', name: 'amt_auction_snapshot', text }]), []);
    });

    it('refuses with the real error on a failed fetch, a failed detector or a longer trigger timeframe', async () => {
        stubRust();
        const offline = await runAmtSnapshotTool('SOLUSDT', { fetchCandles: async () => { throw new Error('venue down'); } });
        assert.equal(reasonOf(offline), 'venue down');
        assert.match(reasonOf(await runAmtSnapshotTool('SOLUSDT', { tfSetup: '15m', tfTrigger: '1h', fetchCandles: bars })), /must not be longer/);
        assert.match(reasonOf(await runAmtSnapshotTool('SOLUSDT', { tfSetup: '5m', fetchCandles: bars })), /setup timeframe "5m" is not supported/);
        assert.match(reasonOf(await runAmtSnapshotTool('SOLUSDT', { tfTrigger: 'x', fetchCandles: bars })), /trigger timeframe "x" is not supported/);
        __setRustQuantInvokeForTests(async () => { throw 'insufficient setup bars'; });
        assert.equal(reasonOf(await runAmtSnapshotTool('SOLUSDT', { fetchCandles: bars })), 'insufficient setup bars');
    });

    it('reads enough BTC five-minute bars for the 1h trend when the setup is 4h', async () => {
        stubRust();
        const limits: string[] = [];
        const read = (tfSetup: string, tfTrigger: string): Promise<string> => runAmtSnapshotTool('SOLUSDT', {
            tfSetup, tfTrigger, asofMs: NOW,
            fetchCandles: async (symbol, tf, limit) => { limits.push(`${symbol} ${tf} ${limit}`); return bars(symbol, tf, limit); },
        });
        await read('4h', '5m');
        assert.ok(limits.includes('BTCUSDT 5m 1500'), limits.join(', '));
        assert.ok(limits.includes('SOLUSDT 5m 500'), limits.join(', '));
        limits.length = 0;
        await read('30m', '5m');
        assert.ok(limits.includes('BTCUSDT 5m 500'), 'a 30m setup series already covers the trend');
    });

    it('counts a streak by close time and ignores open trades', () => {
        assert.equal(journalStreak(JOURNAL, NOW), -2);
        assert.equal(journalStreak([], NOW), 0);
    });

    it('stops the day, not the year: a streak ends a day after its last trade', () => {
        const day = 86_400_000;
        const last = Date.parse('2026-01-05T00:00:00Z');
        assert.equal(journalStreak(JOURNAL, last + day), -2);
        assert.equal(journalStreak(JOURNAL, last + day + 1), 0);
    });
});

describe('a chat turn that reads the AMT snapshot', () => {
    let server: Server;
    let baseUrl = '';
    let calls = 0;
    let klineReads = 0;

    before(async () => {
        server = createServer((req, res) => {
            req.resume();
            req.on('end', () => {
                calls += 1;
                const delta = calls === 1
                    ? { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'amt_auction_snapshot', arguments: '{"symbol":"SOLUSDT"}' } }] }
                    : { content: 'WATCH: step 2 has not confirmed.' };
                const chunk = (d: object, finish: string | null): string => `data: ${JSON.stringify({
                    id: `c${calls}`, object: 'chat.completion.chunk', choices: [{ index: 0, delta: d, finish_reason: finish }],
                })}\n\n`;
                res.writeHead(200, { 'Content-Type': 'text/event-stream' });
                res.end(`${chunk(delta, null)}${chunk({}, calls === 1 ? 'tool_calls' : 'stop')}data: [DONE]\n\n`);
            });
        });
        await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve); });
        baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
        // Binance answers from a fixture; only the local model server is really called. The market
        // layer binds `fetch` when it loads, so replacing `globalThis.fetch` here would do nothing.
        __futuresRateLimitTestHooks.setFetchImpl(async url => {
            if (!url.includes('/klines')) return new Response('{}', { status: 503 });
            klineReads += 1;
            const start = Date.now() - 100 * 14_400_000;
            const rows = Array.from({ length: 60 }, (_, i) =>
                [start + i * 1_800_000, '100', '101', '99', '100', '10', start + (i + 1) * 1_800_000 - 1, '1000', 5, '5', '500', '0']);
            return new Response(JSON.stringify(rows), { status: 200 });
        });
    });

    after(async () => {
        __futuresRateLimitTestHooks.reset();
        __setRustQuantInvokeForTests(null);
        await new Promise<void>(resolve => { server.close(() => resolve()); });
    });

    const turn = async (expectCapture: boolean): Promise<TrainingCaptureRecord[]> => {
        const { runToolTurn } = await import('../src/services/trade/toolTurn');
        calls = 0;
        desktopStore.clear();
        const config: ProviderConfig = {
            id: 'mock', name: 'Mock', apiFormat: 'chat_completions', baseUrl, apiKey: 'test-key',
            models: ['mock-model'], selectedModel: 'mock-model', isEnabled: true, isBuiltIn: false,
        };
        const outcome = await runToolTurn({
            config,
            messages: [{ role: 'system', content: 'You are the desk.' }, { role: 'user', content: 'Read the auction on SOL.' }],
            signal: new AbortController().signal,
            startedAt: Date.now(),
            effort: 'low',
            lastUserMessage: 'Read the auction on SOL.',
            memoryEnabled: false,
            transport: { defaultSymbol: 'SOLUSDT', allowedTools: ['amt_auction_snapshot'], enabled: true },
            events: { setText: () => {}, addReasoning: () => {}, addToolLine: () => {}, attachPayload: () => {}, addAction: () => {} },
        });
        assert.equal(calls, 2, 'one tool round, then the answer');
        assert.equal(outcome.text, 'WATCH: step 2 has not confirmed.');
        // The capture is fire-and-forget: wait for the record itself (a loaded runner takes
        // longer than any fixed pause), and give an unwanted one time to show up.
        const captured = (): TrainingCaptureRecord[] =>
            (JSON.parse(desktopStore.get(TRAINING_CAPTURE_KEY) ?? 'null') as { records: TrainingCaptureRecord[] } | null)?.records ?? [];
        const deadline = Date.now() + (expectCapture ? 10_000 : 500);
        while (captured().length === 0 && Date.now() < deadline) {
            await new Promise(resolve => { setTimeout(resolve, 20); });
        }
        return captured();
    };

    it('stores the snapshot as decision evidence when capture is on, and nothing when it is off', async () => {
        stubRust();
        setCaptureEnabled(true);
        const [record] = await turn(true);
        assert.equal(klineReads, 6, 'the candles came from the fixture, not from the network');
        assert.equal(record?.evidence?.length, 1);
        assert.equal(record.evidence[0].kind, 'amt');
        assert.deepEqual(record.evidence[0].snapshot.levels, SNAPSHOT.levels);

        setCaptureEnabled(false);
        assert.deepEqual(await turn(false), []);
    });
});
