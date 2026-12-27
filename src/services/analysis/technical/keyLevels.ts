/** Support and resistance: swings, pivots, Fibonacci levels and round numbers. */
import { classicPivotLevels, pivotSession } from '../indicators/levels';
import type { Kline } from '../MarketDataService';
import { roundPrice } from './roundPrice';
import type { EnhancedKeyLevel, FibonacciLevels, KeyLevelsEnhanced, PivotPoints } from './types';

/** The three nearest swing lows below the price and swing highs above it. */
export const calculateKeyLevels = (klines: Kline[]): { support: number[]; resistance: number[] } => {
    // One failed timeframe arrives empty. Throwing here would cost the AI every other timeframe too.
    if (!Array.isArray(klines) || klines.length === 0) return { support: [], resistance: [] };
    const highs = klines.map(k => k.high);
    const lows = klines.map(k => k.low);
    const currentPrice = klines[klines.length - 1].close;

    const localHighs: number[] = [];
    const localLows: number[] = [];

    for (let i = 2; i < klines.length - 2; i++) {
        // Beyond the two bars on each side.
        if (highs[i] > highs[i - 1] && highs[i] > highs[i - 2] &&
            highs[i] > highs[i + 1] && highs[i] > highs[i + 2]) {
            localHighs.push(highs[i]);
        }
        if (lows[i] < lows[i - 1] && lows[i] < lows[i - 2] &&
            lows[i] < lows[i + 1] && lows[i] < lows[i + 2]) {
            localLows.push(lows[i]);
        }
    }

    const resistance = localHighs
        .filter(h => h > currentPrice)
        .sort((a, b) => a - b)
        .slice(0, 3)
        .map(v => roundPrice(v));

    const support = localLows
        .filter(l => l < currentPrice)
        .sort((a, b) => b - a)
        .slice(0, 3)
        .map(v => roundPrice(v));

    return { support, resistance };
};

export const calculatePivotPoints = (klines: Kline[]): PivotPoints => {
    const session = pivotSession(klines);
    if (!session) return { pp: 0, r1: 0, r2: 0, r3: 0, s1: 0, s2: 0, s3: 0, scope: 'tf-relative' };
    const l = classicPivotLevels(session);
    return {
        pp: roundPrice(l.pp), r1: roundPrice(l.r1), r2: roundPrice(l.r2), r3: roundPrice(l.r3),
        s1: roundPrice(l.s1), s2: roundPrice(l.s2), s3: roundPrice(l.s3), scope: session.scope,
    };
};

/** Retracements count back from where the move ended. Extensions carry on past it. */
export const calculateFibonacciLevels = (klines: Kline[]): FibonacciLevels => {
    if (!Array.isArray(klines) || klines.length === 0) {
        return { levels: [] } as unknown as FibonacciLevels;
    }
    const recentKlines = klines.slice(-50);
    const swingHigh = Math.max(...recentKlines.map(k => k.high));
    const swingLow = Math.min(...recentKlines.map(k => k.low));

    const firstPrice = recentKlines[0].close;
    const lastPrice = recentKlines[recentKlines.length - 1].close;
    const trend: 'up' | 'down' = lastPrice > firstPrice ? 'up' : 'down';

    const fibRatios = [0, 0.236, 0.382, 0.5, 0.618, 0.705, 0.786, 1];
    const extensionRatios = [1.272, 1.618, 2];
    const range = swingHigh - swingLow;

    // Same convention as the chart's Fibonacci drawings.
    const levels = [
        ...fibRatios.map((ratio): FibonacciLevels['levels'][number] => {
            const raw = trend === 'up'
                ? swingHigh - range * ratio
                : swingLow + range * ratio;
            return { ratio: ratio.toString(), price: Math.round(raw * 100) / 100, kind: 'retracement' };
        }),
        ...extensionRatios.map((ratio): FibonacciLevels['levels'][number] => {
            const raw = trend === 'up'
                ? swingHigh + range * (ratio - 1)
                : swingLow - range * (ratio - 1);
            return { ratio: ratio.toString(), price: Math.round(raw * 100) / 100, kind: 'extension' };
        }),
    ].filter(l => l.price > 0);

    return {
        trend,
        swingHigh: Math.round(swingHigh * 100) / 100,
        swingLow: Math.round(swingLow * 100) / 100,
        levels
    };
};

