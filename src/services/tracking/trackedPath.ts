/**
 * The path of a tracked position over closed 5m bars: where it entered, how far it ran each way (MFE and
 * MAE), which bars are missing, and the capped list of points that is stored.
 */

import type { Kline } from '../../types';
import type { TrackedContextPoint, TrackedPosition, TrackPoint } from '../../types/tracking';
import { TRACKED_CONTEXT_MAX_POINTS, TRACKED_TIMELINE_MAX_POINTS } from '../../types/tracking';
import { finite, isLong, rAtPrice, TRACKED_BAR_MS } from './positionBasics';

const MAX_GAP_MARKERS = 20;

export const usableBar = (b: Kline): boolean =>
    finite(b.time) && finite(b.open) && finite(b.high) && finite(b.low) && finite(b.close);

// ─── Finding bars ──────────────────────────────────────────────────────────

/** The first bar that touches the entry at or after the plan's open time, or -1. */
export const firstTouchIndex = (position: TrackedPosition, bars: readonly Kline[]): number => {
    const long = isLong(position);
    return bars.findIndex(bar =>
        usableBar(bar)
        && bar.time >= position.openedAt
        && (long ? bar.low <= position.entry : bar.high >= position.entry));
};

/** The first bar that was still open when the plan was made, or -1. Used when the trader confirmed the entry. */
export const confirmedEntryIndex = (position: TrackedPosition, bars: readonly Kline[]): number =>
    bars.findIndex(bar => bar.time + TRACKED_BAR_MS > position.openedAt);

/** The index of the last item at or before `time`, or -1. Items are in time order. */
const lastIndexAtOrBefore = <T>(items: readonly T[], timeOf: (item: T) => number, time: number): number => {
    let found = -1;
    for (let i = 0; i < items.length; i += 1) {
        if (timeOf(items[i]) > time) break;
        found = i;
    }
    return found;
};

export const barIndexAt = (bars: readonly Kline[], time: number): number => {
    const exact = bars.findIndex(bar => bar.time === time);
    return exact >= 0 ? exact : lastIndexAtOrBefore(bars, bar => bar.time, time);
};

/** Open times of the missing 5m bars inside the window, up to a cap. */
export const detectGaps = (bars: readonly Kline[], max = MAX_GAP_MARKERS): number[] => {
    const gaps: number[] = [];
    for (let i = 1; i < bars.length && gaps.length < max; i += 1) {
        const previous = bars[i - 1];
        const current = bars[i];
        if (!usableBar(previous) || !usableBar(current)) continue;
        for (let t = previous.time + TRACKED_BAR_MS; t < current.time && gaps.length < max; t += TRACKED_BAR_MS) {
            gaps.push(t);
        }
    }
    return gaps;
};

/** True when price had not reached the entry at the bar's open, so its high or low may come before the fill. */
export const entryBarIsAmbiguous = (position: TrackedPosition, bar: Kline): boolean => {
    if (position.entryConfirmed || !usableBar(bar)) return false;
    return isLong(position) ? bar.open > position.entry : bar.open < position.entry;
};

// ─── MFE and MAE ───────────────────────────────────────────────────────────

interface ExcursionValues {
    mfeR: number;
    maeR: number;
    mfePrice: number;
    maePrice: number;
    mfeAt: number;
    maeAt: number;
}

/** MFE and MAE from the entry bar to the exit bar, both included. Null means not measured. */
export const computeExcursions = (
    position: TrackedPosition,
    bars: readonly Kline[],
    entryIndex: number,
    exitIndex: number,
): ExcursionValues | null => {
    if (entryIndex < 0 || exitIndex < entryIndex) return null;
    const long = isLong(position);
    const startedAt = bars[entryIndex]?.time ?? position.openedAt;
    const best: ExcursionValues = {
        mfeR: 0,
        maeR: 0,
        mfePrice: position.entry,
        maePrice: position.entry,
        mfeAt: startedAt,
        maeAt: startedAt,
    };
    let sawBar = false;

    for (let i = entryIndex; i <= exitIndex; i += 1) {
        const bar = bars[i];
        if (!usableBar(bar)) continue;
        sawBar = true;
        const favorable = long ? bar.high : bar.low;
        const adverse = long ? bar.low : bar.high;
        const favorableR = rAtPrice(position, favorable);
        const adverseR = rAtPrice(position, adverse);
        if (favorableR !== null && favorableR > best.mfeR) {
            best.mfeR = favorableR;
            best.mfePrice = favorable;
            best.mfeAt = bar.time;
        }
        if (adverseR !== null && adverseR < best.maeR) {
            best.maeR = adverseR;
            best.maePrice = adverse;
            best.maeAt = bar.time;
        }
    }
    return sawBar ? best : null;
};

