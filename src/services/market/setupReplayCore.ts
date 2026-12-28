/**
 * Tests a setup on past candles, with the same detectors and fees as the live app. Kept strict:
 * - A candle sees only itself and earlier ones.
 * - Entry is at the open of the next candle.
 * - Stop and target in one candle count as a loss.
 * - Only one trade at a time.
 * - Fees are taken off every trade.
 */

import type { Kline } from '../../types/message';
import { scanPlaybooks, type PlaybookContext, type PlaybookMatch } from './playbooksCore';
import { regimeRead } from './regimeCore';
import { readStructure } from './swingStructureCore';
import { readWyckoff } from './wyckoffCore';
import { flowEvents } from './orderFlowCore';
import { computeVwap, vwapPosition } from './vwapCore';
import { readSrZones } from './zonesCore';
import { utcDayStart } from './sessionConvention';
import { detectEqualLevels } from './structure/equalLevels';
import { detectSweepReversals } from './structure/sweepReversals';
import { atrSeries } from '../trade/chartIndicators';
import { roundTripCostR, FEE_TAKER_BPS } from '../../utils/netRiskReward';
import { clamp } from '../../utils/math';
import { wilsonInterval95 } from '../signals/signalAccuracy';
import { REPLAY_SUPPORTED_SETUPS, type ReplaySetupName } from '../../types/playbook';

export { REPLAY_SUPPORTED_SETUPS, type ReplaySetupName };

export interface SetupReplayInput {
    symbol: string;
    interval: string;
    setup: string;
    direction?: 'Long' | 'Short' | 'both';
    lookbackBars?: number;
    stopAtrMult?: number;
    targetR?: number;
    maxHoldBars?: number;
}

export interface SetupReplayOccurrence {
    triggerTime: number;
    entryTime: number;
    direction: 'Long' | 'Short';
    entry: number;
    stop: number;
    target: number;
    exitReason: 'target' | 'stop' | 'timeout';
    barsHeld: number;
    grossR: number;
    netR: number;
    mfeR: number;
    maeR: number;
}

export interface SetupReplaySuccess {
    ok: true;
    setup: ReplaySetupName;
    symbol: string;
    interval: string;
    direction: 'Long' | 'Short' | 'both';
    barsScanned: number;
    sampleCount: number;
    /** Trades that made money after fees. */
    wins: number;
    /** All the others. */
    losses: number;
    targetHits: number;
    stopHits: number;
    timeouts: number;
    winRate: number | null;
    wilson95Ci: { low: number; high: number } | null;
    grossExpectancyR: number | null;
    netExpectancyR: number | null;
    roundTripFeeRate: number;
    medianMfeR: number | null;
    medianMaeR: number | null;
    avgBarsToResolve: number | null;
    sufficientSample: boolean;
    warning?: string;
    recentOccurrences: SetupReplayOccurrence[];
}

export interface SetupReplayError {
    ok: false;
    error: 'unknown_setup' | 'insufficient_candles';
    message: string;
    supportedSetups?: readonly ReplaySetupName[];
}

export type SetupReplayResult = SetupReplaySuccess | SetupReplayError;

const round4 = (v: number): number => Math.round(v * 10000) / 10000;
const roundPx = (v: number): number => Number(v.toPrecision(7));

const median = (xs: number[]): number | null => {
    if (xs.length === 0) return null;
    const sorted = [...xs].sort((a, b) => a - b);
    const m = Math.floor(sorted.length / 2);
    const raw = sorted.length % 2 === 1 ? sorted[m] : (sorted[m - 1] + sorted[m]) / 2;
    return round4(raw);
};

export const isSupportedReplaySetup = (name: string): name is ReplaySetupName =>
    (REPLAY_SUPPORTED_SETUPS as readonly string[]).includes(name);

/** The fewest candles the detector of a setup needs. */
const MIN_BARS: Record<ReplaySetupName, number> = {
    turtle_soup: 25,
    vwap_reclaim: 25,
    absorption_reversal: 30,
    wyckoff_spring: 40,
    wyckoff_utad: 40,
    sweep_structure_shift: 60,
    trend_pullback: 80,
};

