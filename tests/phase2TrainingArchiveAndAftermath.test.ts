import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import type { SignalRow } from '../src/types/signal';
import type { LoggedTrade } from '../src/types/trade';
import { TradeOutcome } from '../src/types/enums';
import type { DeclineRecord } from '../src/services/trade/declineLog';
import type { Kline } from '../src/services/analysis/MarketDataService';
import { MAX_SIGNALS } from '../src/services/signals/signalLedger';
import {
    trainingRecordFromDecline,
    trainingRecordFromLoggedTrade,
    trainingRecordFromSignal,
} from '../src/services/learning/trainingData/archiveRecords';
import { mergeTrainingArchive } from '../src/services/learning/trainingData/mergeArchive';
import {
    __resetTrainingArchiveForTests,
    readTrainingArchive,
    upsertTrainingRecords,
} from '../src/services/learning/trainingData/trainingArchive';
import { computeTradeAftermath } from '../src/services/paper/paperAftermath';
import { backfillSnapshotAt, hasNewlyElapsedAftermathHorizon } from '../src/services/journal/indicatorBackfill';
import { buildArchiveOverlayMap } from '../src/components/journal/TradeRecordsCorpusBar';
import {
    formatTrainingCorpusJsonl,
    formatTrainingSftJsonl,
    formatTrainingTabularCsv,
    TABULAR_COLUMNS,
} from '../src/utils/trainingCorpusExport';

const BAR_15M = 15 * 60_000;
const BAR_1H = 60 * 60_000;

const makeKlines = (startMs: number, count: number, barMs: number, priceAt: (i: number) => { o: number; h: number; l: number; c: number }): Kline[] =>
    Array.from({ length: count }, (_, i) => {
        const p = priceAt(i);
        return { time: startMs + i * barMs, open: p.o, high: p.h, low: p.l, close: p.c, volume: 100 + i };
    });

const makeSignalRow = (i: number, resolved = true): SignalRow => {
    const emittedAt = Date.UTC(2026, 0, 1) + i * BAR_1H;
    return {
        signal: {
            id: `sig-${i}`,
            coin: 'ETHUSDT',
            direction: i % 2 === 0 ? 'long' : 'short',
            entry: 3000,
            stop: i % 2 === 0 ? 2940 : 3060,
            target: i % 2 === 0 ? 3120 : 2880,
            emittedAt,
            expiresAt: emittedAt + 12 * BAR_1H,
            evidenceRefs: ['swing_structure', 'sr_zones'],
            dataHash: 'deadbeef',
            markAtEmit: 3000,
            provider: 'test',
            model: 'test-model',
            promptVersion: 'emit-signal-v2',
            source: 'signal',
            thesis: `Synthetic setup #${i} testing archive retention`,
            conviction: 3,
            skillSlug: 'breakout-retest',
            marketRegime: 'bullish',
            htfAligned: true,
        },
        status: resolved ? (i % 3 === 0 ? 'won' : 'lost') : 'open',
        ...(resolved ? {
            resolution: {
                status: i % 3 === 0 ? 'won' : 'lost',
                at: emittedAt + 4 * BAR_1H,
                grossR: i % 3 === 0 ? 2.0 : -1.0,
                feeR: 0.04,
                outcomeR: i % 3 === 0 ? 1.96 : -1.04,
                usedBarTimes: [emittedAt],
                path: 'bar',
                ambiguous: false,
                triggeredAt: emittedAt + BAR_15M,
                exitAt: emittedAt + 3 * BAR_1H,
                exitPrice: i % 3 === 0 ? 3120 : 2940,
                crossCheck: 'agree',
                primarySource: 'okx',
                mfeR: i % 3 === 0 ? 2.1 : 0.3,
                maeR: i % 3 === 0 ? -0.2 : -1.0,
            },
        } : {}),
    };
};

