/**
 * The market read under the chat header: the trend on the day and on the chart, and the price against the session VWAP. It is
 * computed from candles, not written by the model, and stays empty until the candles are there.
 */

import React, { useEffect, useState } from 'react';
import { fetchKlines } from '../../services/analysis/KlineService';
import { biasChips, type BiasChip } from '../../services/trade/regime';
import { toKlineInterval, type ChartInterval } from '../../utils/chartIntervals';
import { toneClass } from '../../utils/runStatus';
import { ChevronDown } from '../shared/Icons';

const REFRESH_MS = 60_000;

/** `vwap` has no colour, because above or below it is not good or bad. */
const TONE: Record<BiasChip['tone'], string> = {
    bull: toneClass('positive', 'dot'),
    bear: toneClass('negative', 'dot'),
    neutral: 'bg-zinc-500',
    vwap: 'bg-zinc-400',
};

/** Counts the trends only. A tie is "Mixed". */
export const biasLean = (chips: readonly BiasChip[]): { text: string; tone: BiasChip['tone'] } | null => {
    const dir = chips.filter(c => c.tone === 'bull' || c.tone === 'bear');
    if (dir.length === 0) return null;
    const bulls = dir.filter(c => c.tone === 'bull').length;
    const bears = dir.length - bulls;
    if (bulls === bears) return { text: `Mixed ${bulls}/${dir.length}`, tone: 'neutral' };
    return bulls > bears
        ? { text: `Bullish ${bulls}/${dir.length}`, tone: 'bull' }
        : { text: `Bearish ${bears}/${dir.length}`, tone: 'bear' };
};

const BiasChips: React.FC<{ symbol: string; interval: ChartInterval }> = ({ symbol, interval }) => {
    const [chips, setChips] = useState<BiasChip[] | null>(null);
    const [open, setOpen] = useState(false);
    useEffect(() => {
        let cancelled = false;
        setChips(null);
        const load = async (): Promise<void> => {
            try {
                const [cur, day] = await Promise.all([
                    fetchKlines(symbol, toKlineInterval(interval), 200),
                    fetchKlines(symbol, '1d', 60),
                ]);
                if (!cancelled) setChips(biasChips(cur, interval, day));
            } catch { /* fetch failed — stay silent, retry on the next tick */ }
        };
        void load();
        const poll = window.setInterval(() => void load(), REFRESH_MS);
        return () => { cancelled = true; window.clearInterval(poll); };
    }, [symbol, interval]);
    if (!chips || chips.length === 0) return null;
    const lean = biasLean(chips);
    const detail = chips.map(c => c.text).join(' · ');
    return (
        <div className="flex shrink-0 items-center gap-1.5 overflow-hidden whitespace-nowrap px-3.5 pb-2 pt-2.5 text-ui-xs text-zinc-500" data-testid="bias-chips">
            {/* One word for all of them. A click shows the list. */}
            {lean && (
                <button type="button" data-testid="bias-summary" aria-expanded={open}
                    onClick={() => setOpen(v => !v)}
                    title={`${detail} — Code-calculated from klines: EMA9/21 + RSI-14 trend, session VWAP`}
                    className="inline-flex min-h-6 shrink-0 items-center gap-1 rounded-control px-1 text-zinc-400 transition-colors hover:bg-white/[0.05] hover:text-zinc-200 focus-visible:ring-2 focus-visible:ring-zinc-400">
                    <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${TONE[lean.tone]}`} aria-hidden="true" />
                    {lean.text}
                    <ChevronDown className={`h-3 w-3 text-zinc-600 transition-transform ${open ? 'rotate-180' : ''}`} aria-hidden="true" />
                </button>
            )}
            {(open || !lean) && chips.map((c, i) => (
                <span key={`${c.text}-${i}`} className="inline-flex min-w-0 items-center gap-1">
                    {i > 0 && <span aria-hidden className="text-zinc-700">·</span>}
                    <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${TONE[c.tone]}`} aria-hidden="true" />
                    <span className="truncate" title={`${c.text} — Code-calculated from klines: EMA9/21 + RSI-14 trend, session VWAP`}>{c.text}</span>
                </span>
            ))}
        </div>
    );
};

export default React.memo(BiasChips);
