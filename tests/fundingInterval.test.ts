/**
 * Each coin's own funding schedule. Binance's fundingInfo ignores `symbol` and
 * always answers with the whole list, so the first row is some other coin.
 */
import { beforeEach, it } from 'node:test';
import assert from 'node:assert/strict';
import { installStorageShim } from './helpers/testEnvironment';

installStorageShim();

const LIST = [
    { symbol: 'GTCUSDT', fundingIntervalHours: 4 },
    { symbol: 'BTCUSDT', fundingIntervalHours: 8 },
    { symbol: 'DIAUSDT', fundingIntervalHours: 1 },
];
let listReads = 0;
let answer: () => Response = () => Response.json(LIST);
globalThis.fetch = (async (input: unknown) => {
    const url = decodeURIComponent(String((input as { url?: string }).url ?? input));
    if (url.includes('fundingInfo')) { listReads += 1; return answer(); }
    if (url.includes('exchangeInfo')) {
        return Response.json({ symbols: ['GTC', 'BTC', 'DIA', 'NEW'].map(b => ({ symbol: `${b}USDT`, status: 'TRADING', contractType: 'PERPETUAL', quoteAsset: 'USDT', baseAsset: b })) });
    }
    if (url.includes('premiumIndex')) {
        return Response.json({ symbol: 'DIAUSDT', markPrice: '0.18', indexPrice: '0.18', lastFundingRate: '-0.004', nextFundingTime: Date.now() + 17 * 60_000 });
    }
    if (url.includes('klines')) {
        const bar = 15 * 60_000, first = (Math.floor(Date.now() / bar) - 100) * bar;
        return Response.json(Array.from({ length: 100 }, (_, i) => [first + i * bar, '0.18', '0.182', '0.178', '0.18', '1000', first + (i + 1) * bar - 1, '180', 10, '500', '90', '0']));
    }
    return new Response('{}', { status: 500 });
}) as typeof fetch;
// After the stub: the market code binds `fetch` when it loads.
const mds = await import('../src/services/analysis/MarketDataService');
const { runTradeMathTool } = await import('../src/services/analysis/marketTools');

beforeEach(() => { mds.__resetMarketDataForTests(); listReads = 0; answer = () => Response.json(LIST); });

it('every coin gets its own interval, from one read of the list', async () => {
    assert.equal(await mds.fetchFundingInfo('DIAUSDT'), 1);
    assert.equal(await mds.fetchFundingInfo('BTCUSDT'), 8);
    assert.equal(await mds.fetchFundingInfo('GTCUSDT'), 4);
    assert.equal(listReads, 1);
});

it('a coin the list does not name is unknown, and a failed read is tried again', async () => {
    assert.equal(await mds.fetchFundingInfo('NEWUSDT'), null);
    mds.__resetMarketDataForTests();
    answer = () => new Response('down', { status: 500 });
    assert.equal(await mds.fetchFundingInfo('DIAUSDT'), null);
    answer = () => Response.json(LIST);
    assert.equal(await mds.fetchFundingInfo('DIAUSDT'), 1);
});

it('trade_math charges an hourly coin every hour of the hold', async () => {
    const raw = await runTradeMathTool('DIAUSDT', 'Short', 0.18, 0.1845, [0.1716], { expectedHoldHours: 4 });
    const { funding } = JSON.parse(raw).values;
    assert.equal(funding.fundingIntervalHours, 1);
    assert.equal(funding.settlements, 4, '17 minutes from now, then three more inside four hours');
    assert.ok(Math.abs(funding.dragR - 0.64) < 0.01, `4 x 0.4% on a 2.5% stop is 0.64R, got ${funding.dragR}`);
});
