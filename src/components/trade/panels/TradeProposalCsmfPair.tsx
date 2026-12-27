/**
 * The second coin that hedges a plan, and the check of the pair. Also the two short rows that stand in for a plan card.
 */
import React from 'react';
import { CheckCircle } from '../../shared/Icons';
import type { CsmfGateResult, CsmfSignalContext, TradeProposalHedge } from '../../../services/trade/csmfGateCore';
import type { TradeProposal } from '../../../services/trade/proposedTrade';
import { toneClass } from '../../../utils/runStatus';

interface TradeProposalCsmfPairProps {
    symbol: string;
    direction: 'Long' | 'Short';
    hedgeLeg?: TradeProposalHedge;
    csmfSignal?: CsmfSignalContext;
    csmfVerdict: CsmfGateResult | null;
    /** The card already says it above. */
    hintShownInBlockers: boolean;
}

export const TradeProposalCsmfPair: React.FC<TradeProposalCsmfPairProps> = ({
    symbol,
    direction,
    hedgeLeg,
    csmfSignal,
    csmfVerdict,
    hintShownInBlockers,
}) => {
    if (!hedgeLeg && !csmfSignal) return null;
    const gateOk = csmfVerdict ? csmfVerdict.ok : true;
    const rankVal = csmfSignal?.rankInTop30 ?? csmfSignal?.rank_in_top30;
    const carryVal = csmfSignal?.expectedCarryAnnPct;
    const shareVal = hedgeLeg?.notionalShare;

    return (
        <div
            data-testid="proposal-hedge-pair"
            className={`mt-2 rounded-control border px-2.5 py-2 ${gateOk ? 'border-hairline bg-surface-page/80' : `${toneClass('negative', 'border')} ${toneClass('negative', 'surface')}`}`}
        >
            <div className="flex flex-wrap items-center justify-between gap-1.5">
                <span className="font-figure text-ui-2xs text-zinc-400">
                    Market-neutral pair{csmfSignal?.engine ? ` · ${csmfSignal.engine}` : ''}
                    {typeof rankVal === 'number' && Number.isFinite(rankVal) ? ` · #${rankVal}/30` : ''}
                </span>
                {csmfVerdict && (
                    <span
                        data-testid="proposal-csmf-gate-badge"
                        className={`rounded-badge px-1.5 py-0.5 font-figure text-ui-2xs font-medium ${gateOk ? `${toneClass('positive', 'surface')} ${toneClass('positive', 'softText')}` : `${toneClass('negative', 'surface')} ${toneClass('negative', 'softText')}`}`}
                    >
                        {gateOk ? 'CSMF Gate: Aligned' : `CSMF Gate: ${csmfVerdict.errorCode}`}
                    </span>
                )}
            </div>
            <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 font-figure text-ui-xs text-zinc-200">
                {hedgeLeg && (
                    <>
                        <span>
                            Primary: <strong>{direction} {symbol}</strong>
                        </span>
                        <span>
                            Hedge: <strong>{hedgeLeg.direction} {hedgeLeg.symbol}</strong>
                        </span>
                        {typeof shareVal === 'number' && Number.isFinite(shareVal) && (
                            <span className="text-zinc-400">
                                Hedge share {(shareVal * 100).toFixed(0)}%
                            </span>
                        )}
                    </>
                )}
                {typeof carryVal === 'number' && Number.isFinite(carryVal) && (
                    <span className="text-zinc-400">
                        Carry {carryVal >= 0 ? '+' : ''}{carryVal.toFixed(1)}% APR
                    </span>
                )}
            </div>
            {csmfVerdict && !csmfVerdict.ok && csmfVerdict.repairHint && !hintShownInBlockers && (
                <p className={`mt-1 text-ui-xs ${toneClass('negative', 'softText')}`}>
                    {csmfVerdict.repairHint}
                </p>
            )}
        </div>
    );
};

/** Replaces the card of an approved plan, so it cannot be approved again. */
export const TradeProposalLoggedRow: React.FC = () => (
    <p className="mt-1 flex flex-wrap items-center gap-1.5 text-ui-xs font-semibold first-letter:uppercase text-zinc-300"
        data-testid="proposal-logged-row">
        <CheckCircle className="h-3 w-3 shrink-0" aria-hidden="true" />
        <span
            data-testid="simulated-badge"
            className="rounded-badge border border-hairline bg-zinc-800 px-1.5 py-0.5 font-figure text-ui-2xs text-zinc-300"
        >
            Simulated
        </span>
        <span>✓ Approved — tracking this simulated trade; nothing executed on any exchange.</span>
    </p>
);

/** Shown while the answer is still being written. The card itself comes under the finished answer. */
export const TradeProposalPendingRow: React.FC<{ proposal: Pick<TradeProposal, 'symbol' | 'direction'> }> = ({ proposal }) => (
    <p className="flex items-center gap-1.5 text-ui-dense leading-5 text-zinc-500" data-testid="proposal-pending-row">
        <CheckCircle className="h-3 w-3 shrink-0 text-zinc-600" aria-hidden="true" />
        <span className="min-w-0 truncate">
            Plan ready · <span className="font-figure text-zinc-400">{proposal.symbol}</span> {proposal.direction} — shown under the answer when the turn finishes
        </span>
    </p>
);
