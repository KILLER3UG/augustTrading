/** Small labels over the chart: the day's figures, the last price and the drawing in progress. */

import React from 'react';
import type { DrawPoint, DrawTool } from '../../../services/trade/chartDrawings';
import { fmtChartPrice } from '../../../utils/axisPriceFormat';
import { intervalSeconds, type ChartInterval } from '../../../utils/chartIntervals';
import { fmtUsd } from '../../../utils/formatters';
import { TONE } from '../../../utils/runStatus';
import ChartBarCountdown from '../ChartBarCountdown';
import type { ScreenXY } from '../drawingHitTest';
import type { LastPriceTag as LastPriceTagData } from '../../../utils/lastPriceTagCore';

export interface DayStats {
    high24h?: number | null;
    low24h?: number | null;
    volume24h?: number | null;
    oiValue?: number | null;
    oracle?: number | null;
    changePct?: number | null;
}

/** The day's figures. A field that does not fit is left out whole, never cut in half. */
export const DayStatsRow: React.FC<{ row: DayStats }> = ({ row }) => (
    <div className="basis-full">
        <div
            data-testid="ohlcv-row"
            className="pointer-events-none flex h-6 w-fit max-w-full flex-wrap content-start gap-x-3 overflow-hidden whitespace-nowrap rounded-control bg-surface-page/80 px-2 text-ui-dense leading-6 tabular-nums text-zinc-500"
        >
            <span className="font-figure tabular-nums">H <span className="text-zinc-300">{row.high24h ? fmtChartPrice(row.high24h) : '—'}</span></span>
            <span className="font-figure tabular-nums">L <span className="text-zinc-300">{row.low24h ? fmtChartPrice(row.low24h) : '—'}</span></span>
            <span className="font-figure tabular-nums">Vol <span className="text-zinc-300">{row.volume24h ? fmtUsd(row.volume24h) : '—'}</span></span>
            <span className="font-figure tabular-nums">OI <span className="text-zinc-300">{row.oiValue ? fmtUsd(row.oiValue) : '—'}</span></span>
            <span className="font-figure tabular-nums">Oracle <span className="text-zinc-300">{row.oracle ? fmtChartPrice(row.oracle) : '—'}</span></span>
        </div>
    </div>
);

export const LastPriceTag: React.FC<{ tag: LastPriceTagData; axisW: number; interval: ChartInterval }> = ({ tag, axisW, interval }) => (
    <div
        data-testid="last-price-tag"
        className="pointer-events-none absolute right-0.5 top-0 z-10 flex flex-col items-stretch gap-0.5 [will-change:transform]"
        style={{ transform: `translate3d(0, ${Math.max(6, tag.y - 10)}px, 0)` }}
    >
        <span
            data-testid="last-price-pill"
            style={{ minWidth: Math.max(48, axisW - 4) }}
            className={`rounded-badge px-1.5 py-0.5 text-right font-figure text-[11px] font-medium leading-none tabular-nums ${tag.up ? `${TONE.positive.solid} text-zinc-50` : `${TONE.negative.solid} text-zinc-50`}`}
        >
            {fmtChartPrice(tag.price)}
        </span>
        <ChartBarCountdown barTime={tag.barTime} interval={interval} />
    </div>
);

interface DraftReadoutProps {
    points: readonly ScreenXY[];
    tool: DrawTool;
    interval: ChartInterval;
    toData: (x: number, y: number) => DrawPoint | null;
    hostWidth: number;
}

export const DraftReadout: React.FC<DraftReadoutProps> = ({ points, tool, interval, toData, hostWidth }) => {
    const a = points[0];
    const b = points[points.length - 1];
    const da = toData(a.x, a.y);
    const db = points.length >= 2 ? toData(b.x, b.y) : null;
    const isPosBox = tool === 'long_position' || tool === 'short_position';
    let text = 'Click to place · Esc cancels';
    if (da && db && Math.abs(da.p) > 0) {
        const pct = ((db.p - da.p) / da.p) * 100;
        const bars = Math.round(Math.abs(db.t - da.t) / Math.max(1, intervalSeconds(interval)));
        text = isPosBox
            ? `${pct >= 0 ? '+' : ''}${pct.toFixed(2)}% · ${bars} bars · R:R 2.0 · click commits`
            : `${pct >= 0 ? '+' : ''}${pct.toFixed(2)}% · ${bars} bars`;
    } else if (da && db) {
        text = `${b.x >= a.x ? '+' : ''}${Math.round(b.x - a.x)}px · click commits`;
    }
    return (
        <div
            data-testid="draft-readout"
            className="pointer-events-none absolute z-20 whitespace-nowrap rounded-control bg-surface-page/90 px-2 py-0.5 font-figure text-ui-dense text-zinc-300"
            style={{
                left: Math.min(Math.max(8, b.x + 14), Math.max(8, hostWidth - 170)),
                top: Math.max(4, b.y - 26),
            }}
        >
            {text}
        </div>
    );
};
