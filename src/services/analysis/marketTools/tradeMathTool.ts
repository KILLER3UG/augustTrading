import { fetchFundingInfo, fetchMarkIndex, normalizeSymbol } from '../MarketDataService';
import {
    computeFundingDrag, computeTradeMath, NOISE_STOP_ATR, otherCoinReason, WIDE_STOP_PCT, type TradeMathRead,
} from '../../market/tradeMathCore';
import { fetchRecentCandles } from './closedCandles';
import { answer, atrsBetween, fetchFailed, FUTURES_VENUE, refuse, type ToolCall } from './toolAnswer';

/** `trade_math`: the numbers of a plan, so that the model never calculates them itself. */

interface TradeMathOptions {
    equityUsd?: number;
    riskPercent?: number;
    leverage?: number;
    tf?: string;
    asofMs?: number;
    tpWeights?: number[];
    /** With this, the answer has the funding for that time. */
    expectedHoldHours?: number;
    sizingNote?: string;
    /** The model named no coin, so the chart's coin was taken. */
    symbolAssumed?: boolean;
}

interface Plan { direction: 'Long' | 'Short'; entry: number; stopLoss: number }

const checkFlags = ({ gross, checks }: TradeMathRead): Array<{ name: string; detail: string }> => {
    if (gross.inverted) return [];
    return [
        ...(checks.feeNegative ? [{ name: 'FEE-NEGATIVE', detail: 'round-trip cost eats the whole nearest target' }] : []),
        ...(checks.wideStop ? [{ name: 'WIDE STOP', detail: `${checks.stopPct}% of entry (> ${WIDE_STOP_PCT}%)` }] : []),
        ...(checks.noiseStop ? [{ name: 'NOISE STOP', detail: `${checks.stopAtr} ATR (< ${NOISE_STOP_ATR} ATR)` }] : []),
    ];
};

// ── funding ─────────────────────────────────────────────────────────────────

/** How many payments fall inside the hold: the first one after `minutesToNext`, then one per interval. */
const paymentsInHold = (holdMinutes: number, intervalMinutes: number, minutesToNext: number | null): number => {
    if (minutesToNext === null) return Math.floor(holdMinutes / intervalMinutes);
    return holdMinutes < minutesToNext ? 0 : 1 + Math.floor((holdMinutes - minutesToNext) / intervalMinutes);
};

/**
 * What holding the position costs in funding, in R, at the current rate. It stands beside the result after fees and is
 * never part of it. Null when the rate is unknown.
 */
const fundingRead = async (symbol: string, plan: Plan, holdHours: number, asofMs: number) => {
    const [mark, measuredHours] = await Promise.all([fetchMarkIndex(symbol), fetchFundingInfo(symbol)]);
    if (!mark.available || !Number.isFinite(mark.lastFundingRate)) return null;
    const rate = mark.lastFundingRate;
    // Not every coin pays every 8 hours, so the answer says when that was only assumed.
    const intervalHours = measuredHours ?? 8;
    const minutesToNext = mark.nextFundingTime > asofMs ? Math.round((mark.nextFundingTime - asofMs) / 60_000) : null;
    const settlements = paymentsInHold(holdHours * 60, intervalHours * 60, minutesToNext);
    const dragR = computeFundingDrag({ ...plan, fundingRate: rate, settlements });
    const interval = measuredHours === null ? 'ASSUMED 8h' : `measured ${intervalHours}h`;
    return {
        funding: {
            rate,
            settlements,
            fundingIntervalHours: intervalHours,
            intervalSource: measuredHours === null ? 'assumed 8h funding interval' : 'fundingInfo',
            dragR,
            minutesToNextSettlement: minutesToNext,
            assumption: 'current per-settlement rate persists over the expected hold',
        },
        note: `funding ${dragR > 0 ? 'cost' : 'credit'} ${Math.abs(dragR)}R over ${holdHours}h (${settlements} settlement${settlements === 1 ? '' : 's'} × ${rate} at a ${interval} interval; ${plan.direction === 'Long' ? 'long pays' : 'short receives'} a positive rate); next settlement in ${minutesToNext ?? '?'}m`,
    };
};

