/**
 * BiasChips — the dock's code-calculated bias read, right under the Chart AI
 * header: 1D regime, the chart timeframe's regime, and position vs session
 * VWAP. CODE-CALCULATED from the app's own klines (the regime math lives in
 * services/trade/regime — EMA/RSI/VWAP, pure + unit-tested), never model
 * prose; re-pulls on coin/timeframe change and every 60 s, and renders
 * NOTHING until both series arrive — a missing chip beats an invented one.
 * 6px dots, one line, honest failure (nothing until data).
 */

import React, { useEffect, useState } from 'react';
import { fetchKlines } from '../../services/analysis/KlineService';
import { biasChips, type BiasChip } from '../../services/trade/regime';
import { toKlineInterval, type ChartInterval } from '../../utils/chartIntervals';
import { toneClass } from '../../utils/runStatus';
import { ChevronDown } from '../shared/Icons';

/** Matches the chart's REST refresh cadence — the regime moves slower than
 *  price, and the kline cache already absorbs most of this traffic. */
const REFRESH_MS = 60_000;

/** Dot colors only: `bull`/`bear` are semantic (gain-side / loss-side, matching
 *  the theme's emerald = up and rose = down). `vwap` and `neutral` carry NO
 *  direction — position vs a reference line is information, not a verdict — so
 *  they render neutral (owner 1.4.2: the cyan "Below VWAP" dot read as a
 *  third accent in a chrome row). */
const TONE: Record<BiasChip['tone'], string> = {
    bull: toneClass('positive', 'dot'),
    bear: toneClass('negative', 'dot'),
    neutral: 'bg-zinc-500',
    vwap: 'bg-zinc-400',
};

/** The net lean of the DIRECTIONAL reads (bull/bear regimes). VWAP and
 *  neutral reads carry no direction, so they are listed but never counted.
 *  A tie is "Mixed" — never a side picked by order. Exported for tests. */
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
        /* One quiet line, not three bordered pills. Truncating (not wrapping)
           matters at the dock's 300px floor: a wrapped meta row re-introduces
           the furniture it just shed. */
        <div className="flex shrink-0 items-center gap-1.5 overflow-hidden whitespace-nowrap px-3.5 pb-2 pt-2.5 text-ui-xs text-zinc-500" data-testid="bias-chips">
            {/* Folded by default: ONE read (the net lean) instead of a row of
                three. The full list is one click away, and the title carries
                it for a hover. */}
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
