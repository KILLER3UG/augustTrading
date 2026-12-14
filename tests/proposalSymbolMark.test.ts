/**
 * A decision card reads ITS OWN coin's mark, never the viewed chart's.
 *
 * The trader's case (2026-12): a ZECUSDT short (entry 717, SL 723.8, TP
 * 710.13) rendered while the chart showed BTC. The card read BTC's 46,943.96
 * as "live mark" and printed "+6447% from entry", "Price breached SL", and a
 * plausibility notice put the target "98% below the live price". The
 * level-watch, which ticks only the viewed coin's plans, had the right ZEC mark.
 *
 * `services/trade/symbolMark` › `liveMarkForSymbol` is the one source: the
 * chart's mark only when the chart shows the symbol, else that symbol's fresh
 * stream frame, else null (an unverified check, never a borrowed price).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { installDocumentShim, installStorageShim, installWindowShim } from './helpers/testEnvironment';

const { storage } = installStorageShim({ initial: [['last_active_user', 'symbol-mark-probe']], session: true });
installWindowShim({ localStorage: storage, animationFrame: true });
installDocumentShim({ canvas: true });

import TradeProposalCard from '../src/components/trade/panels/TradeProposalCard';
import type { TradeProposal } from '../src/services/trade/proposedTrade';
import { liveMarkForSymbol, pickSymbolMark, sameSymbol, SYMBOL_MARK_FRESH_MS } from '../src/services/trade/symbolMark';
import { publishPaperMark, resetPaperFrameCache } from '../src/services/trade/futuresStreams';
import { computeProposalLiveDrift } from '../src/services/trade/toolVisualCore';
import { assessProposalStaleness } from '../src/services/trade/tradeDecision';
import { plausibilityIssues } from '../src/services/trade/replyPlausibility';

/** The viewed chart: BTC, at the price the trader's card wrongly read. */
const BTC_CHART = { symbol: 'BTCUSDT', markPrice: 46943.96 };

const ZEC_SHORT: TradeProposal = {
    symbol: 'ZECUSDT',
    direction: 'Short',
    entry: 717,
    stopLoss: 723.8,
    takeProfits: [710.13],
    confidence: 'Medium',
    rationale: 'Rejection at the 4h supply.',
};

const renderCard = (getMark: (symbol: string) => number | null): string =>
    renderToStaticMarkup(React.createElement(TradeProposalCard, {
        proposal: ZEC_SHORT,
        canLog: true,
        getMark,
        onApprove: () => {},
        onReject: () => {},
        onAskWhy: () => {},
    }));

test('symbols compare by coin, not by spelling', () => {
    assert.ok(sameSymbol('ZEC', 'zecusdt'));
    assert.ok(sameSymbol('ZEC/USDT', 'ZECUSDT'));
    assert.ok(!sameSymbol('ZECUSDT', 'BTCUSDT'));
    assert.ok(!sameSymbol('', ''));
});

test('a ZEC proposal on a BTC chart never reads the BTC mark', () => {
    resetPaperFrameCache();
    // No ZEC frame: the answer is "unknown", not BTC's price.
    assert.equal(liveMarkForSymbol('ZECUSDT', BTC_CHART), null);
    assert.equal(pickSymbolMark('ZECUSDT', { chart: BTC_CHART }), null);
    // The chart's mark still answers for the coin it shows.
    assert.equal(liveMarkForSymbol('BTCUSDT', BTC_CHART), 46943.96);

    // A fresh ZEC frame (the paper/level-watch feed) is ZEC's mark.
    const now = Date.now();
    publishPaperMark('ZECUSDT', 707.65, null, now);
    assert.equal(liveMarkForSymbol('ZECUSDT', BTC_CHART, now), 707.65);
    // ...until it goes stale: then the check is unverified again.
    assert.equal(liveMarkForSymbol('ZECUSDT', BTC_CHART, now + SYMBOL_MARK_FRESH_MS + 1), null);
    resetPaperFrameCache();
});

test('the card checks stay unverified without a ZEC mark, and read ZEC when one exists', () => {
    resetPaperFrameCache();
    const getMark = (symbol: string) => liveMarkForSymbol(symbol, BTC_CHART);

    // What the trader saw: BTC's price through every guard. Kept as the
    // failure this test exists to stop.
    const borrowed = computeProposalLiveDrift(ZEC_SHORT, BTC_CHART.markPrice);
    assert.ok(borrowed?.slBreached, 'BTC price "breaches" a ZEC stop');

    // No ZEC mark: no drift chip, no SL alarm, no drift-staleness claim.
    const mark = getMark(ZEC_SHORT.symbol);
    assert.equal(computeProposalLiveDrift(ZEC_SHORT, mark), null);
    assert.equal(assessProposalStaleness({ entry: 717, stopLoss: 723.8, mark }).stale, false);
    const blind = renderCard(getMark);
    assert.ok(!blind.includes('proposal-sl-breached'), 'no false SL breach');
    assert.ok(!blind.includes('proposal-live-drift'), 'no drift claimed without a ZEC mark');
    assert.ok(!blind.includes('6447'), 'no +6447% from entry');
    assert.ok(!blind.includes('46943'), 'the BTC price never reaches a ZEC card');

    // With ZEC's own mark the card measures ZEC: short in profit, SL intact.
    publishPaperMark('ZECUSDT', 707.65, null);
    const html = renderCard(getMark);
    assert.ok(html.includes('data-testid="proposal-live-drift"'));
    assert.ok(html.includes('-1.30% from entry'));
    assert.ok(!html.includes('proposal-sl-breached'));
    resetPaperFrameCache();
});

test('the plausibility check judges ZEC levels against ZEC, or stays silent', () => {
    resetPaperFrameCache();
    const answer = 'Short ZEC: entry 717, stop 723.8, TP1 710.13. Confidence: Medium.';
    // The borrowed BTC mark is what produced "98% below the live price".
    assert.match(plausibilityIssues({ answer, mark: BTC_CHART.markPrice, symbol: 'ZECUSDT' }).join(' '), /98% below/);
    // The symbol-checked mark: none for ZEC on a BTC chart → nothing claimed.
    assert.deepEqual(plausibilityIssues({ answer, mark: liveMarkForSymbol('ZECUSDT', BTC_CHART), symbol: 'ZECUSDT' }), []);
    // ZEC's own mark → the levels are plausible.
    publishPaperMark('ZECUSDT', 707.65, null);
    assert.deepEqual(plausibilityIssues({ answer, mark: liveMarkForSymbol('ZECUSDT', BTC_CHART), symbol: 'ZECUSDT' }), []);
    resetPaperFrameCache();
});
