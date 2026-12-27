/**
 * Looser risk limits need two taps. The first tap must still count after the row was scrolled away and drawn again, so
 * it is kept by the proposal's id and not in the component.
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
