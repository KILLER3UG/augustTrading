import { it } from 'node:test';
import assert from 'node:assert/strict';
import { describeDrawingsForModel, type ChartDrawing } from '../src/services/trade/chartDrawings';
import { formatTier0ChartManifest } from '../src/services/trade/chartGeometry';
import { formatLiveMarkStamp } from '../src/services/trade/tradeChatContext';

const PRICE = 0.00001234;
const line = (p: number): ChartDrawing => ({ id: 'd', kind: 'hline', points: [{ t: 1, p }], color: '#ffffff', createdAt: 1 });
const manifest = (price: number): string => formatTier0ChartManifest({
    symbol: 'X', interval: '1h', priceScaleMode: 'normal', revision: 'r', capturedAtMs: 0, nowMs: 0, liveMark: price,
    formingCandle: null, lastClosedBar: null, atr14: null, activeStudies: {}, evaluatedDrawings: [],
});

it('the model reads the price of a cheap coin with four figures, not as 0.00', () => {
    assert.match(describeDrawingsForModel([line(PRICE)]), /at price 0\.00001234 /);
    assert.match(manifest(PRICE), /Live mark: 0\.00001234\b/);
    assert.match(formatLiveMarkStamp(PRICE), /\$0\.00001234,/);
});

it('a price between 1 and 10 keeps four decimals, a higher one keeps its old form', () => {
    assert.match(describeDrawingsForModel([line(1.0234)]), /at price 1\.0234 /);
    assert.match(manifest(1.0234), /Live mark: 1\.0234\b/);
    assert.match(describeDrawingsForModel([line(61234.567)]), /at price 61234\.57 /);
    assert.match(manifest(61234.567), /Live mark: 61234\.6\b/);
    assert.match(formatLiveMarkStamp(61234.567), /\$61235,/);
});