describe('Phase 2: Unified Training Archive, Aftermath, Backfill & Exports', () => {
    beforeEach(() => {
        __resetTrainingArchiveForTests('tester');
    });

    it('retains 100% of 220 signals past MAX_SIGNALS = 150 and upgrades open -> resolved non-destructively', async () => {
        const count = MAX_SIGNALS + 70; // 220 > 150
        const batch1 = Array.from({ length: count }, (_, i) =>
            trainingRecordFromSignal(makeSignalRow(i, true)),
        );
        const w1 = await upsertTrainingRecords(batch1, 'tester');
        assert.equal(w1.ok, true);
        assert.equal(w1.added, count);
        assert.equal(w1.total, count);

        // Simulate a newer open signal with entry indicators, then resolve without indicators
        const openRow = makeSignalRow(999, false);
        const entrySnap = { interval: '15m' as const, capturedAt: openRow.signal.emittedAt, source: 'live_candles' as const, rsi14: 58.2 };
        await upsertTrainingRecords([trainingRecordFromSignal(openRow, { indicatorsAtEntry: entrySnap })], 'tester');

        const resolvedRow = makeSignalRow(999, true);
        await upsertTrainingRecords([trainingRecordFromSignal(resolvedRow)], 'tester');

        const archived = await readTrainingArchive('tester');
        assert.equal(archived.length, count + 1);
        const upgraded = archived.find(r => r.id === 'sig-999');
        assert.ok(upgraded);
        assert.equal(upgraded.outcome.resolved, true);
        assert.deepEqual(upgraded.decision.indicatorsAtEntry, entrySnap);
    });

    it('unifies signals, declined passes, paper trades, and real trades with zero leakage in decision', () => {
        const sig = trainingRecordFromSignal(makeSignalRow(1, true));
        const decline: DeclineRecord = {
            id: 'dec-1',
            symbol: 'SOLUSDT',
            direction: 'Long',
            reason: 'Chasing into 4h resistance',
            entry: 150,
            stopLoss: 145,
            takeProfits: [165],
            regime: 'bullish',
            source: 'desk',
            createdAt: new Date(Date.UTC(2026, 0, 2, 10, 0)).toISOString(),
            grade: { at: Date.UTC(2026, 0, 2, 22, 0), kind: 'bracket', verdict: 'skip_right', outcome: 'would_lose', r: -1.04 },
        };
        const decRec = trainingRecordFromDecline(decline);
        const realTrade = {
            id: 'real-1',
            source: 'manual',
            simulated: false,
            outcome: TradeOutcome.WIN,
            timestamp: new Date(Date.UTC(2026, 0, 3, 8, 0)).toISOString(),
            outcomeResolvedAt: new Date(Date.UTC(2026, 0, 3, 12, 0)).toISOString(),
            pnlAmount: 120,
            pnlPercent: 24,
            realizedR: 2.0,
            leverage: 5,
            analysis: {
                coinName: 'BTCUSDT',
                direction: 'Long',
                confidence: 'High',
                probability: 70,
                strategy: 'Sweep reclaim',
                entryPoints: [{ description: 'entry', price: '95000' }],
                stopLoss: '94000',
                takeProfit: [{ price: '97000' }],
                marketConditions: { pattern: 'sweep', candleBehavior: 'pin', timeframeAlignment: '1h+4h', rsi: '52', macd: 'bull', sentiment: 'neutral' },
                historicalCorrelation: 'Clean reclaim',
                createdAt: new Date(Date.UTC(2026, 0, 3, 8, 0)).toISOString(),
            },
        } as unknown as LoggedTrade;
        const realRec = trainingRecordFromLoggedTrade(realTrade);

        const merged = mergeTrainingArchive([], [realRec, sig, decRec]);
        assert.equal(merged.length, 3);
        assert.deepEqual(merged.map(r => r.recordType), ['signal', 'declined_pass', 'real_trade']);

        const forbiddenDecisionKeys = ['aftermath', 'realizedR', 'pnlAmount', 'exitPrice', 'indicatorsAtExit', 'patternTags', 'mfeR', 'maeR'];
        for (const r of merged) {
            for (const key of forbiddenDecisionKeys) {
                assert.equal(key in r.decision, false, `decision must never contain post-entry key ${key}`);
            }
        }
    });

    it('computeTradeAftermath strictly reads post-exit closed candles and classifies all regimes accurately', () => {
        const closedAt = Date.UTC(2026, 1, 1, 12, 0);
        // Include a pre-exit candle with crazy spike — MUST be ignored!
        const preExitCandle: Kline = { time: closedAt - BAR_15M, open: 100, high: 500, low: 10, close: 100, volume: 100 };

        // Case 1: Stopped out on a Long (entry 100, stop 98 -> 1R = 2), then price rockets to 105 (+3.5R from stop 98)
        const runUpBars = makeKlines(closedAt, 16, BAR_15M, i => ({
            o: 98 + i * 0.4,
            h: 98 + (i + 1) * 0.45,
            l: 97.9,
            c: 98 + (i + 1) * 0.4,
        }));
        const now4h = closedAt + 4 * BAR_1H;
        const stoppedBeforeRun = computeTradeAftermath({
            side: 'long',
            entryPrice: 100,
            exitPrice: 98,
            stopLoss: 98,
            exitReason: 'sl',
            closedAt,
            candles: [preExitCandle, ...runUpBars],
            interval: '15m',
            nowMs: now4h,
        });
        assert.ok(stoppedBeforeRun);
        assert.equal(stoppedBeforeRun.classification, 'stopped_out_before_run');
        assert.deepEqual(stoppedBeforeRun.points.map(p => p.horizon), ['1h', '4h']); // 12h & 24h NOT elapsed -> omitted!
        assert.ok((stoppedBeforeRun.peakPostExitFavorableR ?? 0) >= 3.0);

        // Case 2: Stopped out on a Long, price keeps dumping to 94 (-2R below stop) -> good_stop_saved_loss
        const dumpBars = makeKlines(closedAt, 16, BAR_15M, i => ({
            o: 98 - i * 0.25,
            h: 98.1,
            l: 98 - (i + 1) * 0.3,
            c: 98 - (i + 1) * 0.25,
        }));
        const goodStop = computeTradeAftermath({
            side: 'long',
            entryPrice: 100,
            exitPrice: 98,
            stopLoss: 98,
            exitReason: 'sl',
            closedAt,
            candles: [preExitCandle, ...dumpBars],
            interval: '15m',
            nowMs: now4h,
        });
        assert.ok(goodStop);
        assert.equal(goodStop.classification, 'good_stop_saved_loss');

        // Case 3: Manual/TP exit on a Long at 102, price cleanly reverses to 99 -> clean_exit
        const reverseBars = makeKlines(closedAt, 16, BAR_15M, i => ({
            o: 102 - i * 0.15,
            h: 102.2,
            l: 102 - (i + 1) * 0.2,
            c: 102 - (i + 1) * 0.15,
        }));
        const cleanExit = computeTradeAftermath({
            side: 'long',
            entryPrice: 100,
            exitPrice: 102,
            stopLoss: 98,
            exitReason: 'tp',
            closedAt,
            candles: reverseBars,
            interval: '15m',
            nowMs: now4h,
        });
        assert.ok(cleanExit);
        assert.equal(cleanExit.classification, 'clean_exit');
    });

    it('backfillSnapshotAt enforces zero-lookahead and omits live-only book/derivatives fields', async () => {
        const asOfMs = Date.UTC(2026, 2, 1, 12, 0);
        // 40 historical closed bars + 10 future bars with a 10x crash (must NOT touch RSI/EMA!)
        const makeSeries = (tfMs: number): Kline[] => {
            const closed = makeKlines(asOfMs - 40 * tfMs, 40, tfMs, i => ({
                o: 100 + i * 0.5,
                h: 100.5 + i * 0.5,
                l: 99.5 + i * 0.5,
                c: 100.2 + i * 0.5,
            }));
            const future = makeKlines(asOfMs, 10, tfMs, () => ({
                o: 10, h: 11, l: 9, c: 10,
            }));
            return [...closed, ...future];
        };

        const snap = await backfillSnapshotAt({
            symbol: 'ETHUSDT',
            side: 'long',
            asOfMs,
            refPrice: 120,
            stopLoss: 116,
            fetchCandles: async (_sym, interval) => {
                const ms = interval === '4h' ? 4 * BAR_1H : interval === '1h' ? BAR_1H : BAR_15M;
                return makeSeries(ms);
            },
        });

        assert.ok(snap);
        assert.equal(snap.source, 'backfill_candles');
        assert.ok((snap.rsi14 ?? 0) > 60, `expected bullish RSI from closed uptrend, got ${snap.rsi14}`);
        assert.equal(snap.bookImbalancePct, undefined);
        assert.equal(snap.fundingRate, undefined);
        assert.equal(snap.oiUsd, undefined);
        assert.equal(snap.btcTrend1h, 'bullish');
    });

    it('multi-format exports (JSONL, Tabular CSV, SFT JSONL) validate cleanly and never zero-fill or leak', () => {
        const rec = trainingRecordFromSignal(makeSignalRow(0, true));
        // JSONL
        const jsonl = formatTrainingCorpusJsonl([rec]);
        const parsedJsonl = JSON.parse(jsonl);
        assert.equal(parsedJsonl.recordType, 'signal');
        assert.equal(parsedJsonl.id, 'sig-0');

        // Tabular CSV
        const csv = formatTrainingTabularCsv([rec]);
        const [header, row] = csv.split('\n');
        assert.equal(header.split(',').length, TABULAR_COLUMNS.length);
        const cells = row.split(',');
        assert.equal(cells.length, TABULAR_COLUMNS.length);
        // Absent RSI14 must be empty string '', NOT '0'
        const rsiIdx = TABULAR_COLUMNS.indexOf('X_rsi14');
        assert.equal(cells[rsiIdx], '');
        const realizedIdx = TABULAR_COLUMNS.indexOf('y_realizedR');
        assert.equal(cells[realizedIdx], '1.96');

        // SFT JSONL — user prompt must NOT contain outcome/aftermath/realizedR/recordType/declineReason,
        // and assistant completion must NOT hallucinate future outcome/aftermath text
        const sft = formatTrainingSftJsonl([rec]);
        const parsedSft = JSON.parse(sft);
        assert.equal(parsedSft.messages.length, 3);
        const userJson = JSON.parse(parsedSft.messages[1].content);
        assert.equal('outcome' in userJson, false);
        assert.equal('aftermath' in userJson, false);
        assert.equal('recordType' in userJson, false);
        assert.equal('realizedR' in userJson.setup, false);
        assert.equal('declineReason' in userJson.setup, false);
        assert.equal(parsedSft.messages[2].content.includes('Realized Outcome'), false);
        assert.equal(parsedSft.metadata.realizedR, 1.96);
    });

    it('regression checks: NaN entry timestamp fallback, live_candles preservation, paper overlay ID map, aftermath horizon gating, and SFT WIN without R', () => {
        // 1. Trade without decidedAt MUST pick analysis.createdAt, NOT close timestamp
        const entryIso = new Date(Date.UTC(2026, 3, 1, 8, 0)).toISOString();
        const closeIso = new Date(Date.UTC(2026, 3, 2, 16, 0)).toISOString();
        const tradeWithAnalysisTime = {
            id: 'real-ts-1',
            source: 'manual',
            simulated: false,
            outcome: TradeOutcome.WIN,
            timestamp: closeIso,
            outcomeResolvedAt: closeIso,
            postMortem: 'Good pullback discipline',
            analysis: {
                coinName: 'BTCUSDT',
                direction: 'Long',
                confidence: 'High',
                probability: 70,
                strategy: 'Breakout',
                entryPoints: [{ description: 'entry', price: '90000' }],
                stopLoss: '89000',
                takeProfit: [{ price: '92000' }],
                marketConditions: { pattern: '', candleBehavior: '', timeframeAlignment: '', rsi: '', macd: '', sentiment: '' },
                historicalCorrelation: 'Clean setup',
                createdAt: entryIso,
            },
        } as unknown as LoggedTrade;
        const r1 = trainingRecordFromLoggedTrade(tradeWithAnalysisTime);
        assert.equal(r1.atMs, Date.parse(entryIso));
        assert.equal(r1.decision.hasEntryTimestamp, true);

        // 2. Trade with NO entry timestamp flags hasEntryTimestamp: false so backfill won't leak close time
        const tradeNoEntryTime = {
            ...tradeWithAnalysisTime,
            id: 'real-ts-2',
            analysis: { ...tradeWithAnalysisTime.analysis, createdAt: undefined },
        } as unknown as LoggedTrade;
        const r2 = trainingRecordFromLoggedTrade(tradeNoEntryTime);
        assert.equal(r2.decision.hasEntryTimestamp, false);

        // 3. Non-destructive merge: live_candles beats backfill_candles, non-null lesson survives null incoming
        const liveSnap = { interval: '15m' as const, capturedAt: r1.atMs, source: 'live_candles' as const, rsi14: 55, bookImbalancePct: 12 };
        const backfillSnap = { interval: '15m' as const, capturedAt: r1.atMs, source: 'backfill_candles' as const, rsi14: 54 };
        const existing = { ...r1, decision: { ...r1.decision, indicatorsAtEntry: liveSnap } };
        const incoming = { ...r1, decision: { ...r1.decision, indicatorsAtEntry: backfillSnap }, lesson: { postMortem: null } };
        const [merged] = mergeTrainingArchive([existing], [incoming]);
        assert.equal((merged.decision.indicatorsAtEntry as { source: string }).source, 'live_candles');
        assert.equal(merged.lesson.postMortem, 'Good pullback discipline');

        // 4. Paper overlay map matches raw positionId for paper-${posId} records
        const paperRec = {
            ...r1,
            recordType: 'paper_trade' as const,
            id: 'paper-pos-42',
            decision: { ...r1.decision, indicatorsAtEntry: liveSnap },
            provenance: { positionId: 'pos-42' },
        };
        const overlayMap = buildArchiveOverlayMap([paperRec]);
        assert.ok(overlayMap.get('paper:pos-42')?.indicatorsAtEntry);

        // 5. Aftermath horizon gating does not re-fetch until a new horizon has elapsed
        const closedAt = Date.UTC(2026, 3, 1, 12, 0);
        const partialAft = { points: [{ horizon: '1h' }] };
        assert.equal(hasNewlyElapsedAftermathHorizon(partialAft, closedAt, closedAt + 2 * BAR_1H), false);
        assert.equal(hasNewlyElapsedAftermathHorizon(partialAft, closedAt, closedAt + 4 * BAR_1H), true);

        // 6. SFT classifies WIN trade without realizedR as TAKE LONG (not PASS)
        const sftWin = JSON.parse(formatTrainingSftJsonl([r1]));
        assert.ok(sftWin.messages[2].content.includes('Verdict: TAKE LONG'));
    });
});
