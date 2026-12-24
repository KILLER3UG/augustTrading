/**
 * proposalConflictSensorCore — deterministic 5-check pre-proposal conflict sensor.
 *
 * Pure TypeScript: ZERO React, DOM, `window`, storage, or network imports
 * (`check:boundaries` enforces this).
 *
 * Evaluates a candidate trade proposal across 5 objective dimensions:
 *  1. `htf_regime_conflict`      — higher-TF (4h / 1h) cached regime opposes direction or chop breakout
 *  2. `spot_perp_conflict`       — spot_vs_perp flow contradicts direction (`perp_chasing` / aligned opposite)
 *  3. `replay_base_rate_conflict`— setup_replay / gate base rate negative expectancy or <40% WR (N >= 5)
 *  4. `correlated_heat_conflict` — projected BTC-beta portfolio heat >= 80% of cap (without reducing net heat)
 *  5. `extreme_funding_conflict` — live/cached funding per settlement >= +0.05% on Long or <= -0.05% on Short
 *  6. `verified_trap_conflict`   — the plan FADES a 1H extreme that measured as a repeatable loser
 *                                   (Agentic-Trading EDGE_FIRST_INVENTORY, 2020-23 train AND 2024
 *                                   check, after fees): Long with 1H RSI(14) < 30 or price in the
 *                                   bottom 10% of the 7-day range; Short with RSI > 70 or top 10%.
 *  7. `stale_evidence_conflict`  — the candle feed the harness math read is two or more closes behind
 *                                   the clock, so ATR/sizing/regime describe an older market.
 *
 * Triggers the bounded 1-pass LLM adversary critique strictly when `flags.length >= 2`.
 */

import {
    computeCorrelatedPortfolioHeat,
    DEFAULT_PRE_TRADE_HOOKS_SETTINGS,
    EXTREME_FUNDING_THRESHOLD,
    type HeatPositionInput,
} from '../paper/preTradeHooksCore';
import type { SpotVsPerpRegime } from '../market/spotVsPerpCore';

export type ProposalConflictFlagId =
    | 'htf_regime_conflict'
    | 'spot_perp_conflict'
    | 'replay_base_rate_conflict'
    | 'correlated_heat_conflict'
    | 'extreme_funding_conflict'
    | 'verified_trap_conflict'
    | 'stale_evidence_conflict';

export interface ProposalConflictFlag {
    id: ProposalConflictFlagId;
    severity: 'warn' | 'high';
    label: string;
    detail: string;
}

export interface ProposalReplayBaseRateInput {
    sampleCount: number;
    /** Win rate in 0..1 (or 0..100 — normalized automatically). */
    winRate?: number | null;
    expectancyR?: number | null;
}

export interface ProposalConflictSensorInput {
    symbol: string;
    direction: 'Long' | 'Short';
    entry: number;
    stopLoss: number;
    takeProfits: readonly number[];
    rationale?: string;
    /** Cached per-TF regimes (prefer 4h -> 1h -> fallback `regime`). */
    regimesByTf?: Partial<Record<'15m' | '1h' | '4h', string>> | null;
    regime?: string | null;
    /** Optional spot_vs_perp flow regime when cached/supplied. */
    spotPerpRegime?: SpotVsPerpRegime | 'unavailable' | null;
    /** Optional setup_replay or gate base-rate statistics (evaluated only when N >= 5). */
    replayStats?: ProposalReplayBaseRateInput | null;
    /** Open paper positions for BTC-beta correlated heat projection. */
    openPositions?: readonly HeatPositionInput[] | null;
    equityUsd?: number | null;
    /** Which equity base `equityUsd` and `openPositions` belong to. Named in
     *  the heat flag so a live-sized ticket can never be read against paper heat. */
    equityBasisLabel?: string | null;
    candidateRiskPct?: number | null;
    maxCorrelatedHeatPct?: number | null;
    betaOverrides?: Readonly<Record<string, number>>;
    /** Live/cached funding rate per settlement, in decimal (e.g. 0.0005 = +0.05%). */
    fundingRate?: number | null;
    /** Latest closed 1H RSI(14), Wilder. Null/absent = not measured, no flag. */
    rsi1h?: number | null;
    /** Where the last 1H close sits in the trailing 7-day (168 x 1H) high-low range, 0..1. */
    pos7dRange?: number | null;
    /** How far the newest CLOSED 15m candle the math read lags the clock, in
     *  candle intervals (0 = the bar that just closed). Null = unknown. */
    candleFeedLagBars?: number | null;
    /** How far the newest CLOSED 1H trap candle lags the clock, in 1H
     *  intervals (0 = the bar that just closed). Null = unknown. */
    trapFeedLagBars?: number | null;
}

