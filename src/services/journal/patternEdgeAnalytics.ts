/**
 * patternEdgeAnalytics — statistically disciplined Pattern Edge Matrix (N >= 30
 * with chronological 70/30 holdout check) and Dataset Quality Auditor (70/15/15
 * chronological train/val/test splits + per-feature completeness).
 *
 * STATISTICAL HONESTY:
 *  - Below `PATTERN_EDGE_MIN_SAMPLES` (30), buckets show raw counts ONLY and
 *    NEVER claim 'edge' or 'bleed'.
 *  - At `N >= 30`, 'edge' / 'bleed' unlocks ONLY when the chronological first
 *    70% (in-sample) and last 30% (out-of-sample holdout) agree in sign with
 *    zero timestamp overlap across the split boundary.
 */

import type { TradeIndicatorSnapshot } from '../../types/paper';
import type { TradeAftermath, UnifiedTrainingRecord } from '../../types/training';

export const PATTERN_EDGE_MIN_SAMPLES = 30;
export const MIN_HOLDOUT_SAMPLES = 5;
export const EDGE_EXPECTANCY_THRESHOLD_R = 0.15;

export type EdgeSourceFilter = 'all' | 'signal' | 'paper_trade' | 'real_trade';
export type EdgeDimension = 'sessionUtc' | 'adxRegime' | 'oiPriceQuadrant' | 'btcTrend1h' | 'patternTags';
export type EdgeVerdict = 'insufficient' | 'edge' | 'bleed' | 'unconfirmed';

export interface PatternEdgeRow {
    dimension: EdgeDimension;
    bucket: string;
    n: number;
    wins: number;
    losses: number;
    evens: number;
    winRatePct: number;
    expectancyR: number | null;
    inSampleCount: number;
    holdoutCount: number;
    inSampleExpectancyR: number | null;
    holdoutExpectancyR: number | null;
    holdoutSplitAtMs: number | null;
    verdict: EdgeVerdict;
    note: string;
}

export interface FeatureCompletenessRow {
    feature: string;
    label: string;
    present: number;
    total: number;
    pct: number;
}

export interface ChronologicalSplitSummary {
    name: 'train' | 'val' | 'test';
    count: number;
    minAtMs: number | null;
    maxAtMs: number | null;
}

export interface DatasetQualityAudit {
    totalRecords: number;
    takenCount: number;
    signalCount: number;
    paperCount: number;
    realCount: number;
    declinedPassCount: number;
    replayPracticeCount: number;
    resolvedTakenCount: number;
    wins: number;
    losses: number;
    evens: number;
    openCount: number;
    neverTriggeredCount: number;
    winRatePct: number | null;
    readiness: 'thin' | 'growing' | 'ready';
    readinessNote: string;
    completeness: FeatureCompletenessRow[];
    splits: ChronologicalSplitSummary[];
}

const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);
const round1 = (n: number): number => Math.round(n * 10) / 10;
const round2 = (n: number): number => Math.round(n * 100) / 100;
const round3 = (n: number): number => Math.round(n * 1000) / 1000;

const isReplay = (r: UnifiedTrainingRecord): boolean =>
    r.provenance?.source === 'replay_practice' || r.decision?.replayPractice === true;

const outcomeKindOf = (r: UnifiedTrainingRecord): 'win' | 'loss' | 'even' | 'open' | 'never_triggered' => {
    const raw = String(r.outcome.outcome ?? '').toLowerCase();
    if (raw === 'never_triggered' || raw === 'entry_not_hit' || raw === 'skipped') return 'never_triggered';
    if (r.outcome.resolved !== true) return 'open';
    if (raw === 'win' || raw === 'won') return 'win';
    if (raw === 'loss' || raw === 'lost') return 'loss';
    if (raw === 'breakeven' || raw === 'even') return 'even';
    const rv = r.outcome.realizedR;
    if (finite(rv)) return rv > 0.02 ? 'win' : rv < -0.02 ? 'loss' : 'even';
    return 'even';
};

const meanOf = (vals: readonly number[]): number | null =>
    vals.length === 0 ? null : round3(vals.reduce((a, b) => a + b, 0) / vals.length);

/**
 * Pick the nearest split index inside `(minIdx, maxIdx)` with zero timestamp
 * overlap (`sorted[idx - 1].atMs < sorted[idx].atMs`), checking both backward
 * and forward around `targetIdx` so tied clusters don't collapse one side to 0.
 */
