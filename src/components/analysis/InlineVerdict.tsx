/**
 * InlineVerdict — the decision table a settled verdict leaves behind.
 *
 * This lived inside `AgentsView`, which made the Agents surface the only home that
 * could draw it. The Chart AI panel drew `VerdictAudit` on its own instead, and
 * that component returns null for a plain Long/High verdict carrying no evidence
 * pack or stage ladder — so ONE conversation showed ENTRY/STOP/TARGET/
 * PROBABILITY on one surface and bare prose on the other. That is exactly the
 * split the merged thread exists to close, and the fix is one renderer rather
 * than a second card: the audit stays folded into this component's disclosure,
 * so a home that draws the table cannot draw the forensic block twice.
 */

import React from 'react';

import type { TradeAnalysis } from '../../types/analysis';
import {
    CITATION_TAG_CITED,
    CITATION_TAG_UNCITED,
    citationTagText,
    summarizeLevelCitations,
    type LevelCitationMark,
} from '../../services/trade/levelCitations';
import { fmtPercent } from '../../utils/formatters';
import { fmtRiskReward } from '../../utils/riskReward';
import { shouldSuppressStandAsideLevels } from '../../utils/uiFormatting';
import { ChevronDown } from '../shared/Icons';
import StatusPill, { VerdictReviewPill } from '../ui/StatusPill';
import VerdictAudit, { verdictNeedsAudit } from './VerdictAudit';

/**
 * The provenance tag beside a level. `src:<id>` when the model named a source,
 * `uncited` when it did not — a word, never a colour, because the charter
 * reserves amber for a warning and green/red for direction, and "the model did
 * not say where this number came from" is neither a warning nor a direction.
 * It is a fact about the evidence, and the fact is the whole point: before this
 * tag existed, an unsourced level was pixel-identical to a sourced one.
 */
const LevelTag: React.FC<{ mark: LevelCitationMark }> = ({ mark }) => {
    const cited = mark.state === 'cited';
    return (
        <span
            className={`max-w-[8rem] shrink-0 truncate font-mono text-ui-2xs uppercase tracking-wider ${cited ? 'text-zinc-500' : 'text-zinc-600'}`}
            title={citationTagText(mark)}
            data-testid={cited ? 'level-source-cited' : 'level-source-uncited'}
        >
            {cited ? CITATION_TAG_CITED(mark.sourceId ?? 'unknown') : CITATION_TAG_UNCITED}
        </span>
    );
};

const VerdictLine: React.FC<{
    label: string;
    value: React.ReactNode;
    mark?: LevelCitationMark;
}> = ({ label, value, mark }) => (
    <div className="flex items-baseline justify-between gap-3">
        <span className="font-mono text-ui-xs uppercase tracking-wider text-zinc-500">{label}</span>
        <span className="flex min-w-0 items-baseline gap-1.5 font-mono text-ui-dense font-medium tabular-nums text-zinc-100">
            {/* Keyed by value: a cell the moderator fills or revises
                crossfades. No count-up — an intermediate number is a price
                that never existed. */}
            <span key={typeof value === 'string' || typeof value === 'number' ? String(value) : undefined} className="motion-value truncate">{value}</span>
            {mark && <LevelTag mark={mark} />}
        </span>
    </div>
);

