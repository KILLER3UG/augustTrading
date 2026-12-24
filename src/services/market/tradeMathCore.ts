/**
 * tradeMathCore — the trade's arithmetic as a tool, pure math.
 *
 * It COMPOSES the canonical modules instead of re-deriving them: the planned
 * R:R is `utils/riskReward.plannedRiskRewardSigned` (nearest target,
 * direction-aware, refuses an inverted plan), the costs are
 * `utils/netRiskReward.roundTripCostR` (taker bps, slippage explicitly NOT
 * modeled), the break-even is `utils/netRiskReward.breakEvenWinRate`. A
 * second cost model here is exactly how the card and the journal drifted
 * apart once already.
 *
 * Sizing is ATR-aware: risk% of equity ÷ stop distance. The liquidation
 * price uses the isolated-margin approximation (1/leverage, maintenance
 * margin ignored) — the SAME approximation `utils/ticketSize.computeLiquidationBuffer`
 * documents — and is labelled as an estimate with the model named.
 */

import { plannedRiskRewardSigned, type PlannedRiskDirection } from '../../utils/riskReward';
import { roundTripCostR, breakEvenWinRate, FEE_TAKER_BPS } from '../../utils/netRiskReward';
import type { Kline } from '../../types/message';
import { currentAtr } from './regimeCore';

export interface TradeMathInput {
    direction: PlannedRiskDirection;
    entry: number;
    stopLoss: number;
    takeProfits: Array<number | null | undefined>;
    equityUsd?: number;
    /** Risk as a percent of equity (default 1). */
    riskPercent?: number;
    /** Optional fixed dollar risk budget — takes precedence over `riskPercent`
     *  of equity (matching `utils/ticketSize.computeContractSize`, O-170). */
    riskAmountUsd?: number;
    /** Leverage for the liquidation estimate (default 10). */
    leverage?: number;
    /** Optional per-TP scaling weights (normalized to sum to 1; defaults to equal weights). */
    tpWeights?: number[];
}

export interface TradeMathRead {
    gross: {
        ratio: number;
        risk: number;
        reward: number;
        inverted: boolean;
    };
    costs: {
        costR: number | null;
        /** Net reward at the nearest target, in R (gross − cost). */
        netRewardR: number | null;
        breakEvenWinRatePct: number | null;
        slippageModeled: false;
    };
    sizing: {
        available: boolean;
        reason?: string;
        riskUsd?: number;
        qty?: number;
        notionalUsd?: number;
        /** Notional ÷ equity — the leverage the size actually needs. */
        leverageNeeded?: number;
    };
    liquidation: {
        price: number;
        model: string;
        /** |entry − liquidation| in ATR units (null when ATR unavailable). */
        distanceAtr: number | null;
        estimate: true;
    } | null;
    /** Optional blended multi-TP metrics when ≥2 valid take-profit targets are supplied. */
    blendedMultiTp?: {
        targetsCount: number;
        weights: number[];
        grossRatio: number;
        netRewardR: number | null;
    };
    atr: number | null;
    /** Plan-shape checks derived from the numbers above — no new cost model,
     *  no network. A flag is a reason to look again, never a refusal. */
    checks: {
        /** |entry − stop| as % of entry. */
        stopPct: number;
        /** Stop wider than WIDE_STOP_PCT of entry. */
        wideStop: boolean;
        /** Net reward at the nearest target is ≤ 0R after round-trip cost:
         *  the fee eats the whole target (a fee-negative scalp). */
        feeNegative: boolean;
        /** Cost as a share of gross reward at the nearest target (null when
         *  either is unknown or the plan is inverted). */
        costShareOfReward: number | null;
        /** Stop distance in ATR units (null without ATR). */
        stopAtr: number | null;
        /** Stop inside NOISE_STOP_ATR × ATR — normal noise can take it. */
        noiseStop: boolean;
    };
}

/** Stop width above which the plan is flagged (percent of entry). */
export const WIDE_STOP_PCT = 2.0;
/** Stop distance below which ordinary noise can tag it (ATR units). */
export const NOISE_STOP_ATR = 0.5;

