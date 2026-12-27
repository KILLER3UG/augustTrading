/**
 * replayPractice — frozen-bar bar-by-bar replay practice engine with
 * anti-memorization anonymization for blind AI analysis.
 *
 * ZERO-LOOKAHEAD GUARANTEE:
 *  - `visibleReplayBars(klines, cursorIndex)` slices strictly `[0..cursorIndex]`.
 *  - Entry/exit indicators run via `computeIndicatorSnapshotFromKlines` with
 *    `asOfMs = cursorBar.time + barMs`, so NO candle after `cursorIndex` can
 *    ever reach charts, indicators, or prompts.
 *  - Completed drills save to `trainingArchive` with `provenance.source =
 *    'replay_practice'` and `decision.replayPractice = true`, completely
 *    isolated from live and paper broker equity.
 *
 * ANTI-MEMORIZATION SHIELD:
 *  - `anonymizeReplaySeries` replaces the symbol with an alias (`ASSET_A`),
 *    shifts timestamps by an arbitrary offset, and multiplies every OHLC price
 *    by a positive constant `priceScale`. Every dimensionless indicator
 *    (RSI, ADX, BB %B, BB Bandwidth, ATR%, R:R, stopInAtr, VWAP dist%, RVOL)
 *    is mathematically invariant under positive linear price scaling, while
 *    LLM memorization of famous historical price/date moves is defeated.
 */

import type { TradeIndicatorSnapshot } from '../../types/paper';
import type { UnifiedTrainingRecord } from '../../types/training';
import type { Kline } from '../analysis/MarketDataService';
import { computeIndicatorSnapshotFromKlines } from './paperIndicatorSnapshot';
import { utcSessionOf } from './paperEntryContext';
import { TRAINING_SCHEMA_VERSION } from '../../utils/trainingRecord';

export type ReplayInterval = '15m' | '1h' | '4h';

export const REPLAY_INTERVAL_MS: Record<ReplayInterval, number> = {
    '15m': 15 * 60_000,
    '1h': 60 * 60_000,
    '4h': 4 * 60 * 60_000,
};

/** Default conservative round-trip cost (taker + slippage, both sides) in bps. */
export const REPLAY_ROUND_TRIP_COST_BPS = 12;

const finitePos = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0;
const round2 = (n: number): number => Math.round(n * 100) / 100;
const round4 = (n: number): number => Math.round(n * 10_000) / 10_000;

/** Strictly slice ONLY bars at or before `cursorIndex` (zero lookahead). */
export const visibleReplayBars = (
    klines: readonly Kline[],
    cursorIndex: number,
): Kline[] => {
    if (klines.length === 0 || cursorIndex < 0) return [];
    const clamped = Math.min(Math.floor(cursorIndex), klines.length - 1);
    return klines.slice(0, clamped + 1);
};

export interface ReplayAnonymizationParams {
    alias: string;
    priceScale: number;
    timeOffsetMs: number;
}

export const generateAnonymizationParams = (alias = 'ASSET_A', rng: () => number = Math.random): ReplayAnonymizationParams => {
    // Pick a scale clearly away from 1.0 so raw prices are unrecognizable
    const lowRange = rng() < 0.5;
    const rawScale = lowRange ? 0.35 + rng() * 0.45 : 1.25 + rng() * 1.6;
    const priceScale = round4(rawScale);
    // Shift forward 1–5 years into synthetic future timestamps
    const daysShift = 365 + Math.floor(rng() * 1460);
    const timeOffsetMs = daysShift * 24 * 60 * 60 * 1000;
    return { alias, priceScale, timeOffsetMs };
};

/**
 * Linearly scale all OHLC prices by `priceScale`, scale base volume inversely
 * (`volume / priceScale`, preserving notional volume & dimensionless RVOL/VWAP/OBV),
 * and shift timestamps by `timeOffsetMs`. Every dimensionless indicator (RSI,
 * ADX, %B, ATR%, RVOL, VWAP dist%, R:R) is preserved while raw coin/date/volume
 * fingerprinting is eliminated.
 */
