/**
 * TradeProposalMath — the proposal card's numbers, split out of
 * TradeProposalCard as a pure move:
 *
 *  - `proposalRiskReward` is the ONE risk/reward reading (pill, bar, grid).
 *  - `RiskRewardBar` draws it as a proportional rose/emerald bar.
 *  - `ProposalLevelTiles` are Entry / Stop Loss / Target, hover-to-spotlight.
 *  - `ProposalMetricsGrid` is the pro row (Net R:R / Risk $ / Size / Liq).
 *  - `HarnessMathDrawer` is the foldable math line with the full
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
import { TONE, toneClass } from '../../../utils/runStatus';
import {
    formatProposalLeverage,
    formatProposalPct,
    formatProposalQty,
    formatProposalR,
    formatProposalUsd,
    formatRiskRewardLabels,
    riskRewardSplit,
} from '../../../utils/proposalFormatCore';

/** Which plan level a hovered or focused tile names — the chart spotlights
 *  the matching line. `null` clears the spotlight. */
export type ProposalHighlightLevel = 'entry' | 'stop' | 'tp' | null;

/**
 * The ONE risk/reward reading the card shows in three places (the header
 * pill, the bar, the Details grid). Harness math wins when it exists — it is
 * the net-of-fees figure the journal row will carry — and the trader's own
 * sizing basis fills in when it does not. Deriving it once is what keeps the
 * bar's dollars and the grid's dollars from ever disagreeing.
 */
export const proposalRiskReward = (
    proposal: Pick<TradeProposal, 'math'>,
    rr: number,
    size: ContractSize | null,
): { riskUsd: number | null; rewardR: number; isNet: boolean } => {
    const net = proposal.math?.netRewardR;
    const isNet = net != null && Number.isFinite(net);
    const rewardR = isNet ? (net as number) : rr;
    const riskUsd = proposal.math?.riskUsd != null
        ? proposal.math.riskUsd
        : size && hasSizingBasis(size)
            ? (size.riskAmountUsd > 0 ? size.riskAmountUsd : size.equityUsd * (size.riskPercent / 100))
            : null;
    return { riskUsd, rewardR, isNet };
};

/** The proportional Risk-to-Reward bar with its two plain labels. Rose is the
 *  stop, emerald the target — the only two hues the card is allowed. */
export const RiskRewardBar: React.FC<{ riskUsd: number | null; rewardR: number }> = ({ riskUsd, rewardR }) => {
    const { riskPct, rewardPct } = riskRewardSplit(rewardR);
    const labels = formatRiskRewardLabels(riskUsd, rewardR);
    return (
        <div className="mt-2.5" data-testid="proposal-rr-bar">
            <div
                className="flex h-1 w-full overflow-hidden rounded-full bg-zinc-800"
                role="img"
                aria-label={`Risk ${riskPct}% of the range, reward ${rewardPct}%`}
            >
                <span data-testid="proposal-rr-risk" className={`h-full ${TONE.negative.dot} opacity-45`} style={{ width: `${riskPct}%` }} />
                {rewardPct > 0 && (
                    <span data-testid="proposal-rr-reward" className={`h-full ${TONE.positive.dot} opacity-45`} style={{ width: `${rewardPct}%` }} />
                )}
            </div>
            <div className="mt-1.5 flex items-center justify-between gap-2 font-figure text-ui-xs tabular-nums">
                <span className={riskUsd === null ? 'text-zinc-500' : toneClass('negative', 'softText')}>{labels.risk}</span>
                <span className={toneClass('positive', 'softText')}>{labels.reward}</span>
            </div>
        </div>
    );
};

/** Entry · Stop Loss · Target as three hoverable tiles. Hover or focus names
 *  the level to the host, which spotlights the same line on the chart; the
 *  tiles do nothing else, so they are focusable groups, not buttons. */
export const ProposalLevelTiles: React.FC<{
    proposal: Pick<TradeProposal, 'entry' | 'stopLoss' | 'takeProfits'>;
    onHighlightLevel?: (level: ProposalHighlightLevel) => void;
}> = ({ proposal, onHighlightLevel }) => {
    const tiles: Array<{ level: Exclude<ProposalHighlightLevel, null>; label: string; value: string; tone: string }> = [
        { level: 'entry', label: 'Entry', value: String(proposal.entry), tone: 'text-august' },
        { level: 'stop', label: 'Stop Loss', value: String(proposal.stopLoss), tone: 'text-zinc-500' },
        { level: 'tp', label: 'Target', value: proposal.takeProfits.join(' / ') || '—', tone: 'text-zinc-500' },
    ];
    const clear = (): void => onHighlightLevel?.(null);
    return (
        <div className="mt-2.5 grid grid-cols-3 gap-4" data-testid="proposal-level-tiles">
            {tiles.map(t => (
                <div
                    key={t.level}
                    role="group"
                    tabIndex={onHighlightLevel ? 0 : undefined}
                    aria-label={`${t.label} ${t.value}`}
                    data-testid={`proposal-level-${t.level}`}
                    onMouseEnter={() => onHighlightLevel?.(t.level)}
                    onFocus={() => onHighlightLevel?.(t.level)}
                    onMouseLeave={clear}
                    onBlur={clear}
                    className="-mx-2 min-w-0 rounded-control px-2 py-1 transition-colors duration-150 hover:bg-white/[0.05] focus-visible:bg-white/[0.05]"
                >
                    <div className={`text-ui-xs ${t.tone}`}>{t.label}</div>
                    <div className="truncate font-figure text-ui-caption font-medium tabular-nums text-zinc-100" title={t.value}>{t.value}</div>
                </div>
            ))}
        </div>
    );
};