// ── the summary ─────────────────────────────────────────────────────────────

const summaryOf = (read: TradeMathRead, flags: readonly string[]): string => {
    const { gross, costs, sizing, blendedMultiTp: blended } = read;
    const net = gross.inverted
        ? 'net — (inverted: no net R:R is quoted)'
        : costs.netRewardR !== null ? `net ${costs.netRewardR} of costs` : 'net —';
    const blendedNet = blended && blended.netRewardR !== null ? ` / ${blended.netRewardR}R net` : '';
    return [
        `R:R ${gross.ratio} gross, ${net}`,
        blended ? ` (blended ${blended.targetsCount}-TP ${blended.grossRatio}R gross${blendedNet})` : '',
        gross.inverted ? ' — INVERTED PLAN' : '',
        flags.length > 0 ? ` — ${flags.join(', ')}` : '',
        sizing.available ? `, size ${sizing.qty} @ ${sizing.leverageNeeded}× needed` : ', size unavailable (no equity)',
    ].join('');
};

export const runTradeMathTool = async (
    symbolInput: string,
    direction: 'Long' | 'Short',
    entry: number,
    stopLoss: number,
    takeProfits: number[],
    options: TradeMathOptions = {},
): Promise<string> => {
    const symbol = normalizeSymbol(symbolInput);
    const { equityUsd, riskPercent, leverage, tpWeights, expectedHoldHours, symbolAssumed, sizingNote, tf = '15m', asofMs = Date.now() } = options;
    const plan: Plan = { direction, entry, stopLoss };
    const notes = [FUTURES_VENUE, 'cost model: taker bps, slippage NOT modeled (utils/netRiskReward)'];
    if (sizingNote) notes.push(sizingNote);
    if (symbolAssumed) notes.push(`no symbol given: ${symbol}, the chart's coin, was assumed`);
    const call: ToolCall = {
        tool: 'trade_math', asof: asofMs, symbol, tf, params: { ...plan }, notes, evidence: 'structural',
    };
    try {
        const candles = await fetchRecentCandles(symbol, tf, 100, asofMs);
        const otherCoin = symbolAssumed ? otherCoinReason(symbol, entry, candles.at(-1)?.close) : null;
        if (otherCoin) return refuse(call, candles.length, otherCoin);
        const sizing = { equityUsd, riskPercent, leverage, tpWeights };
        const read = computeTradeMath({ ...plan, takeProfits, ...sizing }, candles);
        if (!read) return refuse(call, candles.length, 'entry, stop loss and every take-profit must be positive finite numbers');

        const { gross, atr } = read;
        if (gross.inverted) notes.push('plan is INVERTED for its stated direction — stop/target on the wrong sides; levels refused, not repaired');
        const flags = checkFlags(read);
        notes.push(...flags.map(({ name, detail }) => `${name}: ${detail}`));
        const wantsFunding = !gross.inverted && Number.isFinite(expectedHoldHours) && (expectedHoldHours ?? 0) > 0;
        const held = wantsFunding ? await fundingRead(symbol, plan, expectedHoldHours ?? 0, asofMs) : null;
        if (held) notes.push(held.note);
        const inAtrs = (distance: number): number | null => (atr && atr > 0 ? atrsBetween(distance, 0, atr) : null);
        return answer(call, candles.length, {
            params: { ...plan, takeProfits, ...sizing },
            values: { ...read, ...(held ? { funding: held.funding } : {}) },
            distancesAtr: {
                stop_atr: inAtrs(gross.risk),
                target_atr: gross.inverted ? null : inAtrs(gross.reward),
            },
            summary: summaryOf(read, flags.map(flag => flag.name)),
        });
    } catch (error) {
        return fetchFailed(call, error);
    }
};
