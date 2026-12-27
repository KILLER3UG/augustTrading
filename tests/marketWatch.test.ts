/**
 * "Watch the market and tell me when a setup is tradable": the shortlist, the
 * once-per-candle background scan, the trigger that fires on it, and the
 * exchange budget a 500-coin scan must stay inside.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { installStorageShim } from './helpers/testEnvironment';

installStorageShim();

const core = await import('../src/services/trade/marketWatchCore');
const scan = await import('../src/services/trade/marketWatchScan');
const trig = await import('../src/services/trade/triggerCore');
const ts = await import('../src/services/trade/triggerService');
const { __futuresRateLimitTestHooks: hooks, FUTURES_BULK_WEIGHT_LIMIT, FUTURES_DESK_SCAN_WEIGHT_LIMIT } = await import('../src/services/analysis/marketData/binanceFetch');

const H = 3_600_000;
const T0 = Date.UTC(2026, 11, 20);
const spec = { interval: '1h' as const, minScore: 9, minVolumeUsd: 10e6 };

const setup = (symbol: string, score = 9, netR = 0.5): import('../src/services/trade/marketWatchCore').TradableSetup => ({
    symbol, side: 'long', setup: 'turtle_soup', score, price: 100, stop: 98, target: 104, samples: 8, wins: 5, netR, quoteVolume: 50e6,
});
const result = (setups: ReturnType<typeof setup>[], at = T0, read = 500) => ({ bar: T0 - H, at, listed: 500, read, setups });
const watch = (state = {}) => {
    const parsed = trig.parseTriggerCondition({ kind: 'market_scan' });
    assert.ok(parsed.ok);
    return { id: 'tg-1', condition: parsed.condition, instruction: 'read it', createdAt: T0, expiresAt: T0 + 99 * H, fires: 0, state };
};

/** A tape that breaks its 20-bar low, reclaims it on the next bar and rallies, over and over. */
const springTape = (cycles: number) => {
    const bars: { time: number; open: number; high: number; low: number; close: number; volume: number }[] = [];
    let prev = 100;
    const bar = (close: number): void => {
        bars.push({ time: T0 + bars.length * H, open: prev, high: Math.max(prev, close) + 0.2, low: Math.min(prev, close) - 0.2, close, volume: 1000 });
        prev = close;
    };
    for (let c = 0; c < cycles; c += 1) {
        for (let i = 0; i < 24; i += 1) bar(100 + (i % 2));
        bar(98.5);
        bar(100.2);
        for (let i = 1; i <= 8; i += 1) bar(100.2 + i);
        for (let i = 7; i >= 1; i -= 1) bar(100 + i);
    }
    return bars;
};

test('a coin passes only with a live setup that made money on its own past, enough volume and the right side', () => {
    const tape = springTape(8);
    // Cut right after the reclaim bar of the last cycle: the setup is live now.
    const closed = tape.slice(0, tape.length - 15);
    const row = {
        symbol: 'XUSDT', baseAsset: 'X', price: 100, change24h: 1, quoteVolume: 50e6, rsi14: 50, regime: 'up' as const, edge: '', degraded: false,
        setups: [{ title: 'a', side: 'long' as const, barsAgo: 0 }],
    };
    const hit = core.judgeCoin(row, closed, spec);
    assert.ok(hit, 'the live, profitable setup passes');
    assert.equal(hit.setup, 'turtle_soup');
    assert.ok(hit.samples >= 5 && hit.netR > 0);
    assert.ok(hit.stop < hit.price && hit.target > hit.price);

    assert.equal(core.judgeCoin({ ...row, quoteVolume: 1e6 }, closed, spec), null, 'too thin to trade');
    assert.equal(core.judgeCoin(row, closed, { ...spec, side: 'short' }), null, 'the trader asked for shorts');
    assert.equal(core.judgeCoin(row, closed, { ...spec, minScore: 11 }), null, 'below the score');
    assert.equal(core.judgeCoin(row, tape.slice(0, tape.length - 12), spec), null, 'three candles later it is old news');
    assert.equal(core.judgeCoin(row, closed.slice(-130), spec), null, 'under 5 past samples is not a base rate');
});

