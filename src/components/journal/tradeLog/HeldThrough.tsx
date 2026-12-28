import React from 'react';
import type { LoggedTrade } from '../../../types';
import { captureEfficiencyPct } from '../../../utils/disciplineAnalytics';
import { toneClass } from '../../../utils/runStatus';

/** How far the price went against and for the trade, from the candles. Older trades don't have these values. */
export const HeldThrough: React.FC<{ trade: LoggedTrade }> = ({ trade }) => {
    if (trade.maxAdverseExcursion === undefined && trade.maxFavorableExcursion === undefined) return null;
    // Null until the result was recorded with a measured price move.
    const capture = captureEfficiencyPct(trade);
    return (
        <div className="col-span-2 p-4 bg-surface-page rounded-bubble border border-hairline" data-testid="trade-excursions">
            <span className="text-ui-dense font-semibold text-zinc-500 block mb-1.5">Held Through</span>
            <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1 text-ui-base tabular-nums">
                <span className="text-zinc-300 tabular-nums">
                    worst −{trade.maxAdverseExcursion !== undefined ? `${trade.maxAdverseExcursion.toFixed(1)}%` : '—'}
                    <span className="text-ui-2xs first-letter:uppercase text-zinc-600"> against</span>
                </span>
                <span className="text-zinc-300">
                    best +{trade.maxFavorableExcursion !== undefined ? `${trade.maxFavorableExcursion.toFixed(1)}%` : '—'}
                    <span className="text-ui-2xs first-letter:uppercase text-zinc-600"> in favor</span>
                </span>
                {capture !== null && (
                    <span className={capture >= 50 ? toneClass('positive', 'softText') : 'text-zinc-300'}>
                        {capture.toFixed(0)}%
                        <span className="text-ui-2xs first-letter:uppercase text-zinc-600"> captured</span>
                    </span>
                )}
            </div>
            <p className="mt-1 text-ui-2xs text-zinc-600">
                Leveraged percents over the candles the position actually occupied.
            </p>
        </div>
    );
};
