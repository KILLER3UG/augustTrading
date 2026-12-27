/** The row above the chart: the coin, its price, funding, the timeframe and the chart switches. */

import React, { useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { useEscapeClose } from '../../../hooks/useEscapeClose';
import type { FuturesLiveFeed } from '../../../hooks/useFuturesLiveFeed';
import type { SymbolMeta } from '../../../services/analysis/MarketDataService';
import type { ChartInterval } from '../../../utils/chartIntervals';
import { fmtPercent, fmtPrice, fmtUsd } from '../../../utils/formatters';
import { toneClass } from '../../../utils/runStatus';
import { setWorkspaceLayout } from '../../../utils/workspaceLayout';
import { useClaimTitleBarSlot, useTitleBarSlot } from '../../shell/titleBarSlot';
import SessionChip from '../../shared/SessionChip';
import SymbolPicker from '../SymbolPicker';
import TimeframeBar from '../TimeframeBar';
import { FundingClock, FundingCountdown } from './FundingClock';
import { useTickFlash } from './useTickFlash';

export interface ChartToggle {
    id: string;
    label: string;
    on: boolean;
    onClick: () => void;
    title: string;
}

interface TickerBarProps {
    symbol: string;
    symbols: SymbolMeta[];
    onChangeSymbol: (symbol: string) => void;
    interval: ChartInterval;
    onChangeInterval: (interval: ChartInterval) => void;
    chatLayout: boolean;
    leadingChrome?: React.ReactNode;
    onOpenScreener: () => void;
    onOpenWatchList?: () => void;
    watchOpenCount: number;
    feedStatus: FuturesLiveFeed['status'];
    /** The trader's drawings on this timeframe. */
    drawingCount: number;
    toggles: readonly ChartToggle[];
    /** The large figure: the mark price, or the last close while there is none. */
    price: number | null;
    markPrice?: number;
    oraclePrice?: number;
    changePct?: number;
    fundingRate?: number;
    nextFundingTime?: number;
    volume24h: number | null;
    openInterest: number | null;
}

const TickerBar: React.FC<TickerBarProps> = ({
    symbol, symbols, onChangeSymbol, interval, onChangeInterval, chatLayout, leadingChrome, onOpenScreener,
    onOpenWatchList, watchOpenCount, feedStatus, drawingCount, toggles, price, markPrice, oraclePrice, changePct,
    fundingRate, nextFundingTime, volume24h, openInterest,
}) => {
    // On the desktop app this row sits in the window's title bar, and its empty space drags the window. In a
    // browser there is no title bar, so it stays above the chart.
    const titleBarSlot = useTitleBarSlot();
    const tickerInTitleBar = titleBarSlot !== null && !chatLayout;
    useClaimTitleBarSlot(tickerInTitleBar);
    const dragGap = tickerInTitleBar ? { 'data-tauri-drag-region': '' } : undefined;
    const [detailsOpen, setDetailsOpen] = useState(false);
    useEscapeClose(detailsOpen, () => setDetailsOpen(false));

    const changeTone = useMemo(() => {
        const v = changePct ?? 0;
        return v > 0 ? `${toneClass('positive', 'surface')} ${toneClass('positive')}` : v < 0 ? `${toneClass('negative', 'surface')} ${toneClass('negative')}` : 'bg-zinc-500/10 text-zinc-300';
    }, [changePct]);
    // Green or red with the 24h change. The flash on a new price colors only the background.
    const priceTone = useMemo(() => {
        if (price === null) return 'text-zinc-400';
        const v = changePct ?? 0;
        return v > 0 ? toneClass('positive') : v < 0 ? toneClass('negative') : 'text-zinc-100';
    }, [changePct, price]);
    const tickFlash = useTickFlash(price ?? undefined);

    const row = (
        <div data-testid="ticker-bar" data-in-titlebar={tickerInTitleBar ? 'true' : 'false'} {...dragGap}
            className={tickerInTitleBar
                ? 'flex h-full min-w-0 flex-1 items-center gap-2 pl-2 pr-1'
                : `${chatLayout ? 'hidden' : 'flex'} min-h-11 shrink-0 items-center gap-2 border-b border-hairline bg-surface-page px-3 max-lg:flex-wrap max-lg:gap-y-1 max-lg:py-1.5 sm:px-4 lg:h-11`}>
            <div className={`flex min-w-0 items-center gap-1.5 ${tickerInTitleBar ? '' : 'max-lg:contents'}`} {...dragGap}>
                {!chatLayout && leadingChrome}
                <SymbolPicker symbols={symbols} value={symbol} onChange={onChangeSymbol}
                    onOpenScreener={onOpenScreener} onOpenWatchList={onOpenWatchList}
                    watchOpenCount={watchOpenCount} />
                <div className="ml-1 flex shrink-0 items-baseline gap-2" data-tauri-drag-region={tickerInTitleBar ? 'deep' : undefined}>
                    <div
                        key={tickFlash.seq}
                        data-testid="hero-price"
                        className={`-mx-1 rounded-control px-1 font-figure text-ui-price font-medium tracking-[-0.035em] tabular-nums ${priceTone} ${tickFlash.cls}`.trim()}
                    >
                        {price !== null ? fmtPrice(price) : '—'}
                    </div>
                    {Number.isFinite(changePct) && (
                        <span
                            title="24h change · MARK"
                            className={`shrink-0 rounded-badge px-1.5 py-1 font-figure text-ui-dense font-medium leading-none tabular-nums ${changeTone}`}
                        >
                            {changePct! >= 0 ? '+' : ''}{fmtPercent(changePct!, 2)}
                        </span>
                    )}
                    <span
                        className="hidden shrink-0 lg:flex"
                        data-testid="chart-head-funding"
                        title="Funding rate · next settlement countdown"
                        aria-label="Funding rate and next settlement countdown"
                    >
                        {Number.isFinite(fundingRate) ? (
                            <FundingCountdown nextFundingTime={nextFundingTime ?? 0} fundingRate={fundingRate!} />
                        ) : <span className="font-figure text-ui-dense text-zinc-300">—</span>}
                    </span>
                </div>
            </div>
            <div className="relative shrink-0">
                <button
                    type="button"
                    data-testid="ticker-details-toggle"
                    aria-expanded={detailsOpen}
                    onClick={() => setDetailsOpen(v => !v)}
                    className="inline-flex h-6 items-center gap-1 rounded-control px-1.5 text-ui-xs text-zinc-500 transition-colors hover:bg-zinc-800 hover:text-zinc-200"
                >
                    Details <span aria-hidden="true" className={`transition-transform duration-150 ${detailsOpen ? 'rotate-180' : ''}`}>▾</span>
                </button>
                {detailsOpen && (
                    <>
                        <div className="fixed inset-0 z-shield" aria-hidden onClick={() => setDetailsOpen(false)} />
                        <dl
                            data-testid="ticker-details"
                            className="motion-popover-down absolute left-0 top-full z-flyout mt-1 grid w-56 grid-cols-2 gap-x-3 gap-y-1.5 rounded-card border border-hairline bg-surface-panel p-3 font-figure text-ui-xs tabular-nums shadow-elevated"
                        >
                            <dt className="text-zinc-500">Mark</dt><dd className="text-right text-zinc-200">{Number.isFinite(markPrice) ? fmtPrice(markPrice!) : '—'}</dd>
                            <dt className="text-zinc-500">Oracle</dt><dd className="text-right text-zinc-200">{Number.isFinite(oraclePrice) ? fmtPrice(oraclePrice!) : '—'}</dd>
                            <dt className="text-zinc-500">24h Vol</dt><dd className="text-right text-zinc-200">{volume24h ? fmtUsd(volume24h) : '—'}</dd>
                            <dt className="text-zinc-500">OI</dt><dd className="text-right text-zinc-200">{openInterest ? fmtUsd(openInterest) : '—'}</dd>
                            <dt className="text-zinc-500">Funding</dt><dd className="text-right text-zinc-200">{Number.isFinite(fundingRate) ? fmtPercent(fundingRate! * 100, 4) : '—'}</dd>
                            <dt className="text-zinc-500">Next funding</dt><dd className="text-right">{nextFundingTime ? <FundingClock nextFundingTime={nextFundingTime} /> : '—'}</dd>
                            <dt className="sr-only">On the chart</dt>
                            <dd className="col-span-2 mt-1 flex gap-1 border-t border-hairline pt-2 xl:hidden">
                                {toggles.map(t => (
                                    <button key={t.id} type="button" aria-pressed={t.on} title={t.title} onClick={t.onClick} data-testid={`details-toggle-${t.id}`}
                                        className={`h-7 flex-1 rounded-control text-ui-xs transition-colors ${t.on ? 'bg-zinc-800 text-zinc-100' : 'text-zinc-500 hover:text-zinc-200'}`}>{t.label}</button>
                                ))}
                            </dd>
                        </dl>
                    </>
                )}
            </div>
            {/* A narrower window has no room for it beside an open chat, which shows the same chip. */}
            <div className="hidden shrink-0 min-[1360px]:block"><SessionChip align="left" /></div>
            {feedStatus === 'polling' && (
                <span data-testid="stale-feed-chip" title="Websocket down — prices refresh by REST every 5s"
                    className="shrink-0 rounded-badge border border-hairline px-1.5 py-0.5 font-figure text-ui-2xs text-zinc-400">
                    Stale feed
                </span>
            )}
            {drawingCount > 0 && (
                <span data-testid="tf-drawing-pill" title="Your drawings on this timeframe"
                    className="shrink-0 rounded-badge border border-hairline px-1.5 py-0.5 font-figure text-ui-2xs tabular-nums text-zinc-500">
                    {drawingCount} on {interval}
                </span>
            )}
            <span
                data-testid="feed-status"
                role="status"
                aria-label={`Market feed ${feedStatus}`}
                title={feedStatus === 'live' ? 'Live — websocket push (markPrice@1s · depth20@100ms · ticker · kline)' : feedStatus === 'connecting' ? 'Opening websockets…' : 'Websocket down — REST polling every 5s'}
                className="flex h-6 min-w-6 shrink-0 items-center justify-center"
            >
                <span aria-hidden="true" className={`beacon ${feedStatus === 'live' ? 'text-zinc-300' : 'is-quiet text-zinc-600'}`} />
            </span>
            <div className="ml-auto flex min-w-0 shrink items-center gap-1" {...dragGap}>
                <TimeframeBar interval={interval} onIntervalChange={onChangeInterval} compact noWrap className="px-0 py-0" />
                <span aria-hidden="true" className="mx-1 h-4 border-l border-hairline" />
                {toggles.map(t => (
                    <button
                        key={t.id}
                        type="button"
                        data-testid={`ticker-toggle-${t.id}`}
                        aria-pressed={t.on}
                        title={t.title}
                        onClick={t.onClick}
                        className={`hidden h-6 min-w-6 shrink-0 items-center rounded-control px-1.5 text-ui-xs transition-colors xl:inline-flex ${
                            t.on ? 'bg-zinc-800 text-zinc-100' : 'text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200'
                        }`}
                    >
                        {t.label}
                    </button>
                ))}
                <button
                    type="button"
                    data-testid="ticker-hide-chart"
                    title="Hide the chart — read the conversation full width"
                    onClick={() => setWorkspaceLayout('chat')}
                    className="inline-flex h-6 shrink-0 items-center rounded-control px-1.5 text-ui-xs text-zinc-500 transition-colors hover:bg-zinc-800 hover:text-zinc-200"
                >
                    Hide chart
                </button>
            </div>
        </div>
    );
    return tickerInTitleBar && titleBarSlot ? createPortal(row, titleBarSlot) : row;
};

export default TickerBar;
