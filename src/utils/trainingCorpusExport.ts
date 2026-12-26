/**
 * trainingCorpusExport — pure multi-format ML & fine-tuning exporters over the
 * unified training corpus (`UnifiedTrainingRecord[]`).
 *
 * FORMATS:
 *  1. `training-corpus.jsonl`  — newline-delimited structured JSON records
 *                                (`decision`, `outcome`, `lesson`, `provenance`).
 *  2. `training-tabular.csv`   — flat `X_*` (decision-time inputs only) and
 *                                `y_*` (post-decision labels only) matrix for
 *                                LightGBM / XGBoost / PyTorch. Absent values
 *                                stay empty cells — NEVER zero-filled.
 *  3. `training-sft.jsonl`     — chat fine-tuning pairs (`messages: [system,
 *                                user, assistant]`) where `user` carries ONLY
 *                                `decision.*` (zero lookahead leakage!).
 */

import type { TradeIndicatorSnapshot } from '../types/paper';
import type { TradeAftermath, UnifiedTrainingRecord } from '../types/training';

const csvCell = (value: unknown): string => {
    if (value === null || value === undefined) return '';
    if (typeof value === 'boolean') return value ? '1' : '0';
    if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
    const str = Array.isArray(value) ? value.join('|') : String(value);
    return /[",\r\n]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
};

/** Strictly flat tabular columns: X_* strictly from decision, y_* strictly from outcome. */
export const TABULAR_COLUMNS: readonly string[] = [
    // Identity & chronological split key
    'id', 'recordType', 'source', 'timestamp', 'atMs', 'symbol', 'direction', 'simulated',
    // X_* — strictly knowable at decision time
    'X_strategy', 'X_plannedRr', 'X_stopDistancePct', 'X_leverage', 'X_riskPctOfEquity',
    'X_correlatedBetaHeatPct', 'X_sessionUtc', 'X_entryHourUtc', 'X_entryDayOfWeekUtc',
    'X_marketRegime', 'X_conviction', 'X_indicatorSource',
    'X_rsi14', 'X_macdHist', 'X_stochK', 'X_adx', 'X_adxRegime', 'X_emaStack',
    'X_priceVsEma20Pct', 'X_priceVsEma50Pct', 'X_priceVsEma200Pct',
    'X_atrPct', 'X_stopInAtr', 'X_bbPercentB', 'X_bbBandwidth',
    'X_rvol', 'X_vwapDistPct', 'X_bookImbalancePct', 'X_htfAligned',
    'X_fundingRate', 'X_minutesToNextFunding', 'X_oiChange24hPct', 'X_oiPriceQuadrant',
    'X_longShortRatio', 'X_takerBuySellRatio',
    'X_btcTrend1h', 'X_btcTrend4h', 'X_btcRsi14', 'X_btcChange1hPct', 'X_btcFundingRate', 'X_symbolBetaToBtc',
    // y_* — strictly post-decision labels
    'y_resolved', 'y_outcome', 'y_realizedR', 'y_pnlAmount', 'y_pnlPercent',
    'y_mfeR', 'y_maeR', 'y_holdingDurationMs', 'y_exitReason',
    'y_patternTags', 'y_aftermathClass', 'y_aftermathPeakFavR', 'y_aftermathPeakAdvR',
    'y_aftermath1hPct', 'y_aftermath4hPct', 'y_aftermath12hPct', 'y_aftermath24hPct',
];

const aftermathPointPct = (a: TradeAftermath | null | undefined, horizon: '1h' | '4h' | '12h' | '24h'): number | null => {
    const pt = a?.points?.find(p => p.horizon === horizon);
    return pt ? pt.movePctFromExit : null;
};

export interface TrainingExportOptions {
    /** Include anonymized/frozen replay practice drills (default: true). */
    includeReplayPractice?: boolean;
}

const filterForExport = (
    records: readonly UnifiedTrainingRecord[],
    opts?: TrainingExportOptions,
): readonly UnifiedTrainingRecord[] => {
    if (opts?.includeReplayPractice === false) {
        return records.filter(r => r.provenance?.source !== 'replay_practice' && r.decision?.replayPractice !== true);
    }
    return records;
};

/** Export unified training records as newline-delimited JSON (`training-corpus.jsonl`). */
export const formatTrainingCorpusJsonl = (
    records: readonly UnifiedTrainingRecord[],
    opts?: TrainingExportOptions,
): string =>
    filterForExport(records, opts).map(r => JSON.stringify(r)).join('\n');

/** Export unified training records as a flat X_/y_ matrix (`training-tabular.csv`). */
export const formatTrainingTabularCsv = (
    records: readonly UnifiedTrainingRecord[],
    opts?: TrainingExportOptions,
): string => {
    const lines: string[] = [TABULAR_COLUMNS.join(',')];
    for (const r of filterForExport(records, opts)) {
        const d = r.decision;
        const o = r.outcome;
        const ind = (d.indicatorsAtEntry ?? null) as TradeIndicatorSnapshot | null;
        const aft = (o.aftermath ?? null) as TradeAftermath | null;
        const sourceLabel = typeof r.provenance?.source === 'string' ? r.provenance.source : r.recordType;
        const row: unknown[] = [
            r.id, r.recordType, sourceLabel, r.timestamp, r.atMs, r.symbol, r.direction, d.simulated,
            d.strategy, d.plannedRr, d.stopDistancePct, d.leverage, d.riskPctOfEquity,
            d.correlatedBetaHeatPct, d.sessionUtc, d.entryHourUtc, d.entryDayOfWeekUtc,
            d.marketRegime, d.conviction, ind?.source ?? null,
            ind?.rsi14 ?? null, ind?.macdHist ?? null, ind?.stochK ?? null, ind?.adx ?? null,
            ind?.adxRegime ?? null, ind?.emaStack ?? null,
            ind?.priceVsEma20Pct ?? null, ind?.priceVsEma50Pct ?? null, ind?.priceVsEma200Pct ?? null,
            ind?.atrPct ?? null, ind?.stopInAtr ?? null, ind?.bbPercentB ?? null, ind?.bbBandwidth ?? null,
            ind?.rvol ?? null, ind?.vwapDistPct ?? null, ind?.bookImbalancePct ?? null,
            ind?.htfAlignedWithSide ?? d.htfAligned ?? null,
            ind?.fundingRate ?? d.fundingRateAtEntry ?? null, ind?.minutesToNextFunding ?? null,
            ind?.oiChange24hPct ?? null, ind?.oiPriceQuadrant ?? null,
            ind?.longShortRatio ?? null, ind?.takerBuySellRatio ?? null,
            ind?.btcTrend1h ?? null, ind?.btcTrend4h ?? null, ind?.btcRsi14 ?? null,
            ind?.btcChange1hPct ?? null, ind?.btcFundingRate ?? null, ind?.symbolBetaToBtc ?? null,
            o.resolved, o.outcome, o.realizedR, o.pnlAmount, o.pnlPercent,
            o.mfeR, o.maeR, o.holdingDurationMs, o.exitReason,
            Array.isArray(o.patternTags) ? o.patternTags : null,
            aft?.classification ?? null, aft?.peakPostExitFavorableR ?? null, aft?.peakPostExitAdverseR ?? null,
            aftermathPointPct(aft, '1h'), aftermathPointPct(aft, '4h'),
            aftermathPointPct(aft, '12h'), aftermathPointPct(aft, '24h'),
        ];
        lines.push(row.map(csvCell).join(','));
    }
    return lines.join('\n');
};

const SFT_SYSTEM_PROMPT = [
    'You are a disciplined crypto futures market analyst and risk manager.',
    'Given ONLY the decision-time market structure, indicators, derivatives context, and bracket geometry,',
    'state a clear take-or-pass verdict with direction, concrete entry/stop/target levels, and risk reasoning.',
].join(' ');

const isWinningOutcome = (r: UnifiedTrainingRecord): boolean => {
    const out = String(r.outcome.outcome ?? '').toLowerCase();
    if (out === 'win' || out === 'won') return true;
    const realizedR = typeof r.outcome.realizedR === 'number' && Number.isFinite(r.outcome.realizedR)
        ? r.outcome.realizedR : null;
    return realizedR !== null && realizedR > 0;
};

/**
 * Export resolved unified records as chat SFT / reward-modeling JSONL (`training-sft.jsonl`).
 * STRICT ZERO LEAKAGE:
 *  - `user` message carries ONLY decision-time market/setup inputs (stripping
 *    `recordType` and `declineReason` so a pass label never leaks into the prompt).
 *  - `assistant` message carries ONLY decision-time action/plan reasoning (never
 *    hallucinating future realized R or post-exit aftermath inside the completion).
 *  - Post-decision labels (`realizedR`, `outcome`, `aftermathClass`, `whyWonOrLost`)
 *    live strictly inside `metadata` for reward modeling, DPO, or winner-only filtering.
 */
export const formatTrainingSftJsonl = (
    records: readonly UnifiedTrainingRecord[],
    opts?: TrainingExportOptions,
): string => {
    const lines: string[] = [];
    for (const r of filterForExport(records, opts)) {
        if (r.outcome.resolved !== true) continue;
        const outcomeLabel = String(r.outcome.outcome ?? 'unknown');
        // Never-triggered signals never tested the thesis — exclude from take/pass SFT pairs
        if (outcomeLabel.toLowerCase() === 'never_triggered') continue;

        const cleanDecision: Record<string, unknown> = { ...r.decision };
        delete cleanDecision.declineReason;
        delete cleanDecision.hasEntryTimestamp;

        const userPayload = {
            timestamp: r.timestamp,
            symbol: r.symbol,
            direction: r.direction,
            setup: cleanDecision,
        };
        const realizedR = typeof r.outcome.realizedR === 'number' && Number.isFinite(r.outcome.realizedR)
            ? r.outcome.realizedR : null;
        const won = isWinningOutcome(r);
        const action = r.recordType === 'declined_pass'
            ? (r.outcome.skipCost === true ? `TAKE ${r.direction.toUpperCase()}` : 'PASS')
            : (won ? `TAKE ${r.direction.toUpperCase()}` : 'PASS');

        const reasoning = r.recordType === 'declined_pass' && typeof r.decision.declineReason === 'string' && r.decision.declineReason.trim()
            ? r.decision.declineReason.trim()
            : typeof r.decision.thesis === 'string' && r.decision.thesis.trim()
                ? r.decision.thesis.trim()
                : 'No written thesis recorded.';
        const entryStr = typeof r.decision.entry === 'string' ? r.decision.entry : 'n/a';
        const stopStr = typeof r.decision.stopLoss === 'string' ? r.decision.stopLoss : 'n/a';
        const tps = Array.isArray(r.decision.takeProfits) && r.decision.takeProfits.length > 0
            ? (r.decision.takeProfits as string[]).join(' / ')
            : 'n/a';
        const assistantLines = [
            `Verdict: ${action}`,
            `Symbol: ${r.symbol} (${r.direction})`,
            `Levels: Entry ${entryStr} | Stop ${stopStr} | Targets ${tps}`,
            `Reasoning: ${reasoning}`,
        ];
        const aft = r.outcome.aftermath as TradeAftermath | null | undefined;
        const entry = {
            messages: [
                { role: 'system', content: SFT_SYSTEM_PROMPT },
                { role: 'user', content: JSON.stringify(userPayload) },
                { role: 'assistant', content: assistantLines.join('\n') },
            ],
            metadata: {
                schemaVersion: r.schemaVersion,
                recordType: r.recordType,
                source: typeof r.provenance?.source === 'string' ? r.provenance.source : r.recordType,
                id: r.id,
                atMs: r.atMs,
                symbol: r.symbol,
                direction: r.direction,
                realizedR,
                outcome: outcomeLabel,
                won,
                whyWonOrLost: typeof r.outcome.whyWonOrLost === 'string' ? r.outcome.whyWonOrLost : null,
                aftermathClass: aft?.classification ?? null,
                aftermathSummary: aft?.summary ?? null,
            },
        };
        lines.push(JSON.stringify(entry));
    }
    return lines.join('\n');
};