/** What a detector adds to an empty context. Null when the setup can't be on the last candle. */
type ContextPart = Pick<PlaybookContext, 'candles'> & Partial<PlaybookContext>;

/** `candles` with the last one twice, for the detectors that ignore their last candle. */
const withLastTwice = (candles: Kline[]): Kline[] => [...candles, candles[candles.length - 1]];

const trendContext = (prefix: Kline[]): ContextPart | null => {
    const candles = prefix.slice(-120);
    const regime = regimeRead(candles);
    return regime && { candles, regime };
};

/** The spring or upthrust must be on the last candle. */
const wyckoffContext = (prefix: Kline[], atr: number, wanted: 'spring' | 'upthrust'): ContextPart | null => {
    const candles = prefix.slice(-50);
    const lastTime = candles[candles.length - 1].time;
    const read = readWyckoff(withLastTwice(candles), atr);
    if (!read?.range) return null;
    const events = read.events.filter(e => e.time === lastTime);
    if (!events.some(e => e.kind === wanted && e.confidence === 'medium')) return null;
    return { candles, wyckoff: { ...read, events } };
};

/** The sweep of an equal high or low must be confirmed on the last candle. */
const sweepContext = (prefix: Kline[], atr: number): ContextPart | null => {
    const candles = prefix.slice(-80);
    const structure = readStructure(candles);
    // `detectEqualLevels` ignores its last candle, which is right here: the levels must be from before it.
    const { equalHighs, equalLows } = detectEqualLevels(candles, 60);
    const levels = [
        ...equalHighs.map(h => ({ price: h.level, label: 'equal_highs' })),
        ...equalLows.map(l => ({ price: l.level, label: 'equal_lows' })),
    ];
    if (levels.length === 0 || !structure) return null;
    const sweeps = detectSweepReversals(withLastTwice(candles), levels, { atr }).filter(
        s => s.status === 'confirmed' && s.confirmIndex === candles.length - 1,
    );
    return sweeps.length > 0 ? { candles, structure, sweeps } : null;
};

/** The absorption must be on the last candle. */
const absorptionContext = (prefix: Kline[], atr: number): ContextPart | null => {
    const candles = prefix.slice(-65);
    const lastTime = candles[candles.length - 1].time;
    const flow = flowEvents(candles, atr, Math.min(60, candles.length));
    const events = flow?.events.filter(e => e.time === lastTime) ?? [];
    if (!flow || !events.some(e => e.kind === 'absorption')) return null;
    const zones = readSrZones(candles, atr)?.zones ?? [];
    return { candles, flow: { ...flow, events }, keyLevels: zones.slice(0, 4).flatMap(z => [z.top, z.bottom]) };
};

/**
 * Price must have crossed the VWAP of the UTC day on the last candle or the one before. Early in the day the last 24
 * candles are used.
 */
const vwapContext = (prefix: Kline[]): ContextPart | null => {
    // Some feeds give seconds.
    const msOf = (candle: Kline): number => (candle.time > 1e11 ? candle.time : candle.time * 1000);
    const last = prefix[prefix.length - 1];
    const dayStart = utcDayStart(msOf(last));
    const today = prefix.filter(c => msOf(c) >= dayStart);
    const window = today.length >= 6 ? today : prefix.slice(-24);
    const vwap = computeVwap(window);
    const position = vwap ? vwapPosition(vwap, window, last.close) : null;
    if (!vwap || !position || position.barsSinceCross === null || position.barsSinceCross > 1) return null;
    return { candles: prefix.slice(-30), sessionVwap: { vwap, position } };
};

const contextFor = (setup: ReplaySetupName, prefix: Kline[], atr: number): ContextPart | null => {
    switch (setup) {
        case 'turtle_soup': return { candles: prefix.slice(-26) };
        case 'trend_pullback': return trendContext(prefix);
        case 'wyckoff_spring': return wyckoffContext(prefix, atr, 'spring');
        case 'wyckoff_utad': return wyckoffContext(prefix, atr, 'upthrust');
        case 'sweep_structure_shift': return sweepContext(prefix, atr);
        case 'absorption_reversal': return absorptionContext(prefix, atr);
        case 'vwap_reclaim': return vwapContext(prefix);
    }
};

