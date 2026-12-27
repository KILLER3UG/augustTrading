/**
 * Everything the trader can answer on a card in the chat. The model only proposes: nothing is written before the trader
 * answers. The object is passed down whole to the chat, so a new card needs a change only here and in the chat.
 */

import { useMemo } from 'react';
import type { AiSettingProposal } from '../services/trade/aiSettingProposal';
import type { TradeProposal } from '../services/trade/proposedTrade';
import type { RiskChangeProposal } from '../services/trade/riskChangeProposal';
import type { SessionPlanProposal } from '../services/trade/sessionPlan';
import type { SettlementCorrectionProposal } from '../services/trade/settlementCorrection';
import type { StrategyActivationProposal } from '../services/trade/strategyActivation';
import type { TradeActionProposal } from '../services/trade/tradeActionProposal';
import type { RuleProposal } from '../services/learning/tradeRules/ruleProposals';
import { useApprovalHandlers, type ApprovalHandlersArgs } from './useApprovalHandlers';
import { useProposalHandlers, type ProposalHandlersArgs } from './useProposalHandlers';
import { useRiskChangeHandlers } from './useRiskChangeHandlers';

export interface DecisionCardHandlers {
    /** The id of the journal row, or false when nothing was logged. */
    onLogProposedTrade: (proposal: TradeProposal, sessionId?: string) => Promise<string | false>;
    /** False when the answer was not saved. */
    onRejectProposedTrade: (proposal: TradeProposal, reason?: string) => boolean;
    onUndoApproval: (decision: { rowId: string; planId?: string; entryId: string; sessionId?: string }) => void;
    /** For each proposal, the trader can confirm it, dismiss it, or put the old value back for a short time. */
    onConfirmRiskChange: (proposal: RiskChangeProposal, sessionId?: string) => void | Promise<void>;
    onDismissRiskChange: (proposal: RiskChangeProposal) => void;
    onRevertRiskChange: (proposal: RiskChangeProposal, sessionId?: string) => void | Promise<void>;
    onConfirmAiSettingChange: (proposal: AiSettingProposal, sessionId?: string) => void;
    onDismissAiSettingChange: (proposal: AiSettingProposal) => void;
    onRevertAiSettingChange: (proposal: AiSettingProposal, sessionId?: string) => void;
    onConfirmStrategyActivation: (proposal: StrategyActivationProposal, sessionId?: string) => void;
    onDismissStrategyActivation: (proposal: StrategyActivationProposal) => void;
    onRevertStrategyActivation: (proposal: StrategyActivationProposal, sessionId?: string) => void;
    onConfirmSessionPlan: (proposal: SessionPlanProposal, sessionId?: string) => void;
    onDismissSessionPlan: (proposal: SessionPlanProposal) => void;
    onRevertSessionPlan: (proposal: SessionPlanProposal, sessionId?: string) => void;
    onConfirmRuleProposal: (proposal: RuleProposal, sessionId?: string) => void;
    onDismissRuleProposal: (proposal: RuleProposal) => void;
    onRevertRuleProposal: (proposal: RuleProposal, sessionId?: string) => void;
    onConfirmSettlementCorrection: (proposal: SettlementCorrectionProposal) => void;
    onDismissSettlementCorrection: (proposal: SettlementCorrectionProposal) => void;
    /** Deletes the trade and does not correct it. */
    onVoidSettlementCorrection: (proposal: SettlementCorrectionProposal) => void;
    onConfirmTradeAction: (proposal: TradeActionProposal) => void;
    onDismissTradeAction: (proposal: TradeActionProposal) => void;
}

export const useDecisionCardHandlers = (args: ApprovalHandlersArgs & ProposalHandlersArgs): DecisionCardHandlers => {
    const { handleLogProposedTrade, handleRejectProposedTrade, handleUndoApproval } = useApprovalHandlers(args);
    const { handleConfirmRiskChange, handleDismissRiskChange, handleRevertRiskChange } = useRiskChangeHandlers(args.toast);
    const {
        handleConfirmSettlementCorrection, handleDismissSettlementCorrection, handleVoidSettlementCorrection,
        handleConfirmTradeAction, handleDismissTradeAction,
        handleConfirmAiSettingChange, handleDismissAiSettingChange, handleRevertAiSettingChange,
        handleConfirmStrategyActivation, handleDismissStrategyActivation, handleRevertStrategyActivation,
        handleConfirmSessionPlan, handleDismissSessionPlan, handleRevertSessionPlan,
        handleConfirmRuleProposal, handleDismissRuleProposal, handleRevertRuleProposal,
    } = useProposalHandlers(args);

    return useMemo<DecisionCardHandlers>(() => ({
        onLogProposedTrade: handleLogProposedTrade,
        onRejectProposedTrade: handleRejectProposedTrade,
        onUndoApproval: handleUndoApproval,
        onConfirmRiskChange: handleConfirmRiskChange,
        onDismissRiskChange: handleDismissRiskChange,
        onRevertRiskChange: handleRevertRiskChange,
        onConfirmAiSettingChange: handleConfirmAiSettingChange,
        onDismissAiSettingChange: handleDismissAiSettingChange,
        onRevertAiSettingChange: handleRevertAiSettingChange,
        onConfirmStrategyActivation: handleConfirmStrategyActivation,
        onDismissStrategyActivation: handleDismissStrategyActivation,
        onRevertStrategyActivation: handleRevertStrategyActivation,
        onConfirmSessionPlan: handleConfirmSessionPlan,
        onDismissSessionPlan: handleDismissSessionPlan,
        onRevertSessionPlan: handleRevertSessionPlan,
        onConfirmRuleProposal: handleConfirmRuleProposal,
        onDismissRuleProposal: handleDismissRuleProposal,
        onRevertRuleProposal: handleRevertRuleProposal,
        onConfirmSettlementCorrection: handleConfirmSettlementCorrection,
        onDismissSettlementCorrection: handleDismissSettlementCorrection,
        onVoidSettlementCorrection: handleVoidSettlementCorrection,
        onConfirmTradeAction: handleConfirmTradeAction,
        onDismissTradeAction: handleDismissTradeAction,
    }), [
        handleLogProposedTrade, handleRejectProposedTrade, handleUndoApproval,
        handleConfirmRiskChange, handleDismissRiskChange, handleRevertRiskChange,
        handleConfirmAiSettingChange, handleDismissAiSettingChange, handleRevertAiSettingChange,
        handleConfirmStrategyActivation, handleDismissStrategyActivation, handleRevertStrategyActivation,
        handleConfirmSessionPlan, handleDismissSessionPlan, handleRevertSessionPlan,
        handleConfirmRuleProposal, handleDismissRuleProposal, handleRevertRuleProposal,
        handleConfirmSettlementCorrection, handleDismissSettlementCorrection, handleVoidSettlementCorrection,
        handleConfirmTradeAction, handleDismissTradeAction,
    ]);
};