export const anonymizeReplaySeries = (
    klines: readonly Kline[],
    params: ReplayAnonymizationParams,
): Kline[] => {
    if (!finitePos(params.priceScale)) {
        throw new Error('priceScale must be a finite positive number');
    }
    return klines.map(k => ({
        time: k.time + params.timeOffsetMs,
        open: k.open * params.priceScale,
        high: k.high * params.priceScale,
        low: k.low * params.priceScale,
        close: k.close * params.priceScale,
        volume: k.volume / params.priceScale,
    }));
};

/** Compute zero-lookahead indicators at `cursorIndex` (optionally on anonymized bars). */
export const computeReplayIndicatorsAtCursor = (opts: {
    symbol: string;
    klines: readonly Kline[];
    cursorIndex: number;
    interval: ReplayInterval;
    side: 'long' | 'short';
    stopLoss?: number;
    anonymize?: ReplayAnonymizationParams | null;
}): TradeIndicatorSnapshot | undefined => {
    const visible = visibleReplayBars(opts.klines, opts.cursorIndex);
    if (visible.length < 20) return undefined;
    const series = opts.anonymize ? anonymizeReplaySeries(visible, opts.anonymize) : visible;
    const last = series[series.length - 1];
    const barMs = REPLAY_INTERVAL_MS[opts.interval];
    const scaledStop = opts.stopLoss !== undefined && opts.anonymize
        ? opts.stopLoss * opts.anonymize.priceScale
        : opts.stopLoss;
    return computeIndicatorSnapshotFromKlines({
        symbol: opts.anonymize ? opts.anonymize.alias : opts.symbol,
        klines: series,
        interval: opts.interval,
        asOfMs: last.time + barMs,
        side: opts.side,
        refPrice: last.close,
        stopLoss: scaledStop,
        source: 'backfill_candles',
    });
};

/** Build a blind analysis prompt strictly from bars <= cursorIndex (anonymized when enabled). */
export const buildReplayAnalysisPrompt = (opts: {
    symbol: string;
    klines: readonly Kline[];
    cursorIndex: number;
    interval: ReplayInterval;
    anonymize?: ReplayAnonymizationParams | null;
}): string => {
    const visible = visibleReplayBars(opts.klines, opts.cursorIndex);
    if (visible.length === 0) return 'No bars available for replay analysis.';
    const series = opts.anonymize ? anonymizeReplaySeries(visible, opts.anonymize) : visible;
    const label = opts.anonymize ? opts.anonymize.alias : opts.symbol;
    const last = series[series.length - 1];
    const recent = series.slice(-12);
    const snap = computeReplayIndicatorsAtCursor({
        symbol: opts.symbol,
        klines: opts.klines,
        cursorIndex: opts.cursorIndex,
        interval: opts.interval,
        side: 'long',
        anonymize: opts.anonymize,
    });
    const recentLines = recent.map(b =>
        `${new Date(b.time).toISOString().slice(0, 16)}Z O:${b.open.toPrecision(6)} H:${b.high.toPrecision(6)} L:${b.low.toPrecision(6)} C:${b.close.toPrecision(6)} V:${Math.round(b.volume)}`,
    );
    const indSummary = snap
        ? [
            snap.rsi14 !== undefined ? `RSI14=${snap.rsi14}` : null,
            snap.adx !== undefined ? `ADX=${snap.adx} (${snap.adxRegime ?? ''})` : null,
            snap.atrPct !== undefined ? `ATR%=${snap.atrPct}%` : null,
            snap.emaStack ? `EMAStack=${snap.emaStack}` : null,
            snap.bbPercentB !== undefined ? `BB%B=${snap.bbPercentB}` : null,
            snap.rvol !== undefined ? `RVOL=${snap.rvol}x` : null,
            snap.vwapDistPct !== undefined ? `VWAPDist=${snap.vwapDistPct}%` : null,
        ].filter(Boolean).join(' | ')
        : 'Insufficient history (<20 bars)';

    return [
        `Blind Replay Practice Analysis — ${label} (${opts.interval})${opts.anonymize ? ' [Anonymized: scaled price & shifted clock]' : ''}`,
        `Frozen bar close: ${last.close.toPrecision(6)} at ${new Date(last.time).toISOString()}`,
        `Indicators (strictly closed bars): ${indSummary}`,
        'Last 12 closed candles:',
        ...recentLines,
        'Evaluate whether there is a Long, Short, or Pass setup here. State exact entry, stop loss, take profit, and invalidation.',
    ].join('\n');
};

