/** What happens when the trader answers a proposal of the model: a setting, a strategy, a session plan, a rule, a correction
 *  or a trade. Each answer is written the same way as the trader's own change on that screen. */

import { useCallback, useEffect, type MutableRefObject } from 'react';
import type { LoggedTrade } from '../types';
import {
    confirmSettlementCorrection, dismissSettlementCorrection, type SettlementCorrectionProposal,
} from '../services/trade/settlementCorrection';
import { confirmTradeAction, dismissTradeAction, type TradeActionProposal } from '../services/trade/tradeActionProposal';
import {
    confirmAiSettingChange, dismissAiSettingChange, markAiSettingRevertWindow, aiSettingRevertOf,
    clearAiSettingRevertWindow, formatAiSettingAppliedForModel, formatAiSettingRevertedForModel,
    setHybridIntelligenceMirror, type AiSettingProposal,
} from '../services/trade/aiSettingProposal';
import {
    confirmStrategyActivation, dismissStrategyActivation, markStrategyRevertWindow, strategyRevertOf,
    clearStrategyRevertWindow, formatStrategyActivationAppliedForModel, formatStrategyActivationRevertedForModel,
    restorePendingStrategyActivation, type StrategyActivationProposal,
} from '../services/trade/strategyActivation';
import {
    confirmSessionPlan, dismissSessionPlan, revertSessionPlan, markSessionPlanRevertWindow, sessionPlanRevertOf,
    formatSessionPlanAppliedForModel, formatSessionPlanRevertedForModel, readActiveSessionPlan,
    type SessionPlanProposal,
} from '../services/trade/sessionPlan';
import {
    confirmRuleProposal, dismissRuleProposal, revertRuleProposal, markRuleRevertWindow, ruleProposalRevertOf,
    formatRuleAppliedForModel, formatRuleRevertedForModel, pruneExpiredRules, type RuleProposal,
} from '../services/learning/candidateRuleLoop';
import { setStrategyStatus, type StrategyStatus } from '../services/learning/strategyStore';
import * as chatStore from '../services/trade/chatStore';
import * as levelWatch from '../services/trade/levelWatchService';
import type { useToastActions } from '../components/shared/Toast';
import type { UseTradeJournalActionsResult } from './useTradeJournalActions';
import { getActiveUsername } from '../utils/activeUser';
import { harnessTurn } from '../utils/harnessMarks';
import { saveHarnessSettings } from '../utils/harnessSettings';

type JournalWriters = Pick<
    UseTradeJournalActionsResult,
    'handleDeleteTrades' | 'handleUpdateTradeOutcome' | 'handleUpdateTradePnL' | 'handleUpdateTradeEntry'
>;

export interface ProposalHandlersArgs extends JournalWriters {
    loggedTrades: LoggedTrade[];
    loggedTradesRef: MutableRefObject<LoggedTrade[]>;
    activeUsernameRef: MutableRefObject<string | null>;
    setIsHybridIntelligenceEnabled: (enabled: boolean) => void;
    toast: ReturnType<typeof useToastActions>;
}

