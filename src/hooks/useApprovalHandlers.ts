import { useCallback, type MutableRefObject } from 'react';
import type { useConfirmDialog } from '../components/shared/ConfirmDialog';
import type { useToastActions } from '../components/shared/Toast';
import * as chatStore from '../services/trade/chatStore';
import * as levelWatch from '../services/trade/levelWatchService';
import { ensureStamp } from '../services/trade/proposalGate';
import { buildProposedTradeMessage, type TradeProposal } from '../services/trade/proposedTrade';
import {
    clearApprovalReceipt, formatApprovalReceiptForModel, formatApprovalUndoneForModel, hasApprovalReceipt,
    markApprovalReceipt, recordTraderDecline,
} from '../services/trade/tradeDecision';
import { applyDailyStanddownLatch, assessSession, guardEnforcement } from '../services/validation/SessionGuardService';
import { MessageRole, TradeOutcome, type LoggedTrade, type Message } from '../types';
import { getHarnessSettings, getSessionGuardConfig } from '../utils/harnessSettings';
import type { UseTradeJournalActionsResult } from './useTradeJournalActions';
import type { useTradeLogging } from './useTradeLogging';

export interface ApprovalHandlersArgs {
    messages: Message[];
    updateMessages: (updater: (prev: Message[]) => Message[]) => void;
    loggedTrades: LoggedTrade[];
    /** The rows as they are now, for a check that runs after a wait. */
    liveLoggedTradesRef: MutableRefObject<LoggedTrade[]>;
    trackProposedTrade: ReturnType<typeof useTradeLogging>['trackProposedTrade'];
    handleDeleteTrades: UseTradeJournalActionsResult['handleDeleteTrades'];
    confirmDialog: ReturnType<typeof useConfirmDialog>['confirm'];
    toast: ReturnType<typeof useToastActions>;
}