export interface ReplayPosition {
    id: string;
    symbol: string;
    interval: ReplayInterval;
    side: 'long' | 'short';
    entryIndex: number;
    openedAt: number;
    entryPrice: number;
    stopLoss: number;
    takeProfit: number;
    thesis: string;
    highPrice: number;
    lowPrice: number;
    barsHeld: number;
    indicatorsAtEntry?: TradeIndicatorSnapshot;
}

export interface ReplayPracticeResult {
    id: string;
    symbol: string;
    interval: ReplayInterval;
    side: 'long' | 'short';
    openedAt: number;
    closedAt: number;
    entryPrice: number;
    exitPrice: number;
    stopLoss: number;
    takeProfit: number;
    thesis: string;
    exitReason: 'tp' | 'sl' | 'manual_close' | 'end_of_tape';
    outcome: 'win' | 'loss' | 'even';
    grossR: number;
    feeR: number;
    realizedR: number;
    mfeR: number;
    maeR: number;
    barsHeld: number;
    ambiguous: boolean;
    indicatorsAtEntry?: TradeIndicatorSnapshot;
    indicatorsAtExit?: TradeIndicatorSnapshot;
}

export const openReplayPosition = (opts: {
    symbol: string;
    interval: ReplayInterval;
    klines: readonly Kline[];
    cursorIndex: number;
    side: 'long' | 'short';
    stopLoss: number;
    takeProfit: number;
    thesis?: string;
}): { ok: true; position: ReplayPosition } | { ok: false; error: string } => {
    const visible = visibleReplayBars(opts.klines, opts.cursorIndex);
    if (visible.length === 0) return { ok: false, error: 'No visible candle at cursor.' };
    const bar = visible[visible.length - 1];
    const entry = bar.close;
    if (!finitePos(entry) || !finitePos(opts.stopLoss) || !finitePos(opts.takeProfit)) {
        return { ok: false, error: 'Entry, stop loss, and take profit must be positive prices.' };
    }
    if (opts.side === 'long' && !(opts.stopLoss < entry && opts.takeProfit > entry)) {
        return { ok: false, error: 'For a Long, stop loss must be below entry and take profit above entry.' };
    }
    if (opts.side === 'short' && !(opts.stopLoss > entry && opts.takeProfit < entry)) {
        return { ok: false, error: 'For a Short, stop loss must be above entry and take profit below entry.' };
    }
    const barMs = REPLAY_INTERVAL_MS[opts.interval];
    const indicatorsAtEntry = computeIndicatorSnapshotFromKlines({
        symbol: opts.symbol,
        klines: visible,
        interval: opts.interval,
        asOfMs: bar.time + barMs,
        side: opts.side,
        refPrice: entry,
        stopLoss: opts.stopLoss,
        source: 'backfill_candles',
    });
    return {
        ok: true,
        position: {
            id: `replay-${bar.time}-${Math.random().toString(36).slice(2, 7)}`,
            symbol: opts.symbol.trim().toUpperCase(),
            interval: opts.interval,
            side: opts.side,
            entryIndex: visible.length - 1,
            openedAt: bar.time + barMs,
            entryPrice: entry,
            stopLoss: opts.stopLoss,
            takeProfit: opts.takeProfit,
            thesis: (opts.thesis ?? '').trim(),
            highPrice: entry,
            lowPrice: entry,
            barsHeld: 0,
            indicatorsAtEntry,
        },
    };
};

