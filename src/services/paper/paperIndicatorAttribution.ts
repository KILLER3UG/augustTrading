/**
 * paperIndicatorAttribution — pure, zero-dependency sanitization, delta math,
 * and deterministic win/loss pattern attribution for TradeIndicatorSnapshot.
 *
 * Kept separate from `paperIndicatorSnapshot` (which imports TA calculators
 * and market data fetchers) so journal, training export, and UI surfaces stay
 * light and never drag `technicalindicators` into the entry bundle.
 */

import type {
    TradeIndicatorDeltas,
    TradeIndicatorSnapshot,
    TradeOutcomeAttribution,
} from '../../types/paper';
import { EXTREME_FUNDING_THRESHOLD } from './preTradeHooksCore';

const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);
const finitePos = (n: unknown): n is number => finite(n) && n > 0;
const round2 = (n: number): number => Math.round(n * 100) / 100;
const round4 = (n: number): number => Math.round(n * 10000) / 10000;
const round6 = (n: number): number => Math.round(n * 1_000_000) / 1_000_000;

const pickEnum = <T extends string>(raw: unknown, allowed: readonly T[]): T | undefined =>
    typeof raw === 'string' && (allowed as readonly string[]).includes(raw) ? (raw as T) : undefined;

const INTERVALS = ['15m', '1h', '4h'] as const;
const SOURCES = ['live_candles', 'backfill_candles'] as const;
const RSI_TRENDS = ['overbought', 'oversold', 'neutral'] as const;
const TRI_TRENDS = ['bullish', 'bearish', 'neutral'] as const;
const MOM_STATES = ['accelerating_up', 'decelerating_up', 'accelerating_down', 'decelerating_down', 'neutral'] as const;
const DIV_STATES = ['bullish', 'bearish', 'none'] as const;
const EMA_STACKS = ['bullish', 'bearish', 'mixed'] as const;
const ADX_REGIMES = [
    'strong_trend_up', 'strong_trend_down', 'weak_trend_up', 'weak_trend_down',
    'ranging', 'volatile_chop', 'compression', 'unavailable',
] as const;
const TREND_STRENGTHS = ['strong_bullish', 'bullish', 'neutral', 'bearish', 'strong_bearish'] as const;
const CLOUD_POS = ['above', 'inside', 'below'] as const;
const VOL_TRENDS = ['high', 'low', 'normal'] as const;
const OBV_TRENDS = ['rising', 'falling', 'flat'] as const;
const CVD_TRENDS = ['buyers_control', 'sellers_control', 'balanced'] as const;
const POC_POS = ['above', 'at', 'below'] as const;
const OI_QUADRANTS = ['new_longs', 'new_shorts', 'short_covering', 'long_liquidation', 'flat'] as const;

