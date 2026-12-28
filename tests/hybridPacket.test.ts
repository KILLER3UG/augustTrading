/** The figures an AI model reads in the market packet. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { detectLiquiditySweeps } from '../src/services/analysis/hybridPacket/liquiditySweeps';
import { buildMarketContext } from '../src/services/analysis/hybridPacket/marketContext';
import { keyLevelSection } from '../src/services/analysis/hybridPacket/trendSections';
import type { HybridDataPacket } from '../src/services/analysis/hybridPacket/types';
import { calculateEnhancedKeyLevels } from '../src/services/analysis/TechnicalAnalysisService';
import { detectEqualLevels } from '../src/services/market/structure/equalLevels';
import type { Kline } from '../src/types';

const HOUR = 3_600_000;

/** The open counts the hours since `from`, so a wrong start shows in the figures. */
const candles = (from: number, to: number, hours: number): Kline[] => {
    const out: Kline[] = [];
    for (let time = from; time <= to; time += hours * HOUR) {
        const open = 1000 + (time - from) / HOUR;
        out.push({ time, open, high: open + hours, low: open - 1, close: open, volume: 1 });
    }
    return out;
};

test('week and month figures cover the whole period, not only the newest days', () => {
    const now = Date.UTC(2026, 11, 27, 12);
    const first = Date.UTC(2026, 10, 7);
    const daily = candles(Date.UTC(2026, 9, 1), now, 24);
    const { week, prevWeek, month, prevMonth } = buildMarketContext(candles(first, now, 4), daily, new Date(now));
    const openAt = (time: number): number => 1000 + (time - first) / HOUR;

    assert.equal(month?.open, openAt(Date.UTC(2026, 11, 1)));
    assert.equal(week?.open, openAt(Date.UTC(2026, 11, 21)));
    assert.equal(prevWeek?.low, openAt(Date.UTC(2026, 11, 14)) - 1);
    assert.equal(prevMonth?.low, daily.find(k => k.time === Date.UTC(2026, 10, 1))?.low);
});

test('a coin under a cent keeps its figures', () => {
    const candle = (time: number, prices: number[]): Kline => {
        const [open, high, low, close] = prices.map(p => p * 1e-6);
        return { time, open, high, low, close, volume: 1 };
    };
    const [sweep] = detectLiquiditySweeps([{
        timeframe: '1h',
        klines: [candle(0, [12, 12.6, 11.9, 12.1]), candle(1, [12, 12, 12, 12])],
        levels: [{ price: 12.4e-6, label: 'swing high' }],
    }]);
    assert.match(sweep.text, /\$0\.00001240 .* \$0\.00001260/);

    const peaks = Array.from({ length: 30 }, (_, i) => candle(i, i % 10 === 5 ? [12, 13, 11, 12] : [12, 12.2, 11.8, 12]));
    assert.match(detectEqualLevels(peaks).lines.join(), /EQ HIGHS \$0\.00001300/);
});

test('missing 4h candles leave the rest of the packet readable', () => {
    const text = keyLevelSection({ enhancedKeyLevels: calculateEnhancedKeyLevels([], '4h') } as unknown as HybridDataPacket);
    assert.match(text.join('\n'), /Pivot points unavailable/);
});
