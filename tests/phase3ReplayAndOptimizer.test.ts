import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Kline } from '../src/services/analysis/MarketDataService';
import type { LoggedTrade } from '../src/types/trade';
import type { UnifiedTrainingRecord } from '../src/types/training';
import { TradeOutcome } from '../src/types/enums';
import {
    anonymizeReplaySeries,
    buildReplayAnalysisPrompt,
    computeReplayIndicatorsAtCursor,
    openReplayPosition,
    REPLAY_INTERVAL_MS,
    replayResultToTrainingRecord,
    stepReplayPosition,
    visibleReplayBars,
} from '../src/services/paper/replayPractice';
import {
    computePaperVsRealCalibration,
    evaluateStopAndTrailSweep,
} from '../src/services/backtesting/StopLossOptimizerService';
import { formatTrainingCorpusJsonl } from '../src/utils/trainingCorpusExport';

const BAR_15M = REPLAY_INTERVAL_MS['15m'];

const makeSeries = (startMs: number, count: number): Kline[] =>
    Array.from({ length: count }, (_, i) => {
        const wave = Math.sin(i * 0.35) * 4 + i * 0.25;
        const base = 100 + wave;
        return {
            time: startMs + i * BAR_15M,
            open: base,
            high: base + 1.8 + (i % 3) * 0.4,
            low: base - 1.6 - (i % 2) * 0.3,
            close: base + (i % 2 === 0 ? 0.9 : -0.5),
            volume: 1000 + (i % 7) * 250,
        };
    });