/** Safe validator when reloading stored indicator snapshots from disk/JSON. */
export const sanitizeIndicatorSnapshot = (raw: unknown): TradeIndicatorSnapshot | undefined => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
    const r = raw as Record<string, unknown>;
    const interval = pickEnum(r.interval, INTERVALS);
    const source = pickEnum(r.source, SOURCES);
    if (!interval || !source || !finitePos(r.capturedAt)) return undefined;

    const tfRaw = r.tfTrends && typeof r.tfTrends === 'object' && !Array.isArray(r.tfTrends)
        ? r.tfTrends as Record<string, unknown>
        : null;
    const tfTrends: Partial<Record<'15m' | '1h' | '4h', 'bullish' | 'bearish' | 'neutral'>> = {};
    if (tfRaw) {
        for (const tf of INTERVALS) {
            const v = pickEnum(tfRaw[tf], TRI_TRENDS);
            if (v) tfTrends[tf] = v;
        }
    }

    const rsiTrend = pickEnum(r.rsiTrend, RSI_TRENDS);
    const macdTrend = pickEnum(r.macdTrend, TRI_TRENDS);
    const momentumState = pickEnum(r.momentumState, MOM_STATES);
    const rsiDivergence = pickEnum(r.rsiDivergence, DIV_STATES);
    const macdDivergence = pickEnum(r.macdDivergence, DIV_STATES);
    const emaStack = pickEnum(r.emaStack, EMA_STACKS);
    const adxRegime = pickEnum(r.adxRegime, ADX_REGIMES);
    const trendStrength = pickEnum(r.trendStrength, TREND_STRENGTHS);
    const ichimokuVsCloud = pickEnum(r.ichimokuVsCloud, CLOUD_POS);
    const volumeTrend = pickEnum(r.volumeTrend, VOL_TRENDS);
    const obvTrend = pickEnum(r.obvTrend, OBV_TRENDS);
    const obvDivergence = pickEnum(r.obvDivergence, DIV_STATES);
    const cvdTrend = pickEnum(r.cvdTrend, CVD_TRENDS);
    const priceVsPoc = pickEnum(r.priceVsPoc, POC_POS);
    const valueAreaPos = pickEnum(r.valueAreaPos, CLOUD_POS);
    const vwapBias = pickEnum(r.vwapBias, TRI_TRENDS);
    const oiPriceQuadrant = pickEnum(r.oiPriceQuadrant, OI_QUADRANTS);
    const btcTrend1h = pickEnum(r.btcTrend1h, TRI_TRENDS);
    const btcTrend4h = pickEnum(r.btcTrend4h, TRI_TRENDS);

    return {
        interval,
        capturedAt: Math.round(r.capturedAt),
        source,
        ...(finite(r.rsi6) ? { rsi6: r.rsi6 } : {}),
        ...(finite(r.rsi14) ? { rsi14: r.rsi14 } : {}),
        ...(rsiTrend ? { rsiTrend } : {}),
        ...(finite(r.macdDif) ? { macdDif: r.macdDif } : {}),
        ...(finite(r.macdDea) ? { macdDea: r.macdDea } : {}),
        ...(finite(r.macdHist) ? { macdHist: r.macdHist } : {}),
        ...(macdTrend ? { macdTrend } : {}),
        ...(finite(r.stochK) ? { stochK: r.stochK } : {}),
        ...(finite(r.stochD) ? { stochD: r.stochD } : {}),
        ...(finite(r.roc5) ? { roc5: r.roc5 } : {}),
        ...(finite(r.roc20) ? { roc20: r.roc20 } : {}),
        ...(momentumState ? { momentumState } : {}),
        ...(rsiDivergence ? { rsiDivergence } : {}),
        ...(macdDivergence ? { macdDivergence } : {}),
        ...(finitePos(r.ema20) ? { ema20: r.ema20 } : {}),
        ...(finitePos(r.ema50) ? { ema50: r.ema50 } : {}),
        ...(finitePos(r.ema200) ? { ema200: r.ema200 } : {}),
        ...(finite(r.priceVsEma20Pct) ? { priceVsEma20Pct: r.priceVsEma20Pct } : {}),
        ...(finite(r.priceVsEma50Pct) ? { priceVsEma50Pct: r.priceVsEma50Pct } : {}),
        ...(finite(r.priceVsEma200Pct) ? { priceVsEma200Pct: r.priceVsEma200Pct } : {}),
        ...(emaStack ? { emaStack } : {}),
        ...(finite(r.adx) && r.adx >= 0 ? { adx: r.adx } : {}),
        ...(finite(r.plusDi) && r.plusDi >= 0 ? { plusDi: r.plusDi } : {}),
        ...(finite(r.minusDi) && r.minusDi >= 0 ? { minusDi: r.minusDi } : {}),
        ...(adxRegime ? { adxRegime } : {}),
        ...(trendStrength ? { trendStrength } : {}),
        ...(ichimokuVsCloud ? { ichimokuVsCloud } : {}),
        ...(finitePos(r.atr) ? { atr: r.atr } : {}),
        ...(finitePos(r.atrPct) ? { atrPct: r.atrPct } : {}),
        ...(finitePos(r.stopInAtr) ? { stopInAtr: r.stopInAtr } : {}),
        ...(finite(r.bbPercentB) ? { bbPercentB: r.bbPercentB } : {}),
        ...(finite(r.bbBandwidth) && r.bbBandwidth >= 0 ? { bbBandwidth: r.bbBandwidth } : {}),
        ...(finite(r.rvol) && r.rvol >= 0 ? { rvol: r.rvol } : {}),
        ...(volumeTrend ? { volumeTrend } : {}),
        ...(obvTrend ? { obvTrend } : {}),
        ...(obvDivergence ? { obvDivergence } : {}),
        ...(cvdTrend ? { cvdTrend } : {}),
        ...(priceVsPoc ? { priceVsPoc } : {}),
        ...(valueAreaPos ? { valueAreaPos } : {}),
        ...(finite(r.vwapDistPct) ? { vwapDistPct: r.vwapDistPct } : {}),
        ...(vwapBias ? { vwapBias } : {}),
        ...(finite(r.bookImbalancePct) ? { bookImbalancePct: r.bookImbalancePct } : {}),
        ...(Object.keys(tfTrends).length > 0 ? { tfTrends } : {}),
        ...(typeof r.htfAlignedWithSide === 'boolean' ? { htfAlignedWithSide: r.htfAlignedWithSide } : {}),
        ...(finite(r.fundingRate) ? { fundingRate: r.fundingRate } : {}),
        ...(finite(r.minutesToNextFunding) && r.minutesToNextFunding >= 0 ? { minutesToNextFunding: Math.round(r.minutesToNextFunding) } : {}),
        ...(finitePos(r.oiUsd) ? { oiUsd: r.oiUsd } : {}),
        ...(finite(r.oiChange24hPct) ? { oiChange24hPct: r.oiChange24hPct } : {}),
        ...(oiPriceQuadrant ? { oiPriceQuadrant } : {}),
        ...(finitePos(r.longShortRatio) ? { longShortRatio: r.longShortRatio } : {}),
        ...(finitePos(r.topTraderRatio) ? { topTraderRatio: r.topTraderRatio } : {}),
        ...(finitePos(r.takerBuySellRatio) ? { takerBuySellRatio: r.takerBuySellRatio } : {}),
        ...(btcTrend1h ? { btcTrend1h } : {}),
        ...(btcTrend4h ? { btcTrend4h } : {}),
        ...(finite(r.btcRsi14) ? { btcRsi14: r.btcRsi14 } : {}),
        ...(finite(r.btcChange1hPct) ? { btcChange1hPct: r.btcChange1hPct } : {}),
        ...(finite(r.btcFundingRate) ? { btcFundingRate: r.btcFundingRate } : {}),
        ...(finite(r.symbolBetaToBtc) && r.symbolBetaToBtc !== 0 ? { symbolBetaToBtc: r.symbolBetaToBtc } : {}),
    };
};

