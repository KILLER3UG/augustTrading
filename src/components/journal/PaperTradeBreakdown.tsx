/**
 * PaperTradeBreakdown — the full factual record for a paper trade inside
 * TradeDetailView: saved entry thesis, why it reached its outcome (per-exit
 * timeline + gross/fees/funding), and what price did while it was open (tick
 * extremes or candle-window fallback with honest boundary disclosure).
 */

import React, { useEffect, useState } from 'react';
import type { LoggedTrade } from '../../types';
import {
    computePaperExcursion,
    measureCandleExcursion,
    selectCandleWindowInterval,
    summarizePaperOutcome,
    type PaperExcursionSummary,
} from '../../services/paper/paperExcursion';
import { fetchKlines } from '../../services/analysis/KlineService';
import { formatLevel } from '../../utils/verdictLevels';
import { fmtSignedR } from '../../utils/riskReward';
import { phtStamp } from '../../utils/timezone';
import { TONE, toneClass } from '../../utils/runStatus';

const EXIT_LABEL: Record<'tp' | 'sl' | 'manual_close' | 'liquidation', string> = {
    tp: 'Target hit',
    sl: 'Stop hit',
    manual_close: 'Closed by hand',
    liquidation: 'Liquidated',
};

const signedUsd = (n: number): string => {
    const abs = Math.abs(n);
    const sign = abs < 0.005 ? '' : n > 0 ? '+' : '-';
    return `${sign}$${abs.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
};

const pnlTone = (n: number): string =>
    n > 0 ? toneClass('positive', 'softText') : n < 0 ? toneClass('negative', 'softText') : 'text-zinc-300';

export const PaperTradeBreakdown: React.FC<{ trade: LoggedTrade }> = ({ trade }) => {
    const paper = trade.paper;
    const tickExcursion = paper ? computePaperExcursion(trade) : null;
    const hasTickExcursion = tickExcursion !== null;
    const [candleExcursion, setCandleExcursion] = useState<PaperExcursionSummary | null>(null);
    const [candleStatus, setCandleStatus] = useState<'idle' | 'loading' | 'unavailable'>('idle');
    const symbol = trade.analysis?.coinName?.trim() || '';
    const openedAt = paper?.openedAt;
    const closedAt = paper?.closedAt;
    const entryPrice = paper?.entryPrice;
    const stopLoss = paper?.stopLoss;
    const side = paper?.side;
    const exitPricesKey = paper
        ? (trade.paperExits && trade.paperExits.length > 0 ? trade.paperExits : [paper]).map(e => e.exitPrice).join(',')
        : '';

    // Best-effort candle fallback for already-saved paper rows that predate
    // live tick-extremes tracking. Resets cleanly on trade switch.
    useEffect(() => {
        setCandleExcursion(null);
        setCandleStatus('idle');
        if (!exitPricesKey || hasTickExcursion || typeof window === 'undefined') return undefined;
        const plan = openedAt !== undefined ? selectCandleWindowInterval(openedAt) : null;
        if (!symbol || symbol === 'Unknown' || !plan || openedAt === undefined || closedAt === undefined || entryPrice === undefined || !side) {
            setCandleStatus('unavailable');
            return undefined;
        }
        let alive = true;
        setCandleStatus('loading');
        const exitPrices = exitPricesKey.split(',').map(Number).filter(n => Number.isFinite(n) && n > 0);
        fetchKlines(symbol, plan.interval, plan.limit)
            .then(candles => {
                if (!alive) return;
                const measured = measureCandleExcursion({
                    side,
                    entryPrice,
                    exitPrices,
                    stopLoss,
                    openedAt,
                    closedAt,
                    barMs: plan.barMs,
                    interval: plan.interval,
                    candles,
                });
                if (measured) {
                    setCandleExcursion(measured);
                    setCandleStatus('idle');
                } else {
                    setCandleStatus('unavailable');
                }
            })
            .catch(() => {
                if (alive) setCandleStatus('unavailable');
            });
        return () => { alive = false; };
    }, [trade.id, hasTickExcursion, symbol, openedAt, closedAt, entryPrice, stopLoss, side, exitPricesKey]);

    if (!paper) return null;

    const summary = summarizePaperOutcome(trade);
    const thesis = paper.thesis?.trim() || '';
    const excursion = tickExcursion ?? candleExcursion;
    const leverage = trade.leverage;
    const closedNotional = (paper.closedQty ?? paper.qty) * paper.entryPrice;
    const margin = leverage && leverage > 0 ? closedNotional / leverage : 0;
    const roePct = margin > 0 ? (paper.netPnlUsd / margin) * 100 : null;

    return (
        <div className="mt-6 space-y-6" data-testid="paper-trade-breakdown">
            {thesis && (
                <section data-testid="paper-trade-thesis">
                    <h3 className="text-ui-base font-semibold text-zinc-100 tracking-tight">Thesis</h3>
                    <p className="mt-2 text-ui-base leading-relaxed text-zinc-300 whitespace-pre-wrap">{thesis}</p>
                </section>
            )}

            <section
                className="rounded-bubble border border-hairline bg-surface-panel/50 p-5 space-y-4"
                data-testid="paper-trade-outcome-story"
            >
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <h3 className="text-ui-base font-semibold text-zinc-100 tracking-tight">What happened</h3>
                    {summary.durationLabel && (
                        <span className="font-figure text-ui-xs tabular-nums text-zinc-500">
                            Held {summary.durationLabel}
                        </span>
                    )}
                </div>

                <p className="text-ui-sm leading-relaxed text-zinc-300">{summary.headline}</p>
                {summary.costNote && (
                    <p className="font-figure text-ui-xs tabular-nums text-zinc-500">{summary.costNote}</p>
                )}

                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 pt-1 font-figure tabular-nums">
                    <div className="rounded-control border border-hairline bg-surface-page p-3">
                        <span className="block text-ui-2xs text-zinc-500">Net PnL</span>
                        <span className={`text-ui-base font-semibold ${pnlTone(paper.netPnlUsd)}`}>
                            {signedUsd(paper.netPnlUsd)}
                        </span>
                    </div>
                    <div className="rounded-control border border-hairline bg-surface-page p-3">
                        <span className="block text-ui-2xs text-zinc-500">Realized R</span>
                        <span className={`text-ui-base font-semibold ${pnlTone(paper.rMultiple)}`}>
                            {fmtSignedR(paper.rMultiple)}
                        </span>
                    </div>
                    <div className="rounded-control border border-hairline bg-surface-page p-3">
                        <span className="block text-ui-2xs text-zinc-500">Fees & funding</span>
                        <span className="text-ui-base font-semibold text-zinc-300">
                            {signedUsd(-(paper.feesUsd + paper.fundingPaidUsd))}
                        </span>
                    </div>
                    <div className="rounded-control border border-hairline bg-surface-page p-3">
                        <span className="block text-ui-2xs text-zinc-500">ROE (closed)</span>
                        <span className="text-ui-base font-semibold text-zinc-300">
                            {roePct !== null ? `${roePct >= 0 ? '+' : ''}${roePct.toFixed(2)}%` : '—'}
                        </span>
                    </div>
                </div>

                <div className="pt-2 border-t border-hairline space-y-2" data-testid="paper-trade-exits">
                    <span className="block text-ui-2xs font-semibold text-zinc-500">
                        Exit breakdown ({summary.exits.length}{summary.stillOpen ? ' + open remainder' : ''})
                    </span>
                    <ul className="space-y-1.5 font-figure text-ui-xs tabular-nums">
                        {summary.exits.map((slice, idx) => (
                            <li
                                key={`${slice.exitReason}-${slice.closedAt}-${idx}`}
                                className="flex flex-wrap items-center justify-between gap-2 rounded-control border border-hairline bg-surface-page px-3 py-2"
                            >
                                <span className="text-zinc-300">
                                    <span className="font-medium text-zinc-100">{EXIT_LABEL[slice.exitReason]}</span>
                                    {' @ '}
                                    {formatLevel(slice.exitPrice)}
                                    <span className="text-zinc-500"> · {phtStamp(slice.closedAt)}</span>
                                </span>
                                <span className="flex items-center gap-3">
                                    <span className="text-zinc-500">fees ${slice.feesUsd.toFixed(2)}</span>
                                    <span className={`font-semibold ${pnlTone(slice.netPnlUsd)}`}>
                                        {signedUsd(slice.netPnlUsd)}
                                    </span>
                                </span>
                            </li>
                        ))}
                        {summary.stillOpen && (
                            <li className="flex items-center justify-between rounded-control border border-hairline bg-surface-page px-3 py-2 text-zinc-400">
                                <span>Remaining position still open in paper account</span>
                                <span className="text-zinc-500">Not counted in W/L yet</span>
                            </li>
                        )}
                    </ul>
                </div>
            </section>

            <section
                className="rounded-bubble border border-hairline bg-surface-panel/50 p-5 space-y-3"
                data-testid="paper-trade-price-path"
            >
                <h3 className="text-ui-base font-semibold text-zinc-100 tracking-tight">Price during trade</h3>
                {excursion ? (
                    <>
                        <div className="grid grid-cols-2 gap-3 font-figure tabular-nums">
                            <div className={`rounded-control border ${TONE.positive.softBorder} ${TONE.positive.faintSurface} p-3`}>
                                <span className="block text-ui-2xs text-zinc-400">Best in favor</span>
                                <span className={`text-ui-base font-semibold ${toneClass('positive', 'softText')}`}>
                                    {formatLevel(excursion.bestPrice)} (+{excursion.mfePct.toFixed(2)}%)
                                </span>
                                {excursion.mfeR !== null && (
                                    <span className="block text-ui-2xs text-zinc-400 mt-0.5">
                                        +{excursion.mfeR.toFixed(2)}R price move
                                    </span>
                                )}
                            </div>
                            <div className={`rounded-control border ${TONE.negative.softBorder} ${TONE.negative.faintSurface} p-3`}>
                                <span className="block text-ui-2xs text-zinc-400">Worst against</span>
                                <span className={`text-ui-base font-semibold ${toneClass('negative', 'softText')}`}>
                                    {formatLevel(excursion.worstPrice)} (−{excursion.maePct.toFixed(2)}%)
                                </span>
                                {excursion.maeR !== null && (
                                    <span className="block text-ui-2xs text-zinc-400 mt-0.5">
                                        −{excursion.maeR.toFixed(2)}R price move
                                    </span>
                                )}
                            </div>
                        </div>
                        <p className="text-ui-2xs text-zinc-500">
                            {excursion.source === 'ticks'
                                ? 'Observed across live ticks while the position was open (unleveraged price moves).'
                                : `Measured from ${excursion.candlesUsed ?? 0} ${excursion.interval ?? ''} candles${excursion.boundaryBarsIncluded ? ' (includes opening/closing bars)' : ''} — unleveraged price moves.`}
                        </p>
                    </>
                ) : (
                    <p className="text-ui-dense text-zinc-500">
                        {candleStatus === 'loading'
                            ? 'Loading candle range for the holding window…'
                            : 'Live price extremes were not recorded for this trade and historical candles are unavailable.'}
                    </p>
                )}
            </section>
        </div>
    );
};
