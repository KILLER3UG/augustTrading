/**
 * Limits how much confidence a trade plan may claim, from candles and the trader's past losses, without asking a model. It
 * never forbids a plan; only when there are no candles at all it doesn't pass.
 */

import { HARNESS_TIMEFRAMES, type HarnessTimeframe } from '../../constants/harnessDataContract';
import { type LoggedTrade, TradeOutcome } from '../../types';
import { fetchMarketData, fetchOHLCV } from '../analysis/MarketDataService';
import { calculateIndicators, type TechnicalIndicators } from '../analysis/TechnicalAnalysisService';
import { type Setup, similarityOf } from '../learning/pastTrades/similarTrades';

type Indicators = Record<HarnessTimeframe, TechnicalIndicators | null>;

export interface GateInput {
    symbol: string;
    /** Null where the candles couldn't be loaded. */
    indicators: Indicators;
    tradeHistory: LoggedTrade[];
}

export interface GateOutput {
    pass: boolean;
    reason: string;
    /** 0–1, at least 0.2 when the check passes. */
    confidenceCap: number;
    /** One for each penalty, in the order of the checks. */
    warnings: string[];
}

/** How much a check takes off the confidence, 0–1, and why. */
interface Penalty { size: number; warning: string }

const percent = (share: number): string => (share * 100).toFixed(0);

const penalty = (size: number, text: string): Penalty => ({ size, warning: `${text} (−${percent(size)}%)` });

// ── What the market looks like now ──────────────────────────────────────────

const trendOf = (indicators: TechnicalIndicators | null): 'bullish' | 'bearish' | null => {
    if (indicators?.trendStrength?.includes('bullish')) return 'bullish';
    return indicators?.trendStrength?.includes('bearish') ? 'bearish' : null;
};

/** The direction of the 1h and 4h trends, unless they disagree. */
const directionOf = (indicators: Indicators): Setup['direction'] => {
    const trends = [trendOf(indicators['1h']), trendOf(indicators['4h'])];
    if (trends.includes('bullish') === trends.includes('bearish')) return 'Neutral';
    return trends.includes('bullish') ? 'Long' : 'Short';
};

const regimeOf = (hourly: TechnicalIndicators | null): Setup['regime'] => {
    // The width of the Bollinger bands is in percent.
    if (hourly?.atr && hourly.bollingerBands?.bandwidth && hourly.bollingerBands.bandwidth < 2) return 'compression';
    const rsi = hourly?.rsi?.rsi14;
    if (rsi && (rsi > 65 || rsi < 35)) return 'trending';
    if (hourly?.atrPercent && hourly.atrPercent > 3) return 'volatile';
    return 'ranging';
};

// ── The checks ──────────────────────────────────────────────────────────────

const missingCandles = (missing: readonly string[]): Penalty | null =>
    (missing.length > 0 ? penalty(missing.length * 0.05, `Missing data for: ${missing.join(', ')}`) : null);

const DAY_MS = 86_400_000;

/** A loss counts in full for 30 days, then less and less, down to half after 60 days. */
const lossWeight = ({ timestamp }: LoggedTrade): number => {
    const days = (Date.now() - new Date(timestamp).getTime()) / DAY_MS;
    return days < 30 ? 1 : Math.max(0.5, 1 - (days - 30) / 60);
};

/** The past loss that looks most like the market now. From 50 points it costs confidence, from 70 clearly more. */
const similarLoss = ({ symbol, indicators, tradeHistory }: GateInput): Penalty | null => {
    const setup: Setup = { coin: symbol, direction: directionOf(indicators), regime: regimeOf(indicators['1h']) };
    let similarity = 0;
    let weight = 1;
    for (const trade of tradeHistory ?? []) {
        if (trade.outcome !== TradeOutcome.LOSS) continue;
        const lossAge = lossWeight(trade);
        const weighted = similarityOf(setup, trade) * lossAge;
        if (weighted > similarity) [similarity, weight] = [weighted, lossAge];
    }
    if (similarity < 50) return null;
    const size = similarity >= 70 ? 0.15 + (similarity - 70) * 0.002 : 0.05 + (similarity - 50) * 0.002;
    return penalty(size * weight, `Pattern Memory: ${similarity.toFixed(0)}% match`);
};