export const computeTradeMath = (input: TradeMathInput, candles: Kline[]): TradeMathRead | null => {
    const { entry, stopLoss } = input;
    if (!Number.isFinite(entry) || !Number.isFinite(stopLoss) || entry <= 0 || stopLoss <= 0) return null;
    // A supplied target that is not a positive finite price REFUSES the read —
    // silently dropping one used to let the remaining arithmetic print a bogus
    // net figure (10.49R, 199.9R) beside the INVERTED PLAN stamp.
    for (const tp of input.takeProfits) {
        if (typeof tp === 'number' && (!Number.isFinite(tp) || tp <= 0)) return null;
    }

    const signed = plannedRiskRewardSigned({
        entry, stopLoss, takeProfits: input.takeProfits, direction: input.direction,
    });
    const stopDistancePct = (Math.abs(entry - stopLoss) / entry) * 100;
    const cost = roundTripCostR({ stopDistancePct });
    // Net reward at the nearest target: gross reward in R minus the cost.
    // An INVERTED plan quotes NO net figure: its signed reward is the distance
    // to a level on the wrong side of entry, and arithmetic on it read like a
    // real expectancy beside the refusal stamp.
    const grossRewardR = signed.risk > 0 && !signed.inverted ? signed.reward / signed.risk : 0;
    const netRewardR = !signed.inverted && cost.known ? Math.round((grossRewardR - (cost.costR as number)) * 10000) / 10000 : null;
    const breakEven = breakEvenWinRate({ rewardRatio: signed.ratio, costR: cost.costR });

    const atr = currentAtr(candles);

    // Sizing: fixed dollar risk budget (when set) or risk% of equity ÷ stop distance.
    const equity = typeof input.equityUsd === 'number' && Number.isFinite(input.equityUsd) && input.equityUsd > 0
        ? input.equityUsd
        : 0;
    const fixedRisk = typeof input.riskAmountUsd === 'number' && Number.isFinite(input.riskAmountUsd) && input.riskAmountUsd > 0
        ? input.riskAmountUsd
        : 0;
    const riskPct = input.riskPercent ?? 1;
    let sizing: TradeMathRead['sizing'];
    if (equity <= 0 && fixedRisk <= 0) {
        sizing = { available: false, reason: 'equity not provided — sizing needs an equity number, never a default' };
    } else if (!(stopDistancePct > 0)) {
        sizing = { available: false, reason: 'stop distance not measurable' };
    } else {
        const riskUsd = fixedRisk > 0 ? fixedRisk : equity * (riskPct / 100);
        const qty = riskUsd / Math.abs(entry - stopLoss);
        const notionalUsd = qty * entry;
        sizing = {
            available: true,
            riskUsd: Math.round(riskUsd * 100) / 100,
            qty: Number(qty.toPrecision(6)),
            notionalUsd: Math.round(notionalUsd * 100) / 100,
            leverageNeeded: equity > 0 ? Math.round((notionalUsd / equity) * 100) / 100 : undefined,
        };
    }

    // Liquidation: the isolated approximation, named. MMR ignored — the same
    // stated limit computeLiquidationBuffer documents.
    let liquidation: TradeMathRead['liquidation'] = null;
    const leverage = input.leverage ?? 10;
    if (leverage > 0) {
        const isLong = input.direction === 'Long';
        const liq = isLong
            ? entry * (1 - 1 / leverage)
            : entry * (1 + 1 / leverage);
        liquidation = {
            price: Number(liq.toPrecision(8)),
            model: `isolated-margin approximation (1/${leverage}, maintenance margin ignored)`,
            distanceAtr: atr && atr > 0 ? Number((Math.abs(entry - liq) / atr).toPrecision(4)) : null,
            estimate: true,
        };
    }

    // Optional blended multi-TP R:R alongside the canonical nearest-TP ratio.
    const validTps = input.takeProfits.filter(
        (tp): tp is number => typeof tp === 'number' && Number.isFinite(tp) && tp > 0,
    );
    let blendedMultiTp: TradeMathRead['blendedMultiTp'];
    if (!signed.inverted && signed.risk > 0 && validTps.length > 1) {
        const isLong = input.direction === 'Long';
        const orderedTps = [...validTps].sort((a, b) => (isLong ? a - b : b - a));
        const rawWeights = Array.isArray(input.tpWeights) && input.tpWeights.length === orderedTps.length
            && input.tpWeights.every(w => typeof w === 'number' && Number.isFinite(w) && w > 0)
            ? input.tpWeights
            : orderedTps.map(() => 1);
        const weightSum = rawWeights.reduce((s, w) => s + w, 0);
        const weights = rawWeights.map(w => Math.round((w / weightSum) * 10000) / 10000);
        const blendedReward = orderedTps.reduce((sum, tp, idx) => {
            const dist = isLong ? tp - entry : entry - tp;
            return sum + Math.max(0, dist) * (rawWeights[idx] / weightSum);
        }, 0);
        const grossRatio = Math.round((blendedReward / signed.risk) * 100) / 100;
        const blendedNetR = cost.known
            ? Math.round((grossRatio - (cost.costR as number)) * 10000) / 10000
            : null;
        blendedMultiTp = {
            targetsCount: orderedTps.length,
            weights,
            grossRatio,
            netRewardR: blendedNetR,
        };
    }

    return {
        gross: {
            ratio: signed.ratio,
            risk: signed.risk,
            reward: signed.reward,
            inverted: signed.inverted,
        },
        costs: {
            costR: cost.costR,
            netRewardR,
            breakEvenWinRatePct: breakEven,
            slippageModeled: false,
        },
        sizing,
        liquidation,
        ...(blendedMultiTp ? { blendedMultiTp } : {}),
        atr,
        checks: {
            stopPct: Math.round(stopDistancePct * 10000) / 10000,
            wideStop: !signed.inverted && stopDistancePct > WIDE_STOP_PCT,
            feeNegative: netRewardR !== null && netRewardR <= 0,
            costShareOfReward: !signed.inverted && cost.known && grossRewardR > 0
                ? Math.round(((cost.costR as number) / grossRewardR) * 10000) / 10000
                : null,
            stopAtr: atr && atr > 0 ? Math.round((Math.abs(entry - stopLoss) / atr) * 100) / 100 : null,
            noiseStop: !signed.inverted && Boolean(atr && atr > 0 && Math.abs(entry - stopLoss) / atr < NOISE_STOP_ATR),
        },
    };
};

