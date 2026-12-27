import React from 'react';
import type { TradeProposal } from '../../../services/trade/proposedTrade';
import type { computeProposalLiveDrift } from '../../../services/trade/toolVisualCore';
import type { assessProposalStaleness } from '../../../services/trade/tradeDecision';
import { fmtPrice } from '../../../utils/formatters';
import { toneClass } from '../../../utils/runStatus';
import Disclosure from '../../shared/Disclosure';

interface PlanBlockersProps {
    proposal: TradeProposal;
    liveDrift: ReturnType<typeof computeProposalLiveDrift>;
    staleness: ReturnType<typeof assessProposalStaleness>;
    staleAcknowledged: boolean;
    /** Why the plan itself cannot be tracked. */
    refused?: string | null;
    /** Why nothing can be tracked in this session, such as the daily loss limit. */
    guardBlock: string | null;
}

/** What the trader must read before approving, in one box with a line for each. */
export const PlanBlockers: React.FC<PlanBlockersProps> = ({ proposal, liveDrift, staleness, staleAcknowledged, refused, guardBlock }) => {
    const gateUnavailable = proposal.gate?.status === 'unavailable' && !refused;
    if (!liveDrift?.slBreached && !refused && !guardBlock && !staleness.stale && !gateUnavailable) return null;
    return (
        <div className="mt-2 space-y-1 rounded-control border border-hairline bg-surface-page px-2.5 py-2" data-testid="proposal-blockers">
            {liveDrift?.slBreached && (
                <p
                    role="alert"
                    data-testid="proposal-sl-breached"
                    className={`text-ui-dense font-medium leading-relaxed ${toneClass('negative', 'softText')}`}
                >
                    Price breached the stop — re-audit before entering{' '}
                    <span className="font-figure tabular-nums">(mark {fmtPrice(liveDrift.markPrice)} vs stop {fmtPrice(proposal.stopLoss)})</span>
                </p>
            )}
            {refused && (
                <p className="text-ui-dense leading-relaxed text-zinc-300" data-testid="proposal-refused">
                    Refused — {refused}
                </p>
            )}
            {guardBlock && (
                <p className="text-ui-dense leading-relaxed text-zinc-300" data-testid="proposal-guard-block">
                    Session guard — {guardBlock}
                </p>
            )}
            {staleness.stale && (
                <div data-testid="proposal-stale">
                    {staleness.reasons.map((r, i) => (
                        <p key={i} className="text-ui-dense leading-relaxed text-zinc-300">{r}</p>
                    ))}
                    {!staleAcknowledged && (
                        <p className="mt-0.5 font-figure text-ui-2xs text-zinc-500">
                            Approving asks for a re-confirm because of this.
                        </p>
                    )}
                </div>
            )}
            {gateUnavailable && (
                <p className="text-ui-dense leading-relaxed text-zinc-300" data-testid="proposal-gate-unavailable">
                    Gate could not be checked ({proposal.gate?.reason}) — approving asks you to confirm, and the row is recorded UNCAPPED.
                </p>
            )}
        </div>
    );
};

export interface CautionLine {
    key: string;
    text: string;
    testId?: string;
}

/** Worth knowing, but none of these stops an approval. The first one shows without a click. */
export const PlanCautions: React.FC<{ lines: CautionLine[] }> = ({ lines }) => {
    if (lines.length === 0) return null;
    return (
        <Disclosure
            testId="proposal-cautions"
            className="mt-2"
            summaryClassName="flex cursor-pointer items-baseline gap-1.5 text-ui-dense leading-relaxed text-zinc-300 hover:text-zinc-100"
            bodyClassName="mt-1 space-y-1 border-l border-hairline pl-2.5 text-ui-dense leading-relaxed text-zinc-400"
            label={`${lines.length} caution${lines.length === 1 ? '' : 's'} about this plan`}
            summary={(
                <>
                    <span className="shrink-0 font-figure text-ui-2xs first-letter:uppercase text-zinc-500">
                        {lines.length} caution{lines.length === 1 ? '' : 's'}
                    </span>
                    <span className="min-w-0 truncate">{lines[0].text}</span>
                </>
            )}
        >
            {lines.map(c => <p key={c.key} data-testid={c.testId}>{c.text}</p>)}
        </Disclosure>
    );
};