/** Compute post-entry indicator deltas (exit − entry). Strictly outcome-side. */
export const computeIndicatorDeltas = (
    entry: TradeIndicatorSnapshot | undefined,
    exit: TradeIndicatorSnapshot | undefined,
): TradeIndicatorDeltas | undefined => {
    if (!entry || !exit) return undefined;
    const deltas: TradeIndicatorDeltas = {};
    if (finite(entry.rsi14) && finite(exit.rsi14)) deltas.rsi14Delta = round2(exit.rsi14 - entry.rsi14);
    if (finite(entry.adx) && finite(exit.adx)) deltas.adxDelta = round2(exit.adx - entry.adx);
    if (finite(entry.atrPct) && finite(exit.atrPct)) deltas.atrPctDelta = round4(exit.atrPct - entry.atrPct);
    if (finite(entry.bbPercentB) && finite(exit.bbPercentB)) deltas.bbPercentBDelta = round4(exit.bbPercentB - entry.bbPercentB);
    if (finite(entry.rvol) && finite(exit.rvol)) deltas.rvolDelta = round2(exit.rvol - entry.rvol);
    if (finite(entry.vwapDistPct) && finite(exit.vwapDistPct)) deltas.vwapDistPctDelta = round2(exit.vwapDistPct - entry.vwapDistPct);
    if (finite(entry.priceVsEma20Pct) && finite(exit.priceVsEma20Pct)) {
        const crossed = (entry.priceVsEma20Pct > 0 && exit.priceVsEma20Pct < 0)
            || (entry.priceVsEma20Pct < 0 && exit.priceVsEma20Pct > 0);
        deltas.ema20Crossed = crossed;
    }
    if (entry.macdTrend && exit.macdTrend && entry.macdTrend !== 'neutral' && exit.macdTrend !== 'neutral') {
        deltas.macdFlipped = entry.macdTrend !== exit.macdTrend;
    }
    if (entry.cvdTrend && exit.cvdTrend && entry.cvdTrend !== 'balanced' && exit.cvdTrend !== 'balanced') {
        deltas.cvdFlipped = entry.cvdTrend !== exit.cvdTrend;
    }
    if (typeof entry.htfAlignedWithSide === 'boolean' && typeof exit.htfAlignedWithSide === 'boolean') {
        deltas.htfAlignmentFlipped = entry.htfAlignedWithSide !== exit.htfAlignedWithSide;
    }
    if (finite(entry.fundingRate) && finite(exit.fundingRate)) {
        deltas.fundingDelta = round6(exit.fundingRate - entry.fundingRate);
    }
    if (finitePos(entry.oiUsd) && finitePos(exit.oiUsd)) {
        deltas.oiChangePct = round2(((exit.oiUsd - entry.oiUsd) / entry.oiUsd) * 100);
    }
    return Object.keys(deltas).length > 0 ? deltas : undefined;
};

