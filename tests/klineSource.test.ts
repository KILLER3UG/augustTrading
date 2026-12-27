import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { fetchKlinesTagged, mapBinanceInterval } from '../src/services/analysis/KlineService';

const row = (close: string) => [1_730_000_000_000, '100', '110', '90', close, '5', 0, '0', 0, '2.5'];

describe('candles from Binance', () => {
    const realFetch = globalThis.fetch;
    const hadWindow = 'window' in globalThis;
    let urls: string[] = [];
    let futuresUp = true;

    beforeEach(() => {
        if (!hadWindow) (globalThis as { window?: unknown }).window = globalThis;
        urls = [];
        futuresUp = true;
        globalThis.fetch = (async (input: RequestInfo | URL) => {
            const url = String(input);
            urls.push(url);
            const isFutures = url.includes('/fapi/');
            if (isFutures && !futuresUp) return new Response('down', { status: 503 });
            return new Response(JSON.stringify([row(isFutures ? '101' : '102')]));
        }) as typeof fetch;
    });
    afterEach(() => {
        globalThis.fetch = realFetch;
        if (!hadWindow) delete (globalThis as { window?: unknown }).window;
    });

    it('come from the futures market, and a second read uses the saved copy', async () => {
        const first = await fetchKlinesTagged('AAAUSDT', '1h', 10);
        assert.equal(first.source, 'futures');
        assert.equal(first.candles[0].close, 101);
        assert.equal(first.candles[0].takerBuyVolume, 2.5);
        const requests = urls.length;
        assert.deepEqual(await fetchKlinesTagged('AAAUSDT', '1h', 10), first);
        assert.equal(urls.length, requests);
    });

    it('say they are spot candles when futures is down, and never mix the two', async () => {
        futuresUp = false;
        assert.equal((await fetchKlinesTagged('BBBUSDT', '1h', 10)).source, 'spot-mirror');
        futuresUp = true;
        const live = await fetchKlinesTagged('BBBUSDT', '1h', 10, { noCache: true });
        assert.equal(live.source, 'futures');
        assert.equal((await fetchKlinesTagged('BBBUSDT', '1h', 10)).candles[0].close, 101);
    });

    it('share one request between callers that ask at the same time', async () => {
        await Promise.all([fetchKlinesTagged('CCCUSDT', '1h', 10), fetchKlinesTagged('CCCUSDT', '1h', 10)]);
        assert.equal(urls.length, new Set(urls).size);
    });

    it('keep a month apart from a minute', () => {
        assert.equal(mapBinanceInterval('1M'), '1M');
        assert.equal(mapBinanceInterval('1D'), '1d');
    });
});