const nonOverlappingSplitIndex = (
    sorted: readonly { atMs: number }[],
    targetIdx: number,
    minIdx = 1,
    maxIdx = sorted.length - 1,
): number | null => {
    if (sorted.length < 2 || minIdx > maxIdx) return null;
    const clamped = Math.max(minIdx, Math.min(maxIdx, targetIdx));
    let fwd = clamped;
    while (fwd <= maxIdx && sorted[fwd - 1].atMs === sorted[fwd].atMs) fwd += 1;
    let bwd = clamped;
    while (bwd >= minIdx && sorted[bwd - 1].atMs === sorted[bwd].atMs) bwd -= 1;

    const fwdOk = fwd <= maxIdx && sorted[fwd - 1].atMs < sorted[fwd].atMs;
    const bwdOk = bwd >= minIdx && sorted[bwd - 1].atMs < sorted[bwd].atMs;
    if (fwdOk && bwdOk) return (fwd - clamped) <= (clamped - bwd) ? fwd : bwd;
    if (fwdOk) return fwd;
    if (bwdOk) return bwd;
    return null;
};

const extractDimensionBuckets = (r: UnifiedTrainingRecord, dim: EdgeDimension): string[] => {
    const ind = (r.decision.indicatorsAtEntry ?? null) as TradeIndicatorSnapshot | null;
    switch (dim) {
        case 'sessionUtc': {
            const s = typeof r.decision.sessionUtc === 'string' ? r.decision.sessionUtc.trim() : '';
            return s ? [s] : [];
        }
        case 'adxRegime':
            return ind?.adxRegime ? [ind.adxRegime] : [];
        case 'oiPriceQuadrant':
            return ind?.oiPriceQuadrant ? [ind.oiPriceQuadrant] : [];
        case 'btcTrend1h':
            return ind?.btcTrend1h ? [ind.btcTrend1h] : [];
        case 'patternTags': {
            const tags = r.outcome.patternTags;
            if (!Array.isArray(tags)) return [];
            return [...new Set(tags.filter((t): t is string => typeof t === 'string' && t.trim().length > 0))];
        }
    }
};

/**
 * Compute Pattern Edge Matrix rows for one dimension across resolved taken
 * records (signals, paper trades, real trades), strictly enforcing N >= 30 and
 * chronological 70/30 holdout verification.
 */
