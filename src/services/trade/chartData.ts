/** Turns the app's candles and analyses into what the chart (lightweight-charts) needs. */

import { Kline } from '../analysis/MarketDataService';
import { TradeAnalysis, Message } from '../../types';
import { buildProposedTradeAnalysis } from './proposedTrade';
import { parsePrice as parsePriceCanonical } from '../../utils/analysisUtils';
import { baseOf } from '../../utils/symbol';

interface CandlePoint {
    time: number; // unix seconds (lightweight-charts UTCTimestamp)
    open: number;
    high: number;
    low: number;
    close: number;
    /** The volume in coins, for VWAP and CVD. */
    volume?: number;
    /** The bought part of it, for the real CVD. Missing in some older data. */
    takerBuyVolume?: number;
}

interface VolumePoint {
    time: number;
    value: number;
    color: string;
}

export const VOLUME_UP = 'rgba(7, 181, 106, 0.45)';   // theme green
export const VOLUME_DOWN = 'rgba(247, 93, 95, 0.45)'; // theme red

export const toCandles = (klines: Kline[]): CandlePoint[] => klines
    .filter(k => Number.isFinite(k.open) && Number.isFinite(k.high) && Number.isFinite(k.low) && Number.isFinite(k.close))
    .map(k => ({
        time: Math.floor(k.time / 1000),
        open: k.open, high: k.high, low: k.low, close: k.close,
        ...(Number.isFinite(k.volume) ? { volume: k.volume } : {}),
        ...(typeof k.takerBuyVolume === 'number' && Number.isFinite(k.takerBuyVolume) ? { takerBuyVolume: k.takerBuyVolume } : {}),
    }));

export const toVolumes = (klines: Kline[]): VolumePoint[] => klines
    .filter(k => Number.isFinite(k.volume))
    .map(k => ({ time: Math.floor(k.time / 1000), value: k.volume, color: k.close >= k.open ? VOLUME_UP : VOLUME_DOWN }));

export interface ChartLevel {
    label: string;
    price: number;
    color: string;
    dashed: boolean;
}

/** A price above zero. For "3210 - 3220" it is the middle, as in all other places. */
const parsePrice = (v: string | number | undefined): number | null => {
    if (v === undefined || v === null) return null;
    const n = typeof v === 'number' ? v : parsePriceCanonical(String(v));
    return Number.isFinite(n) && n > 0 ? n : null;
};

/** Entry, stop and targets of the current analysis as lines. Empty when it is about another coin. */
export const verdictLevels = (analysis: TradeAnalysis | null | undefined, symbol: string): ChartLevel[] => {
    if (!analysis) return [];
    // `baseOf` on both sides, so that a coin such as USDC keeps its name.
    const aCoin = baseOf(analysis.coinName || '');
    const sCoin = baseOf(symbol);
    if (!aCoin || aCoin !== sCoin) return [];
    const levels: ChartLevel[] = [];
    const entry = parsePrice(analysis.entryPoints?.[0]?.price);
    if (entry) levels.push({ label: 'Entry', price: entry, color: '#d4d4d8', dashed: false });
    const sl = parsePrice(analysis.stopLoss);
    if (sl) levels.push({ label: 'Stop', price: sl, color: '#f43f5e', dashed: true });
    // At most two targets, or there would be too many labels.
    (analysis.takeProfit || []).slice(0, 2).forEach((tp, i) => {
        const p = parsePrice(tp.price);
        if (p) levels.push({ label: `TP${i + 1}`, price: p, color: '#10b981', dashed: true });
    });
    return levels;
};
/**
 * The newest message with a plan, whose levels the chart shows. `Message.proposal` has it; older messages have
 * `analysis`. With `symbol`, only plans for that coin count, or a newer one for another coin would hide it.
 */
export const latestChartVerdict = (messages: Message[], symbol?: string | null): TradeAnalysis | null => {
    const wanted = symbol ? baseOf(symbol) : '';
    for (let i = messages.length - 1; i >= 0; i--) {
        const m = messages[i];
        const verdict = m.proposal ? buildProposedTradeAnalysis(m.proposal) : m.analysis;
        if (!verdict) continue;
        if (wanted && baseOf(verdict.coinName || '') !== wanted) continue;
        return verdict;
    }
    return null;
};
