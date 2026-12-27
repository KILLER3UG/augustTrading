/**
 * The playbooks as code: breakout and retest, gaps, pin bars, inside bars, RSI divergence, bands, ranges, pullbacks,
 * failed breaks and thrusts. `scanSetups` returns the setups that are there right now, with their evidence, and words
 * to find the matching skills. The indicators are the chart's. Candles are in order, the newest last.
 */

import {
    bollingerSeries,
    emaSeries,
    nanSeries,
    rsiSeries as rsiSeriesCore,
    smaSeries as smaSeriesCore,
} from './chartIndicators';
import { fmtPriceShort } from '../../utils/formatters';

export interface ScanCandle {
    time: number;
    open: number;
    high: number;
    low: number;
    close: number;
    volume?: number;
}

export interface GapInfo {
    /** Index into the scanned window (absolute bar position). */
    index: number;
    kind: 'breakaway' | 'runaway' | 'exhaustion' | 'common';
    side: 'up' | 'down';
    /** Gap zone edges (from = prior bar extreme, to = current open). */
    from: number;
    to: number;
    /** A later bar traded back through the zone — the gap is filled. */
    filled: boolean;
}

export interface LiveSetup {
    id: string;
    title: string;
    side: 'long' | 'short' | 'watch';
    /** How many bars ago the trigger candle closed (0 = current bar). */
    barsAgo: number;
    evidence: string[];
    /** Keywords the scan tool uses to match library skills. */
    keywords: string[];
}

const body = (c: ScanCandle): number => Math.abs(c.close - c.open);
const range = (c: ScanCandle): number => Math.max(c.high - c.low, Number.EPSILON);
const upperWick = (c: ScanCandle): number => c.high - Math.max(c.open, c.close);
const lowerWick = (c: ScanCandle): number => Math.min(c.open, c.close) - c.low;
const isBull = (c: ScanCandle): boolean => c.close >= c.open;

/** RSI(14) after Wilder, one value per candle, NaN at the start. */
export const rsiSeries = (candles: ScanCandle[], period = 14): number[] =>
    nanSeries(rsiSeriesCore(candles.map(c => c.close), period));

/** NaN until the window fills. */
export const smaSeries = (values: number[], period: number): number[] =>
    nanSeries(smaSeriesCore(values, period));

/** Bollinger bands (20, 2) over closes — population SD, same as the chart. */
export const bollinger = (candles: ScanCandle[], period = 20, mult = 2): { mid: number[]; upper: number[]; lower: number[] } => {
    const bands = bollingerSeries(candles.map(c => c.close), period, mult);
    return {
        mid: nanSeries(bands.mid),
        upper: nanSeries(bands.upper),
        lower: nanSeries(bands.lower),
    };
};

/**
 * A gap: the candle opens more than 0.15% past the other end of the one before. After a long run it is exhaustion, out
 * of a narrow range breakaway, within a trend runaway, else common. `filled` means a later candle traded back through
 * it.
 */
export const classifyGaps = (candles: ScanCandle[]): GapInfo[] => {
    const out: GapInfo[] = [];
    const n = candles.length;
    for (let i = 1; i < n; i += 1) {
        const c = candles[i];
        const prev = candles[i - 1];
        const minGap = prev.close * 0.0015;
        let side: 'up' | 'down' | null = null;
        if (c.open - prev.high >= minGap) side = 'up';
        else if (prev.low - c.open >= minGap) side = 'down';
        if (!side) continue;
        const from = side === 'up' ? prev.high : prev.low;
        const to = c.open;
        // Stretched run before the gap → exhaustion candidate.
        let run = 0;
        for (let j = i - 1; j >= Math.max(1, i - 4); j -= 1) {
            if ((side === 'up' && isBull(candles[j])) || (side === 'down' && !isBull(candles[j]))) run += 1;
            else break;
        }
        const prior = candles.slice(Math.max(0, i - 6), i);
        const avgRange = prior.length ? prior.reduce((s, x) => s + range(x), 0) / prior.length : range(c);
        const tightBase = prior.length >= 4 && (Math.max(...prior.map(x => x.high)) - Math.min(...prior.map(x => x.low))) < avgRange * 3;
        let kind: GapInfo['kind'];
        if (run >= 3 && range(c) >= avgRange * 1.8) kind = 'exhaustion';
        else if (tightBase) kind = 'breakaway';
        else if (run >= 2) kind = 'runaway';
        else kind = 'common';
        let filled = false;
        for (let j = i + 1; j < n; j += 1) {
            const back = side === 'up' ? candles[j].low <= from : candles[j].high >= from;
            if (back) { filled = true; break; }
        }
        out.push({ index: i, kind, side, from, to, filled });
    }
    return out;
};

