/**
 * TradeIndicatorComparison — monochrome display of entry -> exit indicator
 * snapshots and deterministic win/loss pattern tags inside Trade Log & Records.
 */

import React from 'react';
import type { TradeIndicatorSnapshot, TradeOutcomeAttribution } from '../../types/paper';
import { labelForPatternTag } from '../../services/paper/paperIndicatorAttribution';

const fmtNum = (n: number | undefined, digits = 1, suffix = ''): string =>
    typeof n === 'number' && Number.isFinite(n) ? `${n.toFixed(digits)}${suffix}` : '—';

const fmtSigned = (n: number | undefined, digits = 1, suffix = ''): string =>
    typeof n === 'number' && Number.isFinite(n)
        ? `${n > 0 ? '+' : ''}${n.toFixed(digits)}${suffix}`
        : '—';

const fmtLabel = (v: string | undefined): string => (v ? v.replace(/_/g, ' ') : '—');

interface MetricRow {
    label: string;
    entry: string;
    exit: string;
    delta?: string;
}

const buildRows = (
    e?: TradeIndicatorSnapshot | null,
    x?: TradeIndicatorSnapshot | null,
    d?: TradeOutcomeAttribution['deltas'],
): MetricRow[] => {
    const rows: MetricRow[] = [];
    const add = (label: string, entry: string, exit: string, delta?: string) => {
        if (entry === '—' && exit === '—') return;
        rows.push({ label, entry, exit, delta });
    };

    add('RSI (14 / 6)',
        e?.rsi14 !== undefined ? `${fmtNum(e.rsi14, 1)}${e.rsi6 !== undefined ? ` / ${fmtNum(e.rsi6, 1)}` : ''}` : '—',
        x?.rsi14 !== undefined ? `${fmtNum(x.rsi14, 1)}${x.rsi6 !== undefined ? ` / ${fmtNum(x.rsi6, 1)}` : ''}` : '—',
        d?.rsi14Delta !== undefined ? fmtSigned(d.rsi14Delta, 1) : undefined,
    );
    add('MACD trend', fmtLabel(e?.macdTrend), fmtLabel(x?.macdTrend), d?.macdFlipped ? 'flipped' : undefined);
    add('EMA stack / vs 20',
        e?.emaStack || e?.priceVsEma20Pct !== undefined ? `${fmtLabel(e?.emaStack)} (${fmtSigned(e?.priceVsEma20Pct, 2, '%')})` : '—',
        x?.emaStack || x?.priceVsEma20Pct !== undefined ? `${fmtLabel(x?.emaStack)} (${fmtSigned(x?.priceVsEma20Pct, 2, '%')})` : '—',
        d?.ema20Crossed ? 'crossed' : undefined,
    );
    add('ADX / Regime',
        e?.adx !== undefined ? `${fmtNum(e.adx, 1)} · ${fmtLabel(e.adxRegime)}` : '—',
        x?.adx !== undefined ? `${fmtNum(x.adx, 1)} · ${fmtLabel(x.adxRegime)}` : '—',
        d?.adxDelta !== undefined ? fmtSigned(d.adxDelta, 1) : undefined,
    );
    add('ATR% / Stop in ATR',
        e?.atrPct !== undefined ? `${fmtNum(e.atrPct, 2, '%')}${e.stopInAtr !== undefined ? ` · ${fmtNum(e.stopInAtr, 2)}x` : ''}` : '—',
        x?.atrPct !== undefined ? `${fmtNum(x.atrPct, 2, '%')}` : '—',
        d?.atrPctDelta !== undefined ? fmtSigned(d.atrPctDelta, 2, '%') : undefined,
    );
    add('Bollinger %B', fmtNum(e?.bbPercentB, 2), fmtNum(x?.bbPercentB, 2), d?.bbPercentBDelta !== undefined ? fmtSigned(d.bbPercentBDelta, 2) : undefined);
    add('RVOL / OBV',
        e?.rvol !== undefined ? `${fmtNum(e.rvol, 2, 'x')} · ${fmtLabel(e.obvTrend)}` : '—',
        x?.rvol !== undefined ? `${fmtNum(x.rvol, 2, 'x')} · ${fmtLabel(x.obvTrend)}` : '—',
        d?.rvolDelta !== undefined ? fmtSigned(d.rvolDelta, 2, 'x') : undefined,
    );
    add('CVD / VWAP dist',
        e?.cvdTrend || e?.vwapDistPct !== undefined ? `${fmtLabel(e?.cvdTrend)} (${fmtSigned(e?.vwapDistPct, 2, '%')})` : '—',
        x?.cvdTrend || x?.vwapDistPct !== undefined ? `${fmtLabel(x?.cvdTrend)} (${fmtSigned(x?.vwapDistPct, 2, '%')})` : '—',
        d?.cvdFlipped ? 'flipped' : undefined,
    );
    add('Volume Profile',
        e?.priceVsPoc || e?.valueAreaPos ? `POC ${fmtLabel(e?.priceVsPoc)} · VA ${fmtLabel(e?.valueAreaPos)}` : '—',
        x?.priceVsPoc || x?.valueAreaPos ? `POC ${fmtLabel(x?.priceVsPoc)} · VA ${fmtLabel(x?.valueAreaPos)}` : '—',
    );
    add('HTF Alignment',
        e?.htfAlignedWithSide !== undefined ? (e.htfAlignedWithSide ? 'Aligned' : 'Counter-HTF') : '—',
        x?.htfAlignedWithSide !== undefined ? (x.htfAlignedWithSide ? 'Aligned' : 'Counter-HTF') : '—',
        d?.htfAlignmentFlipped ? 'flipped' : undefined,
    );
    add('L/S & Taker ratio',
        e?.longShortRatio !== undefined || e?.takerBuySellRatio !== undefined
            ? `L/S ${fmtNum(e?.longShortRatio, 2)} · Taker ${fmtNum(e?.takerBuySellRatio, 2)}` : '—',
        x?.longShortRatio !== undefined || x?.takerBuySellRatio !== undefined
            ? `L/S ${fmtNum(x?.longShortRatio, 2)} · Taker ${fmtNum(x?.takerBuySellRatio, 2)}` : '—',
    );
    add('OI 24h / Quadrant / Book',
        e?.oiChange24hPct !== undefined || e?.oiPriceQuadrant || e?.bookImbalancePct !== undefined
            ? [
                e?.oiChange24hPct !== undefined ? `OI ${fmtSigned(e.oiChange24hPct, 1, '%')}` : '',
                e?.oiPriceQuadrant ? fmtLabel(e.oiPriceQuadrant) : '',
                e?.bookImbalancePct !== undefined ? `Book ${fmtSigned(e.bookImbalancePct, 0, '%')}` : '',
            ].filter(Boolean).join(' · ') : '—',
        x?.oiChange24hPct !== undefined || x?.oiPriceQuadrant || x?.bookImbalancePct !== undefined
            ? [
                x?.oiChange24hPct !== undefined ? `OI ${fmtSigned(x.oiChange24hPct, 1, '%')}` : '',
                x?.oiPriceQuadrant ? fmtLabel(x.oiPriceQuadrant) : '',
                x?.bookImbalancePct !== undefined ? `Book ${fmtSigned(x.bookImbalancePct, 0, '%')}` : '',
            ].filter(Boolean).join(' · ') : '—',
        d?.oiChangePct !== undefined ? fmtSigned(d.oiChangePct, 1, '%') : undefined,
    );
    add('BTC Tide (1h / 4h)',
        e?.btcTrend1h || e?.btcTrend4h
            ? `${fmtLabel(e?.btcTrend1h)} / ${fmtLabel(e?.btcTrend4h)}${e?.symbolBetaToBtc !== undefined ? ` (β ${fmtNum(e.symbolBetaToBtc, 2)})` : ''}` : '—',
        x?.btcTrend1h || x?.btcTrend4h
            ? `${fmtLabel(x?.btcTrend1h)} / ${fmtLabel(x?.btcTrend4h)}` : '—',
    );
    add('Funding / Countdown',
        e?.fundingRate !== undefined || e?.minutesToNextFunding !== undefined
            ? `${e?.fundingRate !== undefined ? fmtSigned(e.fundingRate * 100, 4, '%') : '—'}${e?.minutesToNextFunding !== undefined ? ` (${e.minutesToNextFunding}m)` : ''}` : '—',
        x?.fundingRate !== undefined
            ? fmtSigned(x.fundingRate * 100, 4, '%') : '—',
        d?.fundingDelta !== undefined ? fmtSigned(d.fundingDelta * 100, 4, '%') : undefined,
    );

    return rows;
};

