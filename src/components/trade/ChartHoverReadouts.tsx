/**
 * The values that follow the crosshair. They read from a small store and not from the chart's state, because the
 * crosshair moves on every pixel and would re-render the whole chart.
 */

import React, { useSyncExternalStore } from 'react';
import { ChevronDown, Plus } from '../shared/Icons';
import { fmtUsd as fmtUsdForChart } from '../../utils/formatters';
import { fmtChartPrice as fmtPriceForChart } from '../../utils/axisPriceFormat';
import { toneClass } from '../../utils/runStatus';
import { phtAxisTick } from '../../utils/timezone';

/** One candle, with the study values at it. */
export interface HoverBar {
    time: number;
    open: number;
    high: number;
    low: number;
    close: number;
    values: Record<string, number | null>;
}

/** The price under the crosshair, and how far it is from the last price. */
interface HoverCross {
    y: number;
    price: number;
    pct: number;
}

export interface HoverReadout {
    subscribe(listener: () => void): () => void;
    getBar(): HoverBar | null;
    getCross(): HoverCross | null;
    /** Applied on the next frame. Null clears it. */
    setBar(next: HoverBar | null): void;
    /** Applied on the next frame. */
    setCross(next: HoverCross | null): void;
    dispose(): void;
}

const sameValues = (a: Record<string, number | null>, b: Record<string, number | null>): boolean => {
    const aKeys = Object.keys(a);
    if (aKeys.length !== Object.keys(b).length) return false;
    for (const key of aKeys) {
        const av = a[key];
        const bv = b[key];
        if (av !== bv && !(typeof av === 'number' && typeof bv === 'number' && Number.isNaN(av) && Number.isNaN(bv))) return false;
    }
    return true;
};

const sameBar = (a: HoverBar | null, b: HoverBar | null): boolean => {
    if (a === b) return true;
    if (!a || !b) return false;
    return a.time === b.time
        && a.open === b.open
        && a.high === b.high
        && a.low === b.low
        && a.close === b.close
        && sameValues(a.values, b.values);
};

/** Only a different price counts, not a move within one. */
const sameCross = (a: HoverCross | null, b: HoverCross | null): boolean => {
    if (a === b) return true;
    if (!a || !b) return false;
    return a.price === b.price && Math.abs(a.y - b.y) < 1;
};

export const createHoverReadout = (): HoverReadout => {
    let bar: HoverBar | null = null;
    let cross: HoverCross | null = null;
    let pendingBar: HoverBar | null | undefined;
    let pendingCross: HoverCross | null | undefined;
    let frame: number | null = null;
    const listeners = new Set<() => void>();

    const emit = (): void => {
        for (const listener of [...listeners]) listener();
    };

    const commit = (): void => {
        frame = null;
        let changed = false;
        if (pendingBar !== undefined) {
            const next = pendingBar;
            pendingBar = undefined;
            if (!sameBar(bar, next)) {
                bar = next;
                changed = true;
            }
        }
        if (pendingCross !== undefined) {
            const next = pendingCross;
            pendingCross = undefined;
            if (!sameCross(cross, next)) {
                cross = next;
                changed = true;
            }
        }
        if (changed) emit();
    };

    const schedule = (): void => {
        if (typeof window === 'undefined' || typeof window.requestAnimationFrame !== 'function') {
            commit();
            return;
        }
        if (frame !== null) return;
        frame = window.requestAnimationFrame(commit);
    };

    return {
        subscribe(listener) {
            listeners.add(listener);
            return () => { listeners.delete(listener); };
        },
        getBar: () => bar,
        getCross: () => cross,
        setBar(next) {
            if (sameBar(pendingBar !== undefined ? pendingBar : bar, next)) return;
            pendingBar = next;
            schedule();
        },
        setCross(next) {
            if (sameCross(pendingCross !== undefined ? pendingCross : cross, next)) return;
            pendingCross = next;
            schedule();
        },
        dispose() {
            if (frame !== null && typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
                window.cancelAnimationFrame(frame);
            }
            frame = null;
            pendingBar = undefined;
            pendingCross = undefined;
            listeners.clear();
        },
    };
};

