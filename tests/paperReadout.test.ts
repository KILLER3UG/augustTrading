import test from 'node:test';
import assert from 'node:assert/strict';
import type { PaperPosition, PaperSettledTrade } from '../src/services/paper/paperCore';
import {
    closedPaperReadout, levelRoePct, openPaperReadout, paperTradeResults, progressToTarget, signedPct, signedR, signedUsd,
} from '../src/services/paper/paperReadout';
import { hasPaperStream, paperMark, rememberPaperMark } from '../src/services/paper/paperMarks';
import { publishPaperMark } from '../src/services/trade/futuresStreams';
import { paperMarksFor, PaperTradesPrimitive } from '../src/components/trade/paperTradesPrimitive';
import { installDocumentShim, installStorageShim, installWindowShim } from './helpers/testEnvironment';

const long: PaperPosition = {
    id: 'p1', symbol: 'BTCUSDT', side: 'long', qty: 0.1, entryPrice: 50_000, liquidationPrice: 40_200,
    stopLoss: 49_500, takeProfits: [51_000, 52_000], leverage: 5, marginUsd: 1_000, riskUsd: 50,
    entryFeeUsd: 1, openedAt: 1_800_000_000_000, fundingPaidUsd: 0, lastFundingSlotMs: 0, closedQty: 0,
};
const short: PaperPosition = { ...long, id: 'p2', side: 'short', stopLoss: 50_500, takeProfits: [49_000] };
const settled = (over: Partial<PaperSettledTrade> = {}): PaperSettledTrade => ({
    positionId: 'p3', symbol: 'BTCUSDT', side: 'long', qty: 0.1, closedQty: 0.1, entryPrice: 50_000, exitPrice: 51_000,
    grossPnlUsd: 100, feesUsd: 2, fundingPaidUsd: 0, netPnlUsd: 98, rMultiple: 1.96, exitReason: 'tp',
    openedAt: 1_800_000_000_000, closedAt: 1_800_000_900_000, leverage: 5, ...over,
});

test('an open trade reads as an exchange shows it: profit over the margin', () => {
    const up = openPaperReadout(long, 51_000)!;
    assert.deepEqual([up.usd, up.roePct, up.r, up.outcome], [100, 10, 2, 'win'], 'a 2% move at 5x is 10%');
    const down = openPaperReadout(short, 51_000)!;
    assert.deepEqual([down.usd, down.roePct, down.outcome], [-100, -10, 'loss'], 'the same move hurts a short');
    assert.equal(signedPct(openPaperReadout(long, 57_800)!.roePct), '+78.00%');
});

test('no live price is no reading, never a zero', () => {
    for (const mark of [undefined, null, 0, Number.NaN]) {
        assert.equal(openPaperReadout(long, mark), null);
        assert.equal(progressToTarget(long, mark), null);
    }
});

test('a finished trade is judged after its costs', () => {
    assert.equal(closedPaperReadout(settled()).outcome, 'win');
    assert.equal(closedPaperReadout(settled()).roePct, 9.8);
    assert.equal(closedPaperReadout(settled({ grossPnlUsd: 1, netPnlUsd: -1 })).outcome, 'loss', 'fees turned it');
    assert.equal(closedPaperReadout(settled({ netPnlUsd: 0 })).outcome, 'even');
    assert.equal(closedPaperReadout(settled({ closedQty: 0.05, netPnlUsd: 49 })).roePct, 9.8, 'a slice is measured on its own margin');
});

test('progress runs from the entry to the next target ahead', () => {
    assert.equal(progressToTarget(long, 50_500), 50);
    assert.equal(progressToTarget(long, 51_500), 75, 'past the first target, the second one counts');
    assert.equal(progressToTarget(long, 49_800), 0);
    assert.equal(progressToTarget(long, 52_500), null, 'no target is left ahead');
    assert.equal(progressToTarget(short, 49_780), 22);
});

test('a stop or target shows its result at the leverage used, not the bare price move', () => {
    const at = (level: number, leverage: number) => signedPct(levelRoePct('short', 0.04886, level, leverage));
    assert.deepEqual([at(0.04907, 1), at(0.0481, 1), at(0.04762, 1)], ['-0.43%', '+1.56%', '+2.54%'], 'the price move');
    assert.deepEqual([at(0.04907, 10), at(0.0481, 10), at(0.04762, 10)], ['-4.30%', '+15.55%', '+25.38%']);
    assert.equal(levelRoePct('long', long.entryPrice, 51_000, long.leverage), openPaperReadout(long, 51_000)!.roePct, 'the same as the live percentage there');
    for (const bad of [0, Number.NaN]) assert.equal(levelRoePct('long', 50_000, 51_000, bad), null);
});

