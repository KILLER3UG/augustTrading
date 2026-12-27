/**
 * What the newest bar of a higher timeframe is doing, compared to the bar before it: expanding, sweeping or staying
 * inside. Several timeframes add up to one weighted bias.
 * The nine states and the weights are the design of "HTF Fractal Bars [Herman]" by helmans13 (TradingView, Mozilla
 * Public License 2.0, https://mozilla.org/MPL/2.0/). No code was copied. Two things differ: the buffer is a percentage
 * of the price, and the price is an input.
 * Missing or broken candles give state 9, which has no vote.
 */

import { Kline } from '../types';

type HtfPhaseCode = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9;

/** The arrow is the direction the state votes for. It is no forecast. */
const HTF_PHASE_LABELS: Record<HtfPhaseCode, string> = {
    1: 'Expansion ▲',
    2: 'Low swept ▲',
    3: 'Outside ▲',
    4: 'Expansion ▼',
    5: 'High swept ▼',
    6: 'Outside ▼',
    7: 'Inside ·',
    8: 'Outside ·',
    9: 'n/a',
};

interface HtfPhase {
    code: HtfPhaseCode;
    label: string;
    /** 1 votes up, -1 down, 0 not at all. */
    dir: -1 | 0 | 1;
}

/** 1 to 3 vote up, 4 to 6 down. */
const phaseDirection = (code: HtfPhaseCode): -1 | 0 | 1 =>
    code >= 1 && code <= 3 ? 1 : code >= 4 && code <= 6 ? -1 : 0;

const na = (): HtfPhase => ({ code: 9, label: HTF_PHASE_LABELS[9], dir: 0 });

const isPrice = (v: number): boolean => Number.isFinite(v) && v > 0;

interface ClassifyOptions {
    /** How far a close must be past the previous high or low, in percent of the price. */
    bufferPct?: number;
    /** The live price. Without it, the close of the last bar. */
    price?: number;
}

/** Compares the last bar with the one before it. The last bar may still be open. */
export const classifyBar = (bars: readonly Kline[], opts: ClassifyOptions = {}): HtfPhase => {
    if (!Array.isArray(bars) || bars.length < 2) return na();
    const prev = bars[bars.length - 2];
    const live = bars[bars.length - 1];
    if (!prev || !live) return na();
    if (![prev.high, prev.low, live.high, live.low].every(Number.isFinite)) return na();
    const raw = opts.price;
    const px = typeof raw === 'number' && isPrice(raw) ? raw : live.close;
    if (!isPrice(px)) return na();

    const pct = Number.isFinite(opts.bufferPct) ? Math.max(0, opts.bufferPct ?? 0) : 0;
    const buf = (pct / 100) * px;

    // An equal high or low doesn't count as taken.
    const tookHigh = live.high > prev.high;
    const tookLow = live.low < prev.low;
    const above = px > prev.high + buf;
    const below = px < prev.low - buf;

    let code: HtfPhaseCode;
    if (tookHigh && tookLow) code = above ? 3 : below ? 6 : 8;
    else if (tookHigh) code = above ? 1 : 5;
    else if (tookLow) code = below ? 4 : 2;
    else code = 7;

    return { code, label: HTF_PHASE_LABELS[code], dir: phaseDirection(code) };
};

interface HtfPhaseEntry {
    timeframe: string;
    bars: readonly Kline[];
    /** Replaces the weight from its place in the list. 0 leaves the timeframe out. */
    weight?: number;
}

interface HtfPhaseRow {
    timeframe: string;
    weight: number;
    code: HtfPhaseCode;
    label: string;
    dir: -1 | 0 | 1;
}

type HtfBias = 'bullish' | 'bearish' | 'conflict' | 'neutral' | 'insufficient';

export interface HtfPhaseRead {
    rows: HtfPhaseRow[];
    /** Timeframes with a state other than 9. */
    active: number;
    bullish: number;
    bearish: number;
    /** Sum of weight × direction. Its size means something only next to `weightSum`. */
    score: number;
    weightSum: number;
    /** How far the timeframes lean one way, 0 to 100. Null without any weight. */
    agreementPct: number | null;
    bias: HtfBias;
    /** False with fewer than two timeframes. */
    usable: boolean;
}

interface AgreementOptions extends ClassifyOptions {
    /** Weight of the first timeframe. Each next one weighs one more. */
    baseWeight?: number;
}

/** The entries must go from the shortest timeframe to the longest, because later ones weigh more. */
export const htfPhaseAgreement = (
    entries: readonly HtfPhaseEntry[],
    opts: AgreementOptions = {},
): HtfPhaseRead => {
    const base = Number.isFinite(opts.baseWeight) ? Math.max(0, opts.baseWeight ?? 1) : 1;
    const rows: HtfPhaseRow[] = (Array.isArray(entries) ? entries : []).map((e, i) => {
        const p = e?.bars ? classifyBar(e.bars, opts) : na();
        const weight = typeof e?.weight === 'number' && Number.isFinite(e.weight)
            ? Math.max(0, e.weight)
            : base + i;
        return { timeframe: String(e?.timeframe ?? `#${i + 1}`), weight, ...p };
    });

    const counted = rows.filter(r => r.code !== 9);
    let score = 0;
    let weightSum = 0;
    for (const r of counted) {
        weightSum += r.weight;
        score += r.weight * r.dir;
    }
    const bullish = counted.filter(r => r.dir > 0).length;
    const bearish = counted.filter(r => r.dir < 0).length;
    const usable = counted.length >= 2 && weightSum > 0;

    let bias: HtfBias;
    if (!usable) bias = 'insufficient';
    else if (score > 0) bias = 'bullish';
    else if (score < 0) bias = 'bearish';
    else bias = bullish > 0 && bearish > 0 ? 'conflict' : 'neutral';

    return {
        rows,
        active: counted.length,
        bullish,
        bearish,
        score,
        weightSum,
        agreementPct: weightSum > 0 ? (100 * Math.abs(score)) / weightSum : null,
        bias,
        usable,
    };
};

export const formatHtfPhaseBlock = (read: HtfPhaseRead): string => {
    if (read.rows.length === 0) return 'HTF bar state: no frames supplied.';
    const detail = read.rows.map(r => `${r.timeframe} ${r.label}(w${r.weight})`).join(' · ');
    if (!read.usable) {
        return `HTF bar state: ${detail} — BIAS UNUSABLE (needs 2+ frames with a state; this is not a neutral read)`;
    }
    const agree = read.agreementPct === null ? '—' : `${read.agreementPct.toFixed(0)}%`;
    return `HTF bar state: ${detail} · net ${read.bias.toUpperCase()} (score ${read.score > 0 ? '+' : ''}${read.score}/${read.weightSum}, agreement ${agree}, ${read.bullish} bull vs ${read.bearish} bear)`;
};