const finalizeReplayPosition = (
    pos: ReplayPosition,
    exitPrice: number,
    closedAt: number,
    exitReason: ReplayPracticeResult['exitReason'],
    ambiguous: boolean,
    visibleAtExit: readonly Kline[],
): ReplayPracticeResult => {
    const dir = pos.side === 'long' ? 1 : -1;
    const riskDist = Math.abs(pos.entryPrice - pos.stopLoss);
    const grossR = riskDist > 0 ? round4(((exitPrice - pos.entryPrice) * dir) / riskDist) : 0;
    const costDist = pos.entryPrice * (REPLAY_ROUND_TRIP_COST_BPS / 10_000);
    const feeR = riskDist > 0 ? round4(costDist / riskDist) : 0;
    const realizedR = round2(grossR - feeR);
    const bestPx = pos.side === 'long' ? pos.highPrice : pos.lowPrice;
    const worstPx = pos.side === 'long' ? pos.lowPrice : pos.highPrice;
    const mfeR = riskDist > 0 ? round2(Math.max(0, ((bestPx - pos.entryPrice) * dir) / riskDist)) : 0;
    const maeR = riskDist > 0 ? round2(-Math.max(0, ((pos.entryPrice - worstPx) * dir) / riskDist)) : 0;
    const outcome: ReplayPracticeResult['outcome'] = realizedR > 0.02 ? 'win' : realizedR < -0.02 ? 'loss' : 'even';
    const indicatorsAtExit = computeIndicatorSnapshotFromKlines({
        symbol: pos.symbol,
        klines: visibleAtExit,
        interval: pos.interval,
        asOfMs: closedAt,
        side: pos.side,
        refPrice: exitPrice,
        stopLoss: pos.stopLoss,
        source: 'backfill_candles',
    });
    return {
        id: pos.id,
        symbol: pos.symbol,
        interval: pos.interval,
        side: pos.side,
        openedAt: pos.openedAt,
        closedAt,
        entryPrice: pos.entryPrice,
        exitPrice,
        stopLoss: pos.stopLoss,
        takeProfit: pos.takeProfit,
        thesis: pos.thesis,
        exitReason,
        outcome,
        grossR,
        feeR,
        realizedR,
        mfeR,
        maeR,
        barsHeld: pos.barsHeld,
        ambiguous,
        indicatorsAtEntry: pos.indicatorsAtEntry,
        indicatorsAtExit,
    };
};

/** Advance an open replay position across one newly revealed bar (conservative stop-first). */
export const stepReplayPosition = (
    pos: ReplayPosition,
    klines: readonly Kline[],
    nextIndex: number,
): { status: 'open'; position: ReplayPosition } | { status: 'closed'; result: ReplayPracticeResult } => {
    const visible = visibleReplayBars(klines, nextIndex);
    if (visible.length === 0 || nextIndex <= pos.entryIndex) {
        return { status: 'open', position: pos };
    }
    const bar = visible[visible.length - 1];
    const barMs = REPLAY_INTERVAL_MS[pos.interval];
    const hitStop = pos.side === 'long' ? bar.low <= pos.stopLoss : bar.high >= pos.stopLoss;
    const hitTarget = pos.side === 'long' ? bar.high >= pos.takeProfit : bar.low <= pos.takeProfit;
    const closedAt = bar.time + barMs;

    if (hitStop && hitTarget) {
        // Conservative stop-first rule: do NOT credit the ambiguous bar's favorable wick to MFE
        const gapStop = pos.side === 'long' ? Math.min(bar.open, pos.stopLoss) : Math.max(bar.open, pos.stopLoss);
        const stopPos: ReplayPosition = {
            ...pos,
            highPrice: pos.side === 'long' ? pos.highPrice : Math.max(pos.highPrice, bar.high),
            lowPrice: pos.side === 'long' ? Math.min(pos.lowPrice, bar.low) : pos.lowPrice,
            barsHeld: pos.barsHeld + 1,
        };
        return { status: 'closed', result: finalizeReplayPosition(stopPos, gapStop, closedAt, 'sl', true, visible) };
    }
    const nextPos: ReplayPosition = {
        ...pos,
        highPrice: Math.max(pos.highPrice, bar.high),
        lowPrice: Math.min(pos.lowPrice, bar.low),
        barsHeld: pos.barsHeld + 1,
    };
    if (hitStop) {
        const fillPx = pos.side === 'long' ? Math.min(bar.open, pos.stopLoss) : Math.max(bar.open, pos.stopLoss);
        return { status: 'closed', result: finalizeReplayPosition(nextPos, fillPx, closedAt, 'sl', false, visible) };
    }
    if (hitTarget) {
        const fillPx = pos.side === 'long' ? Math.max(bar.open, pos.takeProfit) : Math.min(bar.open, pos.takeProfit);
        return { status: 'closed', result: finalizeReplayPosition(nextPos, fillPx, closedAt, 'tp', false, visible) };
    }
    return { status: 'open', position: nextPos };
};

