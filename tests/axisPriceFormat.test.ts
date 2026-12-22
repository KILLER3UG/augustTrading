import { test } from 'node:test';
import assert from 'node:assert/strict';
import { axisPriceFormat, fmtChartPrice } from '../src/utils/axisPriceFormat';

test('the axis step follows the coin', () => {
    const cases: [number, number][] = [[44939.3, 2], [57, 2], [1.38, 4], [0.742, 4], [0.0897, 5], [0.007155, 6], [0.0000071, 9]];
    for (const [price, precision] of cases) assert.equal(axisPriceFormat(price).precision, precision, String(price));
});

test('a step always divides the price finely enough to read a 1% move', () => {
    for (let e = 5; e > -9; e--) {
        const price = 4.2 * 10 ** e;
        const { minMove, precision } = axisPriceFormat(price);
        assert.ok(minMove <= price * 0.01, `${price}: step ${minMove}`);
        assert.equal(Number(minMove.toFixed(precision)), minMove, 'the step is exact at its own precision');
    }
});

test('no price yet keeps the library default', () => {
    for (const bad of [NaN, 0, -1, Infinity]) assert.deepEqual(axisPriceFormat(bad), { type: 'price', precision: 2, minMove: 0.01 });
});

test('two different prices of a very cheap coin never print the same', () => {
    assert.notEqual(fmtChartPrice(0.0000512), fmtChartPrice(0.0000508));
    assert.equal(fmtChartPrice(44413.9), '44,413.90');
    assert.equal(fmtChartPrice(0.003003), '0.003003');
    assert.equal(fmtChartPrice(NaN), '—');
});