export interface ProposalConflictSensorResult {
    flags: ProposalConflictFlag[];
    flagCount: number;
    severity: 'clear' | 'caution' | 'high';
    shouldInvokeAdversary: boolean;
}

const FADE_OR_RECLAIM_RE = /\b(?:fade|reclaim|sweep|mean[\s-]?revert|range[\s-]?(?:high|low|edge|boundar))\b/i;
const MIN_BASE_RATE_SAMPLE = 5;
/** Trap thresholds — copied from the pre-registered pattern library rules
 *  (`rsi_oversold_revert`, `range_extreme_fade`), not tuned here. */
export const TRAP_RSI_OVERSOLD = 30;
export const TRAP_RSI_OVERBOUGHT = 70;
export const TRAP_RANGE_EDGE = 0.1;
/** A feed is stale once it has missed two closes; badly stale at six. */
export const STALE_FEED_LAG_BARS = 2;
export const STALE_FEED_HIGH_LAG_BARS = 6;

/** 1H trap inputs from closed 1H candles (oldest first). Pure. RSI uses the
 *  canonical Wilder series passed in, so this file adds no second RSI. */
export const technicalTrapInputs = (
    candles1h: ReadonlyArray<{ high: number; low: number; close: number }>,
    rsiOf: (closes: number[]) => number | null,
): { rsi1h: number | null; pos7dRange: number | null } => {
    if (candles1h.length < 15) return { rsi1h: null, pos7dRange: null };
    const closes = candles1h.map(c => c.close);
    const rsi1h = rsiOf(closes);
    let pos7dRange: number | null = null;
    if (candles1h.length >= 168) {
        const week = candles1h.slice(-168);
        const hi = Math.max(...week.map(c => c.high));
        const lo = Math.min(...week.map(c => c.low));
        const last = closes[closes.length - 1];
        pos7dRange = hi > lo ? (last - lo) / (hi - lo) : null;
    }
    return { rsi1h: rsi1h !== null && Number.isFinite(rsi1h) ? rsi1h : null, pos7dRange };
};

/** Closes the newest closed candle lags the clock by (0 = just closed). */
export const candleFeedLagBars = (lastOpenMs: number | null | undefined, intervalMs: number, nowMs: number): number | null => {
    if (typeof lastOpenMs !== 'number' || !Number.isFinite(lastOpenMs) || intervalMs <= 0) return null;
    const lagMs = nowMs - (lastOpenMs + intervalMs);
    return lagMs <= 0 ? 0 : Math.floor(lagMs / intervalMs);
};

const normalizeWinRate01 = (raw: number | null | undefined): number | null => {
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) return null;
    return raw > 1 ? raw / 100 : raw;
};

