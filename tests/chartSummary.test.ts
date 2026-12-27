import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { generateChartPromptInjection, generateNumericChartData } from '../src/services/analysis/NumericChartService';

/** Candles oldest first, one per volume. The last one is still forming. */
const chart = (volumes: number[], price = 100) => generateNumericChartData(
    volumes.map((volume, i) => ({
        time: 1_730_000_000_000 + i * 3_600_000,
        open: price, high: price * 1.01, low: price * 0.99, close: price, volume,
    })), '1h');

describe('chart summary for the model', () => {
    it('says which way volume is going over the last six closed candles', () => {
        assert.equal(chart([10, 10, 10, 20, 20, 20, 1]).bars[0].volumeTrend, 'rising');
        assert.equal(chart([20, 20, 20, 10, 10, 10, 99]).bars[0].volumeTrend, 'falling');
        assert.equal(chart([10, 10, 10, 11, 10, 10, 99]).bars[0].volumeTrend, 'flat');
    });

    it('calls volume flat when there are too few candles to tell', () => {
        assert.equal(chart([1, 1, 50, 50, 50, 50]).bars[0].volumeTrend, 'flat');
    });

    it('keeps the decimals of a cheap coin', () => {
        const data = generateNumericChartData([
            { time: 1, open: 0.12345, high: 0.12399, low: 0.12301, close: 0.12345, volume: 1 },
        ], '1h');
        const text = generateChartPromptInjection(data, data, data, data);
        assert.ok(text.includes('0.12399 / 0.12301'), text);
    });
});
