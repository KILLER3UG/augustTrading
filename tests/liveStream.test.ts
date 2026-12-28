/**
 * Binance futures live data: prices, candles and tickers come from /market, the order book from /public. The old
 * address connects and then sends no prices or candles. There is no 1-second candle for futures.
 */
import { beforeEach, it } from 'node:test';
import assert from 'node:assert/strict';
import { installDocumentShim, installStorageShim, installWindowShim } from './helpers/testEnvironment';

const { storage } = installStorageShim({ initial: [['last_active_user', 'live-stream']], session: true });
installWindowShim({ localStorage: storage });
installDocumentShim();
globalThis.fetch = (async (input: unknown) => {
    const url = decodeURIComponent(String((input as { url?: string }).url ?? input));
    if (url.includes('exchangeInfo')) {
        return Response.json({ symbols: [{ symbol: 'DIAUSDT', status: 'TRADING', contractType: 'PERPETUAL', quoteAsset: 'USDT', baseAsset: 'DIA' }] });
    }
    return new Response('{}', { status: 500 });
}) as typeof fetch;

const opened: string[] = [];
class FakeSocket {
    static OPEN = 1;
    readyState = 1;
    onmessage: ((ev: { data: string }) => void) | null = null;
    onclose: (() => void) | null = null;
    constructor(public url: string) { opened.push(url); sockets.push(this); }
    close(): void { this.onclose?.(); }
    send(data: unknown): void { this.onmessage?.({ data: JSON.stringify({ stream: 'x', data }) }); }
}
const sockets: FakeSocket[] = [];
(globalThis as Record<string, unknown>).WebSocket = FakeSocket;

const streams = await import('../src/services/trade/futuresStreams');
const broker = await import('../src/services/paper/PaperBrokerService');
const { startPaperTickMonitor } = await import('../src/services/paper/paperMonitor');
const { createPaperAccount } = await import('../src/services/paper/paperCore');
const { placePaperOrder } = await import('../src/services/paper/paperOrders');
const { evaluatePaperTick } = await import('../src/services/paper/paperTick');
const { getPreference, setPreference } = await import('../src/services/infrastructure/PreferencesService');
const sleep = (ms: number): Promise<void> => new Promise(done => { setTimeout(done, ms); });

const MINUTE = 60_000;
/** The running minute when the test starts. Read once, or a test that runs across a full minute gets two different candles. */
let startMinute = 0;
/** Minutes count from the start of the test, so minute 1 and later open while it is watching. */
const candle = (minute: number, high: number, low: number, close: number) =>
    ({ openTime: (startMinute + minute) * MINUTE, open: 0.2, high, low, close, volume: 1, closed: false });
const envelope = () => {
    const frame = streams.consumePaperLiveFrame('DIAUSDT');
    return frame && [frame.high, frame.low];
};
const openLong = () => broker.submitPaperOrder(
    { action: 'open_market', symbol: 'DIAUSDT', side: 'long', notional_usd: 1000, leverage: 2, stop_loss: 0.198, entry_price: 0.2 },
    { quoteProvider: async () => ({ quote: { last: 0.2, bestBid: 0.2, bestAsk: 0.2 }, mark: 0.2, fundingFrames: [] }) },
);

beforeEach(() => {
    startMinute = Math.floor(Date.now() / MINUTE);
    storage.clear();
    storage.setItem('last_active_user', `live-stream-${Math.random()}`);
    streams.resetPaperFrameCache();
    opened.length = 0;
    sockets.length = 0;
});

it('the addresses are the routed ones, and none asks for a 1-second candle', () => {
    assert.match(streams.marketStreamUrl('DIAUSDT'), /^wss:\/\/fstream\.binance\.com\/market\/stream\?streams=diausdt@markPrice@1s\/diausdt@ticker\/diausdt@kline_1m$/);
    assert.equal(streams.depthStreamUrl('DIAUSDT'), 'wss://fstream.binance.com/public/ws/diausdt@depth20@100ms');
    assert.equal(streams.klineStreamUrl('DIAUSDT', '1M'), 'wss://fstream.binance.com/market/ws/diausdt@kline_1M');
});

