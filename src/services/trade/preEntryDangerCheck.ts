/**
 * preEntryDangerCheck — deterministic, evidence-backed pre-entry warning engine.
 *
 * Pure TypeScript: ZERO React, DOM, or network imports. Reuses canonical
 * `plannedRiskRewardSigned` and `computeCorrelatedPortfolioHeat` so numbers
 * never drift from the Paper Broker or risk gate.
 *
 * Honesty rules:
 *  - Every warning states the exact measured number behind it.
 *  - Never claims "all clear" when live indicators are absent — surfaces an
 *    explicit `unavailableNotes` disclosure instead.
 *  - Informational only: never silently blocks the trader.
 */

import type { TradeIndicatorSnapshot } from '../../types/paper';
import {
    computeCorrelatedPortfolioHeat,
    EXTREME_FUNDING_THRESHOLD,
    type HeatPositionInput,
} from '../paper/preTradeHooksCore';
import { plannedRiskRewardSigned } from '../../utils/riskReward';

export type DangerSeverity = 'caution' | 'high';

export type DangerFlagCode =
    | 'tight_stop_noise'
    | 'counter_htf'
    | 'btc_tide_against'
    | 'low_adx_chop'
    | 'crowded_funding'
    | 'funding_imminent'
    | 'squeeze_exhaustion'
    | 'correlated_beta_heat'
    | 'thin_rr';

export interface PreEntryDangerFlag {
    code: DangerFlagCode;
    severity: DangerSeverity;
    label: string;
    detail: string;
}

export interface PreEntryDangerInput {
    symbol: string;
    side: 'long' | 'short';
    entry: number;
    stopLoss: number;
    takeProfits: readonly number[];
    riskPct?: number;
    indicators?: TradeIndicatorSnapshot | null;
    openPositions?: readonly HeatPositionInput[];
    equityUsd?: number;
    /** Optional BTC-beta heat warning floor (default 2.0%). */
    heatWarnPct?: number;
}

export interface PreEntryDangerResult {
    flags: PreEntryDangerFlag[];
    unavailableNotes: string[];
    projectedNetBetaHeatPct: number | null;
    plannedRr: number | null;
    /** True ONLY when indicators were measured AND zero danger flags fired. */
    clean: boolean;
}

const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);
const finitePos = (n: unknown): n is number => finite(n) && n > 0;

