/** Forced closes: heard live, and never called "quiet" before August has listened long enough. */
import { afterEach, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { installWindowShim } from './helpers/testEnvironment';

installWindowShim();
class FakeSocket {
    onopen: (() => void) | null = null;
    onmessage: ((ev: { data: string }) => void) | null = null;
    onclose: (() => void) | null = null;
    constructor(public url: string) { sockets.push(this); }
    close(): void { this.onclose?.(); }
}
const sockets: FakeSocket[] = [];
(globalThis as Record<string, unknown>).WebSocket = FakeSocket;
const { parseLiquidation, readLiquidations, startLiquidationStream } = await import('../src/services/market/liquidationStream');

/** A frame Binance sent on 25 Dec 2026. */
const REAL = '{"e":"forceOrder","E":1798142569203,"o":{"s":"STXUSDT","S":"SELL","o":"LIMIT","f":"IOC","q":"2690","p":"0.1767000","ap":"0.1791000","X":"FILLED","l":"156","z":"2690","T":1798142568196,"ps":"STXUSDT","st":1}}';
const frame = (symbol: string, side: 'BUY' | 'SELL', usd: number): string =>
    JSON.stringify({ e: 'forceOrder', o: { s: symbol, S: side, q: String(usd), ap: '1', T: Date.now() } });
let stop = (): void => {};
afterEach(() => { stop(); sockets.length = 0; });
/** Time that the test moves by hand. */
const withClock = (body: () => void): void => {
    mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.now() });
    const { setTimeout, setInterval, clearTimeout, clearInterval } = globalThis;
    Object.assign(window, { setTimeout, setInterval, clearTimeout, clearInterval });
    try { body(); } finally { stop(); mock.timers.reset(); }
};
/** Minutes in which other coins keep being heard. */
const pass = (minutes: number, socket: FakeSocket): void => {
    for (let i = 0; i < minutes * 2; i += 1) { mock.timers.tick(30_000); socket.onmessage?.({ data: frame('OTHERUSDT', 'BUY', 1) }); }
};
const listen = (): FakeSocket => { stop = startLiquidationStream(); const s = sockets.at(-1)!; s.onopen?.(); return s; };

it('reads a real frame: a forced sell closes a long, at the average price', () => {
    assert.deepEqual(parseLiquidation(REAL), { symbol: 'STXUSDT', side: 'LONG', price: 0.1791, quantity: 2690, at: 1798142568196 });
    assert.equal(parseLiquidation('{"e":"markPriceUpdate"}'), null);
    assert.equal(parseLiquidation('not json'), null);
});

it('listens on the address Binance moved it to', () => {
    assert.match(listen().url, /\/market\/ws\/!forceOrder@arr$/);
});

it('is not available when nothing listens, and "collecting" at first', () => {
    assert.deepEqual([readLiquidations('BTCUSDT').available, readLiquidations('BTCUSDT').unavailableReason], [false, 'fetch_failed']);
    const s = listen();
    s.onmessage?.({ data: frame('BTCUSDT', 'SELL', 1000) });
    const early = readLiquidations('BTCUSDT');
    assert.deepEqual([early.available, early.unavailableReason, early.recentEvents.length], [false, 'collecting', 1], 'one event is shown, not graded');
});

it('adds up one coin, and forgets after an hour', () => withClock(() => {
    const s = listen();
    pass(6, s);
    s.onmessage?.({ data: frame('BTCUSDT', 'SELL', 1_500_000) });
    s.onmessage?.({ data: frame('BTCUSDT', 'BUY', 100_000) });
    s.onmessage?.({ data: frame('ETHUSDT', 'BUY', 9_000_000) });
    const now = readLiquidations('BTCUSDT');
    assert.deepEqual([now.recentLongLiquidations, now.recentShortLiquidations, now.dominantLiquidations, now.liquidationPressure, now.available], [1_500_000, 100_000, 'longs', 'medium', true]);
    pass(61, s);
    const later = readLiquidations('BTCUSDT');
    assert.deepEqual([later.available, later.totalRecentLiquidations, later.windowMinutes], [true, 0, 60]);
}));

it('a long break starts the count over, a short one does not, and nothing is called quiet meanwhile', () => withClock(() => {
    pass(10, listen());
    sockets.at(-1)!.onmessage?.({ data: frame('BTCUSDT', 'SELL', 1000) });
    sockets.at(-1)!.onclose?.();
    mock.timers.tick(5_000);
    sockets.at(-1)!.onopen?.();
    assert.equal(readLiquidations('BTCUSDT').totalRecentLiquidations, 1000, 'kept over a short break');
    sockets.at(-1)!.onclose?.();
    for (let i = 0; i < 48; i += 1) { mock.timers.tick(5_000); sockets.at(-1)!.onclose?.(); } // 4 min of failed retries
    assert.deepEqual([readLiquidations('ETHUSDT').available, readLiquidations('ETHUSDT').unavailableReason], [false, 'fetch_failed'], 'down is not quiet');
    mock.timers.tick(5_000);
    sockets.at(-1)!.onopen?.();
    assert.deepEqual([readLiquidations('BTCUSDT').unavailableReason, readLiquidations('BTCUSDT').windowMinutes], ['collecting', 0], 'started over');
}));

it('a socket that is open but silent never reads as a quiet market, and is replaced', () => withClock(() => {
    listen();
    for (let s = 0; s < 400; s += 5) {
        mock.timers.tick(5_000);
        assert.equal(readLiquidations('BTCUSDT').available, false, `after ${s + 5} s`);
    }
    assert.ok(sockets.length >= 2, 'a new socket was opened');
}));
