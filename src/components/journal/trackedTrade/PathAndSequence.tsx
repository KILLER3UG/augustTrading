import React from 'react';
import type { TrackedDiagnosis, TrackedPosition } from '../../../types/tracking';
import { toneClass } from '../../../utils/runStatus';
import { phtStamp } from '../../../utils/timezone';
import { EXIT_REASON_WORD, excursionR, signedR, trackedPrice } from '../../../utils/trackingLabels';
import { PricePath } from './PricePath';

const Dot: React.FC<{ className: string; label: string }> = ({ className, label }) => (
    <span className="inline-flex items-baseline gap-1.5">
        <span className={`inline-block h-1.5 w-1.5 shrink-0 rounded-full ${className}`} aria-hidden="true" />
        {label}
    </span>
);

/** The drawn path of the price, with its legend. */
export const PathSection: React.FC<{ position: TrackedPosition }> = ({ position }) => {
    const net = position.exit?.netR ?? null;
    const gapCount = `${position.gaps.length} gap${position.gaps.length === 1 ? '' : 's'}`;
    return (
        <div className="mt-8">
            <div className="flex flex-wrap items-baseline justify-between gap-3">
                <h4 className="text-ui-sm font-semibold text-zinc-200">The path</h4>
                <span className="text-ui-2xs text-zinc-600">
                    {position.timeline.length} stored point{position.timeline.length === 1 ? '' : 's'}
                    {position.timelineDownsampled ? ` · downsampled, ${position.timelinePointsDropped} dropped` : ''}
                    {position.gaps.length > 0 ? ` · ${gapCount}` : ''}
                </span>
            </div>
            <PricePath position={position} />
            <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-ui-2xs text-zinc-500">
                <Dot className="bg-zinc-400" label={`entry ${trackedPrice(position.entry)}`} />
                <Dot className={toneClass('negative', 'dot')} label={`stop ${trackedPrice(position.stop)}`} />
                {position.targets.map((target, i) => (
                    <Dot key={`legend-target-${i}`} className={toneClass('positive', 'dot')} label={`target ${trackedPrice(target)}`} />
                ))}
                <Dot className={toneClass('positive', 'dot')} label={`MFE ${excursionR(position.mfeR)}`} />
                <Dot className={toneClass('negative', 'dot')} label={`MAE ${excursionR(position.maeR)}`} />
                {position.exit && <Dot className="bg-zinc-200" label={net !== null ? `exit ${signedR(net)} net` : 'exit'} />}
                {position.gaps.length > 0 && <Dot className="bg-zinc-300" label={gapCount} />}
            </div>
            <p className="mt-2 text-ui-2xs text-zinc-600">
                Closed 5m closes; the lines are the planned entry, stop and targets. The path is capped and decisive bars
                (entry, best, worst, exit, a bar after a gap) are always kept.
            </p>
        </div>
    );
};

interface SequenceProps {
    position: TrackedPosition;
    diagnosis: TrackedDiagnosis | null;
}

/** What happened, in order, with the times. */
export const Sequence: React.FC<SequenceProps> = ({ position, diagnosis }) => {
    const net = position.exit?.netR ?? null;
    return (
        <div className="mt-8">
            <h4 className="text-ui-sm font-semibold text-zinc-200">Sequence</h4>
            <ol className="mt-3 space-y-1.5 border-l border-hairline pl-4 text-ui-dense text-zinc-400">
                <li><span className="text-zinc-300">Opened</span> · {phtStamp(position.openedAt)}</li>
                {position.entryBarTime !== undefined && (
                    <li><span className="text-zinc-300">Entry filled</span> · {phtStamp(position.entryBarTime)} at {trackedPrice(position.entry)}</li>
                )}
                {position.mfeAt !== null && (
                    <li><span className="text-zinc-300">Best</span> · {excursionR(position.mfeR)} at {phtStamp(position.mfeAt)}</li>
                )}
                {position.maeAt !== null && (
                    <li><span className="text-zinc-300">Worst</span> · {excursionR(position.maeR)} at {phtStamp(position.maeAt)}</li>
                )}
                {position.exit && (
                    <li>
                        <span className="text-zinc-300">Exit</span> · {EXIT_REASON_WORD[position.exit.reason]} at {trackedPrice(position.exit.price)}
                        {' · '}{phtStamp(position.exit.at)}{net !== null ? ` · ${signedR(net)} net` : ''}
                    </li>
                )}
                {position.journalSettledAt !== undefined && (
                    <li><span className="text-zinc-300">Journal settled</span> · {phtStamp(position.journalSettledAt)}</li>
                )}
                {diagnosis && (
                    <li><span className="text-zinc-300">Diagnosed</span> · {phtStamp(diagnosis.createdAt)}</li>
                )}
            </ol>
        </div>
    );
};
