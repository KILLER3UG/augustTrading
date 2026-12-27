/**
 * Which coins of a scan deserve an alert. All must hold, on closed candles:
 * 1. the score (`bestSetupScore`) is high enough
 * 2. a known setup appeared on the last candle, on the same side
 * 3. that setup appeared at least 5 times lately on this coin and made at least `MIN_NET_R` per trade after fees
 * 4. fees take at most `MAX_COST_R` of the risk, and the coin is traded enough
 * This is only a list to look at. A test over 100 coins found no rule here that makes later trades win (benchmarks.md,
 * market watch), so never call it an edge.
 */
import type { Kline } from '../../types/message';
import { evaluateSetupAtPrefix, REPLAY_SUPPORTED_SETUPS, runSetupReplay } from '../market/setupReplayCore';
import { roundTripCostR } from '../../utils/netRiskReward';
import { atrOf } from './chartIndicators';
import { bestSetupScore, type SetupDirection } from './bestSetups';
import type { ScreenerRow } from './screener';

export const MARKET_SCAN_INTERVALS = ['15m', '1h', '4h'] as const;
export type MarketScanInterval = typeof MARKET_SCAN_INTERVALS[number];
export const MARKET_SCAN_BAR_MS: Record<MarketScanInterval, number> = { '15m': 900_000, '1h': 3_600_000, '4h': 14_400_000 };
/** The most candles a read may ask for at weight 2. */
export const MARKET_SCAN_BARS = 499;

export interface MarketScanSpec {
    interval: MarketScanInterval;
    side?: SetupDirection;
    /** The screener score a coin must reach. */
    minScore: number;
    /** 24h traded value a coin must reach to be worth an alert. */
    minVolumeUsd: number;
}
export const DEFAULT_MIN_SCORE = 9;
export const DEFAULT_MIN_VOLUME_USD = 10_000_000;

const STOP_ATR = 1.5;
const TARGET_R = 2;
export const MAX_COST_R = 0.15;
/** Barely above zero is not "made money". A floor by judgment, not tuned. */
export const MIN_NET_R = 0.2;
/** The same coin and side stays quiet this long after an alert. */
export const REPEAT_MS = 12 * 3_600_000;
export const MAX_PER_ALERT = 3;

export interface TradableSetup {
    symbol: string;
    side: SetupDirection;
    /** The replay engine's setup name, e.g. `turtle_soup`. */
    setup: string;
    score: number;
    /** The last closed price, and the replay's own stop and target from it. */
    price: number;
    stop: number;
    target: number;
    samples: number;
    wins: number;
    netR: number;
    quoteVolume: number;
}

export interface MarketScanResult {
    /** Open time of the closed candle every coin was judged on. */
    bar: number;
    at: number;
    /** Coins listed, and coins whose candles could be read. */
    listed: number;
    read: number;
    setups: TradableSetup[];
}

/** Too few coins answered to say anything about "the market". */
export const isBlind = (r: Pick<MarketScanResult, 'listed' | 'read'>): boolean => r.listed === 0 || r.read < r.listed * 0.8;

/** `row` must come from the same candles. Null when it isn't worth an alert. */
export const judgeCoin = (row: ScreenerRow, closed: Kline[], spec: MarketScanSpec): TradableSetup | null => {
    if (row.quoteVolume < spec.minVolumeUsd) return null;
    const { score, direction: side } = bestSetupScore(row);
    if (!side || score < spec.minScore || (spec.side && side !== spec.side)) return null;
    const atr = atrOf(closed.map(c => c.high), closed.map(c => c.low), closed.map(c => c.close));
    const last = closed[closed.length - 1];
    if (!last || !atr || !(atr > 0)) return null;
    const risk = atr * STOP_ATR;
    const cost = roundTripCostR({ stopDistancePct: (risk / last.close) * 100 });
    if (typeof cost.costR !== 'number' || cost.costR > MAX_COST_R) return null;

    let best: TradableSetup | null = null;
    for (const setup of REPLAY_SUPPORTED_SETUPS) {
        if (evaluateSetupAtPrefix(setup, closed.slice(-130), atr)?.side !== side) continue;
        const past = runSetupReplay(closed, {
            symbol: row.symbol, interval: spec.interval, setup, direction: side === 'long' ? 'Long' : 'Short',
            stopAtrMult: STOP_ATR, targetR: TARGET_R, lookbackBars: closed.length,
        });
        if (!past.ok || !past.sufficientSample || past.netExpectancyR === null || past.netExpectancyR < MIN_NET_R) continue;
        if (best && best.netR >= past.netExpectancyR) continue;
        const sign = side === 'long' ? 1 : -1;
        best = {
            symbol: row.symbol, side, setup, score,
            price: last.close, stop: last.close - sign * risk, target: last.close + sign * risk * TARGET_R,
            samples: past.sampleCount, wins: past.wins, netR: past.netExpectancyR, quoteVolume: row.quoteVolume,
        };
    }
    return best;
};

const alertKey = (s: Pick<TradableSetup, 'symbol' | 'side'>): string => `${s.symbol}|${s.side}`;

/** The setups to alert now, best first, the ones that did not fit the banner,
 *  and the updated "already said" map. */
export const pickAlerts = (
    setups: readonly TradableSetup[],
    said: Readonly<Record<string, number>>,
    nowMs: number,
): { picked: TradableSetup[]; rest: TradableSetup[]; said: Record<string, number> } => {
    const kept = Object.fromEntries(Object.entries(said).filter(([, at]) => nowMs - at < REPEAT_MS));
    const fresh = setups.filter(s => kept[alertKey(s)] === undefined)
        .sort((a, b) => b.score - a.score || b.netR - a.netR || b.quoteVolume - a.quoteVolume || a.symbol.localeCompare(b.symbol));
    const picked = fresh.slice(0, MAX_PER_ALERT);
    for (const s of picked) kept[alertKey(s)] = nowMs;
    return { picked, rest: fresh.slice(MAX_PER_ALERT), said: kept };
};

const price = (n: number): string => String(Number(n.toPrecision(5)));
const coin = (symbol: string): string => symbol.replace(/USDT$/, '');
const setupName = (s: string): string => s.replace(/_/g, ' ');

export const describeSetup = (s: TradableSetup): string =>
    `${s.symbol} ${s.side.toUpperCase()} (${setupName(s.setup)}): price ${price(s.price)}, stop ${price(s.stop)}, target ${price(s.target)}; `
    + `replayed on this coin ${s.wins}/${s.samples} won, ${s.netR >= 0 ? '+' : ''}${s.netR.toFixed(2)}R after fees; screener score ${s.score}`;

/** The Windows banner: short enough to read at a glance. */
export const alertBanner = (picked: readonly TradableSetup[], more: number, interval: string): { title: string; body: string; symbol: string } => {
    const [first] = picked;
    return {
        title: picked.length === 1
            ? `${coin(first.symbol)} ${first.side}: setup to check`
            : `${picked.length} setups to check`,
        body: `${picked.map(s => `${coin(s.symbol)} ${s.side} ${price(s.price)}, stop ${price(s.stop)}, ${s.wins}/${s.samples} past wins`).join('\n')}`
            + `${more > 0 ? `\n+${more} more` : ''}\n${interval} candles. A setup to read, not a proven trade.`,
        symbol: first.symbol,
    };
};