export interface AnalyzeTradeOutcomeInput {
    side: 'long' | 'short';
    outcome: 'win' | 'loss' | 'even' | 'open';
    grossPnlUsd?: number | null;
    netPnlUsd?: number | null;
    exitReason?: string | null;
    closeReason?: string | null;
    mfeR?: number | null;
    /** Adverse excursion as a positive R magnitude (e.g. 0.7 = moved 0.7R against entry). */
    maeR?: number | null;
    entryIndicators?: TradeIndicatorSnapshot;
    exitIndicators?: TradeIndicatorSnapshot;
}

const HUMAN_TAG: Record<string, string> = {
    aligned_with_htf: 'HTF aligned',
    counter_trend_entry: 'Counter-trend entry',
    overbought_long: 'Bought overbought RSI',
    oversold_short: 'Shorted oversold RSI',
    strong_trend_entry: 'Strong ADX trend',
    low_adx_chop: 'Low-ADX chop',
    high_rvol_entry: 'High RVOL',
    low_rvol_entry: 'Thin volume',
    tight_stop_under_1atr: 'Tight stop (<1 ATR)',
    crowded_funding_against: 'Crowded funding',
    funding_imminent_against: 'Funding print imminent',
    btc_tide_aligned: 'BTC tide aligned',
    btc_tide_against: 'Counter BTC tide',
    oi_build_confirmation: 'OI build confirmed',
    squeeze_exhaustion_entry: 'Squeeze unwind entry',
    obv_divergence_with_side: 'OBV div with side',
    obv_divergence_against: 'OBV div against',
    rsi_divergence_with_side: 'RSI div with side',
    rsi_divergence_against: 'RSI div against',
    flow_with_side: 'CVD with side',
    flow_against_side: 'CVD against side',
    clean_impulse_to_tp: 'Clean run to target',
    low_drawdown_win: 'Low-drawdown win',
    swept_then_recovered: 'Swept then recovered',
    never_moved_in_favor: 'Never moved in favor',
    gave_back_peak_profit: 'Gave back peak profit',
    fee_eroded_profit: 'Fees turned win to loss',
    early_exit_rule_triggered: 'Early exit rule',
    cvd_flipped_against: 'CVD flipped against',
    ema20_broken_against: 'EMA20 broke against',
    macd_flipped_against: 'MACD flipped against',
    momentum_faded_at_exit: 'Momentum faded',
    htf_trend_flipped: 'HTF trend flipped',
    volatility_expanded: 'Volatility expanded',
};

export const labelForPatternTag = (tag: string): string => HUMAN_TAG[tag] ?? tag.replace(/_/g, ' ');

/**
 * Derive deterministic, machine-readable pattern tags + human causal readout
 * explaining HOW a trade won or lost from measured entry/exit indicators and
 * excursion data. Never invents causes when measurements are absent.
 */
