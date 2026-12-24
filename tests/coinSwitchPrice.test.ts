/**
 * The trade screen's price belongs to the coin and moment on screen. Alerts read
 * it in an effect, so one render that still holds the previous coin's price (or
 * the price from when the coin was opened) fires them for a move that never happened.
 */
import { beforeEach, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { installStorageShim } from './helpers/testEnvironment';

const { storage } = installStorageShim({ initial: [['last_active_user', 'coin-switch']], session: true });
const { JSDOM } = createRequire(import.meta.url)('jsdom');
const dom = new JSDOM('<div></div>', { url: 'http://localhost' });
Object.defineProperty(dom.window, 'localStorage', { value: storage });
Object.assign(globalThis, { window: dom.window, document: dom.window.document });

/** What Binance's REST answers for each coin right now. */
const rest: Record<string, number> = {};
globalThis.fetch = (async (input: unknown) => {
    const url = decodeURIComponent(String((input as { url?: string }).url ?? input));
    const symbol = /symbol=([A-Z]+)/.exec(url)?.[1] ?? '';
    if (url.includes('exchangeInfo')) {
        return Response.json({ symbols: ['SOL', 'DOGE'].map(b => ({ symbol: `${b}USDT`, status: 'TRADING', contractType: 'PERPETUAL', quoteAsset: 'USDT', baseAsset: b })) });
    }
    const price = String(rest[symbol] ?? 0);
    if (url.includes('premiumIndex')) return Response.json({ symbol, markPrice: price, indexPrice: price, lastFundingRate: '0.0001', nextFundingTime: 0 });
    if (url.includes('ticker/24hr')) {
        const row = (sym: string, p: string): object => ({ symbol: sym, lastPrice: p, priceChangePercent: '1', quoteVolume: '1', volume: '1', highPrice: p, lowPrice: p });
        return Response.json(symbol ? row(symbol, price) : Object.entries(rest).map(([sym, p]) => row(sym, String(p))));
    }
    return Response.json(url.includes('openInterest?') ? { symbol, openInterest: '1' } : []);
}) as typeof fetch;

class FakeSocket {
    static OPEN = 1;
    readyState = 1;
    onmessage: ((ev: { data: string }) => void) | null = null;
    onclose: (() => void) | null = null;
    constructor(public url: string) { sockets.push(this); }
    close(): void { this.readyState = 3; }
}
const sockets: FakeSocket[] = [];
(globalThis as Record<string, unknown>).WebSocket = FakeSocket;

const { createElement, useEffect } = await import('react');
const { createRoot } = await import('react-dom/client');
const { useFuturesLiveFeed } = await import('../src/hooks/useFuturesLiveFeed');
const { tradePriceIsFresh, useInstrumentStrip } = await import('../src/hooks/useInstrumentStrip');

const sleep = (ms: number): Promise<void> => new Promise(done => { setTimeout(done, ms); });
const until = async (done: () => boolean, what: string): Promise<void> => {
    for (let i = 0; i < 300 && !done(); i += 1) await sleep(10);
    assert.ok(done(), `never happened: ${what}`);
};

/** Every price an alert effect was handed, with the coin and timeframe on screen. */
const seen: string[] = [];
let fresh = (): boolean => false;
const Screen = ({ symbol, interval }: { symbol: string; interval: string }) => {
    const feed = useFuturesLiveFeed(symbol, interval);
    const strip = useInstrumentStrip(symbol, feed.status === 'live');
    fresh = feed.markIsFresh;
    const price = feed.markIndex?.markPrice ?? strip?.markPrice;
    const last = feed.ticker?.lastPrice ?? price;
    useEffect(() => { if (price !== undefined) seen.push(`${symbol} ${interval} ${price} ${last}`); }, [symbol, interval, price, last]);
    return null;
};
const root = createRoot(document.body.appendChild(document.createElement('div')));
const show = (symbol: string, interval: string): void => root.render(createElement(Screen, { symbol, interval }));
/** Binance pushes a mark price on every open socket of this coin. */
const push = (symbol: string, price: number): void => {
    for (const s of sockets) {
        if (s.readyState === 1 && s.url.toLowerCase().includes(`${symbol.toLowerCase()}@markprice`)) {
            s.onmessage?.({ data: JSON.stringify({ stream: 'x', data: { e: 'markPriceUpdate', s: symbol, p: String(price), i: String(price), r: '0.0001', T: 0 } }) });
        }
    }
};
beforeEach(() => { seen.length = 0; });

it('the first look at a new coin never carries the old coin\'s price', async () => {
    Object.assign(rest, { SOLUSDT: 60, DOGEUSDT: 0.05 });
    show('SOLUSDT', '1m');
    await until(() => seen.includes('SOLUSDT 1m 60 60'), 'the SOL price from REST');
    push('SOLUSDT', 61);
    await until(() => seen.includes('SOLUSDT 1m 61 61'), 'the pushed SOL price');
    show('DOGEUSDT', '1m');
    await until(() => seen.some(s => s.startsWith('DOGEUSDT')), 'a DOGE price');
    await sleep(50);
    assert.deepEqual([...new Set(seen.filter(s => s.startsWith('DOGEUSDT')))], ['DOGEUSDT 1m 0.05 0.05']);
});

it('a coin switch without a live socket does not leak the old price either', async () => {
    show('SOLUSDT', '1m');
    await until(() => seen.some(s => s.startsWith('SOLUSDT')), 'the SOL price from REST');
    show('DOGEUSDT', '1m');
    await until(() => seen.some(s => s === 'DOGEUSDT 1m 0.05 0.05'), 'the DOGE price');
    assert.deepEqual(seen.filter(s => s.startsWith('DOGEUSDT') && s !== 'DOGEUSDT 1m 0.05 0.05'), []);
});

it('changing the timeframe keeps the live price, not the one from when the coin was opened', async () => {
    push('DOGEUSDT', 0.09);
    await until(() => seen.some(s => s === 'DOGEUSDT 1m 0.09 0.09'), 'the pushed DOGE price');
    show('DOGEUSDT', '5m');
    await until(() => seen.some(s => s.startsWith('DOGEUSDT 5m')), 'a price on the new timeframe');
    await sleep(50);
    assert.deepEqual(seen.filter(s => s.startsWith('DOGEUSDT 5m')), ['DOGEUSDT 5m 0.09 0.09']);
});

it('a price nobody has confirmed for a while is not fresh, and a timeframe change asks for a new one at once', async () => {
    push('DOGEUSDT', 0.1);
    await until(() => seen.some(s => s === 'DOGEUSDT 5m 0.1 0.1'), 'the pushed DOGE price');
    assert.equal(fresh(), true);
    const realNow = Date.now;
    Date.now = () => realNow() + 7_000; // the socket went silent; REST still answers
    try {
        assert.equal(fresh(), false);
        rest.DOGEUSDT = 0.2;
        show('DOGEUSDT', '15m');
        await until(() => seen.some(s => s === 'DOGEUSDT 15m 0.2 0.2'), 'the REST price within 3 s');
        assert.equal(fresh(), true);
    } finally { Date.now = realNow; root.unmount(); }
});

it('the price fetched when the coin was opened stops counting as new when the feed never speaks', () => {
    const silent = { markIndex: null, markIsFresh: () => false };
    assert.equal(tradePriceIsFresh(silent, { pricedAt: Date.now() }), true);
    assert.equal(tradePriceIsFresh(silent, { pricedAt: Date.now() - 6_000 }), false);
    assert.equal(tradePriceIsFresh(silent, null), false);
    assert.equal(tradePriceIsFresh({ markIndex: {}, markIsFresh: () => true }, null), true);
});