/** The 4h and the 15m trend go against each other. */
const trendConflict = (indicators: Indicators): Penalty | null => {
    const slow = trendOf(indicators['4h']);
    const fast = trendOf(indicators['15m']);
    if (!slow || !fast || slow === fast) return null;
    return penalty(indicators['4h']?.trendStrength.includes('strong') ? 0.12 : 0.05, 'HTF/LTF conflict');
};

/** The price stretched far, but almost nobody is trading. */
const thinExtreme = (hourly: TechnicalIndicators | null): Penalty | null => {
    const rsi = hourly?.rsi?.rsi14;
    const volume = hourly?.volume;
    if (!rsi || !volume || !(volume.average > 0)) return null;
    const ratio = volume.current / volume.average;
    if (!(ratio < 0.3) || (rsi <= 70 && rsi >= 30)) return null;
    return penalty(0.08, `Low volume (${percent(ratio)}%) at RSI extreme`);
};

/** Above this, each further point counts only half. */
const FULL_COUNT_UP_TO = 0.35;
const MIN_CAP = 0.2;

export const runMarketGate = (input: GateInput): GateOutput => {
    const missing = HARNESS_TIMEFRAMES.filter(timeframe => !input.indicators[timeframe]);
    if (missing.length === HARNESS_TIMEFRAMES.length) {
        return {
            pass: false,
            reason: 'Insufficient data: All timeframe indicators unavailable',
            confidenceCap: 0,
            warnings: ['Cannot proceed without any market data'],
        };
    }

    const penalties = [
        missingCandles(missing),
        similarLoss(input),
        trendConflict(input.indicators),
        thinExtreme(input.indicators['1h']),
    ].filter(found => found !== null);
    const raw = penalties.reduce((sum, { size }) => sum + size, 0);
    const counted = raw <= FULL_COUNT_UP_TO ? raw : FULL_COUNT_UP_TO + (raw - FULL_COUNT_UP_TO) * 0.5;

    return {
        pass: true,
        reason: counted > 0
            ? `Passed with ${percent(counted)}% effective reduction (raw: ${percent(raw)}%)`
            : 'All checks passed - full confidence',
        confidenceCap: Math.round(Math.max(MIN_CAP, 1 - counted) * 100) / 100,
        warnings: penalties.map(({ warning }) => warning),
    };
};

// ── Loading what the checks need ────────────────────────────────────────────

/** With fewer candles the indicators say nothing. */
const MIN_CANDLES = 20;

const loadIndicators = async (symbol: string, timeframe: HarnessTimeframe): Promise<TechnicalIndicators | null> => {
    try {
        const candles = await fetchOHLCV(symbol, timeframe, 100);
        return candles && candles.length >= MIN_CANDLES ? calculateIndicators(candles) : null;
    } catch (err) {
        console.warn(`[marketGate] could not load ${timeframe} candles for ${symbol}:`, err);
        return null;
    }
};

/** Null if the coin's price can't be loaded, because then the market can't be reached or doesn't know the coin. */
export const fetchGateInput = async (symbol: string, tradeHistory: LoggedTrade[] = []): Promise<GateInput | null> => {
    try {
        if (!await fetchMarketData(symbol)) return null;
        const indicators: Indicators = { '15m': null, '1h': null, '4h': null, '1d': null };
        // One after another, to stay below the exchange's request limit.
        for (const timeframe of HARNESS_TIMEFRAMES) indicators[timeframe] = await loadIndicators(symbol, timeframe);
        return { symbol, indicators, tradeHistory };
    } catch (error) {
        console.error(`[marketGate] could not load ${symbol}:`, error);
        return null;
    }
};