interface ProposalMetricsGridProps {
    proposal: TradeProposal;
    rr: number;
    size: ContractSize | null;
    equityBasis: EquityBasis;
    liquidated: LiquidationBuffer | null;
    lev: number;
}

/** The pro row inside "Details & math": Net R:R / Risk $ / Size / Liq Buffer. */
export const ProposalMetricsGrid: React.FC<ProposalMetricsGridProps> = ({
    proposal, rr, size, equityBasis, liquidated, lev,
}) => {
    const { riskUsd } = proposalRiskReward(proposal, rr, size);
    return (
        <div className="grid grid-cols-4 gap-2 rounded-control border border-hairline bg-surface-page px-2.5 py-1.5 font-figure text-ui-2xs tabular-nums">
            <div>
                <div className="text-zinc-500">Net R:R</div>
                <div className="font-medium text-zinc-200">
                    {proposal.math?.netRewardR != null
                        ? formatProposalR(proposal.math.netRewardR)
                        : rr > 0
                            ? `${fmtRiskReward(rr, rr >= 1 ? 1 : 2)}`
                            : '—'}
                </div>
            </div>
            <div>
                <div className="text-zinc-500">Risk $</div>
                <div className="font-medium text-zinc-200">{riskUsd != null ? formatProposalUsd(riskUsd) : '—'}</div>
                <div
                    className="mt-0.5 truncate text-ui-2xs text-zinc-600"
                    data-testid="proposal-equity-basis"
                    title={formatEquityBasisCaption(equityBasis)}
                >
                    {formatEquityBasisTag(equityBasis)}
                </div>
            </div>
            <div data-testid="proposal-size">
                <div className="text-zinc-500">Size</div>
                <div className="truncate font-medium text-zinc-200" title={size?.line ?? undefined}>
                    {proposal.math?.qty != null
                        ? `${formatProposalQty(proposal.math.qty)} · ${formatProposalLeverage(proposal.math.leverageNeeded ?? lev)}`
                        : size && hasSizingBasis(size)
                            ? size.line
                            : 'Unset'}
                </div>
            </div>
            <div data-testid="proposal-liq-buffer">
                <div className="text-zinc-500">Liq Buffer</div>
                <div className="truncate font-medium text-zinc-300" title={liquidated?.line ?? undefined}>
                    {liquidated ? formatProposalPct(liquidated.bufferPct) : (proposal.math?.liquidationPrice != null ? `~${proposal.math.liquidationPrice}` : '—')}
                </div>
            </div>
        </div>
    );
};

/** Foldable 1-line math toggle — keeps the proposal card scannable at
 *  a glance while preserving full fee/funding detail on click. */
export const HarnessMathDrawer: React.FC<{ math: PresentTradeMath; liquidated: LiquidationBuffer | null }> = ({ math, liquidated }) => {
    const [mathExpanded, setMathExpanded] = useState(false);
    return (
        <div className="rounded-control border border-hairline bg-surface-page" data-testid="proposal-harness-math">
            <button
                type="button"
                data-testid="proposal-harness-math-toggle"
                aria-expanded={mathExpanded}
                onClick={() => setMathExpanded(v => !v)}
                className="flex h-7 w-full items-center justify-between gap-2 px-2.5 text-left font-figure text-ui-2xs tabular-nums text-zinc-400 transition-colors hover:text-zinc-200"
            >
                <span className="truncate">
                    Math · net {math.netRewardR != null ? formatProposalR(math.netRewardR) : '—'} · break-even {math.breakEvenWinRatePct != null ? formatProposalPct(math.breakEvenWinRatePct) : '—'} · liquidation {liquidated ? formatProposalPct(liquidated.bufferPct) : (math.liquidationPrice != null ? `~${math.liquidationPrice}` : '—')}
                </span>
                <span aria-hidden="true" className="shrink-0 text-zinc-500">{mathExpanded ? '▾' : '▸'}</span>
            </button>
            <div className="motion-collapse-grid" data-open={mathExpanded ? 'true' : 'false'} aria-hidden={!mathExpanded}>
                <div>
                    <div className="space-y-0.5 border-t border-hairline px-2.5 py-2 font-figure text-ui-2xs tabular-nums text-zinc-400">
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
        <p className="font-figure text-ui-2xs text-zinc-500" data-testid="proposal-model-size">
            Model stated:{' '}
            {stated.riskUsd !== undefined && `$${Math.round(stated.riskUsd)} risk`}
            {stated.riskUsd !== undefined && stated.notionalUsd !== undefined && ' · '}
            {stated.notionalUsd !== undefined && `$${Math.round(stated.notionalUsd)} position`}
        </p>
    );
};
