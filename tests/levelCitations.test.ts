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
        entry: ['Entry', 'Entry Price', 'Limit entry', 'Long entry (reclaim)', 'entryPoints[0].price', 'Entry 1', 'Entry 84', 'Entry 2.15', 'Entry 4H close', 'Entry zone', 'Buy stop entry', 'Primary entry', 'Fill'],
        stop: ['Stop', 'Stop Loss', 'stopLoss', 'stop_loss', 'SL', 'SL: 83000', 'SL (below swing low)', 'Long SL', 'sl_level', 'Stop 95', 'SL 2 ATR', 'Stop under EMA 20', 'Invalidation'],
        target: ['Target', 'TP', 'TP1', 'TP 1', 'TP1 (PDH)', 'tp1_level', 'Long TP1', 'First TP', 'First target', 'Price target 1', 'Take Profit', 'takeProfit[0]', 'takeProfit.0.price', 'Target (1)', 'Profit target', 'TP 88,000'],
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
    for (const label of ['TP2', 'TP 2', 'Target 3', 'Target 2 (weekly high)', 'Profit target 2', 'Second target', '2nd TP', 'Final target', 'Runner target', 'Target (2)', 'TP: 2', 'TP II', 'Target two', 'Target 10', 'Take profit (TP2)', 'Target: TP2', 'Target (second)', 'Target (final)', 'Target area 2', 'Entry order 2', 'Entry (second)', 'Target (T2)', 'Target: level 2', 'Entry (tranche 2)', 'Entry (add)', 'Target (stretch)', 'Target (extended)', 'Target (alternate)', 'Entry (scale-in)', 'Entry (re-entry)', 'Entry - DCA 2', 'Entry (limit 2)', 'TP2a', 'Target 2b', 'takeProfit[1]', 'takeProfit.1.price', 'Entry 2 (add)', 'entryPoints[1]']) {
        assert.equal(names(label), null, label);
    }
    assert.deepEqual(credited('Target 2 (weekly high)', 'Target 1 (PDH)'), [null, null, 'src-Target 1 (PDH)']);
    assert.deepEqual(credited('Second target', 'First target'), [null, null, 'src-First target']);
});

// The word is there, but the label names some other price.
test('a label that only mentions a level credits nothing', () => {
    for (const label of ['Support below entry', 'Order block near entry', 'Gap fill target', 'Sweep of sell stops', 'Stop hunt low', 'Entry invalidation', 'Entry 1 SL', 'Entry zone invalidation', 'Entry - stop loss', 'Entry (stop)', 'Entry / Stop', 'Entry price stop', 'Stops above 88,500', 'Target liquidity sweep']) {
        assert.equal(names(label), null, label);
    }
});

test('a citation without a real source credits nothing', () => {
    for (const sourceId of [undefined, null, '', '  ', 'none', 'N/A', 'unknown', 'no source', 'TBD', 'not specified', '—', '?', '(none)', 'none provided', 'no source available', 'not cited', 'uncited', 'n.a.', 'not applicable', 'no_source', 'n/a (calculated)', 'nil', 7]) {
        const s = summarizeLevelCitations(CARD, [{ label: 'Entry', price: '1', sourceId }] as never);
        assert.equal(s.cited, 0, String(sourceId));
    }
    const s = summarizeLevelCitations(CARD, [{ label: 'Entry', price: '1', sourceId: '' }, { label: 'Entry', price: '1', sourceId: 'sr_zones' }]);
    assert.equal(s.byKind.entry?.sourceId, 'sr_zones');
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