/** The fee tier the cost line quotes, echoed for the tool output. */
export const feeTierBps = FEE_TAKER_BPS;

export interface FundingDragInput {
    direction: 'Long' | 'Short';
    entry: number;
    stopLoss: number;
    /** The CURRENT per-settlement funding rate (decimal, e.g. 0.0001 = 0.01%). */
    fundingRate: number;
    /** How many funding settlements fall inside the expected hold. */
    settlements: number;
}

/**
 * Funding carry in R: notional funding ÷ risk. A LONG pays a positive rate
 * (positive dragR = cost); a SHORT receives it (negative dragR = credit).
 * dragR = sign × rate × settlements × (entry / |entry − stop|) — e.g.
 * entry 100 / stop 95, rate 0.0001, 3 settlements → 3 × 0.0001 / 0.05
 * = +0.006 R of cost for the Long (earned by the Short). Pure — pinned.
 */
export const computeFundingDrag = (input: FundingDragInput): number => {
    const stopDistance = Math.abs(input.entry - input.stopLoss);
    if (!(stopDistance > 0) || input.entry <= 0) return 0;
    if (!Number.isFinite(input.fundingRate) || !Number.isFinite(input.settlements) || input.settlements <= 0) return 0;
    const notionalPerRisk = input.entry / stopDistance;
    const directionSign = input.direction === 'Long' ? 1 : -1;
    const raw = Math.round(directionSign * input.fundingRate * input.settlements * notionalPerRisk * 10000) / 10000;
    return raw === 0 ? 0 : raw;
};

/** An entry this far from the price is another coin's plan, not a far limit. */
const OTHER_COIN_GAP = 0.25;

/** Why a plan sent without a coin cannot be the assumed one's, or null. */
export const otherCoinReason = (symbol: string, entry: number, last: number | undefined): string | null =>
    last && Math.abs(entry / last - 1) > OTHER_COIN_GAP
        ? `entry ${entry} is not near ${symbol}'s price ${last}, so this looks like another coin's plan: pass symbol and call again`
        : null;