export const closeReplayPositionManually = (
    pos: ReplayPosition,
    klines: readonly Kline[],
    cursorIndex: number,
    reason: 'manual_close' | 'end_of_tape' = 'manual_close',
): ReplayPracticeResult => {
    const visible = visibleReplayBars(klines, cursorIndex);
    const bar = visible[visible.length - 1];
    const exitPrice = bar ? bar.close : pos.entryPrice;
    const closedAt = bar ? bar.time + REPLAY_INTERVAL_MS[pos.interval] : pos.openedAt;
    return finalizeReplayPosition(pos, exitPrice, closedAt, reason, false, visible);
};

/** Convert a finished replay drill into a leak-free UnifiedTrainingRecord tagged `source: 'replay_practice'`. */
export const replayResultToTrainingRecord = (res: ReplayPracticeResult): UnifiedTrainingRecord => {
    const riskDist = Math.abs(res.entryPrice - res.stopLoss);
    const plannedRr = riskDist > 0 ? round4(Math.abs(res.takeProfit - res.entryPrice) / riskDist) : null;
    const stopDistancePct = finitePos(res.entryPrice) ? round4((riskDist / res.entryPrice) * 100) : null;
    const targetDistancePct = finitePos(res.entryPrice) ? round4((Math.abs(res.takeProfit - res.entryPrice) / res.entryPrice) * 100) : null;

    return {
        schemaVersion: TRAINING_SCHEMA_VERSION,
        recordType: 'paper_trade',
        id: res.id,
        timestamp: new Date(res.openedAt).toISOString(),
        atMs: res.openedAt,
        symbol: res.symbol,
        direction: res.side,
        incomplete: !res.indicatorsAtEntry,
        missing: res.indicatorsAtEntry ? [] : ['indicatorsAtEntry'],
        decision: {
            symbol: res.symbol,
            direction: res.side === 'long' ? 'Long' : 'Short',
            simulated: true,
            replayPractice: true,
            hasEntryTimestamp: true,
            strategy: 'replay_practice',
            thesis: res.thesis || null,
            entry: String(res.entryPrice),
            stopLoss: String(res.stopLoss),
            takeProfits: [String(res.takeProfit)],
            plannedRr,
            stopDistancePct,
            targetDistancesPct: targetDistancePct !== null ? [targetDistancePct] : [],
            sessionUtc: utcSessionOf(res.openedAt),
            entryHourUtc: new Date(res.openedAt).getUTCHours(),
            entryDayOfWeekUtc: new Date(res.openedAt).getUTCDay(),
            indicatorsAtEntry: res.indicatorsAtEntry ?? null,
        },
        outcome: {
            outcome: res.outcome === 'win' ? 'WIN' : res.outcome === 'loss' ? 'LOSS' : 'BREAKEVEN',
            resolved: true,
            stillOpen: false,
            outcomeResolvedAt: new Date(res.closedAt).toISOString(),
            holdingDurationMs: Math.max(0, res.closedAt - res.openedAt),
            grossR: res.grossR,
            feeR: res.feeR,
            realizedR: res.realizedR,
            weightedExitPrice: res.exitPrice,
            exitReason: res.exitReason,
            mfeR: res.mfeR,
            maeR: res.maeR,
            ambiguous: res.ambiguous,
            indicatorsAtExit: res.indicatorsAtExit ?? null,
            aftermath: null,
        },
        lesson: {},
        provenance: {
            source: 'replay_practice',
            interval: res.interval,
            barsHeld: res.barsHeld,
        },
    };
};
