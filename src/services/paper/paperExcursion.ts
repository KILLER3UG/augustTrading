/**
 * paperExcursion — pure helpers for what price did during a paper trade and
 * why it ended the way it did. Zero network, zero clock reads, zero DOM.
 */

import type { Kline } from '../../types';
import type { LoggedTrade, PaperTradeRecord } from '../../types/trade';
import { formatLevel } from '../../utils/verdictLevels';

const finitePos = (n: unknown): n is number =>
    typeof n === 'number' && Number.isFinite(n) && n > 0;

const round2 = (n: number): number => Math.round(n * 100) / 100;

/** Update running tick-observed price extremes on an open paper position. */
export const trackPaperExcursion = (
    current: { entryPrice: number; highPrice?: number; lowPrice?: number },
    low: number | undefined,
    high: number | undefined,
): { highPrice: number; lowPrice: number } => {
    let hi = finitePos(current.highPrice) ? current.highPrice : current.entryPrice;
    let lo = finitePos(current.lowPrice) ? current.lowPrice : current.entryPrice;
    if (finitePos(high) && high > hi) hi = high;
    if (finitePos(low) && low < lo) lo = low;
    if (finitePos(high) && high < lo) lo = high;
    if (finitePos(low) && low > hi) hi = low;
    return { highPrice: hi, lowPrice: lo };
};

/** Include the exit price in recorded extremes at settlement time. */
export const finalizeExcursion = (
    current: { entryPrice: number; highPrice?: number; lowPrice?: number },
    exitPrice: number,
): { highPrice?: number; lowPrice?: number } => {
    if (!finitePos(current.highPrice) && !finitePos(current.lowPrice)) return {};
    return trackPaperExcursion(current, exitPrice, exitPrice);
};

export interface PaperExcursionSummary {
    source: 'ticks' | 'candles';
    highPrice: number;
    lowPrice: number;
    bestPrice: number;
    worstPrice: number;
    /** Unleveraged price move in favor (% of entry). */
    mfePct: number;
    /** Unleveraged price move against (% of entry). */
    maePct: number;
    /** Best favorable move in R against planned stop; null if stop missing/invalid. */
    mfeR: number | null;
    /** Worst adverse move in R (positive magnitude); null if stop missing/invalid. */
    maeR: number | null;
    /** True only for candle-backed reads where the opening or closing bar overlapped outside [openedAt, closedAt]. */
    boundaryBarsIncluded?: boolean;
    candlesUsed?: number;
    interval?: string;
}

const buildExcursionMetrics = (
    side: 'long' | 'short',
    entryPrice: number,
    stopLoss: number | undefined,
    highPrice: number,
    lowPrice: number,
    meta: { source: 'ticks' | 'candles'; boundaryBarsIncluded?: boolean; candlesUsed?: number; interval?: string },
): PaperExcursionSummary | null => {
    if (!finitePos(entryPrice) || !finitePos(highPrice) || !finitePos(lowPrice)) return null;
    const isLong = side === 'long';
    const bestPrice = isLong ? highPrice : lowPrice;
    const worstPrice = isLong ? lowPrice : highPrice;
    const favDist = Math.max(0, isLong ? bestPrice - entryPrice : entryPrice - bestPrice);
    const advDist = Math.max(0, isLong ? entryPrice - worstPrice : worstPrice - entryPrice);
    const mfePct = round2((favDist / entryPrice) * 100);
    const maePct = round2((advDist / entryPrice) * 100);
    const validStop = finitePos(stopLoss)
        && (isLong ? stopLoss < entryPrice : stopLoss > entryPrice);
    const stopDist = validStop ? Math.abs(entryPrice - (stopLoss as number)) : 0;
    return {
        ...meta,
        highPrice,
        lowPrice,
        bestPrice,
        worstPrice,
        mfePct,
        maePct,
        mfeR: stopDist > 0 ? round2(favDist / stopDist) : null,
        maeR: stopDist > 0 ? round2(advDist / stopDist) : null,
    };
};