/** Round numbers around the price. */
export const detectPsychologicalLevels = (currentPrice: number): number[] => {
    const magnitude = Math.pow(10, Math.floor(Math.log10(currentPrice)) - 1);
    const levels: number[] = [];

    const baseLevel = Math.floor(currentPrice / magnitude) * magnitude;

    for (let i = -3; i <= 3; i++) {
        const level = baseLevel + i * magnitude;
        if (level > 0) {
            levels.push(level);
        }
    }

    return levels.sort((a, b) => a - b);
};

/** How many of the last bars reached this price. */
export const countLevelTouches = (klines: Kline[], level: number, tolerance = 0.0005, window = 60): number => {
    if (!isFinite(level) || level <= 0) return 0;
    const recent = klines.slice(-window);
    return recent.filter(k =>
        k.low <= level * (1 + tolerance) &&
        k.high >= level * (1 - tolerance)
    ).length;
};

export const calculateEnhancedKeyLevels = (klines: Kline[], timeframe: string): KeyLevelsEnhanced => {
    if (!Array.isArray(klines) || klines.length === 0) {
        return {
            support: [], resistance: [], pivotPoints: null, fibonacci: { levels: [] },
        } as unknown as KeyLevelsEnhanced;
    }
    const currentPrice = klines[klines.length - 1]?.close || 0;

    const pivotPoints = calculatePivotPoints(klines);
    const fibLevels = calculateFibonacciLevels(klines);
    const psychologicalLevels = detectPsychologicalLevels(currentPrice);

    const support: EnhancedKeyLevel[] = [];
    const resistance: EnhancedKeyLevel[] = [];

    [pivotPoints.s1, pivotPoints.s2, pivotPoints.s3].forEach((price, i) => {
        if (price < currentPrice) {
            support.push({
                price,
                type: 'support',
                strength: 70 - i * 15,
                source: 'pivot',
                timeframe,
                touchCount: 0
            });
        }
    });

    [pivotPoints.r1, pivotPoints.r2, pivotPoints.r3].forEach((price, i) => {
        if (price > currentPrice) {
            resistance.push({
                price,
                type: 'resistance',
                strength: 70 - i * 15,
                source: 'pivot',
                timeframe,
                touchCount: 0
            });
        }
    });

    fibLevels.levels.forEach(level => {
        const entry: EnhancedKeyLevel = {
            price: level.price,
            type: level.price < currentPrice ? 'support' : 'resistance',
            strength: level.ratio === '0.618' || level.ratio === '0.5' ? 80 : 60,
            source: 'fibonacci',
            timeframe,
            touchCount: 0
        };
        if (entry.type === 'support') support.push(entry);
        else resistance.push(entry);
    });

    psychologicalLevels.forEach(price => {
        const entry: EnhancedKeyLevel = {
            price,
            type: price < currentPrice ? 'support' : 'resistance',
            strength: 50,
            source: 'psychological',
            timeframe,
            touchCount: 0
        };
        if (entry.type === 'support' && price < currentPrice) support.push(entry);
        else if (entry.type === 'resistance' && price > currentPrice) resistance.push(entry);
    });

    for (const level of [...support, ...resistance]) {
        level.touchCount = countLevelTouches(klines, level.price);
    }

    // Nearest to the price first.
    support.sort((a, b) => b.price - a.price);
    resistance.sort((a, b) => a.price - b.price);

    return {
        support: support.slice(0, 5),
        resistance: resistance.slice(0, 5),
        pivotPoints: { daily: pivotPoints },
        fibLevels,
        psychologicalLevels
    };
};
