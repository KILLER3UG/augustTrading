/**
 * training — shared vocabulary for the unified ML training corpus, post-exit
 * aftermath readings, and append-only training archive.
 *
 * STRICT LEAKAGE CONTRACT:
 *  - `decision` holds ONLY information knowable AT DECISION / ENTRY time (X).
 *  - `outcome` holds ONLY post-decision resolution, execution, exit indicators,
 *    and post-exit aftermath (y).
 *  - `lesson` holds ONLY post-hoc review notes.
 *  - Absent measurements stay `null` or omitted — never zero-filled.
 */

export type TradeAftermathHorizon = '1h' | '4h' | '12h' | '24h';

export type AftermathClassification =
    | 'stopped_out_before_run'
    | 'good_stop_saved_loss'
    | 'exited_too_early'
    | 'clean_exit'
    | 'inconclusive';

export interface TradeAftermathPoint {
    horizon: TradeAftermathHorizon;
    hours: number;
    /** Open timestamp of the closed candle that settled this horizon. */
    barTime: number;
    closePrice: number;
    /** Signed % move from exitPrice in the trade's direction (+ = ran further our way). */
    movePctFromExit: number;
    /** Signed R move from exitPrice using initial risk |entry - stop|, or null if unknown. */
    moveRFromExit: number | null;
    /** Peak favorable excursion in R over [closedAt, closedAt + horizon], >= 0 or null. */
    favorableExcursionR: number | null;
    /** Peak adverse excursion in R over [closedAt, closedAt + horizon], >= 0 or null. */
    adverseExcursionR: number | null;
}

export interface TradeAftermath {
    measuredAt: number;
    interval: '15m' | '1h';
    classification: AftermathClassification;
    summary: string;
    points: TradeAftermathPoint[];
    peakPostExitFavorableR: number | null;
    peakPostExitAdverseR: number | null;
}

export type UnifiedRecordType = 'signal' | 'declined_pass' | 'paper_trade' | 'real_trade';

export interface UnifiedTrainingRecord {
    schemaVersion: 2;
    recordType: UnifiedRecordType;
    id: string;
    /** ISO timestamp of decision/emission/open time (chronological anchor). */
    timestamp: string;
    /** Epoch ms of decision/emission/open time. */
    atMs: number;
    symbol: string;
    direction: 'long' | 'short' | 'neutral';
    incomplete: boolean;
    missing: string[];
    /** Strictly knowable AT DECISION TIME (model input X). */
    decision: Record<string, unknown>;
    /** Strictly post-decision outcome, excursions, exit indicators, aftermath (y). */
    outcome: Record<string, unknown>;
    /** Post-hoc review notes and lessons. */
    lesson: Record<string, unknown>;
    provenance: Record<string, unknown>;
}

export interface TrainingArchiveEnvelope {
    v: 1;
    records: UnifiedTrainingRecord[];
}
