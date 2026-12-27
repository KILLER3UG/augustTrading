/**
 * The paper account pays the funding Binance settled: the coin's own times, rates
 * and marks, never a fixed 8-hour clock.
 */
import { beforeEach, it } from 'node:test';
import assert from 'node:assert/strict';
import { installDocumentShim, installStorageShim, installWindowShim } from './helpers/testEnvironment';

const { storage } = installStorageShim({ initial: [['last_active_user', 'paper-funding']], session: true });
installWindowShim({ localStorage: storage });
installDocumentShim();

const HOUR = 3_600_000;
const now = Date.now();
const hour0 = Math.floor(now / HOUR) * HOUR;
type Row = { symbol: string; fundingTime: number; fundingRate: string; markPrice: string };
/** `count` settlements, one every `every` hours, the newest at the last whole hour. */
const settled = (count: number, every = 1): Row[] => Array.from({ length: count }, (_, i) => ({
    // Binance stamps a settlement a few milliseconds after the hour.
    symbol: 'DIAUSDT', fundingTime: hour0 - (count - 1 - i) * every * HOUR + 2, fundingRate: '-0.01', markPrice: '0.2',
}));
let history: () => Response = () => Response.json([]);
let historyReads = 0;
globalThis.fetch = (async (input: unknown) => {
    const url = decodeURIComponent(String((input as { url?: string }).url ?? input));
    if (url.includes('/fundingRate')) { historyReads += 1; return history(); }
    if (url.includes('exchangeInfo')) {
        return Response.json({ symbols: [{ symbol: 'DIAUSDT', status: 'TRADING', contractType: 'PERPETUAL', quoteAsset: 'USDT', baseAsset: 'DIA' }] });
    }
    if (url.includes('premiumIndex')) {
        return Response.json({ symbol: 'DIAUSDT', markPrice: '0.2', indexPrice: '0.2', lastFundingRate: '-0.5', nextFundingTime: hour0 + HOUR });
    }
    if (url.includes('ticker/24hr')) return Response.json({ symbol: 'DIAUSDT', lastPrice: '0.2', priceChangePercent: '0', volume: '1', quoteVolume: '1', highPrice: '0.2', lowPrice: '0.2' });
    return new Response('{}', { status: 500 });
}) as typeof fetch;

// After the stub: the market code binds `fetch` when it loads.
const mds = await import('../src/services/analysis/MarketDataService');
const { createPaperAccount } = await import('../src/services/paper/paperCore');
const { placePaperOrder } = await import('../src/services/paper/paperOrders');
const { evaluatePaperTick } = await import('../src/services/paper/paperTick');
const broker = await import('../src/services/paper/PaperBrokerService');
const { livePaperQuote, livePaperTick } = await import('../src/services/paper/paperQuotes');
const { startPaperTickMonitor } = await import('../src/services/paper/paperMonitor');
const streams = await import('../src/services/trade/futuresStreams');
const funding = await import('../src/services/paper/paperFunding').catch(() => null);

type Account = ReturnType<typeof createPaperAccount>;
const shortDia = (openedAt: number): Account => {
    const made = placePaperOrder({
        account: createPaperAccount(null, openedAt),
        input: { action: 'open_market', symbol: 'DIAUSDT', side: 'short', notional_usd: 1000, leverage: 2, stop_loss: 0.202, entry_price: 0.2 },
        quote: { last: 0.2, bestBid: 0.2, bestAsk: 0.2 }, nowMs: openedAt, isKnownSymbol: () => true,
    });
    assert.equal(made.ok, true, JSON.stringify(made));
    return made.account as Account;
};
const charges = (out: { events: Array<{ type: string }> }): number => out.events.filter(e => e.type === 'funding').length;

beforeEach(() => {
    mds.__resetMarketDataForTests();
    funding?.resetPaperFunding();
    historyReads = 0;
    history = () => Response.json(settled(48));
});

