/** The cards that ask the trader to accept a change the model proposed. */

import React from 'react';
import type { LoggedTrade } from '../../../types';
import { ruleProposalRevertOf, ruleProposalStateOf } from '../../../services/learning/tradeRules/ruleProposals';
import { aiSettingChangeStateOf, aiSettingRevertOf } from '../../../services/trade/aiSettingProposal';
import type { LiveEntry } from '../../../services/trade/chatStore';
import { getArmedPlans } from '../../../services/trade/levelWatchService';
import { riskChangeStateOf, riskRevertOf } from '../../../services/trade/riskChangeProposal';
import { sessionPlanRevertOf, sessionPlanStateOf } from '../../../services/trade/sessionPlan';
import { settlementCorrectionStateOf, type SettlementCorrectionProposal } from '../../../services/trade/settlementCorrection';
import { strategyActivationStateOf, strategyRevertOf } from '../../../services/trade/strategyActivation';
import { tradeActionStateOf, type TradeActionProposal } from '../../../services/trade/tradeActionProposal';
import { parsePrice } from '../../../utils/parsePrice';
import AiSettingCard from '../panels/AiSettingCard';
import RiskChangeCard from '../panels/RiskChangeCard';
import RuleProposalCard from '../panels/RuleProposalCard';
import SessionPlanCard from '../panels/SessionPlanCard';
import SettlementCorrectionCard from '../panels/SettlementCorrectionCard';
import StrategyActivationCard from '../panels/StrategyActivationCard';
import TradeActionCard from '../panels/TradeActionCard';
import type { TranscriptRowActions } from './transcriptActions';

export const hasDecisionCard = (e: LiveEntry): boolean => Boolean(
    e.settlementCorrection
    || e.tradeAction
    || e.riskChange
    || e.aiSettingChange
    || e.strategyActivation
    || e.sessionPlan
    || e.ruleProposal,
);

interface ChangeCardProps<P, R> {
    proposal: P;
    applied?: boolean;
    revert?: R;
    onConfirm?: () => void;
    onDismiss?: () => void;
    onRevert?: () => void;
}

interface ChangeProps<P, R> {
    card: React.ComponentType<ChangeCardProps<P, R>>;
    proposal: P;
    stateOf: (id: string) => string | undefined;
    /** What to put back, during the short time an accepted change can be reverted. */
    revertOf: (id: string) => R | undefined;
    onConfirm?: (proposal: P, sessionId?: string) => void | Promise<void>;
    onDismiss?: (proposal: P) => void;
    onRevert?: (proposal: P, sessionId?: string) => void | Promise<void>;
    sessionId?: string;
    onDecided: () => void;
}

/** Open until decided. An accepted change stays, with its revert button for a while. A dismissed one goes away. */
const Change = <P extends { id: string }, R>({
    card: Card, proposal, stateOf, revertOf, onConfirm, onDismiss, onRevert, sessionId, onDecided,
}: ChangeProps<P, R>): React.ReactElement | null => {
    const state = stateOf(proposal.id);
    const revert = revertOf(proposal.id);
    // Saving some changes takes a moment, and the card's state is only right after that.
    const finish = (saved: void | Promise<void>): void => {
        if (saved instanceof Promise) void saved.then(onDecided);
        else onDecided();
    };
    if (!state && !revert) {
        return (
            <Card
                proposal={proposal}
                onConfirm={() => finish(onConfirm?.(proposal, sessionId))}
                onDismiss={() => finish(onDismiss?.(proposal))}
            />
        );
    }
    if (state !== 'confirmed') return null;
    return (
        <Card
            proposal={proposal}
            applied
            revert={revert}
            onRevert={revert ? () => finish(onRevert?.(proposal, sessionId)) : undefined}
        />
    );
};

interface CardProps<P> {
    proposal: P;
    act: TranscriptRowActions;
}

