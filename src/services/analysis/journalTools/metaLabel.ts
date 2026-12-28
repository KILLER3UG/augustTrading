/** `meta_label`: take, reduce or skip a plan, with reasons. It advises and blocks nothing; only `proposalGate` refuses. */
import type { LoggedTrade } from '../../../types/trade';
import { setupRecord, type SetupRecord } from '../../learning/pastTrades/setupRecord';
import { wilsonInterval95 } from '../../signals/signalAccuracy';
import { plannedRiskRewardSigned, type PlannedRiskDirection } from '../../../utils/riskReward';
import { roundTripCostR, breakEvenWinRate } from '../../../utils/netRiskReward';
import { readRiskState } from '../../market/riskStateCore';
import { metaLabel } from '../../market/metaLabelCore';
import { regimeRead } from '../../market/regimeCore';
import { atr14 } from '../../market/structure/candles';
import type { Kline } from '../../../types/message';
import { MIN_RATE_SAMPLE, journalEnvelope } from './envelope';

/** The rate for today's regime when enough trades support it, else the overall one. `scope` tells the reader which. */
export const pickBaseRate = (
    blended: SetupRecord | null,
    conditioned: SetupRecord | null,
    liveRegime: string | null,
): { stats: SetupRecord | null; scope: string } => {
    const useConditioned = conditioned !== null && conditioned.sample >= MIN_RATE_SAMPLE && conditioned.winRate !== null;
    return useConditioned
        ? { stats: conditioned, scope: `regime ${liveRegime}` }
        : {
            stats: blended,
            scope: liveRegime
                ? `blended — the ${liveRegime} bucket holds ${conditioned?.sample ?? 0} closed row(s), under ${MIN_RATE_SAMPLE}`
                : 'blended — no regime read this turn',
        };
};

export interface MetaLabelPlan {
    coin: string;
    direction: 'Long' | 'Short';
    entry: number;
    stop: number;
    takeProfits: number[];
    /** Whether the setup suits today's market, when the caller knows. */
    regimeApplies?: boolean;
}

export const runMetaLabelTool = async (
    trades: LoggedTrade[],
    plan: MetaLabelPlan,
    candles: Kline[],
    asofMs: number = Date.now(),
): Promise<string> => {
    const tool = 'meta_label';
    const notes: string[] = [
        'ADVISORY — a verdict with reasons; it never refuses a card and never sizes a position by itself (the trader decides)',
        'sources: the journal rows (base rate, heat, drawdown light), the plan\'s own arithmetic (break-even after costs), the 1h regime read',
        `the base rate is conditioned on the live regime only when that bucket holds ≥${MIN_RATE_SAMPLE} closed rows; otherwise it is BLENDED and the scope says so`,
    ];
    const make = journalEnvelope({
        tool,
        asofMs,
        symbol: '(plan)',
        params: { ...plan } as Record<string, unknown>,
        barsUsed: candles.length,
        notes,
        withCheckedAt: true,
    });

    const signed = plannedRiskRewardSigned({
        direction: plan.direction as PlannedRiskDirection,
        entry: plan.entry,
        stopLoss: plan.stop,
        takeProfits: plan.takeProfits,
    });
    if (signed.inverted || signed.ratio <= 0) {
        return make(null, '', 'the plan is inverted or has no computable R:R — meta-label reads a plan that can pay, not one that cannot lose');
    }
    const cost = roundTripCostR({ stopDistancePct: (signed.risk / plan.entry) * 100 });
    const breakEven = cost.known ? breakEvenWinRate({ rewardRatio: signed.ratio, costR: cost.costR }) : null;

    const reg = candles.length >= 80 && atr14(candles) > 0 ? regimeRead(candles) : null;
    // Journal rows hold these two parts. `regimeId` has a third, the bar count, and would match none.
    const liveRegime = reg ? `${reg.direction}:${reg.volatility}` : null;
    const blended = setupRecord({ coin: plan.coin, direction: plan.direction }, trades ?? []);
    const conditioned = liveRegime
        ? setupRecord({ coin: plan.coin, direction: plan.direction }, trades ?? [], { regime: liveRegime })
        : null;
    const { stats, scope: baseRateScope } = pickBaseRate(blended, conditioned, liveRegime);

    const ci = stats && stats.sample >= MIN_RATE_SAMPLE && stats.winRate !== null ? wilsonInterval95(stats.wins, stats.sample) : null;
    const baseRate = stats && ci && stats.winRate !== null
        ? { sample: stats.sample, winRate: stats.winRate, ciLow: ci.low, ciHigh: ci.high }
        : null;

    const risk = readRiskState(trades ?? [], asofMs);

    const read = metaLabel({
        plannedRr: signed.ratio,
        breakEvenWinRatePct: breakEven,
        baseRate,
        baseRateScope,
        regimeApplies: plan.regimeApplies ?? null,
        kellyHalfPct: risk.kelly.available ? risk.kelly.halfKellyPct ?? null : null,
        openPlans: risk.open.count,
        correlated: risk.open.count > 0 && risk.open.byCoin.some(c => c.coin === plan.coin.replace(/USDT$/i, '')),
        drawdownLight: risk.drawdown.light,
    });

    const values = {
        verdict: read.verdict,
        size_fraction_pct: read.sizeFractionPct,
        reasons: read.reasons,
        plan: {
            direction: plan.direction,
            planned_rr: signed.ratio,
            risk_atr: atr14(candles) > 0 ? Math.round((signed.risk / atr14(candles)) * 100) / 100 : null,
            break_even_win_rate_pct: breakEven,
        },
        base_rate: baseRate,
        base_rate_scope: baseRateScope,
        regime_now: reg ? { direction: reg.direction, volatility: reg.volatility, regime_id: reg.regimeId } : null,
        portfolio: { open_plans: risk.open.count, correlated: risk.open.correlated, drawdown_light: risk.drawdown.light, week_r: risk.drawdown.weekR },
        kelly_half_pct: risk.kelly.available ? risk.kelly.halfKellyPct ?? null : null,
        thresholds: read.thresholds,
        note: 'the refusing gate is proposalGate and stays the only one — this read informs the trader, it does not block',
    };
    return make(values, `${read.verdict.toUpperCase()}${read.sizeFractionPct !== null ? ` (${read.sizeFractionPct}% of standard risk)` : ''} — ${read.reasons[0] ?? ''}`);
};
