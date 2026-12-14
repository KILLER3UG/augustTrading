/**
 * riskChangeArmRemount.test.ts — a LOOSENING risk change stays armed across a
 * remount of its transcript row.
 *
 * The first tap only arms the card; the second applies. The arm lived in
 * component state, and the transcript is virtualized: scrolling recycles the
 * row, the card remounts, and the arm was gone, so "Confirm: apply the looser
 * limit" never appeared (the decision-card probe's "risk-change-confirm never
 * became clickable"). The arm now lives at module scope, keyed by the
 * proposal id, like the proposal dispositions and undo windows.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { installDocumentShim, installStorageShim, installWindowShim } from './helpers/testEnvironment';

installStorageShim();
installWindowShim();
installDocumentShim();

const { default: RiskChangeCard, armLoosen, isLoosenArmed } = await import('../src/components/trade/panels/RiskChangeCard');
type RiskChangeProposal = import('../src/services/trade/riskChangeProposal').RiskChangeProposal;

const loosen = (id: string): RiskChangeProposal => ({
    id,
    target: 'riskPercent',
    reason: 'The range resolved; risk per trade goes back up.',
    currentValue: 0.5,
    proposedValue: 2,
    direction: 'loosen',
    createdAt: new Date().toISOString(),
});

const render = (p: RiskChangeProposal): string => renderToStaticMarkup(
    React.createElement(RiskChangeCard, { proposal: p, onConfirm: () => {}, onDismiss: () => {} }),
);

test('an unarmed loosening card asks for the first tap', () => {
    const html = render(loosen('rc-fresh'));
    assert.match(html, /data-testid="risk-change-arm"/);
    assert.doesNotMatch(html, /data-testid="risk-change-confirm"/);
});

test('an armed loosening card comes back armed after a remount', () => {
    armLoosen('rc-armed');
    assert.equal(isLoosenArmed('rc-armed'), true);
    // A fresh render is a fresh mount: no component state survives it.
    const html = render(loosen('rc-armed'));
    assert.match(html, /data-testid="risk-change-confirm"/);
    assert.doesNotMatch(html, /data-testid="risk-change-arm"/);
});

test('the arm is per proposal: arming one leaves another unarmed', () => {
    armLoosen('rc-one');
    assert.equal(isLoosenArmed('rc-two'), false);
    assert.match(render(loosen('rc-two')), /data-testid="risk-change-arm"/);
});