export const useProposalHandlers = ({
    loggedTrades, loggedTradesRef, activeUsernameRef, setIsHybridIntelligenceEnabled, toast,
    handleDeleteTrades, handleUpdateTradeOutcome, handleUpdateTradePnL, handleUpdateTradeEntry,
}: ProposalHandlersArgs) => {
    const currentUser = (): string => activeUsernameRef.current || getActiveUsername();

    const applySettlementCorrection = useCallback((proposal: SettlementCorrectionProposal): void => {
        if (proposal.outcome !== undefined) handleUpdateTradeOutcome(proposal.tradeId, proposal.outcome);
        if (proposal.pnlAmount !== undefined || proposal.pnlPercent !== undefined) {
            handleUpdateTradePnL(proposal.tradeId, { pnlAmount: proposal.pnlAmount, pnlPercent: proposal.pnlPercent });
        }
        if (proposal.correctedEntry !== undefined) handleUpdateTradeEntry(proposal.tradeId, proposal.correctedEntry);
    }, [handleUpdateTradeOutcome, handleUpdateTradePnL, handleUpdateTradeEntry]);

    /** Moves the levels August watches, or stops the watch. */
    const applyTradeAction = useCallback((proposal: TradeActionProposal): void => {
        if (proposal.kind === 'close') {
            levelWatch.disarm(proposal.planId);
            return;
        }
        const plan = levelWatch.getArmedPlans().find(p => p.planId === proposal.planId);
        if (!plan) return;
        levelWatch.arm({
            ...plan,
            ...(proposal.entry !== undefined ? { entry: proposal.entry } : {}),
            ...(proposal.stopLoss !== undefined ? { stopLoss: proposal.stopLoss } : {}),
            ...(proposal.takeProfits !== undefined ? { takeProfits: proposal.takeProfits } : {}),
        }, null);
    }, []);

    const handleConfirmSettlementCorrection = useCallback((proposal: SettlementCorrectionProposal): void => {
        if (confirmSettlementCorrection(proposal.tradeId)) applySettlementCorrection(proposal);
    }, [applySettlementCorrection]);
    const handleDismissSettlementCorrection = useCallback((proposal: SettlementCorrectionProposal): void => {
        dismissSettlementCorrection(proposal.tradeId);
    }, []);
    /** Deletes the row. A card that was already answered cannot do it. */
    const handleVoidSettlementCorrection = useCallback((proposal: SettlementCorrectionProposal): void => {
        if (dismissSettlementCorrection(proposal.tradeId)) handleDeleteTrades([proposal.tradeId]);
    }, [handleDeleteTrades]);

    const handleConfirmTradeAction = useCallback((proposal: TradeActionProposal): void => {
        if (confirmTradeAction(proposal.planId)) applyTradeAction(proposal);
    }, [applyTradeAction]);
    const handleDismissTradeAction = useCallback((proposal: TradeActionProposal): void => {
        dismissTradeAction(proposal.planId);
    }, []);

    const handleConfirmAiSettingChange = useCallback((proposal: AiSettingProposal, sessionId?: string): void => {
        // False for an old card whose proposal was replaced by a newer one.
        if (!confirmAiSettingChange(proposal.target, proposal.id)) return;
        if (proposal.target === 'hybridIntelligence') {
            setHybridIntelligenceMirror(proposal.proposedValue);
            setIsHybridIntelligenceEnabled(proposal.proposedValue);
        } else {
            saveHarnessSettings({ deskToolsEnabled: proposal.proposedValue });
        }
        markAiSettingRevertWindow(proposal.id, proposal.currentValue, Date.now(), proposal.target);
        chatStore.queueHarnessSignal(formatAiSettingAppliedForModel(proposal), sessionId);
    }, [setIsHybridIntelligenceEnabled]);

    const handleDismissAiSettingChange = useCallback((proposal: AiSettingProposal): void => {
        dismissAiSettingChange(proposal.target, proposal.id);
    }, []);

    const handleRevertAiSettingChange = useCallback((proposal: AiSettingProposal, sessionId?: string): void => {
        const revert = aiSettingRevertOf(proposal.id);
        if (!revert) return;
        if (proposal.target === 'hybridIntelligence') {
            setHybridIntelligenceMirror(revert.previousValue);
            setIsHybridIntelligenceEnabled(revert.previousValue);
        } else {
            saveHarnessSettings({ deskToolsEnabled: revert.previousValue });
        }
        clearAiSettingRevertWindow(proposal.id);
        chatStore.queueHarnessSignal(formatAiSettingRevertedForModel(proposal), sessionId);
    }, [setIsHybridIntelligenceEnabled]);

    const handleConfirmStrategyActivation = useCallback((proposal: StrategyActivationProposal, sessionId?: string): void => {
        if (!confirmStrategyActivation(proposal.slug, proposal.id)) return;
        // The model hears about the change only after it is saved.
        void setStrategyStatus(proposal.slug, proposal.proposedStatus).then(ok => {
            if (ok) {
                markStrategyRevertWindow(proposal.id, proposal.currentStatus);
                chatStore.queueHarnessSignal(formatStrategyActivationAppliedForModel(proposal), sessionId);
            } else {
                // The card comes back, so that the trader can try again.
                restorePendingStrategyActivation(proposal);
                toast.error('The strategy change did not land', `The notebook refused the write for "${proposal.slug}" — check the strategies folder.`);
                chatStore.queueHarnessSignal(harnessTurn(
                    `[STRATEGY CHANGE FAILED — the app, not the trader] The trader confirmed the ${proposal.action} of plan "${proposal.slug}", but the notebook write was refused — the plan's status is UNCHANGED. Do not treat the plan as ${proposal.proposedStatus}; the trader may retry the card.`,
                ), sessionId);
            }
        });
    }, [toast]);

    const handleDismissStrategyActivation = useCallback((proposal: StrategyActivationProposal): void => {
        dismissStrategyActivation(proposal.slug, proposal.id);
    }, []);

    const handleRevertStrategyActivation = useCallback((proposal: StrategyActivationProposal, sessionId?: string): void => {
        const window = strategyRevertOf(proposal.id);
        if (!window) return;
        void setStrategyStatus(proposal.slug, window.previousStatus as StrategyStatus).then(ok => {
            if (ok) {
                clearStrategyRevertWindow(proposal.id);
                chatStore.queueHarnessSignal(formatStrategyActivationRevertedForModel(proposal, window.previousStatus), sessionId);
            } else {
                toast.error('The strategy revert did not land', `The notebook refused the write for "${proposal.slug}" — the card keeps its revert window.`);
            }
        });
    }, [toast]);

    const handleConfirmSessionPlan = useCallback((proposal: SessionPlanProposal, sessionId?: string): void => {
        const username = currentUser();
        // Read before the change, for the revert.
        const previous = readActiveSessionPlan(username);
        const active = confirmSessionPlan(proposal.id, proposal.dateKey, username);
        if (!active) return;
        markSessionPlanRevertWindow(proposal.id, previous);
        chatStore.queueHarnessSignal(formatSessionPlanAppliedForModel(active), sessionId);
    }, []);

    const handleDismissSessionPlan = useCallback((proposal: SessionPlanProposal): void => {
        dismissSessionPlan(proposal.id, currentUser());
    }, []);

    const handleRevertSessionPlan = useCallback((proposal: SessionPlanProposal, sessionId?: string): void => {
        const window = sessionPlanRevertOf(proposal.id);
        if (!window) return;
        const restored = revertSessionPlan(proposal.id, currentUser());
        chatStore.queueHarnessSignal(formatSessionPlanRevertedForModel(restored ?? proposal), sessionId);
    }, []);

    const handleConfirmRuleProposal = useCallback((proposal: RuleProposal, sessionId?: string): void => {
        const rule = confirmRuleProposal(proposal.id, loggedTradesRef.current?.length ?? 0, currentUser());
        if (!rule) return;
        markRuleRevertWindow(proposal.id, undefined);
        chatStore.queueHarnessSignal(formatRuleAppliedForModel(rule), sessionId);
    }, []);

    const handleDismissRuleProposal = useCallback((proposal: RuleProposal): void => {
        dismissRuleProposal(proposal.id, currentUser());
    }, []);

    const handleRevertRuleProposal = useCallback((proposal: RuleProposal, sessionId?: string): void => {
        const window = ruleProposalRevertOf(proposal.id);
        if (!window) return;
        const restored = revertRuleProposal(proposal.id, currentUser());
        if (restored) chatStore.queueHarnessSignal(formatRuleRevertedForModel(restored), sessionId);
    }, []);

    useEffect(() => {
        // A rule ends after a number of trades, so check on each new one.
        pruneExpiredRules(getActiveUsername(), loggedTrades.length);
    }, [loggedTrades.length]);

    return {
        handleConfirmSettlementCorrection, handleDismissSettlementCorrection, handleVoidSettlementCorrection,
        handleConfirmTradeAction, handleDismissTradeAction, handleConfirmAiSettingChange,
        handleDismissAiSettingChange, handleRevertAiSettingChange, handleConfirmStrategyActivation,
        handleDismissStrategyActivation, handleRevertStrategyActivation, handleConfirmSessionPlan,
        handleDismissSessionPlan, handleRevertSessionPlan, handleConfirmRuleProposal,
        handleDismissRuleProposal, handleRevertRuleProposal,
    };
};
