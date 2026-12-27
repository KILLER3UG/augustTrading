import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { UnifiedTrainingRecord } from '../src/types/training';
import {
    auditTrainingDataset,
    computePatternEdgeMatrix,
    PATTERN_EDGE_MIN_SAMPLES,
} from '../src/services/journal/patternEdgeAnalytics';

const makeRec = (i: number, opts: {
    recordType?: UnifiedTrainingRecord['recordType'];
    realizedR: number;
    sessionUtc?: string;
    adxRegime?: string;
    oiPriceQuadrant?: string;
    btcTrend1h?: string;
    patternTags?: string[];
    replayPractice?: boolean;
    atMs?: number;
}): UnifiedTrainingRecord => {
    const atMs = opts.atMs ?? (Date.UTC(2026, 0, 1) + i * 3_600_000);
    const won = opts.realizedR > 0;
    return {
        schemaVersion: 2,
        recordType: opts.recordType ?? 'signal',
        id: `rec-${i}`,
        timestamp: new Date(atMs).toISOString(),
        atMs,
        symbol: 'ETHUSDT',
        direction: 'long',
        incomplete: false,
        missing: [],
        decision: {
            sessionUtc: opts.sessionUtc ?? 'NewYork',
            plannedRr: 2.0,
            ...(opts.replayPractice ? { replayPractice: true } : {}),
            indicatorsAtEntry: {
                interval: '15m',
                capturedAt: atMs,
                source: 'live_candles',
                rsi14: 55,
                adx: 28,
                stopInAtr: 1.2,
                adxRegime: opts.adxRegime ?? 'trending',
                oiPriceQuadrant: opts.oiPriceQuadrant ?? 'long_build',
                btcTrend1h: opts.btcTrend1h ?? 'bullish',
                fundingRate: 0.0001,
            },
        },
        outcome: {
            resolved: true,
            outcome: won ? 'won' : 'lost',
            realizedR: opts.realizedR,
            patternTags: opts.patternTags ?? ['btc_tide_aligned'],
            aftermath: {
                measuredAt: atMs + 4 * 3_600_000,
                interval: '15m',
                classification: 'clean_exit',
                summary: 'Clean exit',
                points: [{ horizon: '1h', hours: 1, barTime: atMs + 3_600_000, closePrice: 3100, movePctFromExit: 0.5, moveRFromExit: 0.2, favorableExcursionR: 0.3, adverseExcursionR: 0.1 }],
                peakPostExitFavorableR: 0.3,
                peakPostExitAdverseR: 0.1,
            },
        },
        lesson: {},
        provenance: opts.replayPractice ? { source: 'replay_practice' } : { source: 'signal' },
    };
};

