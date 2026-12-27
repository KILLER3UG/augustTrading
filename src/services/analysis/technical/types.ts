/** What the technical reads answer with. */

/** The standard set for one timeframe. Prices keep at least four significant digits. */
export interface TechnicalIndicators {
    rsi: {
        rsi6: number;
        rsi12: number;
        rsi14: number;
        rsi24: number;
    };
    rsiTrend: 'overbought' | 'oversold' | 'neutral';

    macd: {
        dif: number;    // the MACD line
        dea: number;    // the signal line
        histogram: number;
        trend: 'bullish' | 'bearish' | 'neutral';
    };

    ema: {
        ema5: number;
        ema9: number;
        ema13: number;
        ema20: number;
        ema21: number;
        ema50: number;
        ema200: number;
    };

    sma: {
        ma5: number;
        ma10: number;
        ma20: number;
        ma30: number;
        ma50: number;
        ma60: number;
        ma200: number;
    };

    bollingerBands: {
        upper: number;
        middle: number;
        lower: number;
        bandwidth: number;
        /** 0 at the lower band, 100 at the upper one. */
        percentB: number;
    };

    stochastic: {
        k: number;
        d: number;
        j: number;
    };

    volume: {
        current: number;
        average: number;
        trend: 'high' | 'low' | 'normal';
    };

    atr: number;
    atrPercent: number;

    currentPrice: number;
    pricePosition: string;
    trendStrength: 'strong_bullish' | 'bullish' | 'neutral' | 'bearish' | 'strong_bearish';
}

export interface AdvancedVolumeAnalysis {
    current: number;
    average: number;
    trend: 'high' | 'low' | 'normal';
    relativeVolume: number;  // 1.5 is half again the average

    /** On-balance volume: a running sum that adds the volume of rising bars and takes off that of falling ones. */
    obv: number;
    obvTrend: 'rising' | 'falling' | 'flat';
    obvDivergence: 'bullish' | 'bearish' | 'none';

    /** Taker buying minus taker selling, added up. 0 when the candles don't say who bought. */
    cvd: number;
    cvdTrend: 'buyers_control' | 'sellers_control' | 'balanced';

    volumeProfile: {
        poc: number;         // the price with the most volume
        valueAreaHigh: number;
        valueAreaLow: number;
        priceVsPOC: 'above' | 'at' | 'below';
        /** One cluster of volume, two rival ones, or no concentration. */
        shape: 'single_cluster' | 'bimodal' | 'flat';
        valueAreaSpan: number;              // 0 to 1: how much of the range holds 70% of the volume
        valueAreaPosition: 'above' | 'inside' | 'below';
    };

    volumeWeightedBias: 'bullish' | 'bearish' | 'neutral';
}

export type MarketRegime =
    | 'strong_trend_up'
    | 'strong_trend_down'
    | 'weak_trend_up'
    | 'weak_trend_down'
    | 'ranging'
    | 'volatile_chop'
    | 'compression'
    | 'unavailable';

/** The numbers are null when there are too few candles, which is not the same as a weak trend. */
export interface RegimeAnalysis {
    regime: MarketRegime;
    adx: number | null;
    plusDI: number | null;
    minusDI: number | null;
    trendDirection: 'bullish' | 'bearish' | 'neutral';
    trendStrength: 'strong' | 'moderate' | 'weak' | 'none' | 'unavailable';
    unavailable?: true;
    tradingBias: 'trend_following' | 'mean_reversion' | 'avoid';
    recommendation: string;
}

export interface EnhancedKeyLevel {
    price: number;
    type: 'support' | 'resistance';
    strength: number;          // 0 to 100
    source: 'pivot' | 'fibonacci' | 'volume_node' | 'psychological' | 'swing';
    timeframe: string;
    touchCount: number;
}

export interface PivotPoints {
    pp: number;
    r1: number;
    r2: number;
    r3: number;
    s1: number;
    s2: number;
    s3: number;
    /** 'tf-relative' levels come from the timeframe's own candles and must not be read as daily. */
    scope: 'daily' | 'tf-relative';
}

export interface FibonacciLevels {
    trend: 'up' | 'down';
    swingHigh: number;
    swingLow: number;
    levels: { ratio: string; price: number; kind: 'retracement' | 'extension' }[];
}

export interface KeyLevelsEnhanced {
    support: EnhancedKeyLevel[];
    resistance: EnhancedKeyLevel[];
    /** Null without candles, like the Fibonacci levels. */
    pivotPoints: { daily: PivotPoints } | null;
    fibLevels: FibonacciLevels | null;
    psychologicalLevels: number[];
}

export interface VWAPData {
    vwap: number;
    /** One and two standard deviations from the VWAP. */
    upperBand1: number;
    upperBand2: number;
    lowerBand1: number;
    lowerBand2: number;
    pricePosition: 'above_upper2' | 'above_upper1' | 'above_vwap' | 'at_vwap' | 'below_vwap' | 'below_lower1' | 'below_lower2';
    bias: 'bullish' | 'bearish' | 'neutral';
    /** 'session' starts at the last UTC midnight. 'window' covers every candle given, when they hold no midnight. */
    anchor: 'session' | 'window';
}

export interface IchimokuData {
    tenkanSen: number;      // conversion line, 9 bars
    kijunSen: number;       // base line, 26 bars
    senkouSpanA: number;
    senkouSpanB: number;
    chikouSpan: number;
    /** The cloud under today's price. The leading spans above belong 26 bars ahead. */
    cloudTop: number;
    cloudBottom: number;
    cloudColor: 'bullish' | 'bearish' | 'neutral'; // 'neutral' only with too few candles
    priceVsCloud: 'above' | 'inside' | 'below';
    tkCross: 'bullish' | 'bearish' | 'none';
    signal: 'strong_bullish' | 'bullish' | 'neutral' | 'bearish' | 'strong_bearish';
}

/** `roc` is the price change over that many bars, in percent. */
export interface MomentumIndicators {
    roc5: number;
    roc10: number;
    roc20: number;
    momentum: 'accelerating_up' | 'decelerating_up' | 'accelerating_down' | 'decelerating_down' | 'neutral';
    momentumScore: number;  // -100 to 100
    rsiDivergence?: 'bullish' | 'bearish' | 'none';
    macdDivergence?: 'bullish' | 'bearish' | 'none';
}

export interface ConfluenceResult {
    score: number;  // 0 fully bearish, 50 neutral, 100 fully bullish
    direction: 'bullish' | 'bearish' | 'neutral';
    strength: 'strong' | 'moderate' | 'weak';
    alignment: string[];
    conflicts: string[];
}
