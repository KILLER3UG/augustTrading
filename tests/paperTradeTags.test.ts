import test from 'node:test';
import assert from 'node:assert/strict';
import type { PaperPosition, PaperSettledTrade } from '../src/services/paper/paperCore';
import { PaperTradesPrimitive } from '../src/components/trade/paperTradesPrimitive';
import { publishPaperMark } from '../src/services/trade/futuresStreams';
import { rectsOverlap, visibleRangeTags, type Rect } from '../src/components/trade/visibleRangeTags';
import { fmtChartPrice } from '../src/utils/axisPriceFormat';
import { installDocumentShim, installWindowShim } from './helpers/testEnvironment';

installWindowShim({});
installDocumentShim();

const T0 = 1_800_000_000;
const STEP = 900;
const HEIGHT = 400;
const onPane = (r: Rect): boolean => r.y >= 0 && r.y + r.h <= HEIGHT;
const textWidth = (text: string): number => text.length * 6;

/** Paints the marks over real chart geometry on a canvas that writes down each box. */
const paint = (highs: number[], exitBar: number, yOf: (p: number) => number, entryPrice = 49_640): { boxes: Map<string, Rect>; dots: Rect[]; labels: Rect[] } => {
    const position = {
        id: 'p1', symbol: 'BTCUSDT', side: 'long', qty: 0.1, entryPrice, liquidationPrice: 40_000, stopLoss: 49_150,
        takeProfits: [50_810], leverage: 5, marginUsd: 1_000, riskUsd: 50, entryFeeUsd: 1, openedAt: (T0 + STEP) * 1000,
        fundingPaidUsd: 0, lastFundingSlotMs: 0, closedQty: 0.05,
    } satisfies PaperPosition;
    const exit = {
        positionId: 'p1', symbol: 'BTCUSDT', side: 'long', qty: 0.1, closedQty: 0.05, entryPrice, exitPrice: 50_280,
        grossPnlUsd: 32, feesUsd: 1, fundingPaidUsd: 0, netPnlUsd: 31, rMultiple: 1.2, exitReason: 'tp',
        openedAt: position.openedAt, closedAt: (T0 + exitBar * STEP + 60) * 1000, leverage: 5,
    } satisfies PaperSettledTrade;
    const barAt = (i: number) => (highs[i] === undefined ? null : { time: T0 + i * STEP, high: highs[i], low: highs[i] - 200 });
    const xOf = (i: number): number => 300 + i * 8;
    const range = { from: 0, to: highs.length - 1 };
    const primitive = new PaperTradesPrimitive();
    Object.assign(primitive, {
        account: { positions: [position], closedTrades: [exit] },
        param: {
            requestUpdate: () => {},
            series: { priceToCoordinate: yOf, dataByIndex: barAt },
            chart: { timeScale: () => ({
                timeToIndex: (t: number) => Math.ceil((t - T0) / STEP), logicalToCoordinate: xOf, getVisibleLogicalRange: () => range,
            }) },
        },
    });
    publishPaperMark('BTCUSDT', 50_400, null, Date.now());
    primitive.show('BTCUSDT', false, '');
    const boxes = new Map<string, Rect>();
    const dots: Rect[] = [];
    let last: Rect = { x: 0, y: 0, w: 0, h: 0 };
    const context = new Proxy({
        measureText: (text: string) => ({ width: textWidth(text) }),
        roundRect: (x: number, y: number, w: number, h: number) => { last = { x, y, w, h }; },
        arc: (x: number, y: number, r: number) => { dots.push({ x: x - r, y: y - r, w: r * 2, h: r * 2 }); },
        fillText: (text: string) => { if (text.length > 1) boxes.set(text.split(' ')[0], last); },
    } as Record<string, unknown>, { get: (o, k) => o[k as string] ?? (() => {}), set: () => true });
    primitive.paneViews()[0].renderer()!.draw({
        useMediaCoordinateSpace: (run: (scope: unknown) => void) => run({ context, mediaSize: { width: 430, height: HEIGHT } }),
    } as never);
    const labels = visibleRangeTags({ range, barAt, xOf, yOf, format: fmtChartPrice, textWidth }).map(t => t.rect);
    return { boxes, dots, labels };
};

/** The trader's BTC chart: half sold one candle before the day's high. */
const highs = [49_700, 49_750, 49_800, 49_850, 49_900, 49_950, 50_000, 50_040, 50_080, 50_120, 50_418, 50_561, 50_422];

test('the high-price label never covers a trade result', () => {
    const { boxes, labels } = paint(highs, 10, p => 200 - (p - 50_000) / 10);
    const partial = boxes.get('Partial');
    assert.ok(partial, 'the result is on the chart');
    assert.equal(labels.length, 2);
    for (const label of labels) assert.equal(rectsOverlap(partial, label), false, JSON.stringify({ partial, label }));
});

test('with no room above, the result goes below its mark instead of vanishing', () => {
    const { boxes, dots, labels } = paint(highs, 10, p => 20 - (p - 50_561) / 10);
    const partial = boxes.get('Partial');
    assert.ok(partial, 'the result is on the chart');
    assert.ok(onPane(partial));
    for (const dot of dots) assert.ok(onPane(dot), `mark off the chart: ${JSON.stringify(dot)}`);
    for (const label of labels) assert.equal(rectsOverlap(partial, label), false);
});

test('the high-price label never covers a buy or sell mark', () => {
    const { dots, labels } = paint(highs.map((h, i) => (i === 10 ? 50_550 : h)), 10, p => 200 - (p - 50_000) / 10);
    assert.equal(dots.length, 2);
    for (const dot of dots) for (const label of labels) assert.equal(rectsOverlap(dot, label), false, JSON.stringify({ dot, label }));
});

test('the live profit stays on the chart when the entry is the low at the bottom edge', () => {
    // The newest candle is the lowest: its label sits by the right edge, under the pill.
    const { boxes, dots, labels } = paint([...highs, 49_600], 10, p => 385 - (p - 49_400) / 10, 49_400);
    const live = boxes.get('Long');
    assert.ok(live, 'the live profit is drawn');
    assert.ok(labels.some(l => l.y > 350), 'the low label is at the bottom edge');
    for (const box of [live, ...dots]) assert.ok(onPane(box), JSON.stringify(box));
    for (const label of labels) assert.equal(rectsOverlap(live, label), false);
});
