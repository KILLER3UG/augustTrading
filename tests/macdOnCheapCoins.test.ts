/** MACD is in dollars, so on a cheap coin it is far below a cent. It must still count. */
import assert from 'node:assert/strict';
import test from 'node:test';
import type { Kline } from '../src/services/analysis/MarketDataService';
import { calculateConfluenceScore } from '../src/services/analysis/technical/confluence';
import { calculateIndicators, clearIndicatorCache } from '../src/services/analysis/technical/indicatorSet';
import { computeIndicatorSnapshotFromKlines } from '../src/services/paper/paperIndicatorSnapshot';
import { formatEntryIndicatorsForMarketConditions } from '../src/services/paper/paperIndicatorAttribution';

const HOUR = 3_600_000;
const START = 1_700_000_000_000;

/** Rises faster and faster, so MACD is above its signal line and still growing. */
const candles = (scale: number): Kline[] => Array.from({ length: 80 }, (_, i) => {
    const close = (100 + (i / 10) ** 2) * scale;
    return { time: START + i * HOUR, open: close * 0.999, high: close * 1.002, low: close * 0.997, close, volume: 100 + i };
});

const read = (scale: number) => {
    clearIndicatorCache();
    return calculateIndicators(candles(scale));
};

test('MACD on a coin at a tenth of a cent is the same share of the price as on one at $100', () => {
    const { macd: normal } = read(1);
    const { macd: cheap } = read(1e-5);
    for (const key of ['dif', 'dea', 'histogram'] as const) {
        assert.ok(normal[key] > 0, key);
        assert.ok(Math.abs(cheap[key] / 1e-5 - normal[key]) < normal[key] * 0.01, `${key}: ${cheap[key]}`);
    }
});

test('MACD counts toward the agreement score whatever the price', () => {
    const cheap = calculateConfluenceScore({ '1h': read(1e-5) });
    assert.ok(cheap.alignment.includes('1h MACD bullish'));
    assert.equal(cheap.score, calculateConfluenceScore({ '1h': read(1) }).score);
});

test('a price that stands still gives a MACD of exactly 0', () => {
    clearIndicatorCache();
    const flat = candles(1).map(k => ({ ...k, open: 0.0123, high: 0.0123, low: 0.0123, close: 0.0123 }));
    const { dif, dea, histogram } = calculateIndicators(flat).macd;
    assert.ok([dif, dea, histogram].every(value => value === 0));
});

test('a paper trade saves the real MACD, and its journal line shows it', () => {
    const snapshot = computeIndicatorSnapshotFromKlines({
        klines: candles(1e-5), interval: '1h', asOfMs: START + 100 * HOUR, side: 'long',
    });
    assert.ok(snapshot?.macdHist && snapshot.macdHist > 0);
    assert.ok(snapshot.macdDif && snapshot.macdDea);
    assert.equal(formatEntryIndicatorsForMarketConditions(snapshot).macd, `bullish (hist +${snapshot.macdHist})`);
});