/** Finds the present setups (at least about 40 candles): those that closed within the last 5 candles, the newest first. */
export const scanSetups = (candles: ScanCandle[]): LiveSetup[] => {
    const out: LiveSetup[] = [];
    const n = candles.length;
    if (n < 25) return out;
    const recent = (i: number): boolean => n - 1 - i <= 5;
    const ago = (i: number): number => n - 1 - i;
    const closes = candles.map(c => c.close);
    // The average range of the last 20 closed candles, without the one still open.
    const avgRange = candles.slice(-21, -1).reduce((s, c) => s + range(c), 0) / 20;
    // The high and low of the 30 candles before this one. With this candle included, it would break out of its own
    // range.
    const last = candles[n - 1];
    const priorBars = candles.slice(-31, -1);
    const hi30 = Math.max(...priorBars.map(c => c.high));
    const lo30 = Math.min(...priorBars.map(c => c.low));

    // --- Range edges: breakout with body, or rejection at the edge.
    const nearTop = last.high >= hi30 * 0.998;
    const nearBottom = last.low <= lo30 * 1.002;
    if (nearTop && last.close > hi30 * 0.995 && isBull(last) && body(last) >= range(last) * 0.55 && range(last) >= avgRange * 1.3) {
        out.push({ id: 'range-breakout-up', title: 'Range breakout — close above the 30-bar high', side: 'long', barsAgo: 0,
            evidence: [`close ${fmtPriceShort(last.close)} beyond range high ${fmtPriceShort(hi30)}`, `full-bodied ${fmtPriceShort(range(last))}-range bar vs ${fmtPriceShort(avgRange)} avg`],
            keywords: ['breakout', 'range'] });
    }
    if (nearBottom && last.close < lo30 * 1.005 && !isBull(last) && body(last) >= range(last) * 0.55 && range(last) >= avgRange * 1.3) {
        out.push({ id: 'range-breakout-down', title: 'Range breakdown — close below the 30-bar low', side: 'short', barsAgo: 0,
            evidence: [`close ${fmtPriceShort(last.close)} below range low ${fmtPriceShort(lo30)}`, `full-bodied bar vs avg range`],
            keywords: ['breakout', 'range'] });
    }
    if (nearTop && upperWick(last) >= range(last) * 0.55 && body(last) < range(last) * 0.35) {
        out.push({ id: 'range-fade-top', title: 'Range-edge rejection at the high — fade candidate', side: 'short', barsAgo: 0,
            evidence: [`long upper wick ${fmtPriceShort(upperWick(last))} at range top ${fmtPriceShort(hi30)}`, 'body closed back under the wick'],
            keywords: ['range', 'pin bar', 'rejection'] });
    }
    if (nearBottom && lowerWick(last) >= range(last) * 0.55 && body(last) < range(last) * 0.35) {
        out.push({ id: 'range-fade-bottom', title: 'Range-edge rejection at the low — fade candidate', side: 'long', barsAgo: 0,
            evidence: [`long lower wick ${fmtPriceShort(lowerWick(last))} at range bottom ${fmtPriceShort(lo30)}`, 'body closed back above the wick'],
            keywords: ['range', 'pin bar', 'rejection'] });
    }

    // --- Pin bars at the window extremes (Pin-Bar-Trading-Strategies).
    for (let i = Math.max(1, n - 6); i < n; i += 1) {
        const c = candles[i];
        if (!recent(i)) continue;
        const hi = Math.max(...candles.slice(Math.max(0, i - 10), i + 1).map(x => x.high));
        const lo = Math.min(...candles.slice(Math.max(0, i - 10), i + 1).map(x => x.low));
        if (body(c) > range(c) * 0.34) continue;
        if (lowerWick(c) >= body(c) * 2.5 && lowerWick(c) >= range(c) * 0.6 && c.low <= lo * 1.002) {
            out.push({ id: 'pin-bar-buy', title: 'Bullish pin bar at the local low', side: 'long', barsAgo: ago(i),
                evidence: [`wick ${fmtPriceShort(lowerWick(c))} ≥ 2.5× body at swing low ${fmtPriceShort(lo)}`],
                keywords: ['pin bar', 'rejection'] });
        }
        if (upperWick(c) >= body(c) * 2.5 && upperWick(c) >= range(c) * 0.6 && c.high >= hi * 0.998) {
            out.push({ id: 'pin-bar-sell', title: 'Bearish pin bar at the local high', side: 'short', barsAgo: ago(i),
                evidence: [`wick ${fmtPriceShort(upperWick(c))} ≥ 2.5× body at swing high ${fmtPriceShort(hi)}`],
                keywords: ['pin bar', 'rejection'] });
        }
    }

    // --- Inside-bar mother break (Inside-Bar-Trading-Strategies).
    for (let i = 2; i < n; i += 1) {
        const mother = candles[i - 2];
        const inside = candles[i - 1];
        const brk = candles[i];
        if (!recent(i) || !mother) continue;
        const isInside = inside.high <= mother.high && inside.low >= mother.low;
        if (!isInside) continue;
        if (brk.close > mother.high && isBull(brk)) {
            out.push({ id: 'inside-break-up', title: 'Inside bar resolved UP — close beyond the mother high', side: 'long', barsAgo: ago(i),
                evidence: [`mother range ${fmtPriceShort(range(mother))}, inside contraction, break close ${fmtPriceShort(brk.close)}`],
                keywords: ['inside bar', 'breakout'] });
        } else if (brk.close < mother.low && !isBull(brk)) {
            out.push({ id: 'inside-break-down', title: 'Inside bar resolved DOWN — close below the mother low', side: 'short', barsAgo: ago(i),
                evidence: [`mother range ${fmtPriceShort(range(mother))}, inside contraction, break close ${fmtPriceShort(brk.close)}`],
                keywords: ['inside bar', 'breakout'] });
        }
    }

    // --- Gaps (Gap-Trading-Strategies): unfilled exhaustion → fade, breakaway → join.
    for (const g of classifyGaps(candles.slice(-25)).map(x => ({ ...x, index: x.index + Math.max(0, n - 25) }))) {
        if (!recent(g.index)) continue;
        if (!g.filled && g.kind === 'exhaustion') {
            out.push({ id: 'gap-exhaustion', title: `Unfilled ${g.side} exhaustion gap after a stretched run — reversion candidate`, side: g.side === 'up' ? 'short' : 'long', barsAgo: ago(g.index),
                evidence: [`gap ${fmtPriceShort(g.from)} → ${fmtPriceShort(g.to)} (${g.side}), no retrace yet`, '3+ same-color bars + ≥1.8× range into the gap'],
                keywords: ['gap', 'exhaustion', 'mean reversion'] });
        }
        if (!g.filled && g.kind === 'breakaway') {
            out.push({ id: 'gap-breakaway', title: `Breakaway ${g.side} gap out of a tight base — continuation candidate`, side: g.side === 'up' ? 'long' : 'short', barsAgo: ago(g.index),
                evidence: [`gap ${fmtPriceShort(g.from)} → ${fmtPriceShort(g.to)} (${g.side}) out of a compressed range`, 'gap unfilled so far'],
                keywords: ['gap', 'breakaway', 'breakout'] });
        }
    }

    // --- RSI divergence (Relative-Strength-Index-Strategies).
    const rsi = rsiSeries(candles);
    const swingLow = (vals: number[], i: number): boolean => i > 0 && i < n - 1 && vals[i] <= Math.min(vals[i - 1], vals[i + 1]);
    for (let i = n - 12; i < n - 2; i += 1) {
        if (i < 15 || !recent(i)) continue;
        // Bullish: price lower low, RSI higher low.
        if (swingLow(closes.map(c => c), i) && swingLow(rsi, i)) {
            const later = rsi.slice(i + 2).findIndex((_, k) => closes[i + 2 + k] < closes[i] && !Number.isNaN(rsi[i + 2 + k]) && rsi[i + 2 + k] > rsi[i]);
            if (later >= 0 && recent(i + 2 + later)) {
                out.push({ id: 'rsi-div-bull', title: 'Bullish RSI divergence — price lower low, RSI higher low', side: 'long', barsAgo: ago(i + 2 + later),
                    evidence: [`RSI ${rsi[i].toFixed(1)} → ${rsi[i + 2 + later].toFixed(1)} while price made a lower low`],
                    keywords: ['divergence', 'rsi', 'reversal'] });
            }
        }
    }

    // --- Bollinger plays (Bands Explained + Mean-Reversion).
    const bb = bollinger(candles);
    if (!Number.isNaN(bb.lower[n - 1]) && recent(n - 1)) {
        if (last.close < bb.lower[n - 1] && isBull(last)) {
            out.push({ id: 'band-revert-up', title: 'Closed below the lower band, then a green bar — mean-reversion to mid-band', side: 'long', barsAgo: 0,
                evidence: [`close ${fmtPriceShort(last.close)} vs lower band ${fmtPriceShort(bb.lower[n - 1])}`, `mid-band target ${fmtPriceShort(bb.mid[n - 1])}`],
                keywords: ['bands', 'mean reversion'] });
        }
        if (last.close > bb.upper[n - 1] && !isBull(last)) {
            out.push({ id: 'band-revert-down', title: 'Closed above the upper band, then a red bar — mean-reversion to mid-band', side: 'short', barsAgo: 0,
                evidence: [`close ${fmtPriceShort(last.close)} vs upper band ${fmtPriceShort(bb.upper[n - 1])}`, `mid-band target ${fmtPriceShort(bb.mid[n - 1])}`],
                keywords: ['bands', 'mean reversion'] });
        }
        const walk = candles.slice(-3).every((c, k) => {
            const i = n - 3 + k;
            return c.close > bb.upper[i];
        });
        if (walk) {
            out.push({ id: 'band-walk-up', title: 'Band walk — 3 closes above the upper band (momentum, do NOT fade)', side: 'long', barsAgo: 0,
                evidence: ['three consecutive closes beyond the upper band'],
                keywords: ['bands', 'momentum'] });
        }
    }

    // Second entry in a trend (Al Brooks). The EMA20 is the chart's, `null` at the start.
    const ema20 = emaSeries(closes, 20);
    const emaNow = ema20[n - 1];
    const emaPast = ema20[n - 6];
    if (typeof emaNow === 'number' && typeof emaPast === 'number') {
        const rising = emaNow > emaPast;
        const pullback = candles.slice(-4).some(c => c.low <= emaNow * 1.002);
        if (rising && pullback && isBull(last) && last.close > emaNow) {
            out.push({ id: 'trend-pullback-long', title: 'Trend pullback to rising EMA20 + bullish close — second entry', side: 'long', barsAgo: 0,
                evidence: [`EMA20 rising ${fmtPriceShort(emaPast)} → ${fmtPriceShort(emaNow)}`, 'dip tagged the EMA and closed back above'],
                keywords: ['pullback', 'trend'] });
        }
        const falling = emaNow < emaPast;
        if (falling && pullback && !isBull(last) && last.close < emaNow) {
            out.push({ id: 'trend-pullback-short', title: 'Trend rally to falling EMA20 + bearish close — second entry short', side: 'short', barsAgo: 0,
                evidence: [`EMA20 falling ${fmtPriceShort(emaPast)} → ${fmtPriceShort(emaNow)}`, 'rally tagged the EMA and closed back below'],
                keywords: ['pullback', 'trend'] });
        }
    }

    // --- Failed breakout (Reversal-Trading-Strategies + Profitable-Chart-Patterns).
    for (let i = Math.max(1, n - 6); i < n - 1; i += 1) {
        if (!recent(i)) continue;
        const priorHigh = Math.max(...candles.slice(0, i).map(c => c.high));
        if (candles[i].close > priorHigh && !isBull(candles[i + 1]) && candles[i + 1].close < priorHigh) {
            out.push({ id: 'failed-break-up', title: 'Failed upside breakout — back inside the prior high within a bar', side: 'short', barsAgo: ago(i + 1),
                evidence: [`breaked ${fmtPriceShort(priorHigh)} then closed back under it`, 'classic trap — reversal evidence'],
                keywords: ['breakout', 'failure', 'reversal'] });
        }
    }

    return out.sort((a, b) => a.barsAgo - b.barsAgo);
};
