/**
 * One liquidation price for the trade maths, the trade card and the paper account, and the price that `volume_profile`
 * compares with yesterday's value area.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { installStorageShim, installWindowShim, installDocumentShim } from './helpers/testEnvironment';

installStorageShim();
installWindowShim();
installDocumentShim();

const HOUR = 3_600_000;
const FIVE = 300_000;
const today = Date.UTC(2026, 11, 27);
const asof = today + 17 * HOUR;
/** Yesterday trades 99-101 all day; today trades 109-111. */
const bar = (t: number): unknown[] => {
    const mid = t < today ? 100 : 110;
    return [t, `${mid}`, `${mid + 1}`, `${mid - 1}`, `${mid}`, '10', t + FIVE - 1, '1000', 5, '5', '500', '0'];
};
// Before any app import, because `marketDataFetch.ts` takes `fetch` when it loads.
globalThis.fetch = (async (input: unknown) => {
    const url = new URL(String((input as { url?: string }).url ?? input), 'http://localhost');
    if (url.pathname.includes('exchangeInfo')) {
        return Response.json({ symbols: [{ symbol: 'BTCUSDT', status: 'TRADING', contractType: 'PERPETUAL', quoteAsset: 'USDT', baseAsset: 'BTC' }] });
    }
    if (!url.pathname.includes('klines')) return Response.json([]);
    const limit = Number(url.searchParams.get('limit') ?? 500);
    // No endTime means the venue's own clock, here two days after `asof`.
    const end = Number(url.searchParams.get('endTime') ?? asof + 48 * HOUR);
    const start = Number(url.searchParams.get('startTime') ?? end - (limit - 1) * FIVE);
    const rows: unknown[] = [];
    for (let t = Math.ceil(start / FIVE) * FIVE; t <= end && rows.length < limit; t += FIVE) rows.push(bar(t));
    return Response.json(rows);
}) as typeof fetch;

const { computeTradeMath } = await import('../src/services/market/tradeMathCore');
const { isolatedLiquidationPrice } = await import('../src/services/paper/paperCore');
const { computeLiquidationBuffer } = await import('../src/utils/ticketSize');
const { runVolumeProfileTool } = await import('../src/services/analysis/marketTools');

const near = (a: number, b: number, eps: number, label: string) =>
    assert.ok(Math.abs(a - b) <= eps, `${label}: ${a} vs ${b}`);

test('trade_math and the paper broker name the same liquidation price', () => {
    // The broker floors leverage and caps it at 1-125, so odd values must agree too.
    for (const leverage of [0.5, 1, 2, 2.5, 5, 10, 50, 100, 125, 150, 200, 500]) {
        for (const direction of ['Long', 'Short'] as const) {
            const long = direction === 'Long';
            const read = computeTradeMath({
                direction, entry: 49_660, stopLoss: long ? 49_462 : 49_858,
                takeProfits: [long ? 50_620 : 48_700], leverage,
            }, []);
            assert.ok(read?.liquidation);
            const broker = isolatedLiquidationPrice(49_660, long ? 'long' : 'short', leverage);
            near(read.liquidation.price, broker, 0.01, `${direction} ${leverage}x`);
        }
    }
});

test('the card warns when the stop sits past the broker liquidation', () => {
    // 0.7% stop at 100x: the broker liquidates at 0.5%, so the stop never fires.
    const past = computeLiquidationBuffer('100', '99.3', 100);
    assert.ok(past && past.bufferPct <= 0, JSON.stringify(past));
    assert.match(past.line, /past isolated liquidation/);
    // 0.4% stop at 100x is inside it, with 0.1% to spare.
    const inside = computeLiquidationBuffer('100', '99.6', 100);
    assert.ok(inside);
    near(inside.bufferPct, 0.1, 1e-9, 'buffer');
});

test('volume_profile "day" places the live price against yesterday\'s value', async () => {
    const read = JSON.parse(await runVolumeProfileTool('BTCUSDT', 'day', 48, undefined, asof));
    assert.equal(read.data_quality.available, true, JSON.stringify(read.data_quality));
    // The profile itself is still yesterday's: the whole day and no bar of today.
    assert.equal(read.values.window, 'previous_utc_day');
    assert.equal(read.data_quality.bars_used, 288);
    assert.ok(read.values.value_area_high <= 101, String(read.values.value_area_high));
    assert.equal(read.values.price, 110);
    assert.equal(read.values.price_position, 'above_value');
    assert.match(read.one_line_summary, /above value/);
    assert.ok(read.distances_atr.value_area_high > 0);

    const session = JSON.parse(await runVolumeProfileTool('BTCUSDT', 'session', 48, undefined, asof));
    assert.equal(session.values.price, 110);
    assert.equal(session.values.price_position, 'inside_value');
});