export const computePatternEdgeMatrix = (
    records: readonly UnifiedTrainingRecord[],
    dimension: EdgeDimension,
    opts: { source?: EdgeSourceFilter; includeReplayPractice?: boolean } = {},
): PatternEdgeRow[] => {
    const source = opts.source ?? 'all';
    const includeReplay = opts.includeReplayPractice !== false;

    const eligible = records.filter(r => {
        if (r.recordType === 'declined_pass') return false;
        if (source !== 'all' && r.recordType !== source) return false;
        if (!includeReplay && isReplay(r)) return false;
        const kind = outcomeKindOf(r);
        return kind === 'win' || kind === 'loss' || kind === 'even';
    });

    const groups = new Map<string, UnifiedTrainingRecord[]>();
    for (const r of eligible) {
        for (const bucket of extractDimensionBuckets(r, dimension)) {
            const list = groups.get(bucket);
            if (list) list.push(r);
            else groups.set(bucket, [r]);
        }
    }

    const rows: PatternEdgeRow[] = [];
    for (const [bucket, items] of groups.entries()) {
        const sorted = [...items].sort((a, b) => a.atMs - b.atMs || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
        let wins = 0;
        let losses = 0;
        let evens = 0;
        for (const item of sorted) {
            const k = outcomeKindOf(item);
            if (k === 'win') wins += 1;
            else if (k === 'loss') losses += 1;
            else evens += 1;
        }
        const n = sorted.length;
        // Chronological holdout requires strictly valid, dated (atMs > 0) R-labeled rows
        const rEntries = sorted
            .map(item => ({ atMs: item.atMs, r: item.outcome.realizedR }))
            .filter((e): e is { atMs: number; r: number } => finite(e.atMs) && e.atMs > 0 && finite(e.r));

        const splitIdx = nonOverlappingSplitIndex(rEntries, Math.floor(rEntries.length * 0.7));
        const inSample = splitIdx !== null ? rEntries.slice(0, splitIdx) : rEntries;
        const holdout = splitIdx !== null ? rEntries.slice(splitIdx) : [];
        const fullExp = meanOf(rEntries.map(e => e.r));
        const isExp = meanOf(inSample.map(e => e.r));
        const oosExp = meanOf(holdout.map(e => e.r));
        const holdoutSplitAtMs = holdout.length > 0 ? holdout[0].atMs : null;

        let verdict: EdgeVerdict = 'insufficient';
        let note = n >= PATTERN_EDGE_MIN_SAMPLES && rEntries.length < PATTERN_EDGE_MIN_SAMPLES
            ? `Only ${rEntries.length}/${PATTERN_EDGE_MIN_SAMPLES} dated rows carry realized R (out of ${n} total).`
            : `Raw counts only (${n}/${PATTERN_EDGE_MIN_SAMPLES} minimum samples to claim edge).`;

        if (n >= PATTERN_EDGE_MIN_SAMPLES && rEntries.length >= PATTERN_EDGE_MIN_SAMPLES) {
            if (inSample.length < MIN_HOLDOUT_SAMPLES || holdout.length < MIN_HOLDOUT_SAMPLES || isExp === null || oosExp === null || fullExp === null) {
                verdict = 'unconfirmed';
                note = `Reached N=${n}, but chronological holdout split (${inSample.length} IS / ${holdout.length} OOS) is too thin to verify persistence.`;
            } else if (fullExp >= EDGE_EXPECTANCY_THRESHOLD_R && isExp > 0 && oosExp > 0) {
                verdict = 'edge';
                note = `Confirmed out-of-sample: +${isExp.toFixed(2)}R (70% IS) → +${oosExp.toFixed(2)}R (30% OOS).`;
            } else if (fullExp <= -EDGE_EXPECTANCY_THRESHOLD_R && isExp < 0 && oosExp < 0) {
                verdict = 'bleed';
                note = `Persistent bleed out-of-sample: ${isExp.toFixed(2)}R (70% IS) → ${oosExp.toFixed(2)}R (30% OOS).`;
            } else {
                verdict = 'unconfirmed';
                note = `Did not hold across chronological 70/30 split (${isExp >= 0 ? '+' : ''}${isExp.toFixed(2)}R IS vs ${oosExp >= 0 ? '+' : ''}${oosExp.toFixed(2)}R OOS).`;
            }
        }

        rows.push({
            dimension,
            bucket,
            n,
            wins,
            losses,
            evens,
            winRatePct: n > 0 ? round1((wins / n) * 100) : 0,
            expectancyR: fullExp,
            inSampleCount: inSample.length,
            holdoutCount: holdout.length,
            inSampleExpectancyR: isExp,
            holdoutExpectancyR: oosExp,
            holdoutSplitAtMs,
            verdict,
            note,
        });
    }

    return rows.sort((a, b) => b.n - a.n || a.bucket.localeCompare(b.bucket));
};

/** Audit unified training corpus quality, completeness, balance, and 70/15/15 chronological splits. */
export const auditTrainingDataset = (
    records: readonly UnifiedTrainingRecord[],
    opts: { includeReplayPractice?: boolean } = {},
): DatasetQualityAudit => {
    const includeReplay = opts.includeReplayPractice !== false;
    const filtered = includeReplay ? records : records.filter(r => !isReplay(r));

    let signalCount = 0;
    let paperCount = 0;
    let realCount = 0;
    let declinedPassCount = 0;
    let replayPracticeCount = 0;
    let wins = 0;
    let losses = 0;
    let evens = 0;
    let openCount = 0;
    let neverTriggeredCount = 0;

    for (const r of filtered) {
        if (isReplay(r)) replayPracticeCount += 1;
        if (r.recordType === 'signal') signalCount += 1;
        else if (r.recordType === 'paper_trade') paperCount += 1;
        else if (r.recordType === 'real_trade') realCount += 1;
        else if (r.recordType === 'declined_pass') declinedPassCount += 1;

        if (r.recordType !== 'declined_pass') {
            const k = outcomeKindOf(r);
            if (k === 'win') wins += 1;
            else if (k === 'loss') losses += 1;
            else if (k === 'even') evens += 1;
            else if (k === 'open') openCount += 1;
            else if (k === 'never_triggered') neverTriggeredCount += 1;
        }
    }

    const takenCount = signalCount + paperCount + realCount;
    const resolvedTakenCount = wins + losses + evens;
    const winRatePct = resolvedTakenCount > 0 ? round1((wins / resolvedTakenCount) * 100) : null;

    const readiness: DatasetQualityAudit['readiness'] = resolvedTakenCount >= 100
        ? 'ready'
        : resolvedTakenCount >= PATTERN_EDGE_MIN_SAMPLES
            ? 'growing'
            : 'thin';
    const readinessNote = readiness === 'ready'
        ? `${resolvedTakenCount} resolved taken setups — sufficient for tabular baseline training with chronological 70/15/15 splits.`
        : readiness === 'growing'
            ? `${resolvedTakenCount} resolved taken setups — enough for single-factor edge checks (N >= 30), keep collecting toward 100+ for ML.`
            : `Only ${resolvedTakenCount} resolved taken setups — too thin for ML training; emit more signals or run Replay Practice drills.`;

    const total = filtered.length;
    const checkFeature = (
        feature: string,
        label: string,
        predicate: (r: UnifiedTrainingRecord) => boolean,
    ): FeatureCompletenessRow => {
        const present = filtered.filter(predicate).length;
        return { feature, label, present, total, pct: total > 0 ? round2((present / total) * 100) : 0 };
    };

    const indOf = (r: UnifiedTrainingRecord): TradeIndicatorSnapshot | null =>
        (r.decision.indicatorsAtEntry as TradeIndicatorSnapshot | null) ?? null;

    const completeness: FeatureCompletenessRow[] = [
        checkFeature('indicatorsAtEntry', 'Entry indicators', r => Boolean(indOf(r))),
        checkFeature('rsi14', 'RSI (14)', r => finite(indOf(r)?.rsi14)),
        checkFeature('adx', 'ADX / Regime', r => finite(indOf(r)?.adx)),
        checkFeature('stopInAtr', 'Stop distance (ATR)', r => finite(indOf(r)?.stopInAtr)),
        checkFeature('plannedRr', 'Planned R:R', r => finite(r.decision.plannedRr)),
        checkFeature('fundingRate', 'Funding rate', r => finite(indOf(r)?.fundingRate ?? r.decision.fundingRateAtEntry)),
        checkFeature('oiPriceQuadrant', 'OI × Price quadrant', r => Boolean(indOf(r)?.oiPriceQuadrant)),
        checkFeature('btcTrend1h', 'BTC 1h tide', r => Boolean(indOf(r)?.btcTrend1h)),
        checkFeature('aftermath', 'Post-exit aftermath', r => {
            const a = r.outcome.aftermath as TradeAftermath | null | undefined;
            return Boolean(a && Array.isArray(a.points) && a.points.length > 0);
        }),
    ];

    // Strict chronological non-overlapping 70 / 15 / 15 splits over dated resolved records
    // (excluding unfilled `never_triggered` / `entry_not_hit` / `skipped` rows).
    const resolvedSorted = filtered
        .filter(r => {
            if (r.outcome.resolved !== true || !finite(r.atMs) || r.atMs <= 0) return false;
            if (r.recordType === 'declined_pass') return true;
            const kind = outcomeKindOf(r);
            return kind === 'win' || kind === 'loss' || kind === 'even';
        })
        .sort((a, b) => a.atMs - b.atMs || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

    const trainSplit = nonOverlappingSplitIndex(resolvedSorted, Math.floor(resolvedSorted.length * 0.7));
    const trainEnd = trainSplit ?? resolvedSorted.length;
    const desiredValEnd = trainEnd >= Math.floor(resolvedSorted.length * 0.85)
        ? trainEnd + Math.max(1, Math.floor((resolvedSorted.length - trainEnd) / 2))
        : Math.floor(resolvedSorted.length * 0.85);
    const valSplit = trainEnd < resolvedSorted.length
        ? nonOverlappingSplitIndex(resolvedSorted, desiredValEnd, trainEnd + 1, resolvedSorted.length - 1)
        : null;
    const valEnd = valSplit ?? resolvedSorted.length;

    const toSplit = (name: 'train' | 'val' | 'test', slice: readonly UnifiedTrainingRecord[]): ChronologicalSplitSummary => ({
        name,
        count: slice.length,
        minAtMs: slice.length > 0 ? slice[0].atMs : null,
        maxAtMs: slice.length > 0 ? slice[slice.length - 1].atMs : null,
    });

    const splits: ChronologicalSplitSummary[] = [
        toSplit('train', resolvedSorted.slice(0, trainEnd)),
        toSplit('val', resolvedSorted.slice(trainEnd, valEnd)),
        toSplit('test', resolvedSorted.slice(valEnd)),
    ];

    return {
        totalRecords: total,
        takenCount,
        signalCount,
        paperCount,
        realCount,
        declinedPassCount,
        replayPracticeCount,
        resolvedTakenCount,
        wins,
        losses,
        evens,
        openCount,
        neverTriggeredCount,
        winRatePct,
        readiness,
        readinessNote,
        completeness,
        splits,
    };
};