test('signs and units read the same everywhere', () => {
    assert.deepEqual([signedUsd(26.7), signedUsd(-1234.5), signedUsd(0.001)], ['+$26.70', '-$1,234.50', '$0.00']);
    assert.deepEqual([signedPct(null), signedPct(-3.456), signedR(0.534)], ['—', '-3.46%', '+0.53R']);
});

test('the chart gets each fill once, with the result where the trade closed', () => {
    const scaledOut = [
        settled({ closedAt: 1_800_001_800_000, exitPrice: 49_500, netPnlUsd: -26, exitReason: 'sl' }),
        settled({ closedQty: 0.05 }),
        settled({ positionId: 'p4', symbol: 'ETHUSDT' }),
    ];
    const marks = paperMarksFor({ positions: [long, short], closedTrades: scaledOut }, 'btcusdt');
    assert.deepEqual(marks.open.map(p => p.id), ['p1', 'p2']);
    assert.deepEqual(
        marks.fills.map(f => `${f.key.split(':').slice(0, 2).join(':')} ${f.action}`),
        ['p1:in B', 'p2:in S', 'p3:in B', 'p3:out S', 'p3:out S'], 'two exits share one entry; the other coin is left out');
    assert.match(marks.results[0].text, /^Win \+\$72\.00/, 'the last exit carries the whole trade');
    assert.match(marks.results[1].text, /^Partial \+\$98\.00/);
    assert.equal(marks.results[0].exit.t, 1_800_001_800);
    assert.deepEqual(paperMarksFor(null, 'BTCUSDT'), { fills: [], results: [], open: [] });
});

test('two targets and a stop are one trade with one result', () => {
    const exits = [
        settled({ positionId: 'a', closedQty: 0.05, exitPrice: 50_000, netPnlUsd: -4 }),
        settled({ positionId: 'a', closedQty: 0.05, exitPrice: 52_000, netPnlUsd: 98 }),
        settled({ positionId: 'p1', closedQty: 0.05, netPnlUsd: 49 }),
    ];
    const [done, part] = paperTradeResults({ positions: [long], closedTrades: exits });
    assert.deepEqual([done.exits.length, done.usd, done.outcome, done.stillOpen], [2, 94, 'win', false]);
    assert.equal(done.exitPrice, 51_000);
    assert.equal(Math.round(done.roePct! * 100) / 100, 9.4, 'measured on the margin of both parts');
    assert.equal(part.stillOpen, true, 'p1 is still open: no result yet');
    const marks = paperMarksFor({ positions: [long], closedTrades: exits }, 'BTCUSDT');
    assert.match(marks.results[2].text, /^Partial/);
});

test('the chart and the panel share one live price, and it expires', () => {
    const now = Date.now();
    assert.equal(paperMark('SOLUSDT', now), null);
    rememberPaperMark('SOLUSDT', 100, now);
    assert.equal(paperMark('SOLUSDT', now + 30_000), 100);
    assert.equal(paperMark('SOLUSDT', now + 46_000), null, 'an old asked-for price is dropped');
    publishPaperMark('SOLUSDT', 101, null, now);
    assert.equal(paperMark('SOLUSDT', now), 101, 'the stream wins');
    assert.equal(hasPaperStream('SOLUSDT'), true);
    assert.equal(paperMark('SOLUSDT', now + 11_000), 100, 'a silent stream gives way');
});

test('switching profile clears the last one from the chart at once', async () => {
    const { storage } = installStorageShim({ initial: [['last_active_user', 'ann']], session: true });
    installWindowShim({ localStorage: storage });
    installDocumentShim();
    const { setPreference } = await import('../src/services/infrastructure/PreferencesService');
    const { createPaperAccount } = await import('../src/services/paper/paperCore');
    const base = createPaperAccount();
    await setPreference('paper_account_v1_ann', JSON.stringify({ ...base, closedTrades: [settled()] }));
    await setPreference('paper_account_v1_bob', JSON.stringify(base));
    const primitive = new PaperTradesPrimitive();
    const results = (): number => (primitive as unknown as { marks: { results: unknown[] } }).marks.results.length;
    const settle = (): Promise<void> => new Promise(done => { setTimeout(done, 50); });
    primitive.show('BTCUSDT', false, 'ann');
    primitive.attached({ requestUpdate: () => {} } as never);
    await settle();
    assert.equal(results(), 1);
    primitive.show('BTCUSDT', false, 'bob');
    assert.equal(results(), 0, 'gone before the new account is read');
    await settle();
    assert.equal(results(), 0);
    primitive.show('BTCUSDT', false, 'ann');
    await settle();
    assert.equal(results(), 1);
    primitive.detached();
});