const InlineVerdict: React.FC<{
    analysis?: TradeAnalysis;
}> = ({ analysis }) => {
    const a = analysis;
    if (!a) return null;
    const up = a.direction === 'Long';
    const down = a.direction === 'Short';
    const hideEmptyStandAsideGrid = shouldSuppressStandAsideLevels(a);
    // One call grades the plan, so the three tags and the count cannot disagree.
    const citations = summarizeLevelCitations(
        [
            { kind: 'entry', label: 'entry' },
            { kind: 'stop', label: 'stop' },
            { kind: 'target', label: 'target' },
        ],
        a.levelCitations,
    );
    return (
        <div className="mt-2.5 w-full max-w-lg border-t border-zinc-800/80 pt-2.5"
            data-testid="inline-verdict">
            <div className="mb-2 flex items-center gap-2">
                <StatusPill tone={up ? 'up' : down ? 'down' : 'neutral'} kicker>
                    {a.direction ?? 'No trade'}
                </StatusPill>
                {/* Quarantine. An integrity gate OVERRODE this direction, so
                    the badge to its left is a measurement failure — not a
                    deliberate no-trade. The Journal has always said so and this
                    surface rendered the same plan as a confident Neutral, which
                    is how a truncated plan shipped as a tradeable verdict. Both
                    homes now draw ONE pill, so they cannot drift apart again. */}
                {a.verdictReview && (
                    <VerdictReviewPill reason={a.verdictReview.reason} data-testid="verdict-review" />
                )}
                <span className="truncate text-ui-caption font-semibold text-zinc-100" title={a.coinName ?? 'setup'}>{a.coinName ?? 'setup'}</span>
                {a.rrRatio && (
                    <span className="rounded-control border border-hairline bg-white/[0.04] px-1.5 py-0.5 font-mono text-ui-xs font-medium text-zinc-300">
                        {fmtRiskReward(a.rrRatio, 1)} R:R
                    </span>
                )}
                {/* Confidence carries a LABEL, like every other value on this
                    card — an unlabelled `MEDIUM` in mono gray is an affordance
                    that says nothing about what it is. */}
                {a.confidence && (
                    <span className="ml-auto flex items-baseline gap-1.5">
                        <span className="font-mono text-ui-xs uppercase tracking-wider text-zinc-500">confidence</span>
                        <span className="font-mono text-ui-dense font-medium tabular-nums text-zinc-100">{a.confidence}</span>
                    </span>
                )}
            </div>
            {hideEmptyStandAsideGrid ? (
                <div
                    data-testid="verdict-stand-aside"
                    className="flex items-center justify-between gap-3 rounded-control border border-hairline bg-white/[0.02] px-2.5 py-2 text-ui-dense text-zinc-400"
                >
                    <span>Standing aside — no entry levels set</span>
                    {typeof a.probability === 'number' && (
                        <span className="shrink-0 font-mono text-ui-xs tabular-nums text-zinc-500">
                            {fmtPercent(a.probability, 0)}
                        </span>
                    )}
                </div>
            ) : (
                <>
                    <div className="grid grid-cols-2 gap-x-4 gap-y-1.5 rounded-control border border-hairline bg-white/[0.02] p-2.5">
                        <VerdictLine label="entry" value={a.entryPoints?.[0]?.price ?? '—'} mark={citations.byKind.entry} />
                        <VerdictLine label="stop" value={a.stopLoss ?? '—'} mark={citations.byKind.stop} />
                        <VerdictLine label="target" value={a.takeProfit?.[0]?.price ?? '—'} mark={citations.byKind.target} />
                        {typeof a.probability === 'number' && <VerdictLine label="probability" value={fmtPercent(a.probability, 0)} />}
                    </div>
                    {/* The rate, not just the rows: three tags say this plan is unsourced,
                        the count says HOW OFTEN that happens. Rendered only when the model
                        declared at least one citation — with none declared, the three tags
                        already carry the whole message, and a second "0 of 3" would be
                        the same measurement drawn twice. */}
                    {citations.declared > 0 && (
                        <p className="mt-1 font-mono text-ui-2xs text-zinc-600" data-testid="level-citation-count">
                            sources named for {citations.cited} of {citations.total} levels
                            {citations.uncited > 0 ? ` · ${citations.uncited} uncited` : ''}
                        </p>
                    )}
                </>
            )}
            {/* Progressive disclosure for the audit — rendered ONLY when the
                verdict actually needs explaining (a decline or a watch). An
                always-on shell whose body returns null is a control that opens
                to nothing. */}
            {verdictNeedsAudit(a) && (
                <details className="group/audit mt-2" open>
                    <summary className="flex cursor-pointer select-none items-center gap-1.5 py-1 text-ui-sm font-semibold text-zinc-500 transition-colors hover:text-zinc-300 list-none">
                        <ChevronDown className="h-3 w-3 transition-transform group-open/audit:rotate-180" aria-hidden="true" />
                        <span>Inspect evidence & gate</span>
                    </summary>
                    <div className="mt-1.5 border-t border-zinc-800/60 pt-1.5">
                        <VerdictAudit
                            analysis={a}
                            className="mt-1"
                        />
                    </div>
                </details>
            )}
        </div>
    );
};

export default InlineVerdict;