export const TradeIndicatorComparison: React.FC<{
    entry?: TradeIndicatorSnapshot | null;
    exit?: TradeIndicatorSnapshot | null;
    attribution?: TradeOutcomeAttribution | null;
    compact?: boolean;
}> = ({ entry, exit, attribution, compact = false }) => {
    const rows = buildRows(entry, exit, attribution?.deltas);
    const hasTags = Boolean(attribution && attribution.patternTags.length > 0);
    if (rows.length === 0 && !hasTags && !attribution?.summary) return null;

    return (
        <section
            className={compact ? 'space-y-3' : 'rounded-bubble border border-hairline bg-surface-panel/50 p-5 space-y-4'}
            data-testid="trade-indicator-comparison"
        >
            <div className="flex flex-wrap items-baseline justify-between gap-2">
                <h3 className={compact ? 'text-ui-2xs font-semibold text-zinc-500' : 'text-ui-base font-semibold text-zinc-100 tracking-tight'}>
                    Indicators & pattern attribution
                </h3>
                {(entry ?? exit) && (
                    <span className="font-figure text-ui-2xs tabular-nums text-zinc-500">
                        {(entry ?? exit)!.interval} closed bars · {entry && exit ? 'entry → exit' : entry ? 'entry' : 'exit'}
                    </span>
                )}
            </div>

            {attribution?.summary && (
                <p className="text-ui-sm leading-relaxed text-zinc-300" data-testid="trade-pattern-summary">
                    {attribution.summary}
                </p>
            )}

            {hasTags && attribution && (
                <div className="flex flex-wrap gap-1.5" data-testid="trade-pattern-tags">
                    {attribution.patternTags.map(tag => (
                        <span
                            key={tag}
                            className="rounded-badge border border-hairline bg-surface-page px-2 py-0.5 font-figure text-ui-2xs text-zinc-300"
                        >
                            {labelForPatternTag(tag)}
                        </span>
                    ))}
                </div>
            )}

            {rows.length > 0 && (
                <div className="overflow-x-auto">
                    <table className="w-full border-collapse font-figure text-ui-xs tabular-nums">
                        <thead>
                            <tr className="border-b border-hairline text-left text-ui-2xs text-zinc-500">
                                <th className="py-1.5 pr-3 font-medium">Indicator</th>
                                <th className="py-1.5 pr-3 font-medium">At entry</th>
                                {exit && <th className="py-1.5 pr-3 font-medium">At exit</th>}
                                {exit && <th className="py-1.5 font-medium">Shift</th>}
                            </tr>
                        </thead>
                        <tbody>
                            {rows.map(row => (
                                <tr key={row.label} className="border-b border-hairline/60 last:border-b-0">
                                    <td className="py-1.5 pr-3 text-zinc-400">{row.label}</td>
                                    <td className="py-1.5 pr-3 text-zinc-200">{row.entry}</td>
                                    {exit && <td className="py-1.5 pr-3 text-zinc-200">{row.exit}</td>}
                                    {exit && <td className="py-1.5 text-zinc-400">{row.delta ?? '—'}</td>}
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>
            )}
        </section>
    );
};
