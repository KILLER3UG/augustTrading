/**
 * The plan card stands under the final answer, once the turn is finished. Before that, one line says that it is coming.
 * What blocks a plan is one panel, and all cautions are one closed section that starts with the first of them.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { installDocumentShim, installStorageShim, installWindowShim } from './helpers/testEnvironment';

installStorageShim();
installWindowShim();
installDocumentShim();

const { proposalSlotOf } = await import('../src/services/trade/proposalDisposition');
const { default: TradeProposalCard, TradeProposalPendingRow } = await import('../src/components/trade/panels/TradeProposalCard');
type TradeProposal = import('../src/services/trade/proposedTrade').TradeProposal;

const plan: TradeProposal = {
    symbol: 'ZECUSDT',
    direction: 'Short',
    entry: 717,
    stopLoss: 723.8,
    takeProfits: [710.13, 700, 688.97],
    confidence: 'Low',
    rationale: 'With-trend pullback short into the 1h EMA20 retest.',
    invalidation: '1h close above 721.75.',
};

test('a running turn holds its plan as a pending line, never the card', () => {
    assert.equal(proposalSlotOf({ proposal: plan, streaming: true }, undefined, false), 'pending');
    assert.equal(proposalSlotOf({ proposal: plan, streaming: true }, 'logged', true), 'pending');
});

test('a settled turn shows the card; a decided one follows its disposition', () => {
    assert.equal(proposalSlotOf({ proposal: plan, streaming: false }, undefined, false), 'card');
    assert.equal(proposalSlotOf({ proposal: plan }, 'logged', true), 'card', 'inside the undo window the card stays');
    assert.equal(proposalSlotOf({ proposal: plan }, 'logged', false), 'logged');
    assert.equal(proposalSlotOf({ proposal: plan }, 'dismissed', false), 'none');
    assert.equal(proposalSlotOf({ streaming: false }, undefined, false), 'none');
});

test('the pending line names the plan and says where the card will land', () => {
    const html = renderToStaticMarkup(React.createElement(TradeProposalPendingRow, { proposal: plan }));
    assert.match(html, /data-testid="proposal-pending-row"/);
    assert.match(html, /ZECUSDT/);
    assert.match(html, /under the answer/);
});

const renderCard = (overrides: Partial<React.ComponentProps<typeof TradeProposalCard>> = {}): string =>
    renderToStaticMarkup(React.createElement(TradeProposalCard, {
        proposal: {
            ...plan,
            gate: {
                status: 'evaluated',
                confidenceCap: 0.54,
                reason: 'scan',
                stampedAt: new Date().toISOString(),
                refusal: 'net expectancy -0.02R at 54% is at or below your 0.00R floor',
                warnings: [
                    'R:R ratio (1.01) below required minimum (1.5) for Medium confidence',
                    'TP1 sits inside the 15m noise band',
                ],
            },
        },
        canLog: true,
        // A mark past the stop on a short: breached AND stale.
        getMark: () => 730,
        guardWarnings: ['Equity not set — add your account equity in Settings before trading.'],
        onApprove: () => {},
        onReject: () => {},
        onAskWhy: () => {},
        ...overrides,
    }));

test('every decision blocker sits in ONE panel, not a stack of boxes', () => {
    const html = renderCard();
    const panels = html.match(/data-testid="proposal-blockers"/g) ?? [];
    assert.equal(panels.length, 1);
    const panelStart = html.indexOf('data-testid="proposal-blockers"');
    const invalidationAt = html.indexOf('data-testid="proposal-invalidation"');
    for (const id of ['proposal-sl-breached', 'proposal-refused', 'proposal-stale']) {
        const at = html.indexOf(`data-testid="${id}"`);
        assert.ok(at > panelStart && at < invalidationAt, `${id} lives inside the one blockers panel`);
    }
    assert.doesNotMatch(html, /46943|\.\d{6,}/, 'no raw float noise in the printed numbers');
});

test('every caution folds into ONE disclosure, its first words in the summary', () => {
    const html = renderCard();
    assert.equal((html.match(/data-testid="proposal-cautions"/g) ?? []).length, 1);
    const summary = html.slice(html.indexOf('<summary'), html.indexOf('</summary>'));
    assert.match(summary, /3 cautions/);
    assert.match(summary, /R:R ratio \(1\.01\)/);
    // The session's budget line is a caution too, inside the same fold.
    const fold = html.slice(html.indexOf('data-testid="proposal-cautions"'));
    assert.match(fold, /data-testid="proposal-guard-warning"/);
    assert.equal((html.match(/data-testid="proposal-guard-warning"/g) ?? []).length, 1);
});

test('a clean plan carries neither panel', () => {
    const html = renderCard({
        proposal: { ...plan, gate: { status: 'evaluated', confidenceCap: 0.6, reason: 'scan', stampedAt: new Date().toISOString() } },
        getMark: () => 717,
        guardWarnings: [],
    });
    assert.doesNotMatch(html, /proposal-blockers/);
    assert.doesNotMatch(html, /proposal-cautions/);
});
