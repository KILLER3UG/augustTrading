/** The candle patterns: the shape gets the right name, and the open candle at the end is not read. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Kline } from '../src/services/analysis/MarketDataService';
import { scanCandlePatterns } from '../src/services/analysis/candlePatterns/scanCandlePatterns';

const candle = (open: number, high: number, low: number, close: number): Kline => ({ open, high, low, close, volume: 1, time: 0 } as Kline);
const OPEN_CANDLE = candle(1, 1, 1, 1);
const newest = (...candles: Kline[]): string[] =>
    scanCandlePatterns([...candles, OPEN_CANDLE]).patterns.filter(p => p.index === 0).map(p => `${p.direction} ${p.name}`);

const RED = candle(102, 102.5, 99.5, 100);
const GREEN = candle(100, 102.5, 99.5, 102);

describe('candle patterns', () => {
    it('names the same shape by the trend before it', () => {
        const longUpperWick = candle(100, 104, 99.9, 100.8);
        assert.ok(newest(RED, RED, RED, longUpperWick).includes('bullish inverted_hammer'));
        assert.ok(newest(GREEN, GREEN, GREEN, longUpperWick).includes('bearish bearish_shooting_star'));
    });

    it('sees a green candle that swallows the red one before it', () => {
        assert.ok(newest(GREEN, RED, candle(99.8, 103, 99.7, 102.8)).includes('bullish bullish_engulfing'));
    });

    it('gives a candle without a body one doji name only', () => {
        const names = scanCandlePatterns([RED, GREEN, candle(100, 104, 99.99, 100), OPEN_CANDLE]).patterns
            .filter(p => p.index === 0 && p.name.includes('doji'));
        assert.deepEqual(names.map(p => p.name), ['gravestone_doji']);
    });

    it('calls a wick past the last swing low that closes back above it a failed break', () => {
        const flat = (low: number): Kline => candle(101, 102, low, 101.5);
        assert.ok(newest(flat(100), flat(100), flat(98), flat(100), flat(100), flat(97)).includes('bullish bullish_sfp'));
    });

    it('counts a white candle for neither side', () => {
        const scan = scanCandlePatterns([GREEN, candle(100, 101, 99, 100), RED, OPEN_CANDLE]);
        assert.deepEqual(scan.sequence, ['🟢', '⚪', '🔴']);
        assert.deepEqual([scan.bullishCount, scan.bearishCount, scan.dominantTrend], [1, 1, 'neutral']);
    });

    it('returns an empty scan for too few finished candles', () => {
        assert.equal(scanCandlePatterns([RED, GREEN, OPEN_CANDLE]).windowSize, 0);
    });
});