export const analyzeTradeOutcomePatterns = (
    input: AnalyzeTradeOutcomeInput,
): TradeOutcomeAttribution | undefined => {
    const tags: string[] = [];
    const e = input.entryIndicators;
    const x = input.exitIndicators;
    const long = input.side === 'long';
    const favDir = long ? 'bullish' : 'bearish';
    const oppDir = long ? 'bearish' : 'bullish';
    const isClosed = input.outcome !== 'open';
    const deltas = isClosed ? computeIndicatorDeltas(e, x) : undefined;

    // 1. Entry setup regime & indicator quality
    if (e) {
        if (e.htfAlignedWithSide === true) tags.push('aligned_with_htf');
        else if (e.htfAlignedWithSide === false) tags.push('counter_trend_entry');

        if (finite(e.rsi14)) {
            if (long && e.rsi14 >= 70) tags.push('overbought_long');
            if (!long && e.rsi14 <= 30) tags.push('oversold_short');
        }
        if (finite(e.adx)) {
            if (e.adx >= 25) tags.push('strong_trend_entry');
            else if (e.adx < 18) tags.push('low_adx_chop');
        }
        if (finite(e.rvol)) {
            if (e.rvol >= 1.5) tags.push('high_rvol_entry');
            else if (e.rvol < 0.7) tags.push('low_rvol_entry');
        }
        if (finitePos(e.stopInAtr) && e.stopInAtr < 1) {
            tags.push('tight_stop_under_1atr');
        }
        if (finite(e.fundingRate)) {
            if ((long && e.fundingRate >= EXTREME_FUNDING_THRESHOLD) || (!long && e.fundingRate <= -EXTREME_FUNDING_THRESHOLD)) {
                tags.push('crowded_funding_against');
            }
            if (finite(e.minutesToNextFunding) && e.minutesToNextFunding <= 30
                && ((long && e.fundingRate >= 0.0003) || (!long && e.fundingRate <= -0.0003))) {
                tags.push('funding_imminent_against');
            }
        }
        const btcDirs = [e.btcTrend1h, e.btcTrend4h].filter((d): d is 'bullish' | 'bearish' | 'neutral' => Boolean(d));
        const positiveBtcBeta = e.symbolBetaToBtc === undefined || e.symbolBetaToBtc > 0;
        if (btcDirs.length > 0 && positiveBtcBeta) {
            if (btcDirs.includes(favDir) && !btcDirs.includes(oppDir)) tags.push('btc_tide_aligned');
            else if (btcDirs.includes(oppDir) && !btcDirs.includes(favDir)) tags.push('btc_tide_against');
        }
        if ((long && e.oiPriceQuadrant === 'new_longs') || (!long && e.oiPriceQuadrant === 'new_shorts')) {
            tags.push('oi_build_confirmation');
        } else if ((long && e.oiPriceQuadrant === 'short_covering') || (!long && e.oiPriceQuadrant === 'long_liquidation')) {
            tags.push('squeeze_exhaustion_entry');
        }
        if (e.obvDivergence === favDir) tags.push('obv_divergence_with_side');
        else if (e.obvDivergence === oppDir) tags.push('obv_divergence_against');

        if (e.rsiDivergence === favDir) tags.push('rsi_divergence_with_side');
        else if (e.rsiDivergence === oppDir) tags.push('rsi_divergence_against');

        if (e.cvdTrend === (long ? 'buyers_control' : 'sellers_control')) tags.push('flow_with_side');
        else if (e.cvdTrend === (long ? 'sellers_control' : 'buyers_control')) tags.push('flow_against_side');
    }

    // 2. Price path & execution mechanics (closed trades only)
    const mfe = finite(input.mfeR) ? input.mfeR : null;
    const mae = finite(input.maeR) ? Math.abs(input.maeR) : null;
    if (isClosed) {
        if (input.outcome === 'loss' && finite(input.grossPnlUsd) && input.grossPnlUsd > 0 && finite(input.netPnlUsd) && input.netPnlUsd <= 0) {
            tags.push('fee_eroded_profit');
        }
        if (input.outcome === 'win' && mae !== null) {
            if (mae <= 0.25) tags.push(input.exitReason === 'tp' ? 'clean_impulse_to_tp' : 'low_drawdown_win');
            else if (mae >= 0.6) tags.push('swept_then_recovered');
        }
        if (input.outcome === 'loss' && mfe !== null) {
            if (mfe < 0.3) tags.push('never_moved_in_favor');
            else if (mfe >= 0.8) tags.push('gave_back_peak_profit');
        }
        if (input.closeReason && /profit.?fade|candle.?invalidation|early.?exit/i.test(input.closeReason)) {
            tags.push('early_exit_rule_triggered');
        }
    }

    // 3. Entry -> Exit indicator shifts (closed trades only)
    if (isClosed && deltas && x) {
        if (deltas.cvdFlipped && x.cvdTrend === (long ? 'sellers_control' : 'buyers_control')) {
            tags.push('cvd_flipped_against');
        }
        if (deltas.ema20Crossed && finite(x.priceVsEma20Pct) && (long ? x.priceVsEma20Pct < 0 : x.priceVsEma20Pct > 0)) {
            tags.push('ema20_broken_against');
        }
        if (deltas.macdFlipped && x.macdTrend === oppDir) {
            tags.push('macd_flipped_against');
        }
        if (finite(deltas.rsi14Delta) && (long ? deltas.rsi14Delta <= -10 : deltas.rsi14Delta >= 10)) {
            tags.push('momentum_faded_at_exit');
        }
        if (deltas.htfAlignmentFlipped && x.htfAlignedWithSide === false) {
            tags.push('htf_trend_flipped');
        }
        if (finite(deltas.atrPctDelta) && deltas.atrPctDelta >= 0.5) {
            tags.push('volatility_expanded');
        }
    }

    if (tags.length === 0 && !deltas) return undefined;

    // Concise factual summary from measured tags & deltas
    const entryFacts: string[] = [];
    if (e && finite(e.rsi14)) entryFacts.push(`RSI14 ${e.rsi14.toFixed(1)}`);
    if (e && finite(e.adx)) entryFacts.push(`ADX ${e.adx.toFixed(1)}`);
    if (e && finite(e.rvol)) entryFacts.push(`RVOL ${e.rvol.toFixed(2)}x`);
    if (e && finitePos(e.stopInAtr)) entryFacts.push(`stop ${e.stopInAtr.toFixed(2)} ATR`);
    if (e?.htfAlignedWithSide === true) entryFacts.push('HTF aligned');
    else if (e?.htfAlignedWithSide === false) entryFacts.push('counter-HTF');

    const shiftFacts: string[] = [];
    if (deltas && finite(deltas.rsi14Delta) && Math.abs(deltas.rsi14Delta) >= 3) {
        shiftFacts.push(`RSI14 ${deltas.rsi14Delta > 0 ? '+' : ''}${deltas.rsi14Delta.toFixed(1)}`);
    }
    if (tags.includes('cvd_flipped_against')) shiftFacts.push('CVD flipped against');
    if (tags.includes('ema20_broken_against')) shiftFacts.push(long ? 'lost EMA20' : 'reclaimed above EMA20');
    if (tags.includes('macd_flipped_against')) shiftFacts.push('MACD flipped');
    if (tags.includes('gave_back_peak_profit') && mfe !== null) shiftFacts.push(`gave back +${mfe.toFixed(1)}R peak`);
    if (tags.includes('never_moved_in_favor') && mfe !== null) shiftFacts.push(`peaked at only +${mfe.toFixed(2)}R`);
    if ((tags.includes('clean_impulse_to_tp') || tags.includes('low_drawdown_win')) && mae !== null) shiftFacts.push(`max drawdown only ${mae.toFixed(2)}R`);
    if (tags.includes('swept_then_recovered') && mae !== null) shiftFacts.push(`survived -${mae.toFixed(2)}R drawdown`);
    if (tags.includes('fee_eroded_profit')) shiftFacts.push('gross positive before fees/funding');

    const parts: string[] = [];
    if (entryFacts.length > 0) parts.push(`Entry: ${entryFacts.join(', ')}.`);
    if (shiftFacts.length > 0) parts.push(`Path/Exit: ${shiftFacts.join(', ')}.`);
    const summary = parts.join(' ') || tags.map(labelForPatternTag).join(' · ');

    return { patternTags: tags, ...(deltas ? { deltas } : {}), summary };
};

