/** The rows under the price legend: one per study that is on. */

import React from 'react';
import type { LevelRow } from '../../../services/market/levelsCore';
import type { StructureRead } from '../../../services/market/swingStructureCore';
import type { ChartIndicatorSettings } from '../../../services/trade/chartIndicatorSettings';
import { fmtChartPrice } from '../../../utils/axisPriceFormat';
import { toneClass } from '../../../utils/runStatus';
import type { HoverBar } from '../ChartHoverReadouts';

interface StudyLegendInput {
    visible: ChartIndicatorSettings['visible'];
    avwapAnchor: number | null;
    sessionLevels: readonly LevelRow[];
    swings: StructureRead | null;
}

export const studyLegendRows = (bar: HoverBar, { visible: v, avwapAnchor, sessionLevels, swings }: StudyLegendInput): React.ReactNode => {
    const fmt = (x: number | null): string => (x === null ? '—' : fmtChartPrice(x));
    const num = (x: number | null, dp = 2): string => (x === null ? '—' : x.toFixed(dp));
    const rows: React.ReactNode[] = [];
    if (v.ema20 || v.ema200) {
        rows.push((
            <div key="ema" className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                {v.ema20 && <span>EMA(20) <span className="text-zinc-300">{fmt(bar.values.ema20 ?? null)}</span></span>}
                {v.ema200 && <span>EMA(200) <span className="text-zinc-300">{fmt(bar.values.ema200 ?? null)}</span></span>}
            </div>
        ));
    }
    if (v.boll) {
        rows.push((
            <div key="boll" className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                <span>BOLL <span className="text-zinc-300">{fmt(bar.values.bollMid ?? null)}</span></span>
                <span>UB <span className="text-zinc-300">{fmt(bar.values.bollUpper ?? null)}</span></span>
                <span>LB <span className="text-zinc-300">{fmt(bar.values.bollLower ?? null)}</span></span>
            </div>
        ));
    }
    if (v.vwap || v.avwap) {
        rows.push((
            <div key="vwap" className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                {v.vwap && <span>VWAP <span className="text-zinc-300">{fmt(bar.values.vwap ?? null)}</span></span>}
                {v.avwap && <span>aVWAP <span className="text-zinc-300">{avwapAnchor === null ? '(Alt+click a bar)' : fmt(bar.values.avwap ?? null)}</span></span>}
            </div>
        ));
    }
    if (v.rsi) {
        rows.push((
            <div key="rsi" className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                <span>RSI(6) <span className="text-zinc-300">{num(bar.values.rsi6 ?? null)}</span></span>
                <span>RSI(14) <span className="text-zinc-300">{num(bar.values.rsi14 ?? null)}</span></span>
                <span>RSI(24) <span className="text-lime-300">{num(bar.values.rsi24 ?? null)}</span></span>
            </div>
        ));
    }
    if (v.macd) {
        // MACD is doubled, as OKX shows it. The library keeps it single.
        const dif = bar.values.macd ?? null;
        const dea = bar.values.macdSignal ?? null;
        const hist = dif !== null && dea !== null ? dif - dea : null;
        rows.push((
            <div key="macd" className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                <span>MACD <span className="text-zinc-300">{num(hist === null ? null : 2 * hist, 1)}</span></span>
                <span>DIF <span className="text-zinc-300">{num(dif, 1)}</span></span>
                <span>DEA <span className={toneClass('negative', 'softText')}>{num(dea, 1)}</span></span>
            </div>
        ));
    }
    if (v.tsi) {
        rows.push((
            <div key="tsi" className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                <span>TSI(25, 13, 13) <span className="text-zinc-300">{num(bar.values.tsi ?? null)}</span></span>
                <span>Signal <span className={toneClass('negative', 'softText')}>{num(bar.values.tsiSignal ?? null)}</span></span>
            </div>
        ));
    }
    if (v.cvd) {
        rows.push((
            <div key="cvd" className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                <span>CVD <span className="text-zinc-300">{bar.values.cvd === null || bar.values.cvd === undefined ? '—' : Math.round(bar.values.cvd).toLocaleString()}</span></span>
                <span className="text-zinc-500">taker volume</span>
            </div>
        ));
    }
    // These two have no value per bar, so show the nearest levels and the last break.
    if (v.sessionLevels && sessionLevels.length > 0) {
        const nearest = [...sessionLevels].sort((a, b) => a.distance - b.distance).slice(0, 3);
        rows.push((
            <div key="sessionLevels" className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                {nearest.map(l => (
                    <span key={l.label}>{l.label} <span className="text-zinc-300">{fmt(l.price)}</span></span>
                ))}
            </div>
        ));
    }
    if (v.swings && swings) {
        const s = swings;
        rows.push((
            <div key="swings" className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                <span>Structure <span className="text-zinc-300">{s.trend}</span></span>
                {s.lastBreak && (
                    <span>{s.lastBreak.kind} <span className={s.lastBreak.direction === 'bullish' ? toneClass('positive', 'softText') : toneClass('negative', 'softText')}>{s.lastBreak.direction}</span></span>
                )}
            </div>
        ));
    }
    return rows;
};