it('an hourly coin is charged every hour it was held, at each settled rate and mark', async () => {
    const account = shortDia(hour0 - 4.5 * HOUR);
    const tick = await livePaperTick('DIAUSDT', now);
    assert.ok(tick);
    const out = evaluatePaperTick(account, tick);
    assert.equal(charges(out), 5);
    const paid = account.positions[0].qty * 0.2 * 0.01 * 5;
    assert.ok(Math.abs(out.account.positions[0].fundingPaidUsd - paid) < 1e-4, `expected ${paid}, got ${out.account.positions[0].fundingPaidUsd}`);
    assert.equal(charges(evaluatePaperTick(out.account, { ...tick, timestamp: now + 1000 })), 0, 'the next tick charges nothing twice');
    await livePaperTick('DIAUSDT', Date.now());
    assert.equal(historyReads, 1, 'a list that covers this hour is not read again');
});

it('a coin that went from every 4 hours to every hour pays each settlement once', async () => {
    history = () => Response.json([...settled(48, 4).map(r => ({ ...r, fundingTime: r.fundingTime - 2 * HOUR })), ...settled(2)]);
    const tick = await livePaperTick('DIAUSDT', now);
    assert.equal(charges(evaluatePaperTick(shortDia(hour0 - 7 * HOUR), tick!)), 4, '-6h, -2h, -1h and the last whole hour');
});

it('a manual close pays what is due first', async () => {
    const account = shortDia(hour0 - 2.5 * HOUR);
    const live = await livePaperQuote('DIAUSDT');
    const closed = placePaperOrder({
        account, input: { action: 'close', symbol: 'DIAUSDT', position_id: account.positions[0].id },
        quote: { ...live.quote, last: 0.2 }, nowMs: now, isKnownSymbol: () => true, fundingRate: live.fundingRate, fundingFrames: live.fundingFrames,
    });
    assert.equal(closed.ok, true, JSON.stringify(closed));
    const due = account.positions[0].qty * 0.2 * 0.01 * 3;
    assert.ok(Math.abs(closed.settlements![0].fundingPaidUsd - due) < 0.01, `expected ${due}, got ${closed.settlements![0].fundingPaidUsd}`);
});

it('an unreadable list charges nothing yet, and the debt is paid once it reads', async () => {
    history = () => new Response('down', { status: 500 });
    const missed = evaluatePaperTick(shortDia(hour0 - 9.5 * HOUR), (await livePaperTick('DIAUSDT', now))!);
    assert.equal(charges(missed), 0, 'the current rate is never charged as a guess');
    history = () => Response.json(settled(48));
    await at(realNow() + 6_000, async () => { // past the pause between two requests
        assert.equal(charges(evaluatePaperTick(missed.account, (await livePaperTick('DIAUSDT', now))!)), 10);
    });
});

it('a settlement already charged under the old 8-hour clock is not charged again', async () => {
    const account = shortDia(hour0 - 9.5 * HOUR);
    account.positions[0].lastFundingSlotMs = hour0;
    assert.equal(charges(evaluatePaperTick(account, (await livePaperTick('DIAUSDT', now))!)), 0);
});

// ─── the broker's own paths, on a moved clock ───────────────────────────────

const realNow = Date.now.bind(Date);
const at = async (time: number, run: () => Promise<void>): Promise<void> => {
    const shift = time - realNow();
    Date.now = () => realNow() + shift;
    try { await run(); } finally { Date.now = realNow; }
};
const sleep = (ms: number): Promise<void> => new Promise(done => { setTimeout(done, ms); });
/** What Binance's list holds at the current (moved) clock. */
const listNow = (): Response => Response.json(settled(48).map(r => ({ ...r, fundingTime: r.fundingTime + HOUR })).filter(r => r.fundingTime <= Date.now()));
const openDia = async (): Promise<string> => {
    const made = await broker.submitPaperOrder(
        { action: 'open_market', symbol: 'DIAUSDT', side: 'short', notional_usd: 1000, leverage: 2, stop_loss: 0.202, entry_price: 0.2 },
        { quoteProvider: async () => ({ quote: { last: 0.2, bestBid: 0.2, bestAsk: 0.2 }, mark: 0.2, fundingFrames: [] }) },
    );
    assert.equal(made.ok, true, JSON.stringify(made));
    return made.positionId as string;
};
const liveStop = (): void => {
    streams.publishPaperMark('DIAUSDT', 0.203, -0.01);
    streams.publishPaperKline('DIAUSDT', { openTime: Date.now(), open: 0.2, high: 0.203, low: 0.2, close: 0.203, volume: 1, closed: false });
};
const closedDia = async (): Promise<{ fundingPaidUsd: number; exitReason: string } | undefined> => (await broker.getPaperAccount()).closedTrades[0];
const freshBroker = (): void => { storage.clear(); storage.setItem('last_active_user', `paper-funding-${Math.random()}`); streams.resetPaperFrameCache(); };