/** Compute tick-observed excursion metrics from a paper journal row. Returns
 *  `null` when the row predates tick tracking (no `highPrice`/`lowPrice`). */
export const computePaperExcursion = (
    trade: Pick<LoggedTrade, 'paper' | 'paperExits'>,
): PaperExcursionSummary | null => {
    const p = trade.paper;
    if (!p) return null;
    const slices = trade.paperExits && trade.paperExits.length > 0 ? trade.paperExits : [p];
    const highs = slices.map(s => s.highPrice).filter(finitePos);
    const lows = slices.map(s => s.lowPrice).filter(finitePos);
    if (finitePos(p.highPrice)) highs.push(p.highPrice);
    if (finitePos(p.lowPrice)) lows.push(p.lowPrice);
    if (highs.length === 0 || lows.length === 0) return null;
    const anchors = [p.entryPrice, ...slices.map(s => s.exitPrice)].filter(finitePos);
    const highPrice = Math.max(...highs, ...anchors);
    const lowPrice = Math.min(...lows, ...anchors);
    return buildExcursionMetrics(p.side, p.entryPrice, p.stopLoss, highPrice, lowPrice, { source: 'ticks' });
};

export interface CandleWindowPlan {
    interval: '5m' | '15m' | '1h' | '4h';
    barMs: number;
    limit: number;
}

/** Pick the finest kline interval whose 500-bar window reaches back to `openedAt`. */
export const selectCandleWindowInterval = (openedAt: number, nowMs: number = Date.now()): CandleWindowPlan | null => {
    if (!Number.isFinite(openedAt) || !Number.isFinite(nowMs)) return null;
    const ageMs = Math.max(0, nowMs - openedAt);
    const H = 3_600_000;
    if (ageMs <= 36 * H) return { interval: '5m', barMs: 300_000, limit: 500 };
    if (ageMs <= 5 * 24 * H) return { interval: '15m', barMs: 900_000, limit: 500 };
    if (ageMs <= 20 * 24 * H) return { interval: '1h', barMs: H, limit: 500 };
    if (ageMs <= 80 * 24 * H) return { interval: '4h', barMs: 4 * H, limit: 500 };
    return null;
};

/** Measure price extremes from historical candles overlapping `[openedAt, closedAt]`.
 *  Always anchors entry and exit prices and discloses when boundary bars overlap
 *  outside the trade window so we never state a false negative bound. */
export const measureCandleExcursion = (input: {
    side: 'long' | 'short';
    entryPrice: number;
    exitPrices: readonly number[];
    stopLoss?: number;
    openedAt: number;
    closedAt: number;
    barMs: number;
    interval?: string;
    candles: readonly Kline[];
}): PaperExcursionSummary | null => {
    const { side, entryPrice, exitPrices, stopLoss, openedAt, closedAt, barMs, interval, candles } = input;
    if (!finitePos(entryPrice) || !Number.isFinite(openedAt) || !Number.isFinite(closedAt) || closedAt < openedAt) {
        return null;
    }
    const overlapping = candles.filter(c =>
        Number.isFinite(c.time) && finitePos(c.high) && finitePos(c.low)
        && c.time + barMs > openedAt
        && (closedAt === openedAt ? c.time <= closedAt : c.time < closedAt),
    );
    if (overlapping.length === 0) return null;
    const boundaryBarsIncluded = overlapping.some(c => c.time < openedAt || c.time + barMs > closedAt);
    const anchors = [entryPrice, ...exitPrices].filter(finitePos);
    const highPrice = Math.max(...overlapping.map(c => c.high), ...anchors);
    const lowPrice = Math.min(...overlapping.map(c => c.low), ...anchors);
    return buildExcursionMetrics(side, entryPrice, stopLoss, highPrice, lowPrice, {
        source: 'candles',
        boundaryBarsIncluded,
        candlesUsed: overlapping.length,
        interval,
    });
};