test('the same coin is not repeated for 12 hours, and at most three are named at once', () => {
    const many = ['A', 'B', 'C', 'D'].map((s, i) => setup(`${s}USDT`, 9 + i));
    const one = core.pickAlerts(many, {}, T0);
    assert.deepEqual(one.picked.map(s => s.symbol), ['DUSDT', 'CUSDT', 'BUSDT']);
    assert.deepEqual(one.rest.map(s => s.symbol), ['AUSDT']);
    const two = core.pickAlerts(many, one.said, T0 + H);
    assert.deepEqual(two.picked.map(s => s.symbol), ['AUSDT'], 'the one that did not fit is still news');
    assert.equal(core.pickAlerts(many, one.said, T0 + 13 * H).picked.length, 3);
});

test('the trigger fires once per finished scan, and says when a scan could not see the market', () => {
    let t = watch();
    assert.equal(trig.stepTrigger(t, { nowMs: T0, scan: null }).fire, null, 'still scanning');
    const first = trig.stepTrigger(t, { nowMs: T0, scan: result([setup('SOLUSDT')]) });
    assert.match(first.fire?.detail ?? '', /500 of 500 USDT perps found 1 setup.*SOLUSDT LONG.*no edge after fees/);
    assert.equal(first.fire?.banner?.title, 'SOL long: setup to check');
    t = { ...t, state: first.state };
    const soon = trig.stepTrigger(t, { nowMs: T0 + 900_000, scan: result(['A', 'B', 'C', 'D'].map(x => setup(`${x}USDT`)), T0 + 900_000) }).fire;
    assert.equal(soon?.quiet, true, 'the trader hears it; the model is not woken twice in 30 minutes');
    assert.match(soon?.detail ?? '', /found 4 setup.*also DUSDT long/, 'the one that did not fit the banner is still named');
    assert.equal(trig.stepTrigger(t, { nowMs: T0 + 15_000, scan: result([setup('SOLUSDT')]) }).fire, null, 'the same scan is read once');
    assert.match(trig.describeTrigger(t, T0), /read 500 of 500 coins, 1 passed/);

    const blind = trig.stepTrigger(t, { nowMs: T0 + H, scan: result([], T0 + H, 90) });
    assert.equal(blind.fire, null);
    assert.match(trig.describeTrigger({ ...t, state: blind.state }, T0), /could only read 90 of 500 coins, so its result is unknown/);
    assert.match(trig.describeTrigger(watch(), T0), /first scan still running/);
});

test('one scan runs per closed candle, in the background, and a blind one is tried again', async () => {
    scan.__resetMarketScansForTests();
    let runs = 0;
    let read = 500;
    const fake = async (_s: unknown, bar: number) => { runs += 1; return { bar, at: runs, listed: 500, read, setups: [] }; };
    const now = T0 + 60_000;
    assert.equal(scan.lastClosedBar('1h', now), T0 - H);
    assert.equal(scan.lastClosedBar('1h', T0 + 5_000), T0 - 2 * H, 'a candle that closed 5s ago may still move');
    assert.equal(scan.latestMarketScan(spec, now, fake), null, 'started, not finished');
    await new Promise(r => { setImmediate(r); });
    assert.equal(scan.latestMarketScan(spec, now + 15_000, fake)?.at, 1);
    assert.equal(runs, 1, 'the clock ticks four times a minute; the market is scanned once an hour');
    read = 10;
    scan.latestMarketScan(spec, now + H, fake);
    await new Promise(r => { setImmediate(r); });
    assert.equal(scan.latestMarketScan(spec, now + H + 60_000, fake)?.read, 10);
    read = 500;
    scan.latestMarketScan(spec, now + H + 6 * 60_000, fake);
    await new Promise(r => { setImmediate(r); });
    assert.equal(scan.latestMarketScan(spec, now + H + 6 * 60_000, fake)?.read, 500, 'retried after five minutes');
    assert.equal(runs, 3);

    const stuck = () => { runs += 1; return new Promise<never>(() => undefined); };
    const later = now + 2 * H;
    assert.equal(scan.latestMarketScan(spec, later, stuck), null);
    const gaveUp = scan.latestMarketScan(spec, later + 11 * 60_000, stuck);
    assert.ok(gaveUp && core.isBlind(gaveUp), 'a scan that never ends is reported as unknown');
    for (let m = 12; m < 58; m += 1) scan.latestMarketScan(spec, later + m * 60_000, stuck);
    assert.equal(runs, 6, 'three tries for one candle, not one every five minutes');
    scan.latestMarketScan(spec, now + 4 * H, fake);
    assert.equal(runs, 7, 'the next candle is scanned again');
});

