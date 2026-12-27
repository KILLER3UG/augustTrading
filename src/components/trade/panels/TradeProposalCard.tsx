/**
 * A trade plan from the model, for the trader to decide on: track it, trade it on paper or for real, skip it, or ask why.
 * Nothing happens until the trader taps. The host keeps the decision, so it outlives the card.
 */

import React, { useState } from 'react';
import type { PaperReceipt } from '../../../services/paper/paperCore';
import { getCachedPaperAccountView } from '../../../services/paper/PaperBrokerService';
import { formatPaperFillAssumptions, PAPER_EXECUTION_SCOPE } from '../../../services/tracking/paperExecution';
import { csmfRefusalReason, evaluateProposalCsmf } from '../../../services/trade/csmfGateCore';
import { resolveProposalSizingInputs } from '../../../services/trade/equityBaseCore';
import { buildTradePlan, computeRrRatio, proposedTicketSize, type TradeProposal } from '../../../services/trade/proposedTrade';
import { computeProposalLiveDrift } from '../../../services/trade/toolVisualCore';
import { assessProposalStaleness } from '../../../services/trade/tradeDecision';
import { defaultLeverage } from '../../../utils/conversationUtils';
import { getHarnessSettings } from '../../../utils/harnessSettings';
import { computeLiquidationBuffer } from '../../../utils/ticketSize';
import { ApproveButton, ApprovedRow, DeclineForm, useUndoWindow } from '../planCard/PlanActions';
import { ConflictFlags, PlanStatusRow, PlanTitleRow } from '../planCard/PlanHeader';
import { PlanBlockers, PlanCautions, type CautionLine } from '../planCard/PlanNotices';
import { PreEntryDangerStrip } from './PreEntryDangerStrip';
import { AdversaryReview } from './TradeProposalAdversary';
import { TradeProposalCsmfPair } from './TradeProposalCsmfPair';
import { LiveExecuteButton, LiveExecutionDrawer, useLiveExchangeExecution } from './TradeProposalLiveExecution';
import {
    HarnessMathDrawer, ModelStatedSizeLine, ProposalLevelTiles, ProposalMetricsGrid, RiskRewardBar, proposalRiskReward,
    type ProposalHighlightLevel,
} from './TradeProposalMath';
import { PaperExecuteButton, PaperReceiptLine, usePaperExecution } from './TradeProposalPaperExecution';

export { buildPaperOrderFromProposal } from './TradeProposalPaperExecution';
export { TradeProposalLoggedRow, TradeProposalPendingRow } from './TradeProposalCsmfPair';

interface TradeProposalCardProps {
    proposal: TradeProposal;
    /** The message that holds the plan. Its undo time is stored under this id. */
    entryId?: string;
    /** A trade log is connected. Without it there is no approve button. */
    canLog: boolean;
    /** An approval is being saved. */
    awaitingLog?: boolean;
    /** For the suggested size. */
    leverage?: number;
    /** The live price of `symbol`, or null: never another coin's price. */
    getMark?: (symbol: string) => number | null;
    /** In ms. An old plan asks again before it is approved. */
    presentedAt?: number;
    /** Changes after an approval or an undo, to repaint the card. */
    undoTick?: number;
    /** The time to undo is over. The host then shows the "tracked" row instead. */
    onUndoWindowClose?: () => void;
    onApprove: () => void;
    onReject: (reason?: string) => void;
    onAskWhy: () => void;
    /** Take the approval back. */
    onUndo?: () => void;
    /** A caution for a plan from a run that stopped early. It does not block the approval. */
    logNote?: string;
    /** Why the session limits allow no new trade now, such as the daily loss. The trade log refuses for the same
     *  reason. */
    guardBlock?: string | null;
    /** Notes from the session limits that do not block. */
    guardWarnings?: string[];
    /** Read-only mode. */
    planMode?: boolean;
    onUnlockPlanMode?: () => void;
    /** For tests. */
    paperEnabled?: boolean;
    /** For tests. */
    onPaperExecute?: (proposal: TradeProposal) => Promise<PaperReceipt>;
    /** The level under the pointer, to light it up on the chart. Null clears it. */
    onHighlightLevel?: (level: ProposalHighlightLevel) => void;
}