/** Compact single-line formatting for `analysis.marketConditions` strings. */
export const formatEntryIndicatorsForMarketConditions = (
    snap: TradeIndicatorSnapshot | undefined,
): { rsi?: string; macd?: string; timeframeAlignment?: string; sentiment?: string; atr?: number } => {
    if (!snap) return {};
    const rsi = finite(snap.rsi14)
        ? `RSI14 ${snap.rsi14.toFixed(1)}${finite(snap.rsi6) ? ` / RSI6 ${snap.rsi6.toFixed(1)}` : ''}${snap.rsiTrend ? ` (${snap.rsiTrend})` : ''}`
        : undefined;
    const macd = snap.macdTrend
        ? `${snap.macdTrend}${finite(snap.macdHist) ? ` (hist ${snap.macdHist > 0 ? '+' : ''}${snap.macdHist.toFixed(4)})` : ''}`
        : undefined;
    const tfAlignment = snap.tfTrends && Object.keys(snap.tfTrends).length > 0
        ? Object.entries(snap.tfTrends).map(([tf, dir]) => `${tf}: ${dir}`).join(' · ')
        : undefined;
    const sentParts = [
        snap.cvdTrend ? `CVD ${snap.cvdTrend.replace(/_/g, ' ')}` : '',
        finite(snap.longShortRatio) ? `L/S ${snap.longShortRatio.toFixed(2)}` : '',
        finite(snap.takerBuySellRatio) ? `Taker ${snap.takerBuySellRatio.toFixed(2)}` : '',
    ].filter(Boolean);
    const sentiment = sentParts.length > 0 ? sentParts.join(' · ') : undefined;
    return {
        ...(rsi ? { rsi } : {}),
        ...(macd ? { macd } : {}),
        ...(tfAlignment ? { timeframeAlignment: tfAlignment } : {}),
        ...(sentiment ? { sentiment } : {}),
        ...(finitePos(snap.atr) ? { atr: snap.atr } : {}),
    };
};