/** What happens when the trader tracks, skips or takes back a plan. */
export const useApprovalHandlers = ({
    messages, updateMessages, loggedTrades, liveLoggedTradesRef, trackProposedTrade, handleDeleteTrades, confirmDialog, toast,
}: ApprovalHandlersArgs) => {
    /** Logs the plan and starts tracking it. Returns the id of its row, or false when nothing was logged. */
    const handleLogProposedTrade = useCallback(async (proposal: TradeProposal, sessionId?: string): Promise<string | false> => {
        // The card shows without waiting for the market check, but the row needs its probability limit.
        const gate = await ensureStamp(proposal, loggedTrades);
        const stamped: TradeProposal = { ...proposal, gate };
        if (gate.refusal) {
            // The button is off for such a plan, but an old card can still get here.
            toast.error('Plan refused by the gate', gate.refusal);
            return false;
        }

        // The session limits, checked on the rows as they are now. A trade may have closed while the trader was asked, and
        // reached the daily loss.
        const sessionGuard = () => {
            const config = getSessionGuardConfig();
            const verdict = assessSession(liveLoggedTradesRef.current ?? loggedTrades, getHarnessSettings().equityUsd, config);
            return guardEnforcement(applyDailyStanddownLatch(verdict, config));
        };
        const refusedByGuard = (block: string | null): boolean => {
            if (block) toast.error('The session guard refuses a new trade', block);
            return !!block;
        };

        if (gate.status === 'unavailable' && !await confirmDialog({
            title: 'The gate could not be checked',
            message: `${gate.reason}. Logging now records this plan UNCAPPED, stamped gate:unavailable — its probability is NOT measured against fresh data.`,
            confirmLabel: 'Log without gate check',
            destructive: true,
        })) return false;

        const lookedNothingUp = messages.some(m =>
            m.proposal?.planId === proposal.planId && (m.liveToolEvents?.desk ?? '').includes('NOTHING LOOKED UP'));
        if (lookedNothingUp && !await confirmDialog({
            title: 'This plan was not checked against the tape',
            message: 'The Full analysis called no market tool before presenting this plan. Logging it records numbers the model did not look up. Log it anyway?',
            confirmLabel: 'Log unverified plan',
            destructive: true,
        })) return false;

        // One plan has one row, also when it is shown in two places.
        const isDuplicate = !!stamped.planId
            && (loggedTrades.some(t => t.planId === stamped.planId) || messages.some(m => m.planId === stamped.planId));
        if (isDuplicate) {
            const pending = messages.find(m => m.planId === stamped.planId && m.outcome === TradeOutcome.PENDING);
            if (!pending) return loggedTrades.find(t => t.planId === stamped.planId)?.id ?? false;
            // An earlier try may have stopped before the tracker started, so try again. A missing row would be written
            // again, which counts as a new trade.
            const rowExists = liveLoggedTradesRef.current.some(t => t.id === pending.id);
            if (!rowExists && refusedByGuard(sessionGuard().block)) return false;
            const tracked = await trackProposedTrade(pending);
            if (tracked.ok) return pending.id;
            toast.error('Could not track this trade', tracked.error);
            return false;
        }

        const guard = sessionGuard();
        if (refusedByGuard(guard.block)) return false;

        // The newest answer tells which model made the plan.
        const presenting = [...messages].reverse().find(m => m.role === MessageRole.AI && m.modelsUsed);
        const receipt = buildProposedTradeMessage(stamped, `proposed-${Date.now()}`, presenting);
        updateMessages(prev => [...prev, receipt]);
        const tracked = await trackProposedTrade(receipt);
        if (!tracked.ok) {
            // The card stays open, and another tap tries again.
            toast.error('Could not track this trade', tracked.error);
            return false;
        }
        // Tells the model once that the trader approved its plan. The text gives it no right to change the trade.
        if (stamped.planId && !hasApprovalReceipt(stamped.planId)) {
            markApprovalReceipt(stamped.planId);
            chatStore.queueHarnessSignal(formatApprovalReceiptForModel({
                planId: stamped.planId,
                symbol: stamped.symbol,
                direction: stamped.direction,
                entry: stamped.entry,
                stopLoss: stamped.stopLoss,
                takeProfits: stamped.takeProfits,
                rowId: receipt.id,
                watchArmed: levelWatch.getArmedPlans().some(p => p.planId === stamped.planId),
                sessionGuard: guard.warnings.length > 0 ? guard.warnings.join(' ') : 'clear',
            }), sessionId);
        }
        return receipt.id;
    }, [updateMessages, loggedTrades, confirmDialog, messages, trackProposedTrade, toast]);

    /** Records that the trader skipped the plan. False means that it was not saved, and the card stays open. */
    const handleRejectProposedTrade = useCallback((proposal: TradeProposal, reason?: string): boolean => {
        if (recordTraderDecline(proposal, reason)) return true;
        toast.error('Decline not recorded', 'The decline ledger refused the write; the card stays decidable.');
        return false;
    }, [toast]);

    /** Takes back everything the approval did. A trade that already has a result stays. */
    const handleUndoApproval = useCallback(({ rowId, planId, sessionId }: { rowId: string; planId?: string; entryId: string; sessionId?: string }): void => {
        const row = loggedTrades.find(t => t.id === rowId);
        if (row && row.outcome !== TradeOutcome.PENDING) {
            toast.error('Cannot undo', 'This trade has already been settled — the undo window only reverses a pending approval.');
            return;
        }
        handleDeleteTrades([rowId]);
        updateMessages(prev => prev.filter(m => m.id !== rowId));
        if (planId) {
            levelWatch.disarm(planId);
            clearApprovalReceipt(planId);
        }
        chatStore.queueHarnessSignal(formatApprovalUndoneForModel({ planId, rowId }), sessionId);
    }, [loggedTrades, handleDeleteTrades, updateMessages, toast]);

    return { handleLogProposedTrade, handleRejectProposedTrade, handleUndoApproval };
};
