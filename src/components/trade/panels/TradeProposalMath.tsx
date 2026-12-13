/**
 * TradeProposalMath — the proposal card's numbers, split out of
 * TradeProposalCard as a pure move:
 *
 *  - `ProposalLevelsGrid` is the compact 2-row tabular grid (Entry / SL /
 *    TP1-TP2, then Net R:R / Risk $ / Size / Liq Buffer).
 *  - `HarnessMathDrawer` is the foldable HARNESS MATH line with the full
 *    fee/funding detail on click.
 *  - `ModelStatedSizeLine` prints the size the MODEL claimed, kept apart
 *    from the app's own suggestion.
 *
 * Every formatter comes from the canonical precision module
 * (`utils/proposalFormatCore`); this file only lays them out.
 */

import React, { useState } from 'react';
import type { PresentTradeMath, TradeProposal } from '../../../services/trade/proposedTrade';
import { modelStatedSize } from '../../../services/trade/proposedTrade';
import type { EquityBasis } from '../../../services/trade/equityBaseCore';
import { formatEquityBasisCaption, formatEquityBasisTag } from '../../../services/trade/equityBaseCore';
import type { ContractSize, LiquidationBuffer } from '../../../utils/ticketSize';
import { hasSizingBasis } from '../../../utils/ticketSize';
import { fmtRiskReward } from '../../../utils/riskReward';
import { toneClass } from '../../../utils/runStatus';
import {
    formatProposalLeverage,
    formatProposalPct,
    formatProposalQty,
    formatProposalR,
    formatProposalUsd,
} from '../../../utils/proposalFormatCore';

export interface ProposalLevelsGridProps {
    proposal: TradeProposal;
    rr: number;
    size: ContractSize | null;
    equityBasis: EquityBasis;
    liquidated: LiquidationBuffer | null;
    lev: number;
}

/** Compact 2-row tabular grid: Row 1 (Entry / SL / TP1-TP2), Row 2 (Net R:R / Risk $ / Size / Liq Buffer). */
export const ProposalLevelsGrid: React.FC<ProposalLevelsGridProps> = ({
    proposal, rr, size, equityBasis, liquidated, lev,
}) => (
    <div className="mt-2 divide-y divide-white/[0.05] rounded-control border border-hairline bg-white/[0.02] font-mono text-ui-dense tabular-nums">
        <div className="grid grid-cols-3 gap-2 px-2.5 py-2">
            <div>
                <div className="text-ui-2xs uppercase text-zinc-500">Entry</div>
                <div className="font-semibold text-zinc-100">{proposal.entry}</div>
            </div>
            <div>
                <div className="text-ui-2xs uppercase text-zinc-500">SL</div>
                <div className={`font-semibold ${toneClass('negative')}`}>{proposal.stopLoss}</div>
            </div>
            <div>
                <div className="text-ui-2xs uppercase text-zinc-500">TP1 / TP2</div>
                <div className={`font-semibold ${toneClass('positive')}`}>{proposal.takeProfits.join(' / ')}</div>
            </div>
        </div>
        <div className="grid grid-cols-4 gap-2 px-2.5 py-1.5 text-ui-2xs">
            <div>
                <div className="uppercase text-zinc-500">Net R:R</div>
                <div className="font-medium text-zinc-200">
                    {proposal.math?.netRewardR != null
                        ? formatProposalR(proposal.math.netRewardR)
                        : rr > 0
                            ? `${fmtRiskReward(rr, rr >= 1 ? 1 : 2)}`
                            : '—'}
                </div>
            </div>
            <div>
                <div className="uppercase text-zinc-500">Risk $</div>
                <div className="font-medium text-zinc-200">
                    {proposal.math?.riskUsd != null
                        ? formatProposalUsd(proposal.math.riskUsd)
                        : size && hasSizingBasis(size)
                            ? formatProposalUsd(size.riskAmountUsd > 0 ? size.riskAmountUsd : size.equityUsd * (size.riskPercent / 100))
                            : '—'}
                </div>
                <div
                    className="mt-0.5 truncate text-ui-2xs text-zinc-600"
                    data-testid="proposal-equity-basis"
                    title={formatEquityBasisCaption(equityBasis)}
                >
                    {formatEquityBasisTag(equityBasis)}
                </div>
            </div>
            <div data-testid="proposal-size">
                <div className="uppercase text-zinc-500">Size</div>
                <div className="truncate font-medium text-zinc-200" title={size?.line ?? undefined}>
                    {proposal.math?.qty != null
                        ? `${formatProposalQty(proposal.math.qty)} · ${formatProposalLeverage(proposal.math.leverageNeeded ?? lev)}`
                        : size && hasSizingBasis(size)
                            ? size.line
                            : 'Unset'}
                </div>
            </div>
            <div data-testid="proposal-liq-buffer">
                <div className="uppercase text-zinc-500">Liq Buffer</div>
                <div className="truncate font-medium text-zinc-300" title={liquidated?.line ?? undefined}>
                    {liquidated ? formatProposalPct(liquidated.bufferPct) : (proposal.math?.liquidationPrice != null ? `~${proposal.math.liquidationPrice}` : '—')}
                </div>
            </div>
        </div>
    </div>
);

