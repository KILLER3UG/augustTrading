import React from 'react';
import type { LiveEntry } from '../../../services/trade/chatStore';
import type { TradeProposal } from '../../../services/trade/proposedTrade';
import { forgetProposalState, proposalStateOf, rememberProposalState } from '../../../services/trade/proposalDisposition';
import { clearUndoWindow, markUndoWindow, undoWindowOf } from '../../../services/trade/tradeDecision';
import type { GuardEnforcement } from '../../../services/validation/SessionGuardService';
import TradeProposalCard from '../panels/TradeProposalCard';
import type { TranscriptRowActions } from './transcriptActions';

/** Uses the plan's own numbers, and asks what would prove it wrong. */
const askWhyPrompt = (p: TradeProposal): string => (
    `Why this trade? Walk me through the ${p.direction.toLowerCase()} on ${p.symbol}`
    + ` at ${p.entry} (stop ${p.stopLoss}, targets ${p.takeProfits.join('/')}).`
    + ` What invalidates it, and what makes this entry worth the risk now?`
);

/** Light up a plan's line on the chart while its tile is hovered. */
const spotlightPlanLevel = (symbol: string, level: 'entry' | 'stop' | 'tp' | null): void => {
    window.dispatchEvent(new CustomEvent('august:chart-plan-spotlight', { detail: { symbol, level } }));
};

/** The trade plan of an answer, with its approve and reject buttons. */
export const PlanCard: React.FC<{
    entry: LiveEntry;
    proposal: TradeProposal;
    act: TranscriptRowActions;
    sessionId?: string;
    /** The session limits. A block turns the approve button off. */
    sessionGuard?: GuardEnforcement;
    planMode: boolean;
    awaitingLog: boolean;
    undoTick: number;
}> = ({ entry: e, proposal, act, sessionId, sessionGuard, planMode, awaitingLog, undoTick }) => {
    const approve = async (): Promise<void> => {
        if (proposalStateOf(e.id) || awaitingLog) return;
        act.setAwaitingLogEntryId(e.id);
        let rowId: string | null;
        try {
            const res = await act.onLogProposedTrade?.(proposal, sessionId);
            rowId = typeof res === 'string' ? res : null;
        } catch {
            rowId = null;
        } finally {
            act.setAwaitingLogEntryId(null);
        }
        if (!rowId) return;
        markUndoWindow(e.id, rowId, proposal.planId);
        rememberProposalState(e.id, 'logged');
        act.bumpProposalTick();
    };

    const reject = (reason?: string): void => {
        if (proposalStateOf(e.id)) return;
        const recorded = act.onRejectProposedTrade ? act.onRejectProposedTrade(proposal, reason) : true;
        if (!recorded) return;
        rememberProposalState(e.id, 'dismissed');
        act.bumpProposalTick();
    };

    const undo = (): void => {
        const approved = undoWindowOf(e.id);
        if (!approved) return;
        clearUndoWindow(e.id);
        act.onUndoApproval?.({ rowId: approved.rowId, planId: approved.planId, entryId: e.id, sessionId });
        forgetProposalState(e.id);
        act.bumpProposalTick();
    };

    return (
        <TradeProposalCard
            proposal={proposal}
            entryId={e.id}
            onHighlightLevel={(level) => spotlightPlanLevel(proposal.symbol, level)}
            canLog={!!act.onLogProposedTrade}
            guardBlock={sessionGuard?.block ?? null}
            guardWarnings={sessionGuard?.warnings ?? []}
            planMode={planMode}
            onUnlockPlanMode={act.onUnlockPlanMode}
            logNote={e.error
                ? 'This plan arrived on a run that stopped before it finished — the rest of the answer never came.'
                : undefined}
            awaitingLog={awaitingLog}
            getMark={act.getMark}
            presentedAt={e.at}
            undoTick={undoTick}
            onUndoWindowClose={act.bumpProposalTick}
            onApprove={approve}
            onReject={reject}
            onAskWhy={() => act.setDraftText?.(askWhyPrompt(proposal))}
            onUndo={undo}
        />
    );
};