const TradeProposalCard: React.FC<TradeProposalCardProps> = ({
    proposal, entryId, canLog, awaitingLog = false, leverage, logNote,
    guardBlock = null, guardWarnings = [], planMode = false, onUnlockPlanMode,
    paperEnabled, onPaperExecute, onHighlightLevel,
    getMark, presentedAt, undoTick = 0, onUndoWindowClose, onApprove, onReject, onAskWhy, onUndo,
}) => {
    // From the same builder as the trade log's row, so both show the same numbers.
    const plan = proposal.gate ? buildTradePlan(proposal) : null;
    const lev = leverage ?? defaultLeverage();
    const liquidated = computeLiquidationBuffer(String(proposal.entry), String(proposal.stopLoss), lev);
    const settings = getHarnessSettings();
    // A live plan uses only the equity the trader entered, never the paper account's.
    const paperView = getCachedPaperAccountView();
    const paperTicket = proposal.simulated !== false;
    const sizingInputs = resolveProposalSizingInputs({
        paperTicket,
        manualEquityUsd: settings.equityUsd,
        paperEquityUsd: paperView?.equity,
        paperOpenPositions: paperView?.openPositions,
        settingsRiskPercent: settings.riskPercent,
        settingsRiskAmountUsd: settings.riskAmountUsd,
        leverage: lev,
    });
    const csmfVerdict = evaluateProposalCsmf(proposal);
    const csmfRefusal = csmfRefusalReason(csmfVerdict);
    const refused = proposal.gate?.refusal ?? csmfRefusal;
    const size = plan && !refused
        ? proposedTicketSize(proposal, sizingInputs.equityUsd, sizingInputs.leverage, sizingInputs.riskPercent, sizingInputs.riskAmountUsd)
        : null;
    const liveMark = getMark?.(proposal.symbol) ?? null;
    const staleness = assessProposalStaleness({
        entry: proposal.entry,
        stopLoss: proposal.stopLoss,
        mark: liveMark,
        presentedAt: presentedAt ?? null,
    });
    const liveDrift = computeProposalLiveDrift(proposal, liveMark);
    const [staleAcknowledged, setStaleAcknowledged] = useState(false);
    const [rejecting, setRejecting] = useState(false);
    // Open from the start when the second model rejected the plan.
    const [detailsOpen, setDetailsOpen] = useState(
        () => proposal.adversary?.verdict === 'VETO' && !proposal.adversary.overridden);
    void undoTick;
    const undo = useUndoWindow(entryId, onUndoWindowClose);

    const { isPaperEnabled, paperBusy, paperReceipt, handlePaperExecute } = usePaperExecution({
        proposal,
        planMode,
        refused,
        guardBlock,
        riskPercent: settings.riskPercent,
        leverage: lev,
        paperEnabled,
        onPaperExecute,
    });
    const liveExec = useLiveExchangeExecution({
        proposal, planMode, refused, guardBlock,
        equityUsd: settings.equityUsd ?? 0, riskPercent: sizingInputs.riskPercent, leverage: lev, liveMark,
    });

    const rr = computeRrRatio(proposal);
    const { riskUsd, rewardR, isNet } = proposalRiskReward(proposal, rr, size);
    const cautionLines: CautionLine[] = [
        ...(proposal.gate?.warnings ?? []).map((text, i) => ({ key: `gate-${i}`, text })),
        ...(guardBlock ? [] : guardWarnings.map((text, i) => ({ key: `guard-${i}`, text, testId: 'proposal-guard-warning' }))),
        ...(logNote ? [{ key: 'log-note', text: logNote, testId: 'proposal-log-note' }] : []),
    ];
    return (
    <div className="motion-card-enter mt-1 rounded-card border border-hairline bg-surface-panel p-3.5" data-testid="trade-proposal-card">
        <PlanTitleRow proposal={proposal} liveDrift={liveDrift} rewardR={rewardR} isNet={isNet} />
        <PlanStatusRow proposal={proposal} plan={plan} />
        {proposal.conflictFlags && proposal.conflictFlags.length > 0 && <ConflictFlags flags={proposal.conflictFlags} />}
        <RiskRewardBar riskUsd={riskUsd} rewardR={rewardR} />
        <ProposalLevelTiles proposal={proposal} onHighlightLevel={onHighlightLevel} />
        <PlanBlockers
            proposal={proposal}
            liveDrift={liveDrift}
            staleness={staleness}
            staleAcknowledged={staleAcknowledged}
            refused={refused}
            guardBlock={guardBlock}
        />
        {proposal.invalidation && (
            <p className="mt-2 text-ui-dense leading-relaxed text-zinc-400" data-testid="proposal-invalidation">
                <span className="font-figure text-ui-2xs text-zinc-500">Invalidated if </span>
                {proposal.invalidation}
            </p>
        )}
        {proposal.rationale && <p className="mt-1.5 text-ui-dense leading-relaxed text-zinc-400">{proposal.rationale}</p>}
        <TradeProposalCsmfPair
            symbol={proposal.symbol}
            direction={proposal.direction}
            hedgeLeg={proposal.hedgeLeg}
            csmfSignal={proposal.csmfSignal}
            csmfVerdict={csmfVerdict}
            hintShownInBlockers={Boolean(csmfRefusal && !proposal.gate?.refusal)}
        />
        <PlanCautions lines={cautionLines} />
        {proposal.simulated !== false && (
            <p
                data-testid="fill-assumptions"
                className="mt-2 font-figure text-ui-2xs text-zinc-500"
            >
                {formatPaperFillAssumptions(proposal.fillAssumptions)} · {PAPER_EXECUTION_SCOPE}
            </p>
        )}
        <div className="mt-2 border-t border-hairline pt-1.5">
            <button
                type="button"
                data-testid="proposal-details-toggle"
                aria-expanded={detailsOpen}
                onClick={() => setDetailsOpen(v => !v)}
                className="-ml-1.5 inline-flex h-6 items-center gap-1 rounded-control px-1.5 text-ui-xs text-zinc-500 transition-colors hover:bg-zinc-800 hover:text-zinc-200"
            >
                Details &amp; math
                <span aria-hidden="true" className={`transition-transform duration-150 ${detailsOpen ? 'rotate-180' : ''}`}>▾</span>
            </button>
            <div className="motion-collapse-grid" data-open={detailsOpen ? 'true' : 'false'} aria-hidden={!detailsOpen}>
                <div>
                    <div className="space-y-1.5 pt-1.5">
                        <ProposalMetricsGrid proposal={proposal} rr={rr} size={size} equityBasis={sizingInputs.equityBasis} liquidated={liquidated} lev={lev} />
                        {proposal.math && <HarnessMathDrawer math={proposal.math} liquidated={liquidated} />}
                        {proposal.adversary && <AdversaryReview adversary={proposal.adversary} />}
                        <ModelStatedSizeLine rationale={proposal.rationale} />
                    </div>
                </div>
            </div>
        </div>
        {undo ? (
            <ApprovedRow undo={undo} onUndo={onUndo} />
        ) : (
            <div className="mt-2.5">
                <DeclineForm open={rejecting} onClose={() => setRejecting(false)} onReject={onReject} />
                <PreEntryDangerStrip proposal={proposal} riskPercent={sizingInputs.riskPercent} />
                <div className="flex flex-wrap items-center gap-1.5">
                    {canLog && (
                        <ApproveButton
                            planMode={planMode}
                            refused={refused}
                            guardBlock={guardBlock}
                            awaitingLog={awaitingLog}
                            needsStaleConfirm={staleness.stale && !staleAcknowledged}
                            onAcknowledgeStale={() => setStaleAcknowledged(true)}
                            onApprove={onApprove}
                        />
                    )}
                    <PaperExecuteButton
                        planMode={planMode}
                        isPaperEnabled={isPaperEnabled}
                        paperBusy={paperBusy}
                        refused={refused}
                        guardBlock={guardBlock}
                        paperReceipt={paperReceipt}
                        onExecute={handlePaperExecute}
                    />
                    <LiveExecuteButton planMode={planMode} refused={refused} guardBlock={guardBlock} live={liveExec} />
                    {planMode && onUnlockPlanMode && (
                        <button
                            type="button"
                            onClick={onUnlockPlanMode}
                            data-testid="plan-mode-unlock-btn"
                            className="h-7 rounded-control border border-hairline bg-surface-panel/50 px-2.5 text-ui-dense font-medium text-zinc-100 transition-colors hover:bg-zinc-800"
                        >
                            Unlock execution
                        </button>
                    )}
                    <button type="button"
                        onClick={() => setRejecting(v => !v)}
                        disabled={awaitingLog}
                        data-testid="proposal-reject"
                        className="h-7 rounded-control border border-hairline bg-surface-panel/50 px-2.5 text-ui-dense text-zinc-300 transition-colors hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-40">
                        Skip
                    </button>
                    <button type="button"
                        onClick={onAskWhy}
                        disabled={awaitingLog}
                        data-testid="proposal-ask-why"
                        className="h-7 rounded-control px-2.5 text-ui-dense text-zinc-400 transition-colors hover:bg-zinc-800 hover:text-zinc-200 disabled:cursor-not-allowed disabled:opacity-40">
                        Ask why
                    </button>
                    <span className="ml-auto font-figure text-ui-2xs text-zinc-600">
                        nothing is tracked until you say so
                    </span>
                </div>
                {paperReceipt && <PaperReceiptLine receipt={paperReceipt} />}
                <LiveExecutionDrawer live={liveExec} />
            </div>
        )}
    </div>
    );
};

export default TradeProposalCard;