/** Whether `setup` triggers on the last candle of `prefix`. */
export const evaluateSetupAtPrefix = (
    setup: ReplaySetupName,
    prefix: Kline[],
    atr: number,
): PlaybookMatch | null => {
    if (prefix.length < MIN_BARS[setup] || !(atr > 0)) return null;
    const part = contextFor(setup, prefix, atr);
    if (!part) return null;
    const context: PlaybookContext = {
        atr,
        regime: null,
        structure: null,
        wyckoff: null,
        flow: null,
        ib: null,
        failedExtension: null,
        rotation: null,
        dayOpen: null,
        profile: null,
        sessionVwap: null,
        sweeps: [],
        keyLevels: [],
        ...part,
    };
    return scanPlaybooks(context).find(m => m.playbook === setup) ?? null;
};

const ATR_BARS = 14;
/** How many candles, up to the trigger, a detector gets. */
const PREFIX_BARS = 130;
/** With fewer trades than this, the result proves nothing. */
const MIN_SAMPLE = 5;

type Side = SetupReplayOccurrence['direction'];

interface TradeRules {
    stopAtrMult: number;
    targetR: number;
    maxHoldBars: number;
}

/** Follows a trade from the open of `entryIndex` until stop, target or time limit. Null when there is no usable price. */
const replayTrade = (
    candles: readonly Kline[],
    entryIndex: number,
    direction: Side,
    atr: number,
    { stopAtrMult, targetR, maxHoldBars }: TradeRules,
): SetupReplayOccurrence | null => {
    const entry = candles[entryIndex].open;
    const risk = atr * stopAtrMult;
    if (!(entry > 0) || !(risk > 0)) return null;
    const isLong = direction === 'Long';
    const rAt = (price: number): number => (isLong ? price - entry : entry - price) / risk;
    const stop = isLong ? entry - risk : entry + risk;
    const target = isLong ? entry + risk * targetR : entry - risk * targetR;

    let exitIndex = Math.min(candles.length, entryIndex + maxHoldBars) - 1;
    let exitReason: SetupReplayOccurrence['exitReason'] = 'timeout';
    let grossR = rAt(candles[exitIndex].close);
    let mfeR = 0;
    let maeR = 0;
    for (let i = entryIndex; i <= exitIndex; i += 1) {
        const { high, low } = candles[i];
        maeR = Math.max(maeR, -rAt(isLong ? low : high));
        // The stop first: when a candle touches both, it counts as a loss, and its best price does not count.
        if (isLong ? low <= stop : high >= stop) {
            [exitIndex, exitReason, grossR, maeR] = [i, 'stop', -1, 1];
            break;
        }
        mfeR = Math.max(mfeR, rAt(isLong ? high : low));
        if (isLong ? high >= target : low <= target) {
            [exitIndex, exitReason, grossR, mfeR] = [i, 'target', targetR, targetR];
            break;
        }
    }

    const feeR = roundTripCostR({ stopDistancePct: (risk / entry) * 100 }).costR ?? 0;
    return {
        triggerTime: candles[entryIndex - 1].time,
        entryTime: candles[entryIndex].time,
        direction,
        entry: roundPx(entry),
        stop: roundPx(stop),
        target: roundPx(target),
        exitReason,
        barsHeld: exitIndex - entryIndex + 1,
        grossR: round4(grossR),
        netR: round4(grossR - feeR),
        mfeR: round4(Math.min(targetR, mfeR)),
        maeR: round4(Math.min(1, maeR)),
    };
};

