import React from 'react';
import type { TrackedPosition } from '../../../types/tracking';

// The drawing's own units. The picture scales to the width of the page.
const W = 800;
const H = 200;
const PAD_X = 10;
const PAD_Y = 14;

/** The closing prices, with the planned entry, stop and targets as lines and the main points as dots. */
export const PricePath: React.FC<{ position: TrackedPosition }> = ({ position }) => {
    const points = position.timeline;
    if (points.length < 2) {
        return (
            <p className="mt-3 text-ui-dense text-zinc-500" data-testid="tracked-path-empty">
                {points.length === 0
                    ? 'The tracker stored no closed bars for this position, so there is no path to draw.'
                    : 'The tracker stored one closed bar; a path needs at least two.'}
            </p>
        );
    }
    const prices = [
        position.entry,
        position.stop,
        ...position.targets,
        ...points.flatMap(p => [p.h, p.l]),
        ...[position.mfePrice, position.maePrice].filter(p => p !== null),
    ];
    const min = Math.min(...prices);
    const max = Math.max(...prices);
    const span = max - min || 1;
    const first = points[0].t;
    const last = points[points.length - 1].t;
    const timeSpan = last - first || 1;
    const x = (t: number) => PAD_X + ((t - first) / timeSpan) * (W - PAD_X * 2);
    const y = (price: number) => PAD_Y + (1 - (price - min) / span) * (H - PAD_Y * 2);
    const line = points.map((p, i) => `${i === 0 ? 'M' : 'L'}${x(p.t).toFixed(1)},${y(p.c).toFixed(1)}`).join(' ');
    const area = `${line} L${x(last).toFixed(1)},${H - PAD_Y} L${x(first).toFixed(1)},${H - PAD_Y} Z`;

    return (
        <div className="mt-3 overflow-hidden rounded-card border border-hairline bg-surface-page/40">
            <svg
                viewBox={`0 0 ${W} ${H}`}
                className="h-auto w-full"
                role="img"
                aria-label={`Price path for ${position.symbol} from entry to ${position.exit ? 'exit' : 'the latest closed bar'}`}
                data-testid="tracked-path"
            >
                <path d={area} fill="rgb(34 211 238 / 0.05)" />
                {position.targets.map((target, i) => (
                    <line
                        key={`target-${i}`}
                        x1={PAD_X} x2={W - PAD_X} y1={y(target)} y2={y(target)}
                        stroke="rgb(52 211 153 / 0.32)" strokeDasharray="3 4" vectorEffect="non-scaling-stroke"
                    />
                ))}
                <line
                    x1={PAD_X} x2={W - PAD_X} y1={y(position.entry)} y2={y(position.entry)}
                    stroke="rgb(34 211 238 / 0.5)" strokeDasharray="4 4" vectorEffect="non-scaling-stroke"
                />
                <line
                    x1={PAD_X} x2={W - PAD_X} y1={y(position.stop)} y2={y(position.stop)}
                    stroke="rgb(251 113 133 / 0.45)" strokeDasharray="4 4" vectorEffect="non-scaling-stroke"
                />
                {position.gaps.map((gap, i) => (
                    <line
                        key={`gap-${i}`}
                        x1={x(gap)} x2={x(gap)} y1={H - PAD_Y} y2={H - PAD_Y - 10}
                        stroke="rgb(252 211 77 / 0.6)" strokeDasharray="2 2" vectorEffect="non-scaling-stroke"
                    />
                ))}
                <path
                    d={line} fill="none" stroke="rgb(212 212 216 / 0.9)" strokeWidth={1.6}
                    strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke"
                />
                {position.mfePrice !== null && position.mfeAt !== null && (
                    <circle cx={x(position.mfeAt)} cy={y(position.mfePrice)} r={4} fill="rgb(52 211 153)" />
                )}
                {position.maePrice !== null && position.maeAt !== null && (
                    <circle cx={x(position.maeAt)} cy={y(position.maePrice)} r={4} fill="rgb(251 113 133)" />
                )}
                {position.entryBarTime !== undefined && (
                    <circle cx={x(position.entryBarTime)} cy={y(position.entry)} r={3.5} fill="rgb(34 211 238)" />
                )}
                {position.exit && (
                    <circle cx={x(position.exit.at)} cy={y(position.exit.price)} r={4} fill="rgb(244 244 245)" />
                )}
            </svg>
        </div>
    );
};
