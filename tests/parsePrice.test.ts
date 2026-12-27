import test from 'node:test';
import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';

import { applySemanticFixups, parseTradeAnalysis } from '../src/schemas/tradeAnalysis';
import { extractStructuredPlanFromProse } from '../src/services/providers/GenericAnalysisService';
import { evaluateProcessQuality } from '../src/services/learning/tradeRules/quadrant';
import { runPassMiningSweep } from '../src/services/learning/passMining';
import { TradeOutcome } from '../src/types/enums';
import { parsePrice } from '../src/utils/parsePrice';
import { describeWatchTick } from '../src/utils/watchTicks';

const kept = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, value: string) => { kept.set(key, value); },
    removeItem: (key: string) => { kept.delete(key); },
};

const reads = (cases: Record<string, number>): void => {
    for (const [text, price] of Object.entries(cases)) assert.equal(parsePrice(text), price, `"${text}"`);
};

test('a plain price reads as itself', () => {
    reads({ '84200': 84200, '84,200.5': 84200.5, '$84,200': 84200, '84200 USDT': 84200, '84200USDT': 84200, '-100': -100, '.05': 0.05, '6.8e-7': 6.8e-7, '1,00,000': 100000, 'around 84,200.': 84200 });
});

test('a zone reads as its midpoint however it is written', () => {
    reads({
        '84200 - 84300': 84250, '84200-84300': 84250, '84200 – 84300': 84250, '3000 to 3050': 3025,
        // A word after the zone used to cut a digit off the second price.
        '84200 - 84300 USDT': 84250, '84,200 to 84,300 zone': 84250, '84200 - 84300 (4h demand)': 84250,
        '$84,200 - $84,300': 84250, '84200 USDT - 84300 USDT': 84250, 'between 84,200 and 84,300': 84250,
        '0.00000680 - 0.00000700 zone': 0.0000069,
        '**$93,800** – **$94,200**': 94000, '~$93,800 - ~$94,200': 94000, '93,800‑$94,200': 94000, '93,800 / 94,200': 94000,
        // Far apart, a slash lists two levels; the middle would name neither.
        '88,000 / 92,000': 88000, '88,000, 92,000': 88000, '88,000 and 92,000': 88000,
    });
});

test('a timeframe, percent or multiple beside a price is not a second price', () => {
    reads({
        '94500 4h': 94500, '94500 - 4h': 94500, '84200 - 15m close': 84200, '84200 - 0.5%': 84200, '84200 - 1.5 ATR': 84200,
        '84200 - 2R': 84200, '84200 to 3 touches': 84200, '84200-300': 84200,
    });
});

test('words before the price do not stand in for it', () => {
    reads({ '4H close below 83,000': 83000, '15m close above 84,200': 84200, 'TP1 88000': 88000, 'TP 1: 88000': 88000, 'H4 demand 84200 - 84300': 84250, '1D open 84200': 84200,
        '4-hour close below 83,000': 83000, '2 closes below 83,000': 83000, 'EMA 200 at 84,200': 84200, '200 EMA at 84,200': 84200, '3 day low 84200': 84200, 'R:R 2.5, target 88,000': 88000,
        '2 consecutive 4H closes above 95,000': 95000, '0.618 fib at 94,200': 94200, 'fib 0.618 at 94,200': 94200, '200 EMA (138)': 138, '200 day MA at 138': 138, '1. $94,200': 94200, '52 week low 84,200': 84200, '52 week high 95': 95, 'NY open 09:30 at 84,200': 84200, '2026-12-20 high 84,200': 84200, 'Break on volume above 84,200': 84200, '2025 high 109,000': 109000, '2021 high 69,000': 69000, 'Target 2 at 95': 95, 'Target 1 - 95': 95, 'TP 1 88,000': 88000, '1st target 95': 95, '1000PEPE 0.0068': 0.0068, '1INCH at 0.35': 0.35, 'SL -83,000': 83000,
    });
});

test('words after the price do not take it away', () => {
    reads({
        '88,000 R:R 2.5': 88000, 'Below 83,000 candle close': 83000, '83,000 day low': 83000, '83,000 week open': 83000, '83,000 H&S neckline': 83000,
        '$84,200 x 0.5 BTC': 84200, '95 day low': 95, '84,200 EMA': 84200, '138 EMA': 138, 'Entry 5': 5, 'Target 6 - 6.2': 6.1, '2025 high': 2025, '138 candle close, 137.5 wick': 138, '142 week low / 139.5 invalid': 142, 'Below 142 candle close (swing low 143.5)': 142, '180 - 200 EMA': 180, '84200 (200 EMA)': 84200, '88000 (TP1, 2R)': 88000, '84,200 (+2.3%)': 84200,
    });
});

test('a price glued to a word or a full stop is still read whole', () => {
    reads({ 'approx.84200': 84200, 'vs.95': 95, 'SL95': 95, 'TP150': 150, 'BTC84200': 84200, 'Entry:84200': 84200 });
});

test('a wide zone is a zone, a shortened end is not', () => {
    reads({ '150-400': 275, '100 - 98': 99, '84300 - 84200': 84250, '95200-300': 95200 });
});

test('a k is thousands', () => {
    reads({ '84.2k': 84200, '84.2k - 84.4k': 84300, '84.2 - 84.4k': 84300, '$84K': 84000 });
});

