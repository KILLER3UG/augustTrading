import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import InlineVerdict from '../src/components/analysis/InlineVerdict';
import type { TradeAnalysis } from '../src/types/analysis';

/** The card's text, one entry per element, so a loose "0" cannot hide inside a price. */
const texts = (over: Partial<TradeAnalysis>): string[] => {
    const analysis = {
        direction: 'Long', confidence: 'High', coinName: 'BTCUSDT',
        entryPoints: [{ price: '84000', description: 'reclaim' }], stopLoss: '83000', takeProfit: [{ price: '88000' }],
        ...over,
    } as TradeAnalysis;
    return renderToStaticMarkup(React.createElement(InlineVerdict, { analysis }))
        .split(/<[^>]*>/).map((t) => t.trim()).filter(Boolean);
};

test('the header prints the R:R when the plan has one', () => {
    assert.ok(texts({ rrRatio: 4 }).join(' ').includes('4.0:1'));
});

// `{rrRatio && …}` prints the number itself when it is 0.
test('a zero or missing R:R prints nothing, not a bare number', () => {
    for (const rrRatio of [0, NaN, undefined]) {
        const all = texts({ rrRatio, stopLoss: '85000' });
        assert.ok(!all.some((t) => t === '0' || t === 'NaN' || t.includes('R:R')), `${rrRatio}: ${all.join(' | ')}`);
    }
});

test('a source named for the entry alone is not shown on the stop or the target', () => {
    const all = texts({ levelCitations: [{ label: 'Entry', price: '84000', sourceId: 'sr_zones' }] });
    assert.equal(all.filter((t) => t === 'src:sr_zones').length, 1);
    assert.equal(all.filter((t) => t === 'uncited').length, 2);
    assert.ok(all.includes('Sources named for 1 of 3 levels'), all.join(' | '));
});

test('the stop and the target print their distance from the entry', () => {
    const all = texts({});
    assert.ok(all.includes('−1.19%') && all.includes('+4.76%'), all.join(' | '));
});

test('a stop on the wrong side of the entry is named on the card', () => {
    const all = texts({ stopLoss: '85000' });
    assert.equal(all[all.indexOf('85,000.00') + 1], 'wrong side', all.join(' | '));
});

test('a level August moved is reported on the card, with what the model gave', () => {
    const fix = 'Long stop loss 85000 is on the wrong side of the 84000 entry (a long stop must sit below it) — mirrored to 83000.';
    const all = texts({ levelsCorrected: true, levelFixes: [fix, { odd: 1 }] as never });
    assert.ok(all.includes(fix), all.join(' | '));
    assert.ok(!texts({}).some((t) => t.includes('Level check')), 'an untouched plan says nothing');
});
