/**
 * The table of a finished analysis: entry, stop, target, probability. Chat and dock both use it. The full check is
 * inside, behind a fold.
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
import { parsePrice } from '../../utils/parsePrice';
import { planRuler } from '../../utils/planRuler';
import { describeLevelDistance, formatLevel } from '../../utils/verdictLevels';
import { ChevronDown } from '../shared/Icons';
import StatusPill, { VerdictReviewPill } from '../ui/StatusPill';
import PlanRulerBar from './PlanRulerBar';
import VerdictAudit, { verdictNeedsAudit } from './VerdictAudit';

/**
 * `src:<id>` when the model named a source for the level, `uncited` when not. Always a word and no colour, because it
 * is neither a warning nor a direction.
 */
const LevelTag: React.FC<{ mark: LevelCitationMark }> = ({ mark }) => {
    const cited = mark.state === 'cited';
    return (
        <span
            className={`max-w-[8rem] shrink-0 truncate font-figure text-ui-2xs first-letter:uppercase ${cited ? 'text-zinc-500' : 'text-zinc-600'}`}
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
    /** The level's distance from entry, when the plan supports one. */
    distance?: string | null;
}> = ({ label, value, mark, distance }) => (
    <div className="flex items-baseline justify-between gap-3">
        <span className="font-figure text-ui-xs first-letter:uppercase text-zinc-500">{label}</span>
        <span className="flex min-w-0 items-baseline gap-1.5 font-figure text-ui-dense font-medium tabular-nums text-zinc-100">
            {/* A new value fades in. It doesn't count up, because the numbers in between never existed. */}
            <span key={typeof value === 'string' || typeof value === 'number' ? String(value) : undefined} className="motion-value min-w-0 break-words text-right">{value}</span>
            {distance && <span className="shrink-0 text-ui-xs font-normal text-zinc-500" data-testid="level-distance">{distance}</span>}
            {mark && <LevelTag mark={mark} />}
        </span>
    </div>
);

/** The first level hugs the axis's left end, the last its right. */
const ALIGN = ['items-start text-left', 'items-center text-center', 'items-end text-right'] as const;

/** One level under the ruler, in the axis's own order. A worded zone wraps: a
 *  price is never cut off. */
const LevelColumn: React.FC<{
    label: 'entry' | 'stop' | 'target';
    align: string;
    value: string;
    mark?: LevelCitationMark;
    distance?: string | null;
}> = ({ label, align, value, mark, distance }) => (
    <div className={`flex min-w-0 flex-col ${align}`}>
        <span className={`text-ui-xs first-letter:uppercase ${label === 'entry' ? 'text-august' : 'text-zinc-500'}`}>{label}</span>
        <span key={value} className="motion-value max-w-full break-words font-figure text-ui-caption font-medium text-zinc-100">{value}</span>
        {distance && <span className="text-ui-xs text-zinc-500" data-testid="level-distance">{distance}</span>}
        {mark && <LevelTag mark={mark} />}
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
    // Without any source, one line below the table says it instead of three tags.
    const noneCited = citations.cited === 0;
    const tagFor = (kind: 'entry' | 'stop' | 'target'): LevelCitationMark | undefined =>
        noneCited ? undefined : citations.byKind[kind];
    const distanceTo = (level: string | undefined, kind: 'stop' | 'target'): string | null =>
        describeLevelDistance(a.direction, parsePrice(a.entryPoints?.[0]?.price ?? ''), parsePrice(level ?? ''), kind);
    const levelFixes = a.levelsCorrected && Array.isArray(a.levelFixes) ? a.levelFixes.filter((fix) => typeof fix === 'string') : [];
    const stop = a.stopLoss;
    const target = a.takeProfit?.[0]?.price;
    const ruler = planRuler(a.direction, parsePrice(a.entryPoints?.[0]?.price ?? ''), parsePrice(stop ?? ''), parsePrice(target ?? ''));
    const levels = {
        entry: { value: formatLevel(a.entryPoints?.[0]?.price), distance: null },
        stop: { value: formatLevel(stop), distance: distanceTo(stop, 'stop') },
        target: { value: formatLevel(target), distance: distanceTo(target, 'target') },
    };
    return (
        <div className="mt-3 w-full max-w-lg"
            data-testid="inline-verdict">
            <div className="mb-2 flex items-center gap-2">
                <StatusPill tone={up ? 'up' : down ? 'down' : 'neutral'} kicker>
                    {a.direction ?? 'No trade'}
                </StatusPill>
                {/* The answer couldn't be trusted, so this "Neutral" isn't an opinion. The journal shows the same mark. */}
                {a.verdictReview && (
                    <VerdictReviewPill reason={a.verdictReview.reason} data-testid="verdict-review" />
                )}
                <span className="truncate text-ui-caption font-semibold text-zinc-100" title={a.coinName ?? 'setup'}>{a.coinName ?? 'setup'}</span>
                {a.rrRatio !== undefined && a.rrRatio > 0 && (
                    <span className="rounded-control border border-hairline bg-white/[0.04] px-1.5 py-0.5 font-figure text-ui-xs font-medium text-zinc-300">
                        {fmtRiskReward(a.rrRatio, 1)} R:R
                    </span>
                )}
                {/* With its name, like every other value. */}
                {a.confidence && (
                    <span className="ml-auto flex items-baseline gap-1.5">
                        <span className="font-figure text-ui-xs first-letter:uppercase text-zinc-500">confidence</span>
                        <span className="font-figure text-ui-dense font-medium tabular-nums text-zinc-100">{a.confidence}</span>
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
                        <span className="shrink-0 font-figure text-ui-xs tabular-nums text-zinc-500">
                            {fmtPercent(a.probability, 0)}
                        </span>
                    )}
                </div>
            ) : (
                <>
                    <div className="rounded-card border border-hairline bg-surface-panel p-3.5">
                        {ruler ? (
                            <>
                                <PlanRulerBar ruler={ruler} label={`${a.direction} plan to scale${a.rrRatio ? `, ${fmtRiskReward(a.rrRatio, 1)} reward to risk` : ''}`} />
                                <div className="mt-2 grid grid-cols-3 gap-3">
                                    {ruler.order.map((kind, at) => (
                                        <LevelColumn key={kind} label={kind} align={ALIGN[at]} mark={tagFor(kind)} {...levels[kind]} />
                                    ))}
                                </div>
                            </>
                        ) : (
                            // One level per line: in two columns a tag or
                            // "wrong side" squeezed the price until it was cut.
                            <div className="grid gap-y-1.5" data-testid="verdict-levels-list">
                                <VerdictLine label="entry" mark={tagFor('entry')} {...levels.entry} />
                                <VerdictLine label="stop" mark={tagFor('stop')} {...levels.stop} />
                                <VerdictLine label="target" mark={tagFor('target')} {...levels.target} />
                            </div>
                        )}
                        {typeof a.probability === 'number' && (
                            <div className="mt-2.5 border-t border-hairline pt-2">
                                <VerdictLine label="probability" value={fmtPercent(a.probability, 0)} />
                            </div>
                        )}
                    </div>
                    {/* Says that a level was on the wrong side of the entry and was moved, so it isn't the model's number. */}
                    {levelFixes.length > 0 && (
                        <div className="mt-1.5 text-ui-xs text-zinc-300" data-testid="verdict-levels-corrected">
                            <p>Level check found a problem in the model&apos;s plan:</p>
                            {levelFixes.map((fix) => <p key={fix} className="text-zinc-400">{fix}</p>)}
                        </div>
                    )}
                    {/* Always there: how many levels have a source, or that none has. */}
                    <p className="mt-1.5 text-ui-xs text-zinc-500" data-testid={noneCited ? 'level-source-uncited' : 'level-citation-count'}>
                        {noneCited
                            ? 'No source named for these levels. Check them on the chart.'
                            : `Sources named for ${citations.cited} of ${citations.total} levels`}
                    </p>
                </>
            )}
            {/* Only when there is something to explain. */}
            {verdictNeedsAudit(a) && (
                <details className="group/audit mt-2" open>
                    <summary className="flex cursor-pointer select-none items-center gap-1.5 py-1 text-ui-sm font-semibold text-zinc-500 transition-colors hover:text-zinc-300 list-none">
                        <ChevronDown className="h-3 w-3 transition-transform group-open/audit:rotate-180" aria-hidden="true" />
                        <span>Inspect evidence & gate</span>
                    </summary>
                    <div className="mt-1.5 border-t border-hairline pt-1.5">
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
