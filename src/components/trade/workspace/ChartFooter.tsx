/** The strip under the chart: the order book drawer, a clock and the price scale. */

import React, { useEffect, useState } from 'react';
import type { FuturesLiveFeed } from '../../../hooks/useFuturesLiveFeed';
import type { ChartScaleMode } from '../chart/chartTypes';
import { LiveOrderBook, OrderBookStrip } from '../LiveOrderBook';

/** Pixels. */
const BOOK_DRAWER_HEIGHT = 320;

/** Has its own timer, so the chart does not render every second. */
const ChartFooterClock: React.FC = () => {
    const [zone, setZone] = useState<'UTC' | 'PHT'>('PHT');
    const [now, setNow] = useState(() => Date.now());
    useEffect(() => {
        const t = window.setInterval(() => setNow(Date.now()), 1000);
        return () => window.clearInterval(t);
    }, []);
    const d = new Date(zone === 'PHT' ? now + 8 * 3_600_000 : now);
    const hh = String(d.getUTCHours()).padStart(2, '0');
    const mm = String(d.getUTCMinutes()).padStart(2, '0');
    const ss = String(d.getUTCSeconds()).padStart(2, '0');
    return (
        <button
            type="button"
            data-testid="chart-clock-toggle"
            onClick={() => setZone(z => (z === 'PHT' ? 'UTC' : 'PHT'))}
            title="Toggle chart clock between PHT (UTC+8) and UTC"
            className="inline-flex h-6 items-center justify-center rounded-control px-1.5 font-figure text-ui-2xs tabular-nums text-zinc-400 transition-colors hover:bg-zinc-800 hover:text-zinc-200"
        >
            {`${hh}:${mm}:${ss} ${zone}`}
        </button>
    );
};

interface ChartFooterProps {
    symbol: string;
    depthFeed: FuturesLiveFeed['depthFeed'];
    bookOpen: boolean;
    onToggleBook: () => void;
    scaleMode: ChartScaleMode;
    onScaleModeChange: (mode: ChartScaleMode) => void;
    autoScale: boolean;
    onAutoScaleChange: (on: boolean) => void;
    onResetView: () => void;
}

const ChartFooter: React.FC<ChartFooterProps> = ({
    symbol, depthFeed, bookOpen, onToggleBook, scaleMode, onScaleModeChange, autoScale, onAutoScaleChange, onResetView,
}) => (
    <div
        data-testid="trade-sidebar"
        data-book-open={bookOpen ? 'true' : 'false'}
        className="shrink-0 border-t border-hairline bg-surface-page"
    >
        <div className="flex h-[28px] items-center justify-between gap-2 px-2" data-testid="chart-bottom-footer">
            <button
                type="button"
                onClick={onToggleBook}
                aria-expanded={bookOpen}
                aria-label={bookOpen ? 'Collapse order book' : 'Expand order book'}
                data-testid="orderbook-drawer-strip"
                className="flex h-full min-w-0 flex-1 items-center gap-2 px-1 text-ui-dense text-zinc-400 transition-colors hover:text-zinc-200"
            >
                <OrderBookStrip feed={depthFeed} />
                <span className="text-zinc-500">{bookOpen ? '▾' : '▴'}</span>
            </button>
            <div className="flex shrink-0 items-center gap-0.5">
                <ChartFooterClock />
                <div
                    data-testid="chart-axis-controls"
                    className={`flex shrink-0 items-center gap-0.5 transition-[opacity,transform] duration-150 motion-reduce:transition-none ${
                        scaleMode !== 'normal' || !autoScale
                            ? 'pointer-events-auto translate-y-0 opacity-100'
                            : 'pointer-events-none translate-y-0.5 opacity-0 group-hover/chart-col:pointer-events-auto group-hover/chart-col:translate-y-0 group-hover/chart-col:opacity-100 focus-within:pointer-events-auto focus-within:translate-y-0 focus-within:opacity-100'
                    }`}
                >
                <span className="mx-1 h-3 border-l border-hairline" aria-hidden="true" />
                <button
                    type="button"
                    data-testid="price-scale-pct"
                    aria-pressed={scaleMode === 'percentage'}
                    title="Toggle percentage price scale"
                    onClick={() => onScaleModeChange(scaleMode === 'percentage' ? 'normal' : 'percentage')}
                    className={`inline-flex h-6 min-w-6 items-center justify-center rounded-control px-1.5 font-figure text-ui-2xs transition-colors ${
                        scaleMode === 'percentage'
                            ? 'bg-zinc-800 text-zinc-100'
                            : 'text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200'
                    }`}
                >
                    %
                </button>
                <button
                    type="button"
                    data-testid="price-scale-toggle"
                    aria-pressed={scaleMode === 'logarithmic'}
                    title={scaleMode === 'logarithmic' ? 'Switch to linear price scale' : 'Switch to logarithmic price scale'}
                    onClick={() => onScaleModeChange(scaleMode === 'logarithmic' ? 'normal' : 'logarithmic')}
                    className={`inline-flex h-6 min-w-6 items-center justify-center rounded-control px-1.5 font-figure text-ui-2xs transition-colors ${
                        scaleMode === 'logarithmic'
                            ? 'bg-zinc-800 text-zinc-100'
                            : 'text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200'
                    }`}
                >
                    Log
                </button>
                <button
                    type="button"
                    data-testid="price-scale-auto"
                    aria-pressed={autoScale}
                    title="Toggle auto-scale right price axis"
                    onClick={() => onAutoScaleChange(!autoScale)}
                    className={`inline-flex h-6 min-w-6 items-center justify-center rounded-control px-1.5 font-figure text-ui-2xs transition-colors ${
                        autoScale
                            ? 'bg-zinc-800 text-zinc-100'
                            : 'text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200'
                    }`}
                >
                    Auto
                </button>
                <button
                    type="button"
                    data-testid="chart-reset-view"
                    title="Reset chart view (Alt+R)"
                    onClick={onResetView}
                    className="inline-flex h-6 min-w-6 items-center justify-center rounded-control px-1.5 font-figure text-ui-2xs text-zinc-500 transition-colors hover:bg-zinc-800 hover:text-zinc-200"
                >
                    Reset
                </button>
                </div>
            </div>
        </div>
        <div className="motion-accordion" data-open={bookOpen ? 'true' : 'false'}>
            <div>
                {bookOpen && (
                    <div style={{ height: BOOK_DRAWER_HEIGHT }} className="overflow-hidden">
                        <LiveOrderBook symbol={symbol} feed={depthFeed} />
                    </div>
                )}
            </div>
        </div>
    </div>
);

export default ChartFooter;
