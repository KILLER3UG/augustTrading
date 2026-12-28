import {
    fetchFundingRateHistory, fetchLongShortRatio, fetchMarkIndex, fetchOpenInterest, fetchOpenInterestHistory,
    fetchRecentLiquidations, fetchTakerBuySellRatio, fetchTopTraderRatio, normalizeSymbol,
} from '../MarketDataService';
import { baseOf } from '../../../utils/symbol';
import { btcRelative, relativeStrengthRank } from '../../market/crossMarketCore';
import { fundingState, liquidationRisk, oiPriceState, positioningState } from '../../market/derivativesCore';
import { ensureTradableSymbol, fetchRecentCandles } from './closedCandles';
import { answer, fetchFailed, FUTURES_VENUE, refuse, type ToolCall } from './toolAnswer';

/** `derivatives_state`: open interest, funding, long/short ratios and liquidations. `btc_relative`: a coin against BTC. */

const words = (id: string): string => id.replace(/_/g, ' ');

export const runDerivativesStateTool = async (
    symbolInput: string,
    asofMs: number = Date.now(),
): Promise<string> => {
    const symbol = normalizeSymbol(symbolInput);
    const notes = [FUTURES_VENUE, 'thresholds are declared starting parameters to validate, not edges'];
    const call: ToolCall = {
        tool: 'derivatives_state', asof: asofMs, symbol, tf: '1h', params: {}, notes, evidence: 'documented',
    };
    try {
        await ensureTradableSymbol(symbol);
        const candles = await fetchRecentCandles(symbol, '1h', 30, asofMs).catch(() => []);
        // Each source may fail by itself. The others still give their part of the answer.
        const [oiRows, fundingRows, mark, taker, topTraders, retail, openInterest, liquidations] = await Promise.all([
            fetchOpenInterestHistory(symbol).catch(() => []),
            fetchFundingRateHistory(symbol, 21).catch(() => []),
            fetchMarkIndex(symbol).catch(() => null),
            fetchTakerBuySellRatio(symbol).catch(() => null),
            fetchTopTraderRatio(symbol).catch(() => null),
            fetchLongShortRatio(symbol).catch(() => null),
            fetchOpenInterest(symbol).catch(() => null),
            fetchRecentLiquidations(symbol).catch(() => null),
        ]);
        const prices = candles.map(c => ({ t: c.time, close: c.close }));
        const liveMark = mark?.available ? mark : null;
        const oi = oiPriceState(prices, oiRows);
        const funding = fundingRows.length >= 3 || liveMark
            ? fundingState(fundingRows, liveMark?.lastFundingRate ?? null, prices, liveMark?.nextFundingTime ?? null, asofMs)
            : null;
        const positioning = taker || topTraders || retail
            ? positioningState({
                takerRatio: taker?.ratio ?? null,
                topTraderRatio: topTraders?.ratio ?? null,
                longShortRatio: retail?.ratio ?? null,
            }, prices)
            : null;
        if (!oi && !funding && !positioning) {
            notes.push('no derivatives series came back for this asset');
            return refuse(call, candles.length, 'derivatives data unavailable for this asset — never invent OI, funding or positioning numbers');
        }
        const measured = liquidations && liquidations.available !== false && !liquidations.unavailableReason ? liquidations : null;
        const liquidation = liquidationRisk({
            liquidationsUsd: measured?.totalRecentLiquidations ?? null,
            oiUsd: openInterest && openInterest.oiValue > 0 ? openInterest.oiValue : null,
            dominantSide: measured?.dominantLiquidations ?? null,
            unavailableReason: liquidations?.unavailableReason,
            windowMinutes: liquidations?.windowMinutes,
        });

        const summary = [
            oi && `${words(oi.quadrant)}${oi.divergence.kind ? ` (${words(oi.divergence.kind)} ×${oi.divergence.consecutiveBars})` : ''}`,
            funding && `funding ${funding.current !== null ? `${(funding.current * 100).toFixed(4)}%` : 'n/a'}${funding.extreme ? ' EXTREME' : ''}, p${funding.percentile ?? '?'}`,
            liquidation.available && `liq intensity ${liquidation.intensityPct}% (${liquidation.band})`,
        ].filter(Boolean).join('; ');
        return answer(call, candles.length, {
            values: {
                oi_price_state: oi,
                funding_state: funding,
                positioning,
                liquidation_risk: liquidation,
                series_depth: {
                    oi_points: oiRows.length,
                    funding_points: fundingRows.length,
                    price_points: prices.length,
                    note: 'OI 24×1h (1 day), funding ~21 settlements (days: see the funding note) — training use must respect this depth (tools-upgrade §5)',
                },
            },
            summary: summary || 'derivatives series present but too thin to read',
            ...(summary ? {} : { reason: 'series too thin for any read' }),
        });
    } catch (error) {
        return fetchFailed(call, error, 'derivatives fetch failed');
    }
};

// ── btc_relative ────────────────────────────────────────────────────────────

/** The coins a coin is ranked against. Only a few, because each one is a call to Binance. */
const PEERS = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'BNBUSDT', 'XRPUSDT'];

const returnPct = (closes: number[], window: number): number => {
    const start = closes[closes.length - 1 - window];
    return closes.length > window ? ((closes[closes.length - 1] - start) / start) * 100 : 0;
};

export const runBtcRelativeTool = async (
    symbolInput: string,
    window: number = 30,
    asofMs: number = Date.now(),
): Promise<string> => {
    const symbol = normalizeSymbol(symbolInput);
    const call: ToolCall = {
        tool: 'btc_relative', asof: asofMs, symbol, tf: '1h', params: { window }, notes: [FUTURES_VENUE], evidence: 'documented',
    };
    try {
        const bars = Math.min(120, Math.max(15, window + 5));
        const closesOf = async (coin: string): Promise<number[]> =>
            (await fetchRecentCandles(coin, '1h', bars, asofMs)).map(c => c.close);
        const [coin, btc, eth] = await Promise.all([closesOf(symbol), closesOf('BTCUSDT'), closesOf('ETHUSDT')]);
        const read = btcRelative(coin, btc, eth.length > 0 ? eth : null, window);
        if (!read) return refuse(call, coin.length, `need ≥10 aligned 1h closes for the pair (alt ${coin.length}, BTC ${btc.length})`);

        const base = baseOf(symbol);
        const isRanked = base !== 'BTC' && base !== 'ETH';
        const rankWindow = Math.min(read.windowBars, bars - 1);
        const rank = isRanked
            ? relativeStrengthRank(base, returnPct(coin, rankWindow), await Promise.all(PEERS.map(async peer => ({
                symbol: baseOf(peer), windowReturnPct: returnPct(await closesOf(peer), rankWindow),
            }))))
            : null;
        return answer(call, read.windowBars, {
            values: { ...read, relative_strength_rank: rank, peer_set: isRanked ? PEERS.map(peer => baseOf(peer)) : [] },
            summary: `alt/BTC z ${read.ratioZScore}, momentum ${read.ratioMomentumPct}% over ${read.windowBars}h; corr(BTC) ${read.correlationBtc}, beta ${read.betaBtc}${rank ? `; RS rank ${rank.find(r => r.rank === 1)?.symbol ?? ''} leads` : ''}`,
        });
    } catch (error) {
        return fetchFailed(call, error);
    }
};