/** Every trade the setup would have given, one at a time. */
const replayTrades = (
    candles: readonly Kline[],
    setup: ReplaySetupName,
    direction: Side | 'both',
    rules: TradeRules,
): SetupReplayOccurrence[] => {
    const atrs = atrSeries(candles.map(c => c.high), candles.map(c => c.low), candles.map(c => c.close), ATR_BARS);
    const trades: SetupReplayOccurrence[] = [];
    // The last candle can't trigger, because no candle follows it to enter on.
    for (let i = 24; i < candles.length - 1; i += 1) {
        const atr = atrs[i] ?? 0;
        if (!(atr > 0)) continue;
        const match = evaluateSetupAtPrefix(setup, candles.slice(Math.max(0, i + 1 - PREFIX_BARS), i + 1), atr);
        if (!match) continue;
        const side: Side = match.side === 'long' ? 'Long' : 'Short';
        if (direction !== 'both' && side !== direction) continue;
        const trade = replayTrade(candles, i + 1, side, atr, rules);
        if (!trade) continue;
        trades.push(trade);
        i += trade.barsHeld;
    }
    return trades;
};

const resultCounts = (trades: readonly SetupReplayOccurrence[]) => {
    const sampleCount = trades.length;
    const countExits = (reason: SetupReplayOccurrence['exitReason']): number =>
        trades.filter(t => t.exitReason === reason).length;
    const average = (valueOf: (trade: SetupReplayOccurrence) => number): number | null =>
        sampleCount > 0 ? round4(trades.reduce((sum, t) => sum + valueOf(t), 0) / sampleCount) : null;
    const wins = trades.filter(t => t.netR > 0).length;
    const wilson = sampleCount > 0 ? wilsonInterval95(wins, sampleCount) : null;
    return {
        sampleCount,
        wins,
        losses: sampleCount - wins,
        targetHits: countExits('target'),
        stopHits: countExits('stop'),
        timeouts: countExits('timeout'),
        winRate: sampleCount > 0 ? round4(wins / sampleCount) : null,
        wilson95Ci: wilson ? { low: round4(wilson.low), high: round4(wilson.high) } : null,
        grossExpectancyR: average(t => t.grossR),
        netExpectancyR: average(t => t.netR),
        medianMfeR: median(trades.map(t => t.mfeR)),
        medianMaeR: median(trades.map(t => t.maeR)),
        avgBarsToResolve: average(t => t.barsHeld),
    };
};

export const runSetupReplay = (
    rawCandles: readonly Kline[],
    input: SetupReplayInput,
): SetupReplayResult => {
    const setup = (input.setup ?? '').trim().toLowerCase();
    if (!isSupportedReplaySetup(setup)) {
        return {
            ok: false,
            error: 'unknown_setup',
            message: `Unknown setup "${input.setup}". Supported setups: ${REPLAY_SUPPORTED_SETUPS.join(', ')}.`,
            supportedSetups: REPLAY_SUPPORTED_SETUPS,
        };
    }
    const candles = rawCandles.slice(-Math.round(clamp(input.lookbackBars ?? 500, 200, 1000)));
    if (candles.length < 40) {
        return {
            ok: false,
            error: 'insufficient_candles',
            message: `Need at least 40 closed candles for setup_replay (got ${candles.length}).`,
        };
    }

    const direction = input.direction ?? 'both';
    const trades = replayTrades(candles, setup, direction, {
        stopAtrMult: clamp(input.stopAtrMult ?? 1.5, 0.5, 5.0),
        targetR: clamp(input.targetR ?? 2.0, 0.5, 10.0),
        maxHoldBars: Math.round(clamp(input.maxHoldBars ?? 48, 5, 200)),
    });
    const sufficientSample = trades.length >= MIN_SAMPLE;
    return {
        ok: true,
        setup,
        symbol: input.symbol,
        interval: input.interval,
        direction,
        barsScanned: candles.length,
        ...resultCounts(trades),
        roundTripFeeRate: (2 * FEE_TAKER_BPS) / 10_000,
        sufficientSample,
        ...(!sufficientSample
            ? { warning: `Insufficient sample (N=${trades.length} < ${MIN_SAMPLE}) — do not claim empirical edge from this replay.` }
            : {}),
        recentOccurrences: trades.slice(-5),
    };
};
