import React, { useState } from 'react';
import type { TradePlan, TradeProposal } from '../../../services/trade/proposedTrade';
import type { computeProposalLiveDrift } from '../../../services/trade/toolVisualCore';
import { formatProposalR } from '../../../utils/proposalFormatCore';
import { toneClass } from '../../../utils/runStatus';
import { humanizeSkillTitle } from '../../../utils/uiFormatting';
import { AdversaryVerdict } from '../panels/TradeProposalAdversary';

/** In plain words, for someone who does not know what "long" means. A skill's name comes first. */
export const proposalSetupLabel = (proposal: Pick<TradeProposal, 'direction' | 'skillSlug'>): string =>
    proposal.skillSlug
        ? humanizeSkillTitle('', proposal.skillSlug)
        : proposal.direction === 'Long' ? 'Plan to buy' : 'Plan to sell';

/** The coin, the direction, how far the price has moved, and the reward for the risk. */
export const PlanTitleRow: React.FC<{
    proposal: TradeProposal;
    liveDrift: ReturnType<typeof computeProposalLiveDrift>;
    rewardR: number;
    /** Fees and funding are taken off. */
    isNet: boolean;
}> = ({ proposal, liveDrift, rewardR, isNet }) => (
    <div className="flex flex-wrap items-center gap-2">
        <span className="font-figure text-ui-sm font-semibold text-zinc-100">{proposal.symbol}</span>
        <span
            data-testid="proposal-direction"
            className={`rounded-badge px-1.5 py-0.5 text-ui-xs font-semibold ${proposal.direction === 'Long' ? `${toneClass('positive', 'surface')} ${toneClass('positive')}` : `${toneClass('negative', 'surface')} ${toneClass('negative')}`}`}
        >
            {proposal.direction}
        </span>
        <span className="min-w-0 truncate text-ui-sm text-zinc-400" data-testid="proposal-setup-label">{proposalSetupLabel(proposal)}</span>
        {liveDrift && (
            <span
                data-testid="proposal-live-drift"
                className={`rounded-badge border px-1.5 py-0.5 font-figure text-ui-2xs tabular-nums ${
                    liveDrift.slBreached
                        ? `${toneClass('negative', 'border')} ${toneClass('negative', 'surface')} ${toneClass('negative', 'softText')}`
                        : liveDrift.favorable
                            ? `border-hairline ${toneClass('positive')}`
                            : 'border-hairline text-zinc-400'
                }`}
            >
                {liveDrift.driftLabel}
            </span>
        )}
        {rewardR > 0 && (
            <span
                data-testid="proposal-rr-pill"
                title={isNet ? 'Net of fees and funding (harness math)' : 'Planned reward to the first target'}
                className="ml-auto rounded-badge border border-hairline bg-zinc-800 px-1.5 py-0.5 font-figure text-ui-xs font-medium tabular-nums text-zinc-200"
            >
                {formatProposalR(rewardR)}
            </span>
        )}
    </div>
);

/** Small facts about the plan. `plan` is null until the market check answers. */
export const PlanStatusRow: React.FC<{ proposal: TradeProposal; plan: TradePlan | null }> = ({ proposal, plan }) => {
    const statusLineItems: Array<{ key: string; node: React.ReactNode }> = [];
    if (proposal.simulated !== false) {
        statusLineItems.push({
            key: 'simulated',
            node: (
                <span data-testid="simulated-badge">
                    Simulated
                </span>
            ),
        });
    }
    if (proposal.skillSlug) {
        statusLineItems.push({
            key: 'playbook',
            node: (
                <span data-testid="proposal-playbook-chip">
                    Playbook: {humanizeSkillTitle('', proposal.skillSlug)}
                </span>
            ),
        });
    }
    if (proposal.adversary) {
        statusLineItems.push({
            key: 'adversary',
            node: <AdversaryVerdict adversary={proposal.adversary} />,
        });
    }
    if (proposal.conflictFlags !== undefined && proposal.conflictFlags.length === 0) {
        statusLineItems.push({
            key: 'sensor',
            node: (
                <span data-testid="proposal-conflict-sensor">
                    Sensor clear
                </span>
            ),
        });
    }
    return (
        <div className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 font-figure text-ui-2xs text-zinc-500">
            {statusLineItems.map((item, i) => (
                <React.Fragment key={item.key}>
                    {i > 0 && <span aria-hidden="true" className="text-zinc-700">·</span>}
                    {item.node}
                </React.Fragment>
            ))}
            {plan ? (
                <span className="ml-auto first-letter:uppercase" data-testid="proposal-confidence">
                    {plan.probability}% · {plan.confidence} confidence
                </span>
            ) : (
                <span className="ml-auto first-letter:uppercase text-zinc-600" data-testid="proposal-gate-pending">
                    gate: checking…
                </span>
            )}
        </div>
    );
};

/** What five checks found against the plan. Open from the start when there are two or more. */
export const ConflictFlags: React.FC<{ flags: NonNullable<TradeProposal['conflictFlags']> }> = ({ flags }) => {
    const [open, setOpen] = useState(() => flags.length >= 2);
    return (
        <div
            data-testid="proposal-conflict-sensor"
            className="mt-1.5 rounded-control border border-hairline bg-surface-page px-2 py-1"
        >
            <button
                type="button"
                aria-expanded={open}
                onClick={() => setOpen(v => !v)}
                className="flex min-h-6 w-full cursor-pointer items-center justify-between gap-2 text-left font-figure text-ui-2xs first-letter:uppercase text-zinc-300"
            >
                <span className={flags.length >= 2 ? toneClass('negative') : 'text-zinc-300'}>
                    {flags.length === 1
                        ? '1 caution flag'
                        : `${flags.length} conflict flags · adversary engaged`}
                </span>
                <span className="shrink-0 text-zinc-500">
                    5-check sensor {open ? '▾' : '▸'}
                </span>
            </button>
            <div className="motion-collapse-grid" data-open={open ? 'true' : 'false'} aria-hidden={!open}>
                <div>
                    <ul className="mt-1 space-y-0.5 border-t border-hairline pt-1">
                        {flags.map((f, idx) => (
                            <li key={`${f.id}-${idx}`} className="text-ui-2xs leading-4 text-zinc-400">
                                <span className={f.severity === 'high' ? `font-medium ${toneClass('negative')}` : 'font-medium text-zinc-200'}>
                                    {f.label}:
                                </span>{' '}
                                {f.detail}
                            </li>
                        ))}
                    </ul>
                </div>
            </div>
        </div>
    );
};