/** Deterministically score the conflict checks for a candidate trade proposal. */
export const evaluateProposalConflicts = (
    input: ProposalConflictSensorInput,
): ProposalConflictSensorResult => {
    const flags: ProposalConflictFlag[] = [];
    const dir = input.direction;
    const isLong = dir === 'Long';

    // 1. HTF Regime Alignment (prefer 4h, then 1h, then general regime)
    const htfTf = input.regimesByTf?.['4h']
        ? '4h'
        : input.regimesByTf?.['1h']
            ? '1h'
            : null;
    const rawRegime = (htfTf ? input.regimesByTf?.[htfTf] : input.regime) ?? '';
    const regHead = rawRegime.trim().toLowerCase().split(':')[0]?.trim() ?? '';
    if (regHead) {
        const isBearRegime = regHead === 'bear' || regHead === 'bearish' || regHead === 'downtrend' || regHead === 'down';
        const isBullRegime = regHead === 'bull' || regHead === 'bullish' || regHead === 'uptrend' || regHead === 'up';
        const isChopRegime = regHead === 'chop' || regHead === 'choppy' || regHead === 'range' || regHead === 'ranging';
        const tfLabel = htfTf ?? 'HTF';

        if (isLong && isBearRegime) {
            flags.push({
                id: 'htf_regime_conflict',
                severity: 'high',
                label: `${tfLabel} regime opposes Long`,
                detail: `${tfLabel} cached regime is ${regHead}; longing counter-trend requires tight sweep/reclaim confirmation.`,
            });
        } else if (!isLong && isBullRegime) {
            flags.push({
                id: 'htf_regime_conflict',
                severity: 'high',
                label: `${tfLabel} regime opposes Short`,
                detail: `${tfLabel} cached regime is ${regHead}; shorting counter-trend requires clear exhaustion/failure.`,
            });
        } else if (isChopRegime && !FADE_OR_RECLAIM_RE.test(input.rationale ?? '')) {
            flags.push({
                id: 'htf_regime_conflict',
                severity: 'warn',
                label: `Chop/range regime (${tfLabel})`,
                detail: `${tfLabel} regime is ${regHead} with no explicit range-edge fade/reclaim thesis stated.`,
            });
        }
    }

    // 2. Spot-vs-Perp Flow Conflict
    const flow = input.spotPerpRegime;
    if (flow && flow !== 'unavailable') {
        if (flow === 'perp_chasing') {
            flags.push({
                id: 'spot_perp_conflict',
                severity: 'warn',
                label: 'Perp chasing without spot support',
                detail: 'spot_vs_perp flow reads perp_chasing — leveraged crowding increases sweep-stop risk.',
            });
        } else if (isLong && flow === 'aligned_bear') {
            flags.push({
                id: 'spot_perp_conflict',
                severity: 'high',
                label: 'Spot + Perp flow aligned bearish',
                detail: 'Both spot and perp CVD are aligned_bear against a Long proposal.',
            });
        } else if (!isLong && flow === 'aligned_bull') {
            flags.push({
                id: 'spot_perp_conflict',
                severity: 'high',
                label: 'Spot + Perp flow aligned bullish',
                detail: 'Both spot and perp CVD are aligned_bull against a Short proposal.',
            });
        }
    }

    // 3. Setup Replay / Gate Base-Rate Conflict (only when N >= 5)
    const stats = input.replayStats;
    if (stats && Number.isFinite(stats.sampleCount) && stats.sampleCount >= MIN_BASE_RATE_SAMPLE) {
        const wr = normalizeWinRate01(stats.winRate);
        const expR = typeof stats.expectancyR === 'number' && Number.isFinite(stats.expectancyR)
            ? stats.expectancyR
            : null;
        const negExp = expR !== null && expR < 0;
        const lowWr = wr !== null && wr < 0.4;
        if (negExp || lowWr) {
            const parts: string[] = [`N=${stats.sampleCount}`];
            if (wr !== null) parts.push(`WR ${(wr * 100).toFixed(0)}%`);
            if (expR !== null) parts.push(`exp ${expR >= 0 ? '+' : ''}${expR.toFixed(2)}R`);
            flags.push({
                id: 'replay_base_rate_conflict',
                severity: negExp ? 'high' : 'warn',
                label: 'Weak historical base rate',
                detail: `Historical sample (${parts.join(', ')}) fails minimum expectancy/hit-rate floor.`,
            });
        }
    }

    // 4. BTC-Beta Correlated Portfolio Heat Conflict (>= 80% of cap, non-hedging)
    const capPct =
        typeof input.maxCorrelatedHeatPct === 'number' && Number.isFinite(input.maxCorrelatedHeatPct) && input.maxCorrelatedHeatPct > 0
            ? input.maxCorrelatedHeatPct
            : DEFAULT_PRE_TRADE_HOOKS_SETTINGS.maxCorrelatedHeatPct;
    const openPositions = input.openPositions ?? [];
    if (openPositions.length > 0) {
        const candidateRiskPct =
            typeof input.candidateRiskPct === 'number' && Number.isFinite(input.candidateRiskPct) && input.candidateRiskPct > 0
                ? input.candidateRiskPct
                : 1.0;
        const heat = computeCorrelatedPortfolioHeat({
            positions: openPositions,
            equityUsd: typeof input.equityUsd === 'number' && input.equityUsd > 0 ? input.equityUsd : undefined,
            candidate: {
                symbol: input.symbol,
                side: isLong ? 'long' : 'short',
                riskPct: candidateRiskPct,
            },
            betaOverrides: input.betaOverrides,
        });
        if (!heat.reducesNetHeat && heat.projectedAbsNetBetaHeatPct >= capPct * 0.8) {
            const breachesCap = heat.projectedAbsNetBetaHeatPct > capPct;
            flags.push({
                id: 'correlated_heat_conflict',
                severity: breachesCap ? 'high' : 'warn',
                label: breachesCap ? 'BTC-beta heat breaches cap' : 'BTC-beta heat near cap',
                detail: `Projected net BTC-beta heat ${heat.projectedAbsNetBetaHeatPct.toFixed(2)}% vs ${capPct.toFixed(1)}% cap (${openPositions.length} open${input.equityBasisLabel ? `, measured against ${input.equityBasisLabel}` : ''}).`,
            });
        }
    }

    // 5. Extreme Funding Crowding Conflict (>= +0.05% per settlement on Long or <= -0.05% on Short)
    if (typeof input.fundingRate === 'number' && Number.isFinite(input.fundingRate)) {
        const crowdedLong = isLong && input.fundingRate >= EXTREME_FUNDING_THRESHOLD;
        const crowdedShort = !isLong && input.fundingRate <= -EXTREME_FUNDING_THRESHOLD;
        if (crowdedLong || crowdedShort) {
            const pct = (input.fundingRate * 100).toFixed(4);
            flags.push({
                id: 'extreme_funding_conflict',
                severity: 'warn',
                label: `Crowded ${isLong ? 'long' : 'short'} funding`,
                detail: `Live funding is ${input.fundingRate >= 0 ? '+' : ''}${pct}% per settlement — entering on the crowded carry side.`,
            });
        }
    }

    // 6. Verified technical traps — fading a 1H extreme. These four rules are
    // the in-app subset of the verified trap list that needs only candles; the
    // cross-market traps (Coinbase premium, US10Y, QQQ lag, DXY, pre-catalyst)
    // come from the macro/trap MCP tool when it is connected.
    const trapHits: string[] = [];
    const rsi1h = typeof input.rsi1h === 'number' && Number.isFinite(input.rsi1h) ? input.rsi1h : null;
    const pos7 = typeof input.pos7dRange === 'number' && Number.isFinite(input.pos7dRange) ? input.pos7dRange : null;
    if (rsi1h !== null) {
        if (isLong && rsi1h < TRAP_RSI_OVERSOLD) trapHits.push(`1H RSI ${rsi1h.toFixed(1)} < ${TRAP_RSI_OVERSOLD} (fading oversold)`);
        if (!isLong && rsi1h > TRAP_RSI_OVERBOUGHT) trapHits.push(`1H RSI ${rsi1h.toFixed(1)} > ${TRAP_RSI_OVERBOUGHT} (fading overbought)`);
    }
    if (pos7 !== null) {
        if (isLong && pos7 < TRAP_RANGE_EDGE) trapHits.push(`price in bottom ${(pos7 * 100).toFixed(0)}% of the 7-day range (fading the low)`);
        if (!isLong && pos7 > 1 - TRAP_RANGE_EDGE) trapHits.push(`price in top ${((1 - pos7) * 100).toFixed(0)}% of the 7-day range (fading the high)`);
    }
    if (trapHits.length > 0) {
        flags.push({
            id: 'verified_trap_conflict',
            severity: 'high',
            label: `Verified trap: ${isLong ? 'Long' : 'Short'} fades a 1H extreme`,
            detail: `${trapHits.join('; ')}. Measured as a repeatable loser after fees in both 2020-23 and 2024 — needs a reason beyond the extreme itself.`,
        });
    }

    // 7. Stale evidence — the 15m math candle feed and/or the 1H trap candle
    // feed is behind the clock. Fold both into ONE `stale_evidence_conflict`
    // flag (highest severity wins) so a single upstream outage cannot double-
    // count toward the adversary trigger.
    const lag15m = typeof input.candleFeedLagBars === 'number' && Number.isFinite(input.candleFeedLagBars) ? input.candleFeedLagBars : null;
    const lag1h = typeof input.trapFeedLagBars === 'number' && Number.isFinite(input.trapFeedLagBars) ? input.trapFeedLagBars : null;
    const stale15m = lag15m !== null && lag15m >= STALE_FEED_LAG_BARS;
    const stale1h = lag1h !== null && lag1h >= STALE_FEED_LAG_BARS;
    if (stale15m || stale1h) {
        const worstLag = Math.max(stale15m ? lag15m : 0, stale1h ? lag1h : 0);
        const parts: string[] = [];
        if (stale15m) parts.push(`15m math feed is ${lag15m.toFixed(0)} closes behind`);
        if (stale1h) parts.push(`1H trap feed is ${lag1h.toFixed(0)} closes behind`);
        flags.push({
            id: 'stale_evidence_conflict',
            severity: worstLag >= STALE_FEED_HIGH_LAG_BARS ? 'high' : 'warn',
            label: stale15m && stale1h
                ? '15m & 1H candle feeds are stale'
                : stale1h
                    ? '1H trap candle feed is stale'
                    : 'Candle feed is stale',
            detail: `${parts.join('; ')} the clock — ATR, sizing, traps and regime describe an older market. Re-read the tape before acting.`,
        });
    }

    const flagCount = flags.length;
    const shouldInvokeAdversary = flagCount >= 2;
    const severity: 'clear' | 'caution' | 'high' =
        flagCount >= 2 ? 'high' : flagCount === 1 ? 'caution' : 'clear';

    return {
        flags,
        flagCount,
        severity,
        shouldInvokeAdversary,
    };
};
