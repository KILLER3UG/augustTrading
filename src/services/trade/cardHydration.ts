/**
 * After a reload, brings back the decision cards stored with their messages. Runs once per profile. For each card it
 * checks what happened:
 * - the change is there → confirmed, can't be applied again
 * - it isn't there → open again
 * - what it was about is gone (row deleted, plan ended) → dismissed
 * A plan card needs nothing here: approving it checks everything again.
 */

import type { Message } from '../../types/message';
import type { LoggedTrade } from '../../types';
import { getHarnessSettings } from '../../utils/harnessSettings';
import { currentRiskValue, seedRiskChangeForHydration } from './riskChangeProposal';
import { seedAiSettingChangeForHydration } from './aiSettingProposal';
import { seedStrategyActivationForHydration } from './strategyActivation';
import { seedSettlementCorrectionForHydration } from './settlementCorrection';
import { seedTradeActionForHydration, type TradeActionProposal } from './tradeActionProposal';
import { seedSessionPlanForHydration, readActiveSessionPlan, readSessionPlanDecision } from './sessionPlan';
import { readAllRules } from '../learning/tradeRules/activeRules';
import { seedRuleProposalForHydration, readRuleDecision } from '../learning/tradeRules/ruleProposals';
import { getActiveUsername } from '../../utils/activeUser';
import { rememberProposalState } from './proposalDisposition';
import { getStrategy } from '../learning/strategies/strategyNotebook';
import { getArmedPlans } from './levelWatchService';

const numbersEqual = (a: unknown, b: unknown): boolean =>
    typeof a === 'number' && typeof b === 'number' && Number.isFinite(a) && Number.isFinite(b) && a === b;

export const hydrateCardsFromMessages = (
    messages: Message[],
    trades: LoggedTrade[],
    opts?: { hybridIntelligenceEnabled?: boolean },
): void => {
    for (const m of messages) {
        // ── Risk change: settings value already equals the proposal → landed.
        if (m.riskChange) {
            const p = m.riskChange;
            const current = currentRiskValue(p.target);
            const landed = current !== undefined
                && (typeof p.proposedValue === 'number'
                    ? numbersEqual(current, p.proposedValue)
                    : current === p.proposedValue);
            seedRiskChangeForHydration(p, landed ? 'confirmed' : undefined);
        }
        // The value of `hybridIntelligence` comes from the app. If it isn't known, the card stays open.
        if (m.aiSettingChange) {
            const p = m.aiSettingChange;
            const landed = p.target === 'deskToolsEnabled'
                ? getHarnessSettings().deskToolsEnabled === p.proposedValue
                : opts?.hybridIntelligenceEnabled === p.proposedValue;
            seedAiSettingChangeForHydration(p, landed ? 'confirmed' : undefined);
        }
        // ── Strategy activation: plan status already equals the proposal.
        if (m.strategyActivation) {
            const p = m.strategyActivation;
            const meta = getStrategy(p.slug);
            const landed = meta ? meta.status === p.proposedStatus : false;
            seedStrategyActivationForHydration(p, landed ? 'confirmed' : undefined);
        }
        // The row has the correction: confirmed. The row is gone: dismissed. Else open.
        if (m.settlementCorrection) {
            const p = m.settlementCorrection;
            const row = trades.find(t => t.id === p.tradeId);
            if (!row) seedSettlementCorrectionForHydration(p, 'dismissed');
            else {
                const outcomeLanded = !p.outcome || row.outcome === p.outcome;
                const pnlLanded = (p.pnlAmount === undefined || numbersEqual(row.pnlAmount, p.pnlAmount))
                    && (p.pnlPercent === undefined || numbersEqual(row.pnlPercent, p.pnlPercent));
                seedSettlementCorrectionForHydration(p, outcomeLanded && pnlLanded ? 'confirmed' : undefined);
            }
        }
        // The plan is gone: dismissed. Its levels already match: applied. Else open.
        if (m.tradeAction) {
            const p = m.tradeAction as TradeActionProposal;
            const armed = getArmedPlans().some(pl => pl.planId === p.planId);
            seedTradeActionForHydration(p, armed ? undefined : 'dismissed');
        }
        // The stored plan has the card's id: confirmed. Another plan for the same day is a decision of its own.
        if (m.sessionPlan) {
            const p = m.sessionPlan;
            const landed = readActiveSessionPlan(undefined, p.dateKey)?.id === p.id;
            const decision = readSessionPlanDecision(p.id) ?? (landed ? 'confirmed' : undefined);
            seedSessionPlanForHydration(p, decision);
        }
        // A confirmed rule has the card's id. Ended rules count too, because they were once confirmed.
        if (m.ruleProposal) {
            const p = m.ruleProposal;
            const landed = readAllRules(getActiveUsername()).some(r => r.id === p.id);
            const decision = readRuleDecision(p.id) ?? (landed ? 'confirmed' : undefined);
            seedRuleProposalForHydration(p, decision);
        }
        // The trade is in the journal: approved. Else open; approving checks everything again.
        if (m.proposal?.planId) {
            const landed = trades.some(t => t.planId === m.proposal!.planId);
            if (landed) rememberProposalState(m.id, 'logged');
        }
    }
};