it('a stop hit seconds after the hour still pays that hour', async () => {
    freshBroker();
    history = listNow;
    await at(hour0 + HOUR - 120_000, async () => { await openDia(); });
    const stop = startPaperTickMonitor(60_000);
    try {
        await at(hour0 + HOUR - 5_000, async () => { await livePaperTick('DIAUSDT'); await sleep(50); });
        await at(hour0 + HOUR + 10_000, async () => { liveStop(); await sleep(700); });
        const trade = await closedDia();
        assert.equal(trade?.exitReason, 'sl');
        assert.ok(trade!.fundingPaidUsd > 9, `one 1% payment on $1,000, got ${trade!.fundingPaidUsd}`);
    } finally { stop(); }
});

it('a manual close seconds after the hour does not trust a list read before it', async () => {
    freshBroker();
    history = listNow;
    let id = '';
    await at(hour0 + HOUR - 5_000, async () => { id = await openDia(); await livePaperQuote('DIAUSDT'); });
    await at(hour0 + HOUR + 10_000, async () => {
        const closed = await broker.submitPaperOrder({ action: 'close', symbol: 'DIAUSDT', position_id: id });
        assert.equal(closed.ok, true, JSON.stringify(closed));
        assert.ok(closed.settlements![0].fundingPaidUsd > 9, `got ${closed.settlements![0].fundingPaidUsd}`);
    });
});

it('a list that hangs holds a stop back for seconds at most', async () => {
    freshBroker();
    history = () => new Promise(() => {}) as never;
    await openDia();
    const stop = startPaperTickMonitor(60_000);
    const started = realNow();
    try {
        while (realNow() - started < 8_000 && !(await closedDia())) { liveStop(); await sleep(200); }
        assert.ok(await closedDia(), 'the stop never filled');
        assert.ok(realNow() - started < 4_000, `took ${realNow() - started} ms`);
    } finally { stop(); }
});

it('a reply that never finishes is given up on, and its late answer is ignored', async () => {
    const account = shortDia(hour0 - 4.5 * HOUR);
    let finish: (value: Response) => void = () => {};
    history = () => new Promise<Response>(done => { finish = done; }) as never;
    assert.deepEqual((await livePaperTick('DIAUSDT', now))!.fundingFrames, []);
    history = () => Response.json(settled(48));
    await at(realNow() + 61_000, async () => {
        const tick = (await livePaperTick('DIAUSDT', now))!;
        assert.equal(charges(evaluatePaperTick(account, tick)), 5);
        finish(Response.json(settled(1)));
        await sleep(50);
        assert.equal((await livePaperTick('DIAUSDT', now))!.fundingFrames!.length, 48);
    });
});

it("a close that names another coin is priced and charged as the position's own", async () => {
    freshBroker();
    const id = await openDia();
    const asked: string[] = [];
    await broker.submitPaperOrder({ action: 'close', symbol: 'BTCUSDT', position_id: id }, {
        quoteProvider: async symbol => { asked.push(symbol); return { quote: { last: 0.2 }, mark: 0.2, fundingFrames: [] }; },
    });
    assert.deepEqual(asked, ['DIAUSDT']);
    assert.equal((await closedDia())?.exitReason, 'manual_close');
});

it("the live stream's funding rate is its `r` field; `P` is a price", () => {
    // A frame recorded from wss://fstream.binance.com/market on 2026-12-24.
    const frame = { e: 'markPriceUpdate', E: 1798115415000, s: 'DIAUSDT', p: '0.17470000', ap: '0.17470000', P: '0.18329890', i: '0.17745444', r: '-0.00330645', T: 1798117200000 };
    assert.equal(streams.parseMarkPrice(frame)?.fundingRate, -0.00330645);
});
