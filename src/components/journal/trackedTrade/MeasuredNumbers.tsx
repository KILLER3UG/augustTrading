import React from 'react';
import type { TrackedPosition } from '../../../types/tracking';
import { toneClass } from '../../../utils/runStatus';
import { phtStamp } from '../../../utils/timezone';
import {
    EXIT_REASON_WORD,
    SAME_CANDLE_WORD,
    TRACKED_STATUS_WORD,
    excursionR,
    signedR,
    trackedPrice,
} from '../../../utils/trackingLabels';

const Metric: React.FC<{ label: string; value: string; sub?: string }> = ({ label, value, sub }) => (
    <div className="min-w-0">
        <dt className="text-ui-xs first-letter:uppercase text-zinc-600">{label}</dt>
        <dd className="mt-1 truncate font-figure text-ui-base tabular-nums text-zinc-200" title={value}>{value}</dd>
        {sub && <dd className="mt-0.5 truncate text-ui-2xs text-zinc-500" title={sub}>{sub}</dd>}
    </div>
);

/** The result in one line, and below it every number that was measured. */
export const MeasuredNumbers: React.FC<{ position: TrackedPosition }> = ({ position }) => {
    const { exit } = position;
    const net = exit?.netR ?? null;
    const grossR = exit?.realizedR ?? null;
    const costR = exit?.costR ?? null;
    return (
        <>
            <div className="mt-4 flex flex-wrap items-baseline gap-x-5 gap-y-1.5">
                <span className={`font-figure text-ui-lg font-semibold tabular-nums ${net === null ? 'text-zinc-300' : net >= 0 ? toneClass('positive', 'softText') : toneClass('negative', 'softText')}`}>
                    {net !== null ? `${signedR(net)} net` : TRACKED_STATUS_WORD[position.status]}
                </span>
                <span className="text-ui-dense text-zinc-400">
                    {exit ? EXIT_REASON_WORD[exit.reason] : TRACKED_STATUS_WORD[position.status]}
                    {exit && !exit.slippageModeled ? ' · fees only, slippage not modelled' : ''}
                </span>
                <span className="text-ui-dense text-zinc-500">
                    MFE {excursionR(position.mfeR)} · MAE {excursionR(position.maeR)}
                </span>
                <span className="text-ui-dense text-zinc-500">
                    {position.barsRead} closed 5m bar{position.barsRead === 1 ? '' : 's'}
                </span>
                {!position.tapeCoversWindow && (
                    <span className="text-ui-2xs text-zinc-300/80">tape starts after the entry window</span>
                )}
            </div>

            <dl className="mt-6 grid grid-cols-2 gap-x-6 gap-y-5 sm:grid-cols-4">
                <Metric label="Opened" value={phtStamp(position.openedAt)} />
                <Metric
                    label="Entry"
                    value={trackedPrice(position.entry)}
                    sub={position.entryConfirmed ? 'confirmed by the journal log' : 'waiting for the limit'}
                />
                <Metric
                    label="Best (MFE)"
                    value={excursionR(position.mfeR)}
                    sub={position.mfeAt !== null ? phtStamp(position.mfeAt) : 'not measured'}
                />
                <Metric
                    label="Worst (MAE)"
                    value={excursionR(position.maeR)}
                    sub={position.maeAt !== null ? phtStamp(position.maeAt) : 'not measured'}
                />
                <Metric
                    label="Exit"
                    value={exit ? trackedPrice(exit.price) : '—'}
                    sub={exit ? `${EXIT_REASON_WORD[exit.reason]} · ${phtStamp(exit.at)}` : 'not closed'}
                />
                <Metric
                    label="Costs"
                    value={net !== null ? signedR(net) : '—'}
                    sub={exit
                        ? `gross ${grossR !== null ? signedR(grossR) : '—'} · cost ${costR !== null ? `${costR.toFixed(2)}R` : 'not modelled'}`
                        : 'no exit yet'}
                />
                <Metric
                    label="Gaps"
                    value={`${position.gaps.length}`}
                    sub={position.gaps.length > 0 ? 'missing closed 5m bars' : 'none inside the window'}
                />
                <Metric
                    label="Trade Log"
                    value={position.journalSettledAt !== undefined ? 'settled' : 'open'}
                    sub={position.journalSettledAt !== undefined ? phtStamp(position.journalSettledAt) : 'no settled outcome yet'}
                />
            </dl>

            {exit && (
                <p className="mt-3 text-ui-2xs leading-relaxed text-zinc-500">
                    {SAME_CANDLE_WORD[exit.sameCandle]}
                    {exit.gapAtOpen ? ' · the deciding bar opened beyond the level, so the fill is gap-adjusted' : ''}
                    {' · '}{exit.barsRead} closed bar{exit.barsRead === 1 ? '' : 's'} read
                </p>
            )}
            {position.discrepancy && (
                <p className="mt-2 text-ui-2xs text-zinc-300/80">Recorded discrepancy: {position.discrepancy}</p>
            )}
        </>
    );
};