export const evaluatePreEntryDanger = (input: PreEntryDangerInput): PreEntryDangerResult => {
    const flags: PreEntryDangerFlag[] = [];
    const unavailableNotes: string[] = [];
    const long = input.side === 'long';
    const oppDir = long ? 'bearish' : 'bullish';
    const favDir = long ? 'bullish' : 'bearish';

    // 1. Plan geometry (planned R:R & inverted stop guard)
    let plannedRr: number | null = null;
    let geometryInverted = false;
    if (finitePos(input.entry) && finitePos(input.stopLoss) && input.takeProfits.length > 0) {
        const { ratio, inverted } = plannedRiskRewardSigned({
            entry: input.entry,
            stopLoss: input.stopLoss,
            takeProfits: [...input.takeProfits],
            direction: long ? 'Long' : 'Short',
        });
        if (inverted) {
            geometryInverted = true;
        } else if (ratio > 0) {
            plannedRr = ratio;
            if (ratio < 1.2) {
                flags.push({
                    code: 'thin_rr',
                    severity: ratio < 1.0 ? 'high' : 'caution',
                    label: `Thin R:R (${ratio.toFixed(2)}R)`,
                    detail: `Nearest target pays ${ratio.toFixed(2)}R before fees and slippage.`,
                });
            }
        }
    }

    // 2. Correlated BTC-beta portfolio heat (reuses canonical preTradeHooksCore; runs even for first position)
    let projectedNetBetaHeatPct: number | null = null;
    const heatWarnPct = finitePos(input.heatWarnPct) ? input.heatWarnPct : 2.0;
    if (input.openPositions !== undefined || finitePos(input.riskPct)) {
        const heat = computeCorrelatedPortfolioHeat({
            positions: input.openPositions ?? [],
            equityUsd: input.equityUsd,
            candidate: {
                symbol: input.symbol,
                side: input.side,
                riskPct: finitePos(input.riskPct) ? input.riskPct : 1.0,
            },
        });
        projectedNetBetaHeatPct = heat.projectedNetBetaHeatPct;
        if (!heat.reducesNetHeat && heat.projectedAbsNetBetaHeatPct >= heatWarnPct) {
            flags.push({
                code: 'correlated_beta_heat',
                severity: heat.projectedAbsNetBetaHeatPct >= 3.0 ? 'high' : 'caution',
                label: `BTC-beta heat ${heat.projectedNetBetaHeatPct > 0 ? '+' : ''}${heat.projectedNetBetaHeatPct.toFixed(2)}%`,
                detail: `Adding ${input.symbol} (β ${heat.candidateBeta?.toFixed(2) ?? '1.00'}x) lifts net correlated exposure to ${heat.projectedAbsNetBetaHeatPct.toFixed(2)}%.`,
            });
        }
    }

    // 3. Indicator-derived danger checks (honestly disclose when absent)
    const ind = input.indicators;
    if (!ind) {
        unavailableNotes.push('Live entry indicators unavailable — stop-in-ATR, ADX, BTC tide, OI quadrant, and funding checks not run.');
        return { flags, unavailableNotes, projectedNetBetaHeatPct, plannedRr, clean: false };
    }

    const validLossStop = finitePos(input.entry) && finitePos(input.stopLoss)
        && (long ? input.stopLoss < input.entry : input.stopLoss > input.entry);
    if (validLossStop && finitePos(ind.atr)) {
        const ratio = Math.abs(input.entry - input.stopLoss) / ind.atr;
        if (ratio > 0 && ratio < 1.0) {
            flags.push({
                code: 'tight_stop_noise',
                severity: ratio < 0.7 ? 'high' : 'caution',
                label: `Tight stop (${ratio.toFixed(2)} ATR)`,
                detail: `Stop distance is ${ratio.toFixed(2)}× ${ind.interval} ATR — inside normal bar noise.`,
            });
        }
    } else if (validLossStop && finitePos(ind.stopInAtr) && ind.stopInAtr < 1.0) {
        flags.push({
            code: 'tight_stop_noise',
            severity: ind.stopInAtr < 0.7 ? 'high' : 'caution',
            label: `Tight stop (${ind.stopInAtr.toFixed(2)} ATR)`,
            detail: `Stop distance is ${ind.stopInAtr.toFixed(2)}× ${ind.interval} ATR — inside normal bar noise.`,
        });
    }

    if (ind.htfAlignedWithSide === false) {
        flags.push({
            code: 'counter_htf',
            severity: 'high',
            label: 'Counter 1h/4h trend',
            detail: `Higher timeframes lean ${oppDir} against this ${input.side} entry.`,
        });
    }

    const btcDirs = [ind.btcTrend1h, ind.btcTrend4h].filter((d): d is 'bullish' | 'bearish' | 'neutral' => Boolean(d));
    const positiveBtcBeta = ind.symbolBetaToBtc === undefined || ind.symbolBetaToBtc > 0;
    if (positiveBtcBeta && btcDirs.length > 0 && btcDirs.includes(oppDir) && !btcDirs.includes(favDir)) {
        flags.push({
            code: 'btc_tide_against',
            severity: 'caution',
            label: `BTC tide ${oppDir}`,
            detail: `BTC 1h/4h structure is ${oppDir}${finite(ind.symbolBetaToBtc) ? ` (alt β ${ind.symbolBetaToBtc.toFixed(2)}x)` : ''}.`,
        });
    }

    if (finite(ind.adx) && ind.adx < 18) {
        flags.push({
            code: 'low_adx_chop',
            severity: 'caution',
            label: `Low-ADX chop (${ind.adx.toFixed(1)})`,
            detail: `${ind.interval} ADX is ${ind.adx.toFixed(1)} (< 18) — breakout entries frequently whip-saw in chop.`,
        });
    }

    if (finite(ind.fundingRate)) {
        const againstSide = long ? ind.fundingRate > 0 : ind.fundingRate < 0;
        const absRate = Math.abs(ind.fundingRate);
        const pctLabel = `${ind.fundingRate > 0 ? '+' : ''}${(ind.fundingRate * 100).toFixed(4)}%`;
        if (againstSide && absRate >= EXTREME_FUNDING_THRESHOLD) {
            flags.push({
                code: 'crowded_funding',
                severity: 'high',
                label: `Crowded funding (${pctLabel})`,
                detail: `Funding is crowded against ${input.side}s (${pctLabel} per settlement).`,
            });
        }
        if (againstSide && absRate >= 0.0003 && finite(ind.minutesToNextFunding) && ind.minutesToNextFunding <= 30) {
            flags.push({
                code: 'funding_imminent',
                severity: 'caution',
                label: `Funding print in ${ind.minutesToNextFunding}m (${pctLabel})`,
                detail: `Negative carry settlement (${pctLabel}) prints in ${ind.minutesToNextFunding} minutes.`,
            });
        }
    }

    if ((long && ind.oiPriceQuadrant === 'short_covering') || (!long && ind.oiPriceQuadrant === 'long_liquidation')) {
        const quadLabel = ind.oiPriceQuadrant === 'short_covering' ? 'short covering' : 'long liquidation';
        flags.push({
            code: 'squeeze_exhaustion',
            severity: 'caution',
            label: `OI falling (${quadLabel})`,
            detail: `Recent 1h move is driven by ${quadLabel} (OI declining), not fresh ${long ? 'long' : 'short'} build.`,
        });
    }

    return {
        flags,
        unavailableNotes,
        projectedNetBetaHeatPct,
        plannedRr,
        clean: flags.length === 0 && !geometryInverted,
    };
};