// Every wording against every size of price, because a rule that is right for
// 84,200 can be wrong for a coin at 95 or at 0.0000068.
test('the price is found in every wording at every size', () => {
    const PRICES = ['84,200', '84200.5', '3210', '412.35', '150', '95', '14.25', '1.0850', '0.5234', '0.00000680'];
    const WORDINGS = [
        '$#', '# USDT', '#USDT', 'around #', 'approx.#', 'Entry: #', 'TP1 #', 'TP1: #', 'TP 1: #', '# (4h demand)', '# 4h', '# - 4h', '# - 0.5%', '# - 1.5 ATR', '# (+2.3%)',
        '# candle close', '# day low', '# week open', '# support', '# R:R 2.5', 'R:R 2.5, target #', '# x 0.5 BTC', '# (200 EMA)', '# H&S neckline', '# (TP1, 2R)',
        '4H close below #', '4-hour close above #', '15m close below #', '2 closes below #', '15 minute close below #', 'EMA 200 at #', '1D open #', 'H4 demand #', '# or better',
    ];
    const wrong = PRICES.flatMap((price) => WORDINGS.map((w) => w.replace('#', price))
        .filter((text) => parsePrice(text) !== Number(price.replace(/,/g, '')))
        .map((text) => `"${text}" read ${parsePrice(text)}`));
    assert.deepEqual(wrong, []);
});

test('a plan written as prose keeps the zone and skips the timeframe', () => {
    const plan = extractStructuredPlanFromProse('Direction: Long\nEntry Zone: $93,800 to $94,200 (4H demand, 62% fib)\nStop Loss: 4H close below 83,000\nTP1: 98,500 (2R)\nTP2:\n$101,000');
    assert.deepEqual(plan.entryPoints, ['93,800 to $94,200']);
    assert.equal(parsePrice(plan.entryPoints?.[0] ?? ''), 94000);
    assert.equal(plan.stopLoss, '83,000');
    assert.deepEqual(plan.takeProfit, ['98,500', '101,000']);
});

test('the words kept from a prose plan read back as the same price', () => {
    for (const zone of ['between $93,800 and $94,200', '**$93,800** – **$94,200**', '~$93,800 - ~$94,200', '93,800 / 94,200', '93,800 → 94,200', '93,800 up to 94,200', '93,800 − 94,200', '94,200, 93,800', '93,800 and 94,200', '`93,800` - `94,200`', '1. $94,000', '94,000 (4H demand)']) {
        const entry = extractStructuredPlanFromProse(`Entry Zone: ${zone}`).entryPoints?.[0] ?? '';
        assert.equal(parsePrice(entry), 94000, `${zone} kept "${entry}"`);
    }
});

test('a price stored as a number reads as itself', () => {
    assert.equal(parsePrice(84200.5 as never), 84200.5);
    assert.equal(parsePrice(undefined as never), NaN);
});

test('text with no price is refused, not guessed', () => {
    for (const text of ['', 'Market', '2%', '1.5R', '2x ATR below entry', '4h', 'TP1', '1.5xATR below entry', '1.5 x ATR', '1.5× ATR below entry', '1:3', 'R:R 1:3', 'EMA200', '100 EMA', 'Trail the 200 SMA', 'Below 1D 200 EMA', 'H4', '3-day low']) assert.ok(Number.isNaN(parsePrice(text)), `"${text}" read ${parsePrice(text)}`);
});

test('a plan with a worded entry zone keeps the levels the model gave', () => {
    const plan = parseTradeAnalysis({
        coinName: 'BTCUSDT', direction: 'Long', confidence: 'High', entryPoints: [{ price: '84200 - 84300 USDT' }],
        stopLoss: '83000', takeProfit: [{ price: '88000' }],
    } as never) as unknown as ReturnType<typeof applySemanticFixups>;
    const analysis = ('data' in plan ? (plan as { data: typeof plan }).data : plan);
    assert.equal(analysis.stopLoss, '83000');
    assert.equal(analysis.takeProfit[0]?.price, '88000');
    assert.notEqual(analysis.levelsCorrected, true);
});

test('an invalidation written as a sentence fires at its price, not at its timeframe', () => {
    const plan = { direction: 'Long', invalidationCriteria: [{ level: '4H close below 83,000' }] } as never;
    assert.equal(describeWatchTick(plan, 82900, 84000)?.kind, 'invalidation');
    assert.notEqual(describeWatchTick(plan, 83500, 84000)?.kind, 'invalidation');
});

test('a skipped trade with an entry zone is still checked against what price did', async () => {
    const skipped = {
        id: 't1', outcome: TradeOutcome.SKIPPED, skipReason: 'late', timestamp: new Date(Date.now() - 3_600_000).toISOString(),
        analysis: { coinName: 'BTCUSDT', direction: 'Long', entryPoints: [{ price: '84200 - 84300' }], stopLoss: '83000', takeProfit: [{ price: '88000' }] },
    } as never;
    let asked = 0;
    await runPassMiningSweep([skipped], 'zone-test', (async () => { asked += 1; return []; }) as never);
    assert.equal(asked, 1);
});

test('a worded entry does not cost a trade its planned R:R', () => {
    const analysis = { entryPoints: [{ price: '84,200 - 84,300 USDT' }], stopLoss: '83,000', takeProfit: [{ price: '88,000' }] };
    const { reasons } = evaluateProcessQuality({ analysis } as never);
    assert.ok(!reasons.some((reason) => /R:R|risk/i.test(reason)), reasons.join(' | '));
});

// parseFloat reads "84,200" as 84. This sees a direct call only; the two files
// that hid one behind a helper have a test of their own above.
test('no source file reads a plan level with its own parser', () => {
    const own = /\b(?:parseFloat|Number)\([^)\n]*?(?:analysis\??\.(?:entryPoints|stopLoss\b|takeProfit)|\btp\??\.price)/;
    const found = globSync('src/**/*.{ts,tsx}').filter((file) => own.test(readFileSync(file, 'utf8')));
    assert.deepEqual(found, []);
});
