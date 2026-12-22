import test from 'node:test';
import assert from 'node:assert/strict';

import { parsePrice } from '../src/utils/parsePrice';
import { describeWatchTick } from '../src/utils/watchTicks';

type Side = 'Long' | 'Short';
/** Whether the plan reports an invalidation at this price. */
const fires = (direction: Side, entry: string, level: string, price: number, category?: string): boolean =>
    describeWatchTick({ direction, entryPoints: [{ price: entry }], invalidationCriteria: [{ level, condition: 'x', category }] } as never, price, price)?.kind === 'invalidation';

test('a real invalidation level fires once price is through it, and not before', () => {
    for (const level of ['83,000', '4H close below 83,000', 'Close below 83,000 on rising volume', 'RSI divergence and a close below 83,000', 'Loss of the volume node at 83,000', 'High volume close below 83,000', 'Close on volume below 83,000', 'Negative CVD below 83,000', 'RSI divergence close below 83,000', 'RSI below 40 and close below 83,000', '2 daily closes under 83k', 'Below 83,000 by 14:30']) {
        assert.equal(fires('Long', '84,200', level, 82900), true, `${level} at 82,900`);
        assert.equal(fires('Long', '84,200', level, 83500), false, `${level} at 83,500`);
    }
    for (const level of ['Acceptance on volume above 85,000', 'OI rises above 85,000', 'DXY weakness, close above 85,000']) assert.equal(fires('Short', '84,200', level, 85100), true, level);
    // The category does not decide it: a daily close is still a price.
    assert.equal(fires('Long', '84,200', 'Daily close below 83,000', 82900, 'time'), true);
    assert.equal(fires('Long', '0.0068', 'RSI oversold bounce fails 0.0065', 0.0064), true);
    assert.equal(fires('Short', '84,200 - 84,300 USDT', '1H close above 85,000', 85100), true);
    assert.equal(fires('Short', '84,200 - 84,300 USDT', '1H close above 85,000', 84900), false);
});

test('an indicator reading is not a price, on a coin of any size', () => {
    const readings = ['RSI closes above 70', 'RSI(14) > 70', 'RSI on the 4H back above 60', 'Funding flips > 0.01', 'Funding rate above 0.05', 'ADX drops below 20', 'BTC.D above 58', 'DXY breaks above 105', 'OI rises above 2.1B', 'Volume above 1.5x average', 'Stoch RSI crosses below 80', 'RSI reclaims 60', 'RSI pushes above 60', 'RSI (4H) above 60', 'RSI 14 above 70', 'DXY reclaims 105', 'Funding flips positive above 0.01', 'Long/short ratio above 1.2'];
    for (const [entry, price] of [['84,200', 84000], ['95', 94], ['0.0068', 0.0067]] as const) {
        for (const level of readings) {
            for (const side of ['Long', 'Short'] as const) assert.equal(fires(side, entry, level, price), false, `${side} ${entry}: ${level}`);
        }
    }
    for (const level of readings) assert.ok(Number.isNaN(parsePrice(level)), `"${level}" read ${parsePrice(level)}`);
});

test('an entry that was misread does not silence the alerts', () => {
    for (const entry of ['50/50 at 84,200 and 83,900', '3 tranches 84,200-83,800', '2 limit orders at 84,200']) assert.equal(fires('Long', entry, 'Close below 83,000', 82900), true, entry);
});

test('a level inside the entry zone fires once price has left the zone', () => {
    assert.equal(fires('Long', '84,000 - 84,400', 'Back below 84,300 (range high)', 84100), false, 'still in the zone');
    assert.equal(fires('Long', '84,000 - 84,400', 'Back below 84,300 (range high)', 83900), true);
    assert.equal(fires('Short', '1.07 - 1.09', 'Back above 1.075', 1.08), false, 'still in the zone');
    assert.equal(fires('Short', '1.07 - 1.09', 'Back above 1.075', 1.1), true);
    assert.equal(fires('Long', '84,000 - 84,400', 'Fails to reclaim 84,500', 83000), false, 'above the zone');
    assert.equal(fires('Long', '84,200', 'Back below 84,200', 84100), true, 'the entry itself');
});

test('an indicator named earlier in the sentence does not hide the price', () => {
    for (const level of ['Bearish RSI + close below 93', 'RSI rolls over on daily close below 93', 'BTC dominance spikes as SOL loses 93', 'RSI weak: close below 93', 'RSI rolls over. Close below 93', 'RSI & price below 93']) {
        assert.equal(fires('Long', '95', level, 92), true, level);
    }
    assert.equal(fires('Long', '0.0068', 'Funding flips negative + close below 0.0065', 0.0064), true);
});

test('a number close to the entry is the level, whatever the words around it', () => {
    for (const level of ['Below 93 daily closes', 'Below 93 b/c range low fails', 'RSI breakdown confirmed by close below 93', 'VIX spike - close under 93', 'BTC loses 82,000 and SOL loses 93', 'Dec 20 low 93']) {
        assert.equal(fires('Long', '95', level, 92), true, level);
        assert.equal(fires('Long', '95', level, 93.5), false, level);
    }
    assert.equal(fires('Long', '1.08', 'Loses 1.065 fib support', 1.06), true);
    assert.equal(fires('Short', '1.08', '0.786 fib (1.12)', 1.1), false);
    assert.equal(fires('Short', '1.08', '0.786 fib (1.12)', 1.13), true);
    assert.equal(fires('Long', '0.0068', 'Funding flips negative below 0.0065', 0.0064), true);
});

test('an arrow to the next level leaves the first one in force', () => {
    assert.equal(fires('Long', '84,200', 'Close below 83,000 → 80,000 next', 82500), true);
    assert.equal(fires('Long', '84,200', 'Loses 83,000 → 85,000 range', 83900), false);
});

test('a crash past half the level still fires', () => {
    assert.equal(fires('Long', '0.0068', 'Close below 0.0065', 0.0025), true);
    assert.equal(fires('Short', '0.0068', 'Close above 0.0072', 0.02), true);
});

test("another coin's price does not invalidate this plan", () => {
    assert.equal(fires('Long', '95', 'BTC loses 82,000', 94), false);
    assert.equal(fires('Short', '84,200', 'ETH reclaims 2,900', 84000), false);
    // With no readable entry the current price is the yardstick.
    assert.equal(fires('Long', 'Market', 'BTC loses 82,000', 94), false);
    assert.equal(fires('Long', 'Market', '93', 92), true);
});

// The trade was opened with these already true, so they cannot be what ends it.
test('a level price was already past at the entry does not fire', () => {
    for (const level of ['Fails to reclaim 84,500', 'Rejection at 85,000', 'Not above 84,300 by the NY close']) assert.equal(fires('Long', '84,200', level, 84100), false, level);
    for (const level of ['No break below 83,000 within 12 bars', 'Expires 2026-12-23']) assert.equal(fires('Short', '84,200', level, 84100), false, level);
    assert.equal(fires('Short', '1,900', 'Expires 2026-12-23', 2030), false, 'a date is not a price');
});

test('the alert prints the price of a small coin, not 0.01', () => {
    const tick = describeWatchTick({ direction: 'Long', entryPoints: [{ price: '0.0068' }], invalidationCriteria: [{ level: '0.0065', condition: 'x' }] } as never, 0.0064);
    assert.match(tick?.detail ?? '', /0\.0064/);
    assert.match(describeWatchTick({ direction: 'Long' } as never, 0.0000068123)?.detail ?? '', /0\.0000068123/);
});