const SettlementCorrection: React.FC<CardProps<SettlementCorrectionProposal> & { trades?: LoggedTrade[] }> = ({ proposal: p, act, trades }) => {
    if (settlementCorrectionStateOf(p.tradeId) !== undefined) return null;
    const row = trades?.find(t => t.id === p.tradeId);
    return (
        <SettlementCorrectionCard
            proposal={p}
            current={row ? {
                outcome: row.outcome,
                pnlAmount: row.pnlAmount,
                pnlPercent: row.pnlPercent,
                entry: parsePrice(row.analysis?.entryPoints?.[0]?.price ?? '') || undefined,
            } : undefined}
            onConfirm={() => { act.onConfirmSettlementCorrection?.(p); act.bumpDecisionTick(); }}
            onDismiss={() => { act.onDismissSettlementCorrection?.(p); act.bumpDecisionTick(); }}
            onVoid={() => { act.onVoidSettlementCorrection?.(p); act.bumpDecisionTick(); }}
        />
    );
};

const TradeAction: React.FC<CardProps<TradeActionProposal>> = ({ proposal: p, act }) => {
    if (tradeActionStateOf(p.planId) !== undefined) return null;
    const plan = getArmedPlans().find(x => x.planId === p.planId);
    return (
        <TradeActionCard
            proposal={p}
            current={plan ? { entry: plan.entry, stopLoss: plan.stopLoss, takeProfits: plan.takeProfits } : undefined}
            onConfirm={() => { act.onConfirmTradeAction?.(p); act.bumpDecisionTick(); }}
            onDismiss={() => { act.onDismissTradeAction?.(p); act.bumpDecisionTick(); }}
        />
    );
};

export const DecisionCards: React.FC<{
    entry: LiveEntry;
    act: TranscriptRowActions;
    sessionId?: string;
    trades?: LoggedTrade[];
}> = ({ entry: e, act, sessionId, trades }) => {
    const shared = { sessionId, onDecided: act.bumpDecisionTick };
    return (
        <>
            {e.settlementCorrection && <SettlementCorrection proposal={e.settlementCorrection} act={act} trades={trades} />}
            {e.tradeAction && <TradeAction proposal={e.tradeAction} act={act} />}
            {e.riskChange && (
                <Change
                    card={RiskChangeCard}
                    proposal={e.riskChange}
                    stateOf={riskChangeStateOf}
                    revertOf={riskRevertOf}
                    onConfirm={act.onConfirmRiskChange}
                    onDismiss={act.onDismissRiskChange}
                    onRevert={act.onRevertRiskChange}
                    {...shared}
                />
            )}
            {e.aiSettingChange && (
                <Change
                    card={AiSettingCard}
                    proposal={e.aiSettingChange}
                    stateOf={aiSettingChangeStateOf}
                    revertOf={aiSettingRevertOf}
                    onConfirm={act.onConfirmAiSettingChange}
                    onDismiss={act.onDismissAiSettingChange}
                    onRevert={act.onRevertAiSettingChange}
                    {...shared}
                />
            )}
            {e.strategyActivation && (
                <Change
                    card={StrategyActivationCard}
                    proposal={e.strategyActivation}
                    stateOf={strategyActivationStateOf}
                    revertOf={strategyRevertOf}
                    onConfirm={act.onConfirmStrategyActivation}
                    onDismiss={act.onDismissStrategyActivation}
                    onRevert={act.onRevertStrategyActivation}
                    {...shared}
                />
            )}
            {e.sessionPlan && (
                <Change
                    card={SessionPlanCard}
                    proposal={e.sessionPlan}
                    stateOf={sessionPlanStateOf}
                    revertOf={sessionPlanRevertOf}
                    onConfirm={act.onConfirmSessionPlan}
                    onDismiss={act.onDismissSessionPlan}
                    onRevert={act.onRevertSessionPlan}
                    {...shared}
                />
            )}
            {e.ruleProposal && (
                <Change
                    card={RuleProposalCard}
                    proposal={e.ruleProposal}
                    stateOf={ruleProposalStateOf}
                    revertOf={ruleProposalRevertOf}
                    onConfirm={act.onConfirmRuleProposal}
                    onDismiss={act.onDismissRuleProposal}
                    onRevert={act.onRevertRuleProposal}
                    {...shared}
                />
            )}
        </>
    );
};
