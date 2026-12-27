/** Trend, momentum, regime and what just changed, from the newest ten closed bars. Bars come newest first. */
import type { ChartBar } from './chartBar';

type Trend = 'strong_uptrend' | 'uptrend' | 'ranging' | 'downtrend' | 'strong_downtrend';
type Momentum = 'accelerating' | 'steady' | 'decelerating' | 'reversing';

export interface TrendRead {
    trend: Trend;
    trendMaturity: 'early' | 'mid' | 'late';
    momentum: Momentum;
}

export type MarketRegime = 'trend' | 'range' | 'compression' | 'breakout';
export type StateShift = 'none' | 'trend_change' | 'volatility_expansion' | 'momentum_loss';

const average = (values: number[]): number => values.reduce((a, b) => a + b, 0) / values.length;

const countOf = (bars: ChartBar[], direction: ChartBar['direction']): number =>
    bars.filter(b => b.direction === direction).length;

/** How many of the newest bars in a row go the same way. A doji ends the run. */
const newestRun = (bars: ChartBar[]): { up: number; down: number } => {
    const direction = bars[0].direction;
    if (direction === 'doji') return { up: 0, down: 0 };
    const end = bars.findIndex(b => b.direction !== direction);
    const length = end === -1 ? bars.length : end;
    return direction === 'bullish' ? { up: length, down: 0 } : { up: 0, down: length };
};

const readMomentum = (bars: ChartBar[]): Momentum => {
    const size = (bar: ChartBar): number => Math.abs(bar.bodyPercent);
    const [newest, second, third] = bars;
    const turned = newest.direction !== second.direction && newest.direction !== third.direction;
    if (turned && size(newest) > size(second) * 1.5) return 'reversing';

    const recent = average(bars.slice(0, 3).map(size));
    const older = average(bars.slice(3, 6).map(size));
    if (recent > older * 1.3) return 'accelerating';
    if (recent < older * 0.7) return 'decelerating';
    return 'steady';
};

export const readTrend = (bars: ChartBar[]): TrendRead => {
    if (bars.length < 5) return { trend: 'ranging', trendMaturity: 'mid', momentum: 'steady' };

    const changePercent = (bars[0].close - bars[4].close) / bars[4].close * 100;
    const { up, down } = newestRun(bars);
    const run = Math.max(up, down);

    let trend: Trend = 'ranging';
    if (changePercent > 2 && up >= 3) trend = 'strong_uptrend';
    else if (changePercent > 0.5 && up >= 2) trend = 'uptrend';
    else if (changePercent < -2 && down >= 3) trend = 'strong_downtrend';
    else if (changePercent < -0.5 && down >= 2) trend = 'downtrend';

    return {
        trend,
        trendMaturity: run <= 3 ? 'early' : run >= 7 ? 'late' : 'mid',
        momentum: readMomentum(bars),
    };
};

export const readRegime = (bars: ChartBar[], trend: Trend): MarketRegime => {
    if (bars.length < 10) return 'range';
    const heights = bars.slice(0, 10).map(b => b.high - b.low);
    const usual = average(heights);
    const recent = average(heights.slice(0, 3));
    if (recent < usual * 0.6) return 'compression';
    if (recent > usual * 1.8 && bars[0].volumeSpike) return 'breakout';
    return trend === 'ranging' ? 'range' : 'trend';
};

export const readShift = (bars: ChartBar[], momentum: Momentum): StateShift => {
    if (bars.length < 5) return 'none';
    const newest = bars.slice(0, 3);
    const before = bars.slice(3, 5);
    const turnedUp = countOf(newest, 'bullish') >= 2 && countOf(before, 'bearish') === 2;
    const turnedDown = countOf(newest, 'bearish') >= 2 && countOf(before, 'bullish') === 2;
    if (turnedUp || turnedDown) return 'trend_change';

    const height = (bar: ChartBar): number => bar.high - bar.low;
    if (bars[0].volumeSpike && height(bars[0]) > height(bars[1]) * 2) return 'volatility_expansion';
    return momentum === 'decelerating' || momentum === 'reversing' ? 'momentum_loss' : 'none';
};
