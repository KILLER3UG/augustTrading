import React from 'react';
import { TradeAnalysis } from '../../types';
import { buildConfidenceTimeline, classifyAvoidBasis, confirmationTrigger, ConfidenceStep } from '../../utils/avoidReason';
import { explainNoTrade } from '../../utils/analysisUtils';
import { toneClass } from '../../utils/runStatus';
import Disclosure from '../shared/Disclosure';

/**
 * "Better to wait" — the calm protection card that replaced the rose "Why
 * Avoid?" block. A no-trade verdict is the desk protecting the trader, not an
 * alarm, so it reads in ink: one plain sentence, two or three short reasons
 * (hard blockers first, then confidence downgrades), the trigger that would
 * make the setup valid, and — when the host can arm one — a quiet "Watch for
 * pullback" control. The confidence timeline folds under a disclosure.
 */

const dotTone = (tone: ConfidenceStep['tone']): string => {
    if (tone === 'blocked') return toneClass('negative', 'dot');
    if (tone === 'warning') return 'bg-zinc-300';
    if (tone === 'good') return toneClass('positive', 'dot');
    return 'bg-zinc-600';
};

/** The most reasons the card lists before it stops — a fourth reason is the
 *  wall of text the redesign removed. */
export const BETTER_TO_WAIT_MAX_REASONS = 3;

/** The card's words, computed once: a one-sentence verdict and up to three
 *  reasons, hard blockers before downgrades. Pure, so the copy is testable. */
export const betterToWaitSummary = (analysis: TradeAnalysis): { verdict: string; reasons: string[]; hard: boolean } => {
    const basis = classifyAvoidBasis(analysis);
    const reasons = [...basis.hard, ...basis.downgrades]
        .map(item => item.text.trim())
        .filter((text, i, all) => text.length > 0 && all.indexOf(text) === i)
        .slice(0, BETTER_TO_WAIT_MAX_REASONS);
    const hard = basis.hard.length > 0;
    const verdict = hard
        ? 'Better to wait — this setup is not safe to enter right now.'
        : reasons.length > 0
            ? 'Better to wait — the setup may still work, but it is not confirmed yet.'
            : explainNoTrade(analysis);
    return { verdict, reasons, hard };
};

export const WhyAvoidPanel: React.FC<{
    analysis: TradeAnalysis;
    /** Arms a price watch at the confirmation level. Absent ⇒ no button. */
    onWatchLevel?: (trigger: { text: string; level?: string }) => void;
}> = ({ analysis, onWatchLevel }) => {
    const { verdict, reasons } = betterToWaitSummary(analysis);
    // The card renders the Invalidation line directly below this panel, so
    // the "Would be valid if" line only adds sources the user cannot already
    // see (entry timing, gate insights).
    const trigger = confirmationTrigger(analysis, { skipInvalidationSource: true });
    const steps = buildConfidenceTimeline(analysis);
    const showTimeline = steps.length > 1;

    return (
        <div className="rounded-lg border border-hairline bg-surface-panel/50 px-3 py-2.5" data-testid="better-to-wait-card">
            <div className="text-ui-xs font-medium text-zinc-500">Why no trade · better to wait</div>
            <p className="mt-1 text-ui-base leading-6 text-zinc-200" data-testid="better-to-wait-verdict">{verdict}</p>

            {reasons.length > 0 && (
                <ul className="mt-1.5 space-y-1" data-testid="better-to-wait-reasons">
                    {reasons.map(text => (
                        <li key={text} className="flex items-start gap-2 text-ui-sm leading-5 text-zinc-400">
                            <span aria-hidden="true" className="mt-2 h-1 w-1 shrink-0 rounded-full bg-zinc-600" />
                            <span className="min-w-0">{text}</span>
                        </li>
                    ))}
                </ul>
            )}

            {trigger && (
                <p className="mt-2 text-ui-sm leading-5 text-zinc-400">
                    <span className="text-zinc-500">Would be valid if </span>
                    {trigger.text}
                    {trigger.level ? ` — at ${trigger.level}` : ''}.
                </p>
            )}

            {trigger && onWatchLevel && (
                <button
                    type="button"
                    data-testid="better-to-wait-watch"
                    onClick={() => onWatchLevel(trigger)}
                    className="mt-2 inline-flex h-7 items-center rounded-control border border-hairline bg-surface-panel/50 px-2.5 text-ui-sm text-zinc-300 transition-colors hover:bg-zinc-800 hover:text-zinc-100"
                >
                    Watch for pullback
                </button>
            )}

            {showTimeline && (
                <Disclosure
                    testId="better-to-wait-timeline"
                    className="mt-2 border-t border-hairline pt-1.5"
                    summaryClassName="cursor-pointer text-ui-xs text-zinc-500 hover:text-zinc-300"
                    bodyClassName="mt-1"
                    label="How confidence changed"
                    summary="How confidence changed"
                >
                    <ol className="space-y-1">
                        {steps.map((step, index) => (
                            <li key={`${step.label}-${index}`} className="flex items-start gap-2 text-ui-sm leading-5">
                                <span className={`mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full ${dotTone(step.tone)}`} />
                                <span className="min-w-0">
                                    <span className="text-zinc-500">{step.label}: </span>
                                    <span className="line-clamp-2 text-zinc-300" title={step.value}>{step.value}</span>
                                </span>
                            </li>
                        ))}
                    </ol>
                </Disclosure>
            )}
        </div>
    );
};

/**
 * "Wait for confirmation" — for setups that are still a valid watch (Low /
 * Medium, or an explicit wait recommendation). Shows the exact trigger that
 * would make the setup tradeable instead of treating uncertainty as Avoid.
 */
export const WaitForConfirmationBanner: React.FC<{ analysis: TradeAnalysis }> = ({ analysis }) => {
    const trigger = confirmationTrigger(analysis, { skipInvalidationSource: true });
    if (!trigger) return null;
    return (
        <div className="rounded-lg border border-hairline bg-surface-panel/50 px-3 py-2">
            <div className="text-ui-xs font-semibold uppercase tracking-widest text-zinc-200">Wait for confirmation</div>
            <p className="mt-1 text-ui-base leading-6 text-zinc-300">
                This setup is a watch, not a no-trade. Enter when {trigger.text}
                {trigger.level ? ` (${trigger.level})` : ''}.
            </p>
        </div>
    );
};
