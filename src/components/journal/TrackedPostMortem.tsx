/**
 * What August measured after a trade was logged: the path of the price, the best and worst point, the exit, and what
 * follows from it. Shown only for a trade that was tracked. Without a result it says why: still open, waiting, running
 * or failed.
 */

import React from 'react';
import type { LoggedTrade } from '../../types';
import { phtStamp } from '../../utils/timezone';
import { DiagnosisSection } from './trackedTrade/DiagnosisSection';
import { MeasuredNumbers } from './trackedTrade/MeasuredNumbers';
import { PathSection, Sequence } from './trackedTrade/PathAndSequence';
import { useTrackedRecord } from './trackedTrade/useTrackedRecord';

interface TrackedPostMortemProps {
    trade: LoggedTrade;
    username?: string;
    modelIdToName: Record<string, string>;
    /** When the trade also has an older note called "Post-mortem", this one gets another title. */
    title?: string;
}

const TrackedPostMortem: React.FC<TrackedPostMortemProps> = ({ trade, username, modelIdToName, title = 'Post-mortem' }) => {
    const state = useTrackedRecord(trade.id, username);

    if (state.phase === 'loading' || state.phase === 'none') return null;
    if (state.phase === 'error') {
        return (
            <section className="mt-10" data-testid="tracked-post-mortem-error">
                <h3 className="text-ui-base font-semibold tracking-tight text-zinc-100">Tracked record</h3>
                <p className="mt-2 text-ui-dense text-zinc-300/80">
                    The tracked record could not be read: {state.message}. Nothing was changed by this view.
                </p>
            </section>
        );
    }

    const { position, diagnosis, problems } = state;
    return (
        <section className="mt-10" data-testid="tracked-post-mortem">
            <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
                <h3 className="text-ui-base font-semibold tracking-tight text-zinc-100">{title}</h3>
                <span className="text-ui-2xs first-letter:uppercase text-zinc-600">tracked by the harness</span>
            </div>
            <p className="mt-1 font-figure text-ui-2xs first-letter:uppercase text-zinc-500" data-testid="tracked-post-mortem-when">
                {position.closedAt ? `closed ${phtStamp(position.closedAt)}` : `opened ${phtStamp(position.openedAt)}`}
                {diagnosis?.model ? ` · ${modelIdToName[diagnosis.model] ?? diagnosis.model}` : ''}
                {diagnosis?.tentative && !diagnosis.refusal ? ' · tentative' : ''}
            </p>
            {problems.length > 0 && (
                <p className="mt-2 text-ui-2xs text-zinc-300/80">
                    Part of this record could not be read: {problems.join('; ')}.
                </p>
            )}
            <MeasuredNumbers position={position} />
            <PathSection position={position} />
            <Sequence position={position} diagnosis={diagnosis} />
            <DiagnosisSection record={state} />

            <div className="mt-8 border-t border-hairline pt-6" data-testid="tracked-linked-skills">
                <h4 className="text-ui-sm font-semibold text-zinc-200">Skills citing this trade</h4>
                <p className="mt-2 max-w-2xl text-ui-caption leading-relaxed text-zinc-500">
                    No skill cites this trade yet. A tentative skill is minted only after three independent outcomes on the same
                    setup — different trades, non-overlapping holding windows, and not the same setup on the same day.
                </p>
                <p className="mt-3 text-ui-2xs leading-relaxed text-zinc-600">
                    The model writes the prose; the path, R, excursions and gaps beside it are measured by the app from closed 5m
                    candles. A tentative skill is context, never an enforcement.
                </p>
            </div>
        </section>
    );
};

export default React.memo(TrackedPostMortem);