it('a minute candle adds only the range it gained since its last frame', () => {
    streams.publishPaperKline('DIAUSDT', candle(1, 0.25, 0.15, 0.2));
    assert.deepEqual(envelope(), [0.2, 0.2], 'the first candle seen may have made its range long ago');
    streams.publishPaperKline('DIAUSDT', candle(1, 0.25, 0.15, 0.201));
    assert.deepEqual(envelope(), [0.201, 0.201], 'an old extreme is not a new wick');
    streams.publishPaperKline('DIAUSDT', candle(1, 0.26, 0.15, 0.202));
    assert.deepEqual(envelope(), [0.26, 0.202], 'a new high is');
    streams.publishPaperKline('DIAUSDT', candle(2, 0.21, 0.14, 0.2));
    assert.deepEqual(envelope(), [0.21, 0.14], 'the next candle is new from end to end');
});

it('a position is not stopped out by a low made before it was opened', async () => {
    const stop = startPaperTickMonitor(60_000);
    try {
        // The Trade screen is open on this coin with nothing at risk.
        streams.publishPaperKline('DIAUSDT', candle(1, 0.2, 0.2, 0.2));
        streams.publishPaperKline('DIAUSDT', candle(1, 0.21, 0.18, 0.2));
        await sleep(200);
        const made = await openLong();
        assert.equal(made.ok, true, JSON.stringify(made));
        streams.publishPaperKline('DIAUSDT', candle(1, 0.21, 0.18, 0.2));
        await sleep(300);
        assert.equal((await broker.getPaperAccount()).positions.length, 1, 'still open');
        // The same candle now makes a new low through the stop, and recovers.
        streams.publishPaperKline('DIAUSDT', candle(1, 0.21, 0.17, 0.2));
        await sleep(300);
        assert.equal((await broker.getPaperAccount()).closedTrades[0]?.exitReason, 'sl');
    } finally { stop(); }
});

it("the broker's own socket listens on /market and stops a position from it", async () => {
    await openLong();
    const stop = startPaperTickMonitor(60_000);
    try {
        await sleep(100);
        // BTC too: the trade watcher reports a sudden BTC move.
        assert.deepEqual(opened, ['DIAUSDT', 'BTCUSDT'].map(streams.marketStreamUrl));
        sockets[0].send({ e: 'markPriceUpdate', p: '0.197', i: '0.197', P: '0.21', r: '0.0001', T: 0 });
        sockets[0].send({ e: '24hrTicker', c: '0.197', P: '1', q: '1' });
        await sleep(300);
        assert.equal((await broker.getPaperAccount()).closedTrades[0]?.exitReason, 'sl');
    } finally { stop(); }
});

const realNow = Date.now.bind(Date);
const later = (ms: number): void => { const shift = Date.now() + ms - realNow(); Date.now = () => realNow() + shift; };
const account = () => broker.getPaperAccount();
/** Run with the live monitor on, and put the clock back afterwards. */
const watched = async (run: () => Promise<void>): Promise<void> => {
    const stop = startPaperTickMonitor(60_000);
    try { await run(); } finally { stop(); Date.now = realNow; }
};

it('after a silence, the first frame does not revive old prices', () => watched(async () => {
    for (const first of ['mark', 'ticker'] as const) {
        streams.publishPaperMark('DIAUSDT', 0.09, 0);
        streams.publishPaperTicker('DIAUSDT', 0.15);
        later(3_600_000);
        const made = await openLong();
        assert.equal(made.ok, true, JSON.stringify(made));
        if (first === 'mark') streams.publishPaperMark('DIAUSDT', 0.2, 0); else streams.publishPaperTicker('DIAUSDT', 0.2);
        await sleep(300);
        assert.equal((await account()).positions.length, 1, `${first} first: ${JSON.stringify((await account()).closedTrades[0])}`);
        await broker.submitPaperOrder({ action: 'close', symbol: 'DIAUSDT', position_id: made.positionId }, { quoteProvider: async () => ({ quote: { last: 0.2 }, mark: 0.2, fundingFrames: [] }) });
    }
}));

it('a second order on a coin does not erase the stop the first one just hit', () => watched(async () => {
    streams.publishPaperKline('DIAUSDT', candle(1, 0.2, 0.2, 0.2));
    const first = await openLong();
    streams.publishPaperKline('DIAUSDT', candle(1, 0.2, 0.2, 0.2));
    streams.publishPaperKline('DIAUSDT', candle(1, 0.2, 0.17, 0.2));
    const second = await openLong();
    assert.equal(second.ok, true, JSON.stringify(second));
    await sleep(300);
    const now = await account();
    assert.deepEqual(now.closedTrades.map(t => [t.positionId, t.exitReason]), [[first.positionId, 'sl']]);
    assert.deepEqual(now.positions.map(p => p.id), [second.positionId]);
}));