test('a fire alerts the trader and wakes the chat, and the list keeps what it said', async (t) => {
    const prev = localStorage.getItem('last_active_user');
    localStorage.setItem('last_active_user', 'market-watch');
    t.after(() => { if (prev === null) localStorage.removeItem('last_active_user'); else localStorage.setItem('last_active_user', prev); });
    ts.__resetTriggersForTests();
    const parsed = trig.parseTriggerCondition({ kind: 'market_scan', interval: '4h', side: 'short', min_volume_musd: 50 });
    assert.ok(parsed.ok);
    assert.deepEqual(parsed.condition, { kind: 'market_scan', interval: '4h', side: 'short', minScore: 9, minVolumeUsd: 50e6 });
    assert.equal(trig.parseTriggerCondition({ kind: 'market_scan', interval: '1m' }).ok, false);
    assert.ok(ts.createTrigger({ condition: parsed.condition, instruction: 'read it' }, T0).ok);
    const alerts: { title: string; symbol?: string }[] = [];
    const wakes: string[] = [];
    const io = {
        mark: async () => null, close5m: async () => null, funding: async () => null, range: async () => null, resolutions: async () => [],
        marketScan: async () => result([setup('SOLUSDT')]),
        wake: (text: string) => { wakes.push(text); }, alert: (a: { title: string; symbol?: string }) => { alerts.push(a); },
    };
    assert.equal(await ts.tickTriggers(T0, io), 1);
    assert.equal(await ts.tickTriggers(T0 + 15_000, io), 0);
    assert.deepEqual([alerts.length, alerts[0].symbol, wakes.length], [1, 'SOLUSDT', 1]);
    assert.match(ts.describeTriggersForModel(T0), /last fired 2026-12-20 00:00 UTC: .*SOLUSDT LONG/);
});

test('a market scan leaves the live prices half the exchange limit and never crowds their request window', async (t) => {
    let now = Math.floor(T0 / 60_000) * 60_000;
    const waits: number[] = [];
    hooks.reset();
    t.after(() => hooks.reset());
    hooks.setNowImpl(() => now);
    hooks.setDelayImpl(async (ms) => { waits.push(ms); now += ms; });
    // No weight header: Binance does not expose it to a page, so August counts.
    hooks.setFetchImpl(async () => new Response('[1]'));
    for (let i = 0; i < FUTURES_BULK_WEIGHT_LIMIT / 2; i += 1) await hooks.fetch('/k', 1000, true, FUTURES_BULK_WEIGHT_LIMIT);
    assert.equal(waits.length, 0);
    await hooks.fetch('/price');
    assert.equal(waits.length, 0, 'a price read right after 600 scan reads does not wait');
    await hooks.fetch('/k', 1000, true, FUTURES_DESK_SCAN_WEIGHT_LIMIT);
    assert.equal(waits.length, 0, 'nor does a desk tool with a deadline');
    await hooks.fetch('/k', 1000, true, FUTURES_BULK_WEIGHT_LIMIT);
    assert.equal(waits.length, 1, 'the next scan read waits for the new minute');
    assert.ok(waits[0] > 59_000);
});

/** An exchange listing `n` coins, the biggest first. */
const exchange = (n: number, klines: (url: string) => Response) => async (url: string): Promise<Response> => {
    if (/klines/.test(url)) return klines(url);
    const coins = Array.from({ length: n }, (_, i) => `C${i}USDT`);
    if (/exchangeInfo/.test(url)) {
        return Response.json({ symbols: coins.map(symbol => ({ symbol, baseAsset: symbol.replace('USDT', ''), quoteAsset: 'USDT', status: 'TRADING', contractType: 'PERPETUAL', underlyingType: 'COIN' })) });
    }
    return Response.json(coins.map((symbol, i) => ({ symbol, lastPrice: '1', priceChangePercent: '1', quoteVolume: String(1e9 - i), volume: '1', count: 1, highPrice: '1', lowPrice: '1' })));
};