const EXIT_WORD: Record<PaperTradeRecord['exitReason'], string> = {
    tp: 'Target hit',
    sl: 'Stop hit',
    manual_close: 'Closed by hand',
    liquidation: 'Liquidated',
};

const EXIT_SHORT: Record<PaperTradeRecord['exitReason'], string> = {
    tp: 'TP',
    sl: 'SL',
    manual_close: 'Close',
    liquidation: 'Liq',
};

const signedUsd = (n: number): string => {
    const abs = Math.abs(n);
    const sign = abs < 0.005 ? '' : n > 0 ? '+' : '-';
    return `${sign}$${abs.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
};

export const humanHoldingDuration = (openedAt: number, closedAt: number): string | null => {
    if (!Number.isFinite(openedAt) || !Number.isFinite(closedAt) || closedAt < openedAt) return null;
    const ms = closedAt - openedAt;
    const mins = Math.round(ms / 60_000);
    if (mins < 1) return `${Math.max(1, Math.round(ms / 1000))}s`;
    if (mins < 60) return `${mins}m`;
    const hours = Math.floor(mins / 60);
    const remMins = mins % 60;
    if (hours < 24) return remMins > 0 ? `${hours}h ${remMins}m` : `${hours}h`;
    const days = Math.floor(hours / 24);
    const remHours = hours % 24;
    return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`;
};

export interface PaperOutcomeSummary {
    headline: string;
    costNote: string | null;
    durationLabel: string | null;
    rowTag: string;
    exits: PaperTradeRecord[];
    stillOpen: boolean;
}

/** Factual summary of how and why a paper trade reached its result. */
export const summarizePaperOutcome = (
    trade: Pick<LoggedTrade, 'paper' | 'paperExits' | 'paperStillOpen'>,
): PaperOutcomeSummary => {
    const p = trade.paper;
    if (!p) {
        return { headline: '', costNote: null, durationLabel: null, rowTag: '', exits: [], stillOpen: false };
    }
    const exits = (trade.paperExits && trade.paperExits.length > 0 ? [...trade.paperExits] : [p])
        .sort((a, b) => a.closedAt - b.closedAt);
    const stillOpen = trade.paperStillOpen === true;
    const parts = exits.map(e => `${EXIT_WORD[e.exitReason]} at ${formatLevel(e.exitPrice)} (${signedUsd(e.netPnlUsd)})`);

    let headline: string;
    if (stillOpen) {
        headline = `${parts.join(', then ')}. Remaining position is still open — final outcome pending.`;
    } else if (exits.length === 1) {
        headline = `${parts[0]}.`;
    } else {
        headline = `${parts.join(', then ')}. Combined net ${signedUsd(p.netPnlUsd)}.`;
    }

    const totalDrag = round2(p.feesUsd + p.fundingPaidUsd);
    let costNote: string | null = null;
    if (!stillOpen && p.grossPnlUsd > 0 && p.netPnlUsd <= 0) {
        costNote = `Gross price move was ${signedUsd(p.grossPnlUsd)}, but fees/funding (${signedUsd(-totalDrag)}) pushed the net result to ${signedUsd(p.netPnlUsd)}.`;
    } else if (Math.abs(totalDrag) >= 0.01) {
        costNote = `Gross ${signedUsd(p.grossPnlUsd)} · fees $${p.feesUsd.toFixed(2)}${Math.abs(p.fundingPaidUsd) >= 0.01 ? ` · funding ${signedUsd(-p.fundingPaidUsd)}` : ''}.`;
    }

    const rowTag = stillOpen
        ? `Partial (${exits.map(e => EXIT_SHORT[e.exitReason]).join(' → ')}) · open`
        : exits.length > 1
            ? `${exits.length} exits (${exits.map(e => EXIT_SHORT[e.exitReason]).join(' → ')})`
            : EXIT_WORD[exits[0].exitReason];

    return {
        headline,
        costNote,
        durationLabel: humanHoldingDuration(p.openedAt, p.closedAt),
        rowTag,
        exits,
        stillOpen,
    };
};
