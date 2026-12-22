import test from 'node:test';
import assert from 'node:assert/strict';

import { parsePrice } from '../src/utils/parsePrice';
import { describeWatchTick } from '../src/utils/watchTicks';

type Side = 'Long' | 'Short';
/** Whether the plan reports an invalidation at this price. */
const fires = (direction: Side, entry: string, level: string, price: number, category?: string): boolean =>
    describeWatchTick({ direction, entryPoints: [{ price: entry }], invalidationCriteria: [{ level, condition: 'x', category }] } as never, price, price)?.kind === 'invalidation';

test('a real invalidation level fires once price is through it, and not before', () => {
    for (const level of ['83,000', '4H close below 83,000', 'Close below 83,000 on rising volume', 'RSI divergence and a close below 83,000', 'Loss of the volume node at 83,000']) {
        assert.equal(fires('Long', '84,200', level, 82900), true, `${level} at 82,900`);
        assert.equal(fires('Long', '84,200', level, 83500), false, `${level} at 83,500`);
    }
    assert.equal(fires('Short', '84,200 - 84,300 USDT', '1H close above 85,000', 85100), true);
    assert.equal(fires('Short', '84,200 - 84,300 USDT', '1H close above 85,000', 84900), false);
});

test('an indicator reading is not a price, on a coin of any size', () => {
    const readings = ['RSI closes above 70', 'RSI(14) > 70', 'RSI on the 4H back above 60', 'Funding flips > 0.01', 'Funding rate above 0.05', 'ADX drops below 20', 'BTC.D above 58', 'DXY breaks above 105', 'OI rises above 2.1B', 'Volume above 1.5x average', 'Stoch RSI crosses below 80'];
    for (const [entry, price] of [['84,200', 84000], ['95', 94], ['0.0068', 0.0067]] as const) {
        for (const level of readings) {
            for (const side of ['Long', 'Short'] as const) assert.equal(fires(side, entry, level, price), false, `${side} ${entry}: ${level}`);
        }
    }
    for (const level of readings) assert.ok(Number.isNaN(parsePrice(level)), `"${level}" read ${parsePrice(level)}`);
});

test("another coin's price does not invalidate this plan", () => {
    assert.equal(fires('Long', '95', 'BTC loses 82,000', 94), false);
    assert.equal(fires('Short', '84,200', 'ETH reclaims 2,900', 84000), false);
    // With no readable entry the current price is the yardstick.
    assert.equal(fires('Long', 'Market', 'BTC loses 82,000', 94), false);
    assert.equal(fires('Long', 'Market', '93', 92), true);
});

test('a time limit is not a price', () => {
    assert.equal(fires('Short', '14', 'No progress within 12 bars', 13.5, 'time'), false);
    assert.equal(fires('Long', '84,000', 'Not above 84,200 by the NY close', 84100, 'time'), false);
});