/** Foldable 1-line HARNESS MATH toggle — keeps the proposal card scannable at
 *  a glance while preserving full fee/funding detail on click. */
export const HarnessMathDrawer: React.FC<{ math: PresentTradeMath; liquidated: LiquidationBuffer | null }> = ({ math, liquidated }) => {
    const [mathExpanded, setMathExpanded] = useState(false);
    return (
        <div className="mt-1.5 rounded-control border border-hairline bg-white/[0.02]" data-testid="proposal-harness-math">
            <button
                type="button"
                data-testid="proposal-harness-math-toggle"
                aria-expanded={mathExpanded}
                onClick={() => setMathExpanded(v => !v)}
                className="flex h-7 w-full items-center justify-between gap-2 px-2.5 text-left font-mono text-ui-2xs tabular-nums text-zinc-400 transition-colors hover:text-zinc-200"
            >
                <span className="truncate">
                    HARNESS MATH · Net {math.netRewardR != null ? formatProposalR(math.netRewardR) : '—'} · BE {math.breakEvenWinRatePct != null ? formatProposalPct(math.breakEvenWinRatePct) : '—'} · Liq {liquidated ? formatProposalPct(liquidated.bufferPct) : (math.liquidationPrice != null ? `~${math.liquidationPrice}` : '—')}
                </span>
                <span aria-hidden="true" className="shrink-0 text-zinc-500">{mathExpanded ? '▾' : '▸'}</span>
            </button>
            <div className="motion-collapse-grid" data-open={mathExpanded ? 'true' : 'false'} aria-hidden={!mathExpanded}>
                <div>
                    <div className="space-y-0.5 border-t border-hairline px-2.5 py-2 font-mono text-ui-2xs tabular-nums text-zinc-400">
                        <div className="text-zinc-200">
                            gross {math.grossRatio}:1 · net {math.netRewardR ?? '—'}R · break-even {math.breakEvenWinRatePct ?? '—'}%
                        </div>
                        <div>
                            risk ${math.riskUsd ?? '—'} → qty {math.qty ?? '—'} @ {math.leverageNeeded ?? '—'}x · notional ${math.notionalUsd ?? '—'} · liq ~{math.liquidationPrice ?? '—'}
                        </div>
                        <div className="text-zinc-500">
                            fees {math.costR ?? '—'}R{math.fundingDragR !== null
                                ? ` · funding ${math.fundingDragR >= 0 ? '+' : ''}${math.fundingDragR}R (${math.fundingRate ?? '—'} at ${math.fundingIntervalHours ?? '—'}h)`
                                : ' · funding unavailable'}
                        </div>
                    </div>
                </div>
            </div>
        </div>
    );
};

/** What the MODEL said about size, kept apart from the app's suggestion: the
 *  trader can see the two side by side, and the model's claim never changes
 *  the ticket. Renders nothing when the model stated no dollar figure. */
export const ModelStatedSizeLine: React.FC<{ rationale?: string }> = ({ rationale }) => {
    const stated = modelStatedSize(rationale);
    if (stated.riskUsd === undefined && stated.notionalUsd === undefined) return null;
    return (
        <p className="mt-1.5 font-mono text-ui-2xs text-zinc-500" data-testid="proposal-model-size">
            Model stated:{' '}
            {stated.riskUsd !== undefined && `$${Math.round(stated.riskUsd)} risk`}
            {stated.riskUsd !== undefined && stated.notionalUsd !== undefined && ' · '}
            {stated.notionalUsd !== undefined && `$${Math.round(stated.notionalUsd)} position`}
        </p>
    );
};