describe('Phase 6: Pattern Edge Matrix (N >= 30) & Dataset Quality Auditor', () => {
    it('strictly refuses to badge Edge or Bleed below N = 30 even with 29/29 wins', () => {
        const thin = Array.from({ length: PATTERN_EDGE_MIN_SAMPLES - 1 }, (_, i) =>
            makeRec(i, { realizedR: 2.0, sessionUtc: 'London' }),
        );
        const rows = computePatternEdgeMatrix(thin, 'sessionUtc');
        assert.equal(rows.length, 1);
        assert.equal(rows[0].n, 29);
        assert.equal(rows[0].verdict, 'insufficient');
    });

    it('badges Edge only when N >= 30 AND both 70% IS and 30% OOS chronological holdout are positive', () => {
        // Persistent edge across all 35 samples
        const persistent = Array.from({ length: 35 }, (_, i) =>
            makeRec(i, { realizedR: i % 3 === 0 ? -1.0 : 1.5, oiPriceQuadrant: 'long_build' }),
        );
        const edgeRows = computePatternEdgeMatrix(persistent, 'oiPriceQuadrant');
        assert.equal(edgeRows[0].verdict, 'edge');
        assert.ok((edgeRows[0].inSampleExpectancyR ?? 0) > 0);
        assert.ok((edgeRows[0].holdoutExpectancyR ?? 0) > 0);

        // Overfit / decaying pattern: first 24 win (+2.0R), last 11 lose (-1.0R) -> MUST be unconfirmed!
        const decaying = [
            ...Array.from({ length: 24 }, (_, i) => makeRec(i, { realizedR: 2.0, btcTrend1h: 'bullish' })),
            ...Array.from({ length: 11 }, (_, i) => makeRec(24 + i, { realizedR: -1.0, btcTrend1h: 'bullish' })),
        ];
        const decayRows = computePatternEdgeMatrix(decaying, 'btcTrend1h');
        assert.equal(decayRows[0].n, 35);
        assert.ok((decayRows[0].inSampleExpectancyR ?? 0) > 0);
        assert.ok((decayRows[0].holdoutExpectancyR ?? 0) < 0);
        assert.equal(decayRows[0].verdict, 'unconfirmed');
    });

    it('auditTrainingDataset computes taken-vs-pass balance, completeness %, and non-overlapping 70/15/15 splits', () => {
        const corpus: UnifiedTrainingRecord[] = [
            ...Array.from({ length: 20 }, (_, i) => makeRec(i, { recordType: 'signal', realizedR: i % 2 === 0 ? 1.8 : -1.0 })),
            ...Array.from({ length: 10 }, (_, i) => makeRec(20 + i, { recordType: 'paper_trade', realizedR: 1.2, replayPractice: i < 4 })),
            ...Array.from({ length: 5 }, (_, i) => makeRec(30 + i, { recordType: 'declined_pass', realizedR: -0.5 })),
        ];
        const audit = auditTrainingDataset(corpus, { includeReplayPractice: true });
        assert.equal(audit.totalRecords, 35);
        assert.equal(audit.takenCount, 30);
        assert.equal(audit.declinedPassCount, 5);
        assert.equal(audit.replayPracticeCount, 4);
        assert.equal(audit.readiness, 'growing');

        // Verify strict chronological zero-overlap across train / val / test
        const [train, val, test] = audit.splits;
        assert.ok(train.count > 0 && val.count > 0 && test.count > 0);
        assert.ok((train.maxAtMs ?? Infinity) < (val.minAtMs ?? -Infinity), 'train and val must not overlap');
        assert.ok((val.maxAtMs ?? Infinity) < (test.minAtMs ?? -Infinity), 'val and test must not overlap');

        // Excluding replayPractice reduces count by 4
        const noReplay = auditTrainingDataset(corpus, { includeReplayPractice: false });
        assert.equal(noReplay.totalRecords, 31);
        assert.equal(noReplay.replayPracticeCount, 0);
    });

    it('regression checks: undated rows excluded from holdout, tied clusters split backward, never_triggered excluded from splits', () => {
        // 1. 25 undated rows (atMs: 0) + 10 dated rows -> only 10 dated R rows, MUST stay insufficient!
        const undatedMix = [
            ...Array.from({ length: 25 }, (_, i) => makeRec(i, { realizedR: 2.0, sessionUtc: 'Asia', atMs: 0 })),
            ...Array.from({ length: 10 }, (_, i) => makeRec(25 + i, { realizedR: 2.0, sessionUtc: 'Asia' })),
        ];
        const undatedRows = computePatternEdgeMatrix(undatedMix, 'sessionUtc');
        assert.equal(undatedRows[0].verdict, 'insufficient');

        // 2. Tied timestamp cluster spanning 70%..100% steps backward to keep OOS non-empty and non-overlapping
        const tiedTail = [
            ...Array.from({ length: 25 }, (_, i) => makeRec(i, { realizedR: 1.5, sessionUtc: 'Late', atMs: Date.UTC(2026, 1, 1) + i * 3_600_000 })),
            ...Array.from({ length: 15 }, (_, i) => makeRec(25 + i, { realizedR: 1.5, sessionUtc: 'Late', atMs: Date.UTC(2026, 2, 1) })),
        ];
        const tiedRows = computePatternEdgeMatrix(tiedTail, 'sessionUtc');
        assert.equal(tiedRows[0].holdoutCount, 15);
        assert.equal(tiedRows[0].verdict, 'edge');

        // 3. never_triggered signals are excluded from 70/15/15 ML splits
        const neverTrig: UnifiedTrainingRecord = {
            ...makeRec(99, { realizedR: 0 }),
            outcome: { resolved: true, outcome: 'never_triggered', realizedR: 0 },
        };
        const audit = auditTrainingDataset([neverTrig]);
        assert.equal(audit.neverTriggeredCount, 1);
        assert.equal(audit.splits.reduce((s, x) => s + x.count, 0), 0);
    });
});
