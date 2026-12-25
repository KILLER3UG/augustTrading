/**
 * The order book is pushed ten times a second. It may re-render the components that
 * draw it, and nothing else: as state in the feed hook it re-rendered the whole
 * trade screen, chart and chat included, on every push.
 */
import { after, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { installStorageShim } from './helpers/testEnvironment';

const { storage } = installStorageShim({ initial: [['last_active_user', 'depth']], session: true });
const { JSDOM } = createRequire(import.meta.url)('jsdom');
const dom = new JSDOM('<div></div>', { url: 'http://localhost' });
Object.defineProperty(dom.window, 'localStorage', { value: storage });
Object.assign(globalThis, { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true });

const sockets: FakeSocket[] = [];
class FakeSocket {
    static OPEN = 1;
    readyState = 1;
    onmessage: ((ev: { data: string }) => void) | null = null;
    onclose: (() => void) | null = null;
    constructor(public url: string) { sockets.push(this); }
    close(): void { this.readyState = 3; }
}
Object.assign(globalThis, { WebSocket: FakeSocket });

const { act, createElement } = await import('react');
const { createRoot } = await import('react-dom/client');
const { useFuturesLiveFeed } = await import('../src/hooks/useFuturesLiveFeed');

let renders = 0;
let feed: ReturnType<typeof useFuturesLiveFeed>;
const Screen = ({ symbol }: { symbol: string }): null => { renders += 1; feed = useFuturesLiveFeed(symbol, '15m'); return null; };
const root = createRoot(dom.window.document.querySelector('div')!);
const show = (symbol: string): void => act(() => root.render(createElement(Screen, { symbol })));
const push = (symbol: string, bid: number): void => act(() => {
    const book = sockets.filter(s => s.readyState === 1 && s.url.includes(`${symbol.toLowerCase()}@depth20`)).at(-1);
    book!.onmessage!({ data: JSON.stringify({ e: 'depthUpdate', b: [[String(bid), '2']], a: [[String(bid + 1), '1']] }) });
});
after(() => act(() => root.unmount()));

it('a book update reaches the book, not the screen that owns the feed', () => {
    show('BTCUSDT');
    push('BTCUSDT', 100);
    const before = renders;
    for (let bid = 101; bid <= 110; bid += 1) push('BTCUSDT', bid);
    assert.equal(renders - before, 0, `ten book updates re-rendered the trade screen ${renders - before} times`);
    assert.equal(feed.depthFeed.getSnapshot().depth?.bids[0]?.price, 110);
    assert.equal(feed.depthFeed.getSnapshot().live, true);
});

it('a new coin starts with an empty book, never the last coin\'s', () => {
    show('ETHUSDT');
    assert.deepEqual(feed.depthFeed.getSnapshot(), { depth: null, live: false });
    push('ETHUSDT', 50);
    assert.equal(feed.depthFeed.getSnapshot().depth?.bids[0]?.price, 50);
});

it('the memoised chart gets no inline function, which would re-render it on every tick', () => {
    const source = fs.readFileSync('src/components/trade/TradeView.tsx', 'utf8');
    const chart = /<TradingChart [\s\S]*?\/>/.exec(source)?.[0] ?? '';
    assert.match(chart, /onToggleChartFocus=/);
    assert.doesNotMatch(chart, /=>/);
});