it('a minute already running when the order was placed is not counted whole', () => watched(async () => {
    streams.publishPaperKline('DIAUSDT', candle(-1, 0.2, 0.2, 0.2));
    await openLong();
    streams.publishPaperKline('DIAUSDT', candle(-1, 0.2, 0.2, 0.2)); // the old minute's late last frame
    streams.publishPaperKline('DIAUSDT', candle(0, 0.21, 0.17, 0.2));
    await sleep(300);
    assert.equal((await account()).positions.length, 1);
}));

it('a limit order does not take profit at a high that may have come before its fill', () => {
    const now = Date.parse('2026-12-24T12:00:00Z');
    const made = placePaperOrder({
        account: createPaperAccount(null, now), quote: {}, nowMs: now, isKnownSymbol: () => true,
        input: { action: 'open_limit', symbol: 'DIAUSDT', side: 'long', notional_usd: 1000, leverage: 2, entry_price: 0.195, stop_loss: 0.19, take_profits: [0.205] },
    });
    assert.equal(made.ok, true, JSON.stringify(made));
    const filled = evaluatePaperTick(made.account!, { symbol: 'DIAUSDT', timestamp: now + 1000, price: 0.196, high: 0.21, low: 0.194 });
    assert.equal(filled.account.positions.length, 1);
    assert.equal(filled.settlements.length, 0);
    const paid = evaluatePaperTick(filled.account, { symbol: 'DIAUSDT', timestamp: now + 2000, price: 0.206, high: 0.206, low: 0.196 });
    assert.equal(paid.settlements[0]?.exitReason, 'tp');
});

it('live frames with nothing at risk neither re-read the account nor quarantine it again', () => watched(async () => {
    const user = storage.getItem('last_active_user');
    const key = broker.__paperBrokerTestHooks.storeKey(user as string);
    await openLong();
    const raw = JSON.parse((await getPreference(key)) as string);
    raw.positions = [{ broken: true }];
    await setPreference(key, JSON.stringify(raw));
    broker.resetPaperCorruptionWarning();
    const errors: unknown[] = [];
    const realError = console.error;
    console.error = (...args: unknown[]) => { errors.push(args[0]); };
    try {
        for (let i = 0; i < 6; i += 1) { streams.publishPaperMark('DIAUSDT', 0.2, 0); await sleep(170); await account(); }
    } finally { console.error = realError; }
    assert.equal(errors.filter(e => String(e).includes('NOT trusted')).length, 1);
}));

it('a stop reached while the feed was silent still counts when it returns', () => watched(async () => {
    const made = await openLong();
    streams.publishPaperKline('DIAUSDT', candle(0, 0.2, 0.2, 0.2));
    await sleep(200);
    later(20_000);
    streams.publishPaperKline('DIAUSDT', candle(0, 0.2, 0.17, 0.2));
    await sleep(300);
    assert.deepEqual((await account()).closedTrades.map(t => [t.positionId, t.exitReason]), [[made.positionId, 'sl']]);
}));

it('a damaged account is copied again when the first copy could not be written', async () => {
    const key = broker.__paperBrokerTestHooks.storeKey(storage.getItem('last_active_user') as string);
    await openLong();
    const raw = JSON.parse((await getPreference(key)) as string);
    raw.positions = [{ broken: true }];
    await setPreference(key, JSON.stringify(raw));
    broker.resetPaperCorruptionWarning();
    const write = storage.setItem;
    const [error, warn] = [console.error, console.warn];
    const copies: string[] = [];
    let refused = 0;
    storage.setItem = (k: string, v: string) => {
        if (k.includes('paper_account_corrupt') && refused++ === 0) throw new Error('quota');
        if (k.includes('paper_account_corrupt')) copies.push(k);
        write.call(storage, k, v);
    };
    console.error = console.warn = () => {};
    try {
        for (let i = 0; i < 3; i += 1) await account();
    } finally { storage.setItem = write; [console.error, console.warn] = [error, warn]; }
    assert.ok(refused >= 1, 'the first copy was refused');
    assert.equal(copies.length, 1);
});
