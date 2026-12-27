import React, { useMemo } from 'react';
import { scoreDrawnLevel, levelAccuracy } from '../../services/trade/tradePlanLevels';
import type { ChartDrawing } from '../../services/trade/chartDrawings';
import type { Kline } from '../../types';

/**
 * How many of the model's drawn levels the price respected, in this chat. It cannot be split by model, because a drawing does
 * not record who drew it. With nothing to judge yet, it shows nothing, since "0 of 0" looks like a bad result.
 */

interface Props {
    drawings: ChartDrawing[];
    candles: Kline[];
    className?: string;
}

export const LevelAccuracyBadge: React.FC<Props> = ({ drawings, candles, className = '' }) => {
    const scores = useMemo(() => {
        const hlines = drawings.filter(
            // Only a horizontal line has one price that can be reached.
            (d) => d.kind === 'hline' && d.points.length > 0 && d.points[0].p > 0,
        );
        if (hlines.length === 0 || candles.length === 0) return [];
        return hlines.map((d) => scoreDrawnLevel(d.points[0].p, candles, d.createdAt / 1000));
    }, [drawings, candles]);

    const { judged, reached, ratio } = levelAccuracy(scores);
    if (judged === 0) return null;

    // No green or red: those are for prices and results.
    const pct = Math.round((ratio ?? 0) * 100);

    return (
        <div
            className={`flex items-center gap-2 text-ui-sm ${className}`}
            data-testid="level-accuracy-badge"
            title="Of the levels this model drew, how many did price actually reach. A level price never returned to was not read from the chart."
        >
            <span className="text-ui-xs font-bold text-zinc-500">
                Levels
            </span>
            <span className="font-figure tabular-nums text-zinc-300">{pct}%</span>
            <span className="text-zinc-600">
                reached ({reached}/{judged})
            </span>
        </div>
    );
};

export default LevelAccuracyBadge;