/** The candle's prices and volume. Always one line, so new digits never change its height. */
export const HoverLegend: React.FC<{
    store: HoverReadout;
    expanded: boolean;
    onToggleExpanded: () => void;
    renderRows: (bar: HoverBar) => React.ReactNode;
    volumeFor: (time: number) => number | null;
}> = ({ store, expanded, onToggleExpanded, renderRows, volumeFor }) => {
    const bar = useSyncExternalStore(store.subscribe, store.getBar);
    if (!bar) return null;
    const vol = volumeFor(bar.time);
    return (
        <div
            data-testid="chart-legend"
            /* Cut off when there is no room. It never wraps. */
            className="motion-readout-in pointer-events-none relative max-w-full overflow-hidden rounded-control bg-surface-page/80 px-2 py-1 font-figure text-ui-dense tabular-nums text-zinc-500 [contain:layout]"
        >
            {/* The button at the right has its own space (pr-7), so a longer volume cannot push it. */}
            <div className="flex h-6 items-center gap-x-2 whitespace-nowrap pr-7">
                <span className="inline-block w-[6.25rem]">{phtAxisTick(bar.time, 'full')}</span>
                {(['open', 'high', 'low', 'close'] as const).map(k => (
                    <span key={k}>{k[0].toUpperCase()} <span className="text-zinc-300">{fmtPriceForChart(bar[k])}</span></span>
                ))}
                {vol === undefined || vol === null ? null : (
                    <span className="inline-block w-[5.5rem]">VOL <span className="text-zinc-300">{fmtUsdForChart(vol * bar.close)}</span></span>
                )}
            </div>
            <button
                type="button"
                data-testid="legend-expand"
                aria-expanded={expanded}
                title={expanded ? 'Hide study readouts' : 'Show change, range and study readouts'}
                onClick={onToggleExpanded}
                className="pointer-events-auto absolute right-1 top-1 flex h-6 w-6 items-center justify-center rounded-badge text-zinc-500 transition-colors hover:text-zinc-200"
            >
                <ChevronDown className={`h-3 w-3 transition-transform ${expanded ? 'rotate-180' : ''}`} aria-hidden="true" />
            </button>
            {expanded && (
                <>
                    <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5">
                        <span>Change <span className={bar.close >= bar.open ? toneClass('positive') : toneClass('negative')}>
                            {fmtPriceForChart(bar.close - bar.open)} ({(((bar.close - bar.open) / bar.open) * 100).toFixed(2)}%)
                        </span></span>
                        <span>Range <span className="text-zinc-300">{(((bar.high - bar.low) / bar.open) * 100).toFixed(2)}%</span></span>
                        {vol === undefined || vol === null ? null : (
                            <span>VOL(Contracts) <span className="text-zinc-300">{vol >= 1000 ? `${(vol / 1000).toFixed(3)}K` : vol.toFixed(3)}</span></span>
                        )}
                    </div>
                    {renderRows(bar)}
                </>
            )}
        </div>
    );
};

export const HoverCrossTag: React.FC<{ store: HoverReadout; axisW: number }> = ({ store, axisW }) => {
    const cross = useSyncExternalStore(store.subscribe, store.getCross);
    if (!cross) return null;
    return (
        <div
            data-testid="crosshair-price-tag"
            className="pointer-events-none absolute right-0.5 top-0 z-10 flex flex-col items-end gap-1 [will-change:transform]"
            /* Moved with a transform, which does not lay out the page again on every pixel. */
            style={{ transform: `translate3d(0, ${Math.max(6, cross.y - 10)}px, 0)` }}
        >
            <span
                style={{ minWidth: Math.max(48, axisW - 4) }}
                className="rounded-badge bg-zinc-700 px-1.5 py-0.5 text-right font-figure text-[11px] leading-none tabular-nums text-zinc-100"
            >
                {fmtPriceForChart(cross.price)}
            </span>
            <span className={`rounded-badge border border-hairline bg-surface-panel/95 px-1.5 py-0.5 font-figure text-[10px] leading-none tabular-nums ${cross.pct >= 0 ? toneClass('positive') : toneClass('negative')}`}>
                {`${cross.pct >= 0 ? '+' : ''}${cross.pct.toFixed(2)}%`}
            </span>
        </div>
    );
};

/** Opens the price menu at the price under the crosshair. */
export const PriceAxisPlusButton: React.FC<{
    store: HoverReadout;
    axisW: number;
    onOpenMenu: (price: number, y: number) => void;
}> = ({ store, axisW, onOpenMenu }) => {
    const cross = useSyncExternalStore(store.subscribe, store.getCross);
    if (!cross || !Number.isFinite(cross.price)) return null;
    return (
        <button
            type="button"
            data-testid="price-axis-plus-btn"
            title={`Actions @ $${fmtPriceForChart(cross.price)}`}
            aria-label={`Price actions at ${fmtPriceForChart(cross.price)}`}
            onClick={(ev) => {
                ev.stopPropagation();
                onOpenMenu(cross.price, cross.y);
            }}
            style={{
                right: Math.max(54, axisW + 2),
                transform: `translate3d(0, ${Math.max(6, Math.round(cross.y) - 12)}px, 0)`,
            }}
            className="pointer-events-auto absolute top-0 z-20 flex h-6 w-6 items-center justify-center rounded-badge border border-hairline bg-surface-panel text-zinc-300 transition-colors hover:bg-zinc-800 hover:text-zinc-50 [will-change:transform]"
        >
            <Plus className="h-3 w-3" aria-hidden="true" />
        </button>
    );
};
