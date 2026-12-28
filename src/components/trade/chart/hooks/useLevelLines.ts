import { useEffect, useState } from 'react';
import { LineSeries, type UTCTimestamp } from 'lightweight-charts';
import { verdictLevels, type ChartLevel } from '../../../../services/trade/chartData';
import type { LiveKline } from '../../../../services/trade/futuresStreams';
import type { MessageLevelLines } from '../../../../services/trade/keyLevels';
import type { TradeAnalysis } from '../../../../types';
import type { ChartInterval } from '../../../../utils/chartIntervals';
import { chartColor } from '../../../../utils/themeColors';
import type { ChartFeedStatus } from '../PlotFrame';
import type { ChartRefs } from './useChartRefs';

export const removeLastPriceLine = (refs: ChartRefs): void => {
    if (!refs.lastPriceLine.current) return;
    try { refs.candles.current?.removePriceLine?.(refs.lastPriceLine.current); } catch { /* already gone */ }
    refs.lastPriceLine.current = null;
};

interface LastPriceInput {
    refs: ChartRefs;
    symbol: string;
    interval: ChartInterval;
    status: ChartFeedStatus;
    lastPrice: number | null | undefined;
    liveKline: LiveKline | null | undefined;
    syncLastTag: () => void;
}

/** The dotted last-price line, in the last candle's color. */
export const useLastPriceLine = ({
    refs, symbol, interval, status, lastPrice, liveKline, syncLastTag,
}: LastPriceInput): void => {
    useEffect(() => {
        const cs = refs.candles.current;
        if (!cs) return;
        // First, because an existing line returns below.
        syncLastTag();
        const last = ((cs.data?.() ?? []) as readonly { open: number; close: number }[]).at(-1);
        if (!last) { removeLastPriceLine(refs); return; }
        const color = last.close >= last.open
            ? chartColor('--color-emerald-500', '#22c55e')
            : chartColor('--color-rose-500', '#ef4444');
        const opts = { price: last.close, color, lineWidth: 1 as const, lineStyle: 1 as const };
        if (refs.lastPriceLine.current) {
            try { refs.lastPriceLine.current.applyOptions(opts); return; } catch { removeLastPriceLine(refs); }
        }
        try {
            refs.lastPriceLine.current = cs.createPriceLine({ ...opts, axisLabelVisible: false }) ?? null;
        } catch { /* a test's series has no price lines */ }
    }, [refs, symbol, lastPrice, status, interval, liveKline, syncLastTag]);
};

/** The levels that the chat shows on this coin. */
export const chatLinesFor = (chatLevels: MessageLevelLines | null | undefined, symbol: string): MessageLevelLines['lines'] =>
    (chatLevels?.symbol === symbol ? chatLevels.lines.filter(l => l.state !== 'hidden') : []);

/** The chat's levels. The chat decides which to show, and this adds, updates and removes the lines. */
export const useChatLevelLines = (
    refs: ChartRefs, chatLevels: MessageLevelLines | null | undefined, symbol: string, status: ChartFeedStatus,
): void => {
    useEffect(() => {
        const cs = refs.candles.current;
        const drawn = refs.chatLevelLines.current;
        const wanted = new Map(chatLinesFor(chatLevels, symbol)
            .filter(l => Number.isFinite(l.price) && l.price > 0)
            .map(l => [l.id, l] as const));
        for (const [id, line] of [...drawn]) {
            if (wanted.has(id)) continue;
            try { cs?.removePriceLine?.(line); } catch { /* already gone */ }
            drawn.delete(id);
        }
        if (!cs) return;
        for (const l of wanted.values()) {
            // Half strength, unless pinned or pointed at.
            const bright = l.state === 'pinned' || l.state === 'preview';
            const opts = {
                price: l.price,
                color: bright ? l.color : `${l.color}80`,
                lineWidth: l.state === 'preview' ? 2 : 1,
                lineStyle: 2,
                axisLabelVisible: true,
                title: l.label,
            } as const;
            const existing = drawn.get(l.id);
            if (existing) {
                try { existing.applyOptions(opts); continue; } catch { /* a new one below */ }
            }
            try { drawn.set(l.id, cs.createPriceLine(opts)); } catch { /* a test's series has no price lines */ }
        }
    }, [refs, chatLevels, symbol, status]);
};

/** The verdict's entry, stop and targets. */
export const useVerdictLines = (
    refs: ChartRefs, verdict: TradeAnalysis | null | undefined, symbol: string, status: ChartFeedStatus,
): ChartLevel[] => {
    const [levels, setLevels] = useState<ChartLevel[]>([]);
    useEffect(() => {
        const chart = refs.chart.current;
        const cs = refs.candles.current;
        if (!chart || !cs) return;
        const next = verdictLevels(verdict, symbol);
        setLevels(next);
        for (const line of refs.levelLines.current) {
            try { chart.removeSeries(line); } catch { /* already gone */ }
        }
        const candles = (cs.data?.() ?? []) as readonly { time: UTCTimestamp }[];
        const ends = candles.length > 0 ? [candles[0].time, candles[candles.length - 1].time] : [];
        refs.levelLines.current = next.map(level => {
            const line = chart.addSeries(LineSeries, {
                color: level.color,
                lineWidth: 1,
                lineStyle: level.dashed ? 2 : 0,
                priceLineVisible: false,
                lastValueVisible: false,
                crosshairMarkerVisible: false,
                // Not part of the automatic scale. A distant level would press the candles flat.
                autoscaleInfoProvider: () => null,
            });
            if (ends.length > 0) line.setData(ends.map(time => ({ time, value: level.price })));
            return line;
        });
    }, [refs, verdict, symbol, status]);
    return levels;
};