test('a rate-limited screener says unknown, never "nothing found"', async (t) => {
    const { runScreenerWithStatus } = await import('../src/services/trade/screener');
    hooks.reset();
    t.after(() => hooks.reset());
    hooks.setFetchImpl(exchange(20, () => new Response('{}', { status: 429, headers: { 'retry-after': '60' } })));
    const r = await runScreenerWithStatus({ limit: 20 });
    assert.equal(r.rows.length, 20, 'the coin list itself was read');
    assert.equal(r.universeFailed, true);
});

test('absorption is heavy volume with no net move, and only a recent one is a setup', async () => {
    const { flowEvents } = await import('../src/services/market/orderFlowCore');
    const { scanPlaybooks } = await import('../src/services/market/playbooksCore');
    const bar = (i: number, close: number, volume: number) =>
        ({ time: T0 + i * H, open: 100, high: 101, low: 99, close, volume, takerBuyVolume: volume * (volume > 2000 ? 0.75 : 0.5) });
    const calm = Array.from({ length: 60 }, (_, i) => bar(i, 100 + (i % 2 ? 0.5 : -0.5), 1000 + (i % 5) * 20));
    const absorbed = [...calm, bar(60, 100.1, 6000)];
    assert.equal(flowEvents(absorbed, 2)?.events[0]?.kind, 'absorption', 'a full 1 ATR range, but price went nowhere');
    assert.equal(flowEvents([...calm, bar(60, 100.95, 6000)], 2)?.events.length, 0, 'the buyers got their move');

    const ctx = (candles: typeof calm) => ({
        candles, atr: 2, currentUtcHour: 0, regime: null, structure: null, wyckoff: null, flow: flowEvents(candles, 2), ib: null, failedExtension: null,
        rotation: null, dayOpen: null, profile: null, sessionVwap: null, sweeps: [], keyLevels: [100],
    }) as unknown as Parameters<typeof scanPlaybooks>[0];
    const has = (candles: typeof calm) => scanPlaybooks(ctx(candles)).some(m => m.playbook === 'absorption_reversal' && m.side === 'short');
    const later = (n: number) => [...absorbed, ...Array.from({ length: n }, (_, i) => bar(61 + i, 100.5, 1000))];
    assert.equal(has(later(5)), true);
    assert.equal(has(later(6)), false, 'six candles later it is old news');
});

test('asked to look now, the desk tools read every coin, not the biggest few', async (t) => {
    const { executeDeskTool } = await import('../src/services/analysis/DeskToolsService');
    const { __resetSharedScanForTests } = await import('../src/services/trade/screener');
    const { setSelectedMarketVenue } = await import('../src/utils/marketVenue');
    hooks.reset();
    t.after(() => hooks.reset());
    const row = (i: number) => [T0 + i * 900_000, '1', '1.01', '0.99', '1', '10', 0, '10', 1, '5', '0', '0'];
    const candles = Array.from({ length: 120 }, (_, i) => row(i));
    const read = new Set<string>();
    let requests = 0;
    const answer = exchange(150, (url) => { read.add(/symbol=(\w+)/.exec(url)![1]); requests += 1; return Response.json(candles); });
    hooks.setFetchImpl(async (url) => {
        // The biggest coin answers last, and the chart is on another venue.
        if (/klines.*symbol=C0USDT/.test(url)) await new Promise(r => setTimeout(r, 300));
        return answer(url);
    });
    setSelectedMarketVenue('okx');
    t.after(() => setSelectedMarketVenue('binance'));
    const run = async (name: string, args: Record<string, unknown>) => {
        read.clear();
        const r = await executeDeskTool({ id: name, name, arguments: args }, { allowedTools: 'all' });
        return { coins: read.size, text: r.content };
    };
    const best = await run('find_best_setups', {});
    assert.equal(best.coins, 150);
    assert.match(best.text, /150 USDT perps read/);
    __resetSharedScanForTests();
    requests = 0;
    const [filtered] = await Promise.all([run('run_screener', { sort: 'movers', top: 5 }), run('find_best_setups', { minScore: 5 })]);
    assert.equal(requests, 150, 'two tools at once share one read');
    assert.match(filtered.text, /\nC0USDT/, 'the biggest coin leads, though it answered last');
    assert.match(filtered.text, /150 coins read/);
    assert.equal((await run('run_screener', { top: 5 })).coins, 5, 'the plain volume list needs only its own rows');
});
