import test from 'node:test';
import assert from 'node:assert/strict';
import { summarizeLevelCitations } from '../src/services/trade/levelCitations';

const CARD = [
    { kind: 'entry', label: 'entry' },
    { kind: 'stop', label: 'stop' },
    { kind: 'target', label: 'target' },
] as const;

/** Which source each level on the card is credited with, by citation label. */
const credited = (...labels: string[]): (string | null)[] =>
    summarizeLevelCitations(CARD, labels.map((label) => ({ label, price: '1', sourceId: `src-${label}` })))
        .marks.map((m) => m.sourceId);

// Every level was credited with the first citation, whatever that one named.
test('a source named for one level is credited to that level only', () => {
    assert.deepEqual(credited('Entry'), ['src-Entry', null, null]);
    assert.deepEqual(credited('Stop Loss'), [null, 'src-Stop Loss', null]);
    assert.deepEqual(credited('TP1'), [null, null, 'src-TP1']);
});

test('each level keeps its own source, in any order', () => {
    assert.deepEqual(credited('Take Profit', 'SL', 'Limit entry'), ['src-Limit entry', 'src-SL', 'src-Take Profit']);
});

/** The one level a lone citation with this label is credited to. */
const names = (label: string): string | null =>
    summarizeLevelCitations(CARD, [{ label, price: '1', sourceId: 'x' }]).marks
        .filter((m) => m.state === 'cited').map((m) => m.kind).join('+') || null;

test('the wordings a model uses for each level', () => {
    const wordings = {
        entry: ['Entry', 'Entry Price', 'Limit entry', 'Long entry (reclaim)', 'entryPoints[0].price', 'Entry 1', 'Entry 84', 'Entry 2.15', 'Entry 4H close', 'Buy stop entry', 'Fill'],
        stop: ['Stop', 'Stop Loss', 'stopLoss', 'stop_loss', 'SL', 'SL: 83000', 'SL (below swing low)', 'Long SL', 'sl_level', 'Stop 95', 'SL 2 ATR', 'Stop under EMA 20', 'Invalidation'],
        target: ['Target', 'TP', 'TP1', 'TP 1', 'TP1 (PDH)', 'tp1_level', 'Long TP1', 'First TP', 'First target', 'Price target 1', 'Take Profit', 'takeProfit[0]', 'Profit target', 'TP 88,000'],
    };
    for (const [kind, labels] of Object.entries(wordings)) {
        for (const label of labels) assert.equal(names(label), kind, label);
    }
});

test('a label that mentions a second level still names the first one', () => {
    for (const label of ['Stop loss below entry', 'SL below entry', 'Stop (entry invalidated)']) assert.equal(names(label), 'stop', label);
    for (const label of ['TP1 above entry', 'TP (2R from entry)']) assert.equal(names(label), 'target', label);
    assert.equal(names('Entry above stop'), 'entry');
});

// The card draws the first entry and the first target.
test('a source for a later target or entry is not credited to the first', () => {
    for (const label of ['TP2', 'TP 2', 'Target 3', 'Target 2 (weekly high)', 'Profit target 2', 'Second target', '2nd TP', 'Final target', 'takeProfit[1]', 'Entry 2 (add)', 'entryPoints[1]']) {
        assert.equal(names(label), null, label);
    }
    assert.deepEqual(credited('Target 2 (weekly high)', 'Target 1 (PDH)'), [null, null, 'src-Target 1 (PDH)']);
    assert.deepEqual(credited('Second target', 'First target'), [null, null, 'src-First target']);
});

test('a label that names no level on the card credits nothing', () => {
    assert.deepEqual(credited('Order block', '', 'VWAP', 'Close', 'Slope', 'Stopped volume'), [null, null, null]);
    assert.equal(summarizeLevelCitations(CARD, undefined).cited, 0);
});

test('the first citation for a level wins', () => {
    const s = summarizeLevelCitations(CARD, [
        { label: 'Entry', price: '1', sourceId: 'a' }, { label: 'Entry price', price: '1', sourceId: 'b' },
    ]);
    assert.equal(s.byKind.entry?.sourceId, 'a');
    assert.deepEqual([s.cited, s.uncited, s.declared], [1, 2, 2]);
});

// The lenient schema path passes this field through unchecked.
test('a malformed citation row is skipped, not thrown on', () => {
    const rows = [null, 'Entry', { label: 7 }, {}, { label: 'Stop', price: '1', sourceId: 'ok' }];
    assert.deepEqual(summarizeLevelCitations(CARD, rows as never).marks.map((m) => m.sourceId), [null, 'ok', null]);
});