describe('Phase 3: Anonymized Replay Practice & StopLossOptimizer Extensions', () => {
    it('enforces zero lookahead: bars after cursorIndex never affect visible bars, indicators, or prompts', () => {
        const start = Date.UTC(2026, 0, 1, 0, 0);
        const cursor = 65;
        const seriesA = makeSeries(start, 100);
        const seriesB = seriesA.map((b, i) => (i > cursor ? { ...b, open: 1, high: 2, low: 0.5, close: 1 } : b));

        assert.equal(visibleReplayBars(seriesA, cursor).length, cursor + 1);
        const indA = computeReplayIndicatorsAtCursor({ symbol: 'ETHUSDT', klines: seriesA, cursorIndex: cursor, interval: '15m', side: 'long', stopLoss: 110 });
        const indB = computeReplayIndicatorsAtCursor({ symbol: 'ETHUSDT', klines: seriesB, cursorIndex: cursor, interval: '15m', side: 'long', stopLoss: 110 });
        assert.deepEqual(indA, indB);

        const promptA = buildReplayAnalysisPrompt({ symbol: 'ETHUSDT', klines: seriesA, cursorIndex: cursor, interval: '15m' });
        const promptB = buildReplayAnalysisPrompt({ symbol: 'ETHUSDT', klines: seriesB, cursorIndex: cursor, interval: '15m' });
        assert.equal(promptA, promptB);
    });

    it('anonymizer preserves all dimensionless indicators within 1e-6 while masking symbol, price, and dates', () => {
        const start = Date.UTC(2025, 4, 15, 0, 0);
        const series = makeSeries(start, 90);
        const cursor = 80;
        const stopLoss = series[cursor].close * 0.97;
        const params = { alias: 'ASSET_A', priceScale: 2.3719, timeOffsetMs: 730 * 24 * 60 * 60 * 1000 };

        const raw = computeReplayIndicatorsAtCursor({ symbol: 'BTCUSDT', klines: series, cursorIndex: cursor, interval: '15m', side: 'long', stopLoss });
        const anon = computeReplayIndicatorsAtCursor({ symbol: 'BTCUSDT', klines: series, cursorIndex: cursor, interval: '15m', side: 'long', stopLoss, anonymize: params });
        assert.ok(raw && anon);

        const exactDimensionlessKeys = ['rsi14', 'adx', 'atrPct', 'stopInAtr', 'bbPercentB', 'bbBandwidth', 'rvol', 'vwapDistPct'] as const;
        for (const k of exactDimensionlessKeys) {
            const a = raw[k];
            const b = anon[k];
            assert.ok(typeof a === 'number' && typeof b === 'number', `missing ${k}`);
            assert.ok(Math.abs(a - b) <= 1e-6, `${k} drifted under anonymization: ${a} vs ${b}`);
        }
        // EMA-distance percentages derive from `roundPrice(ema)` in TechnicalAnalysisService (2-decimal tick rounding)
        for (const k of ['priceVsEma20Pct', 'priceVsEma50Pct'] as const) {
            const a = raw[k];
            const b = anon[k];
            assert.ok(typeof a === 'number' && typeof b === 'number', `missing ${k}`);
            assert.ok(Math.abs(a - b) <= 0.02, `${k} drifted beyond roundPrice tolerance: ${a} vs ${b}`);
        }
        assert.equal(raw.emaStack, anon.emaStack);

        const scaledSeries = anonymizeReplaySeries(series, params);
        assert.notEqual(scaledSeries[0].close, series[0].close);
        assert.notEqual(scaledSeries[0].time, series[0].time);

        const prompt = buildReplayAnalysisPrompt({ symbol: 'BTCUSDT', klines: series, cursorIndex: cursor, interval: '15m', anonymize: params });
        assert.ok(prompt.includes('ASSET_A'));
        assert.equal(prompt.includes('BTCUSDT'), false);
        assert.equal(prompt.includes('2025-'), false);
    });

    it('steps replay positions with conservative stop-first rule and isolates drills in ML export', () => {
        const start = Date.UTC(2026, 1, 1, 0, 0);
        const base = makeSeries(start, 70);
        const cursor = 65;
        const entry = base[cursor].close;
        const opened = openReplayPosition({
            symbol: 'SOLUSDT',
            interval: '15m',
            klines: base,
            cursorIndex: cursor,
            side: 'long',
            stopLoss: entry - 2,
            takeProfit: entry + 4,
            thesis: 'Breakout drill',
        });
        assert.equal(opened.ok, true);
        if (!opened.ok) return;

        // Next bar hits BOTH stop and target -> must settle stop-first with ambiguous: true
        const mutated = [...base];
        mutated[cursor + 1] = {
            ...mutated[cursor + 1],
            open: entry,
            high: entry + 5,
            low: entry - 3,
            close: entry + 3,
        };
        const stepped = stepReplayPosition(opened.position, mutated, cursor + 1);
        assert.equal(stepped.status, 'closed');
        if (stepped.status !== 'closed') return;
        assert.equal(stepped.result.exitReason, 'sl');
        assert.equal(stepped.result.ambiguous, true);
        assert.ok(stepped.result.realizedR < -1);

        const rec = replayResultToTrainingRecord(stepped.result);
        assert.equal(rec.provenance.source, 'replay_practice');
        assert.equal(rec.decision.replayPractice, true);

        assert.equal(formatTrainingCorpusJsonl([rec], { includeReplayPractice: true }).split('\n').filter(Boolean).length, 1);
        assert.equal(formatTrainingCorpusJsonl([rec], { includeReplayPractice: false }).trim(), '');
    });

    it('evaluateStopAndTrailSweep enforces chronological non-overlapping OOS split and detects overfit', () => {
        const makeRecord = (i: number, mfeR: number, maeR: number, realizedR: number): UnifiedTrainingRecord => ({
            schemaVersion: 2,
            recordType: 'signal',
            id: `s-${i}`,
            timestamp: new Date(Date.UTC(2026, 0, 1) + i * 3_600_000).toISOString(),
            atMs: Date.UTC(2026, 0, 1) + i * 3_600_000,
            symbol: 'BTCUSDT',
            direction: 'long',
            incomplete: false,
            missing: [],
            decision: { plannedRr: 2.0, indicatorsAtEntry: { stopInAtr: 1.0 } },
            outcome: { resolved: true, realizedR, mfeR, maeR },
            lesson: {},
            provenance: {},
        });

        // First 14 trades (in-sample) win easily; last 6 trades (out-of-sample) all lose -> overfitWarning MUST fire!
        const records: UnifiedTrainingRecord[] = [
            ...Array.from({ length: 14 }, (_, i) => makeRecord(i, 2.2, -0.4, 2.0)),
            ...Array.from({ length: 6 }, (_, i) => makeRecord(14 + i, 0.2, -2.5, -1.0)),
        ];
        // Pass shuffled to ensure chronological sort is enforced
        const shuffled = [...records].reverse();
        const report = evaluateStopAndTrailSweep(shuffled);
        assert.equal(report.totalEligible, 20);
        assert.equal(report.hasEnoughData, true);
        assert.equal(report.inSampleCount, 14);
        assert.equal(report.outOfSampleCount, 6);
        assert.equal(report.splitTimestampMs, Date.UTC(2026, 0, 1) + 14 * 3_600_000);
        const hold1x = report.variants.find(v => v.atrMultiplier === 1.0 && v.policy === 'hold_to_target');
        assert.ok(hold1x);
        assert.ok((hold1x.inSampleExpectancyR ?? 0) > 1.5);
        assert.ok((hold1x.outOfSampleExpectancyR ?? 0) < 0);
        assert.equal(hold1x.overfitWarning, true);
    });

    it('computePaperVsRealCalibration stays insufficient below 3 real trades and calibrates at >=3 each', () => {
        const makeTrade = (id: string, simulated: boolean, realizedR: number): LoggedTrade => ({
            id,
            simulated,
            outcome: realizedR > 0 ? TradeOutcome.WIN : TradeOutcome.LOSS,
            realizedR,
            costR: simulated ? 0.04 : 0.08,
            timestamp: new Date().toISOString(),
        } as unknown as LoggedTrade);

        const thin = computePaperVsRealCalibration([makeTrade('p1', true, 1.0), makeTrade('r1', false, 0.8)]);
        assert.equal(thin.status, 'insufficient');
        assert.equal(thin.realMinusPaperR, null);

        const full = computePaperVsRealCalibration([
            makeTrade('p1', true, 1.0), makeTrade('p2', true, 1.0), makeTrade('p3', true, 1.0),
            makeTrade('r1', false, 0.7), makeTrade('r2', false, 0.7), makeTrade('r3', false, 0.7),
        ]);
        assert.equal(full.status, 'calibrated');
        assert.equal(full.realMinusPaperR, -0.3);
        assert.ok(full.note.includes('trail paper'));

        // Regression: 3 real trades WITHOUT finite realizedR must stay 'insufficient'
        const missingR = computePaperVsRealCalibration([
            makeTrade('p1', true, 1.0), makeTrade('p2', true, 1.0), makeTrade('p3', true, 1.0),
            { id: 'r1', simulated: false, outcome: TradeOutcome.WIN, timestamp: new Date().toISOString() } as unknown as LoggedTrade,
            { id: 'r2', simulated: false, outcome: TradeOutcome.LOSS, timestamp: new Date().toISOString() } as unknown as LoggedTrade,
            { id: 'r3', simulated: false, outcome: TradeOutcome.WIN, timestamp: new Date().toISOString() } as unknown as LoggedTrade,
        ]);
        assert.equal(missingR.status, 'insufficient');
    });

    it('regression checks: stop-first TP1 sweep, censored stop-out conservatism, and ambiguous MFE freeze', () => {
        // A trade that reached both TP1 (mfeR 1.5) and the stop (maeR -1.2) counts as -1.0R, also with
        // tp1_scale_50_be_trail.
        const makeStopOut = (i: number): UnifiedTrainingRecord => ({
            schemaVersion: 2,
            recordType: 'paper_trade',
            id: `so-${i}`,
            timestamp: new Date(Date.UTC(2026, 0, 1) + i * 3_600_000).toISOString(),
            atMs: Date.UTC(2026, 0, 1) + i * 3_600_000,
            symbol: 'BTCUSDT',
            direction: 'long',
            incomplete: false,
            missing: [],
            decision: { plannedRr: 2.0, indicatorsAtEntry: { stopInAtr: 1.0 } },
            // Censored stop-out with NO aftermath: widening to 2.0x must NOT halve -1R to -0.5R
            outcome: { resolved: true, exitReason: 'sl', realizedR: -1.0, mfeR: 1.5, maeR: -1.0, aftermath: null },
            lesson: {},
            provenance: {},
        });
        const sweep = evaluateStopAndTrailSweep(Array.from({ length: 20 }, (_, i) => makeStopOut(i)));
        const tp1At1x = sweep.variants.find(v => v.atrMultiplier === 1.0 && v.policy === 'tp1_scale_50_be_trail');
        const holdAt2x = sweep.variants.find(v => v.atrMultiplier === 2.0 && v.policy === 'hold_to_target');
        assert.equal(tp1At1x?.fullExpectancyR, -1.0, 'tp1_scale_50_be_trail must obey stop-first when both hit');
        assert.equal(holdAt2x?.fullExpectancyR, -1.0, 'censored stop-out without aftermath must not be halved by 2x stop');

        // 2. Ambiguous bar on replay stop-first must NOT credit that bar's favorable wick to MFE
        const start = Date.UTC(2026, 1, 1, 0, 0);
        const base = makeSeries(start, 70);
        const cursor = 65;
        const entry = base[cursor].close;
        const opened = openReplayPosition({
            symbol: 'SOLUSDT', interval: '15m', klines: base, cursorIndex: cursor,
            side: 'long', stopLoss: entry - 2, takeProfit: entry + 4,
        });
        assert.equal(opened.ok, true);
        if (!opened.ok) return;
        const mutated = [...base];
        mutated[cursor + 1] = { ...mutated[cursor + 1], open: entry, high: entry + 6, low: entry - 3, close: entry + 4 };
        const res = stepReplayPosition(opened.position, mutated, cursor + 1);
        assert.equal(res.status, 'closed');
        if (res.status === 'closed') {
            assert.equal(res.result.mfeR, 0, 'ambiguous stop-first bar must not credit favorable wick');
        }
    });
});