// ─── The stored points ─────────────────────────────────────────────────────

interface DownsampledTimeline {
    points: TrackPoint[];
    dropped: number;
    downsampled: boolean;
}

/**
 * Cut the path to `max` points: the first and last, then the decisive ones, then an even sample of the rest.
 * If there are more decisive points than room, some are dropped too, and `dropped` says so.
 */
const downsampleTimeline = (
    points: readonly TrackPoint[],
    max = TRACKED_TIMELINE_MAX_POINTS,
): DownsampledTimeline => {
    if (points.length <= max) {
        return { points: [...points], dropped: 0, downsampled: false };
    }
    const limit = Math.max(2, max);
    const keep = new Set<number>([0, points.length - 1]);
    const decisive: number[] = [];
    points.forEach((point, index) => { if (point.decisive) decisive.push(index); });

    if (decisive.length > limit - 2) {
        const slots = limit - 2;
        for (let k = 0; k < slots; k += 1) {
            const at = slots === 1 ? 0 : Math.round((k * (decisive.length - 1)) / (slots - 1));
            keep.add(decisive[at]);
        }
    } else {
        for (const index of decisive) keep.add(index);
        const remaining = limit - keep.size;
        const candidates = points.map((_, index) => index).filter(index => !keep.has(index));
        const step = candidates.length / remaining;
        for (let k = 0; k < remaining; k += 1) {
            keep.add(candidates[Math.min(candidates.length - 1, Math.floor(k * step))]);
        }
    }
    const kept = [...keep].sort((a, b) => a - b).map(index => points[index]);
    return {
        points: kept,
        dropped: points.length - kept.length,
        downsampled: kept.length < points.length,
    };
};

/** An even sample of the higher-timeframe readings, up to `max`. */
export const downsampleContext = (
    points: readonly TrackedContextPoint[],
    max = TRACKED_CONTEXT_MAX_POINTS,
): { points: TrackedContextPoint[]; downsampled: boolean } => {
    if (points.length <= max) return { points: [...points], downsampled: false };
    const limit = Math.max(2, max);
    const keep: number[] = [];
    const step = (points.length - 1) / (limit - 1);
    for (let k = 0; k < limit; k += 1) keep.push(Math.round(k * step));
    return {
        points: [...new Set(keep)].map(index => points[index]),
        downsampled: true,
    };
};

const toPoint = (b: Kline): TrackPoint => ({
    t: b.time,
    o: b.open,
    h: b.high,
    l: b.low,
    c: b.close,
    ...(finite(b.volume) ? { v: b.volume } : {}),
});

/** The stored path. The entry, MFE, MAE and exit bars and the bar after each gap are marked decisive. */
export const buildTimeline = (
    bars: readonly Kline[],
    entryIndex: number,
    exitIndex: number,
    /** Times of the MFE, MAE and exit; null for one that does not exist. */
    decisiveTimes: readonly (number | null)[],
    gaps: readonly number[],
): DownsampledTimeline => {
    const points = bars.map(toPoint);
    const mark = (index: number): void => {
        if (index >= 0 && index < points.length) points[index].decisive = true;
    };
    mark(entryIndex);
    mark(exitIndex);
    for (const time of decisiveTimes) {
        if (time !== null) mark(lastIndexAtOrBefore(points, point => point.t, time));
    }
    for (const gap of gaps) mark(points.findIndex(point => point.t >= gap));
    return downsampleTimeline(points);
};
