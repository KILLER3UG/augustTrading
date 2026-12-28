import { TradeAnalysis } from '../types';
import { parsePrice } from './analysisUtils';
import { isolatedLiquidationMove } from './liquidation';

/** One step in working out the size, with its reason. The trader sees every step. */
export interface SizeAdjustment {
    type: 'neutral' | 'risk-veto' | 'skill-veto' | 'gate-cap' | 'downgrade' | 'grade-tier' | 'equity';
    label: string;
    /** Factor on the full size. 0 means no trade, 1 no change. */
    fractionEffect: number;
}

export interface TicketSize {
    label: 'full' | 'half' | 'none';
    fraction: number;
    reason: string;
    /** In the order they were applied. Empty when nothing lowered the size. */
    adjustments: SizeAdjustment[];
}

/** Callers compare with this text. */
export const EQUITY_NOT_SET = 'Equity not set';

export interface ContractSize extends TicketSize {
    equityUsd: number;
    leverage: number;
    riskUsd: number;
    notionalUsd: number;
    qty: number | null;
    unit: string;
    line: string;
    riskPercent: number;
    /** 0 when the amount came from `riskPercent`. */
    riskAmountUsd: number;
}

/**
 * Whether there was anything to work out a size from: equity or a fixed amount. Checking only the equity would hide a
 * size from the fixed amount.
 */
export const hasSizingBasis = (t: Pick<ContractSize, 'equityUsd' | 'riskAmountUsd'>): boolean =>
    t.equityUsd > 0 || t.riskAmountUsd > 0;

export interface LiquidationBuffer {
    stopMovePct: number;
    liquidationMovePct: number;
    bufferPct: number;
    line: string;
}

export const computeTicketSize = (analysis: TradeAnalysis): TicketSize => {
    if (analysis.confidence === 'Avoid' || analysis.direction === 'Neutral' || analysis.riskVeto) {
        const label = analysis.riskVeto || 'No trade';
        return {
            label: 'none',
            fraction: 0,
            reason: label,
            adjustments: [{ type: analysis.riskVeto ? 'risk-veto' : 'neutral', label, fractionEffect: 0 }],
        };
    }
    const skill = (analysis.validationWarnings ?? []).find(w => /SKILL VETO|NOTEBOOK SKILL VETO/i.test(w));
    if (skill) return {
        label: 'none', fraction: 0, reason: 'Skill veto',
        adjustments: [{ type: 'skill-veto', label: 'Skill veto — a learned notebook rule blocks this setup', fractionEffect: 0 }],
    };
    // A full analysis has its limit in `gateResult`, a presented plan in `gate`. Both must lower the size.
    const cap = analysis.gateResult?.confidenceCap ?? analysis.gate?.confidenceCap;
    if (typeof cap === 'number' && cap < 0.7) {
        const label = `Gate cap ${Math.round(cap * 100)}%`;
        return {
            label: 'half', fraction: 0.5, reason: label,
            adjustments: [{ type: 'gate-cap', label: `${label} — the risk gate caps confidence below 70%`, fractionEffect: 0.5 }],
        };
    }
    if (analysis.originalConfidence === 'High' && analysis.confidence !== 'High') {
        const label = `Downgraded from ${analysis.originalConfidence}`;
        return {
            label: 'half', fraction: 0.5, reason: label,
            adjustments: [{ type: 'downgrade', label: `${label} — a validation penalty cut the confidence`, fractionEffect: 0.5 }],
        };
    }
    return { label: 'full', fraction: 1, reason: 'Uncapped', adjustments: [] };
};

const parseNum = (value?: string): number | undefined => {
    const n = parsePrice(value ?? '');
    return Number.isFinite(n) && n > 0 ? n : undefined;
};

/**
 * The size that loses the chosen risk between entry and stop. `extraAdjustments` are steps the caller worked out
 * before, such as the one for the grade.
 */
export const computeContractSize = (
    analysis: TradeAnalysis,
    equityUsd: number,
    leverage: number,
    riskPercent = 1,
    extraAdjustments: SizeAdjustment[] = [],
    riskAmountUsd = 0,
): ContractSize => {
    const base = computeTicketSize(analysis);
    const trail = [...base.adjustments, ...extraAdjustments];
    const lev = leverage > 0 ? leverage : 1;
    const riskPct = Number.isFinite(riskPercent) && riskPercent > 0
        ? Math.min(10, Math.max(0.1, riskPercent))
        : 1;
    const eq = equityUsd > 0 ? equityUsd : 0;
    // The fixed amount needs no equity.
    const fixedRisk = Number.isFinite(riskAmountUsd) && riskAmountUsd > 0 ? riskAmountUsd : 0;
    // Without equity there is no size, because a made-up account would give a number that looks real.
    if (eq <= 0 && fixedRisk <= 0 && base.fraction > 0) {
        return {
            ...base,
            label: 'none',
            fraction: 0,
            reason: EQUITY_NOT_SET,
            adjustments: [...trail, { type: 'equity', label: 'Nothing sized — set your account equity in Settings → Risk', fractionEffect: 0 }],
            equityUsd: 0,
            leverage: lev,
            riskUsd: 0,
            notionalUsd: 0,
            qty: null,
            unit: '',
            line: 'Equity not set — add your account equity in Settings to size this trade',
            riskPercent: riskPct,
            riskAmountUsd: fixedRisk,
        };
    }
    if (base.fraction <= 0) {
        return {
            ...base,
            adjustments: trail,
            equityUsd: eq,
            leverage: lev,
            riskUsd: 0,
            notionalUsd: 0,
            qty: null,
            unit: '',
            line: 'No size',
            riskPercent: riskPct,
            riskAmountUsd: fixedRisk,
        };
    }
    const entry = parseNum(analysis.entryPoints?.[0]?.price);
    const sl = parseNum(analysis.stopLoss);
    let riskUsd = (fixedRisk > 0 ? fixedRisk : eq * (riskPct / 100)) * base.fraction;
    const stopDist = entry && sl ? Math.abs(entry - sl) / entry : 0;
    let qty = entry && stopDist > 0 ? riskUsd / (entry * stopDist) : null;
    let notionalUsd = qty && entry ? qty * entry : riskUsd * lev;

    // A very tight stop can ask for a position that the account can't carry, and the exchange would refuse it. The size
    // is lowered to what fits, and the risk is worked out again.
    const maxNotionalUsd = eq * lev;
    if (maxNotionalUsd > 0 && notionalUsd > maxNotionalUsd) {
        const uncappedNotionalUsd = notionalUsd;
        const fractionEffect = Math.round((maxNotionalUsd / uncappedNotionalUsd) * 100) / 100;
        notionalUsd = maxNotionalUsd;
        if (entry) qty = notionalUsd / entry;
        if (stopDist > 0) riskUsd = notionalUsd * stopDist;
        trail.push({
            type: 'equity',
            label: `Leverage cap — the stop-based size needed $${Math.round(uncappedNotionalUsd)} notional but ${lev}x on $${Math.round(eq)} allows $${Math.round(maxNotionalUsd)}; size clamped, effective risk $${Math.round(riskUsd)}`,
            fractionEffect,
        });
    }

    // Without equity there is no limit to compare with, so the trader sees the margin they need.
    if (eq <= 0 && fixedRisk > 0 && notionalUsd > 0) {
        trail.push({
            type: 'equity',
            label: `Fixed risk $${Math.round(fixedRisk)} — equity not set, so no leverage cap applied; needs $${Math.round(notionalUsd / lev)} margin at ${lev}x`,
            fractionEffect: 1,
        });
    }

    const coin = (analysis.coinName || '').replace(/USDT$/i, '') || 'qty';
    const qtyText = qty !== null
        ? `${qty >= 1 ? qty.toFixed(3) : qty.toPrecision(3)} ${coin}`
        : `${lev}x notional`;
    return {
        ...base,
        adjustments: trail,
        equityUsd: eq,
        leverage: lev,
        riskUsd,
        notionalUsd,
        qty,
        unit: coin,
        line: `${qtyText} · $${Math.round(riskUsd)} risk`,
        riskPercent: riskPct,
        riskAmountUsd: fixedRisk,
    };
};

/**
 * The distance between the stop and the liquidation price. Positive means that the stop comes first. An estimate for
 * isolated margin (`liquidation.ts`). With cross margin it depends on the whole account, so the result is
 * null.
 */
export const computeLiquidationBuffer = (
    entry?: string,
    stopLoss?: string,
    leverage = 1,
    marginMode: 'isolated' | 'cross' = 'isolated',
): LiquidationBuffer | null => {
    const lev = leverage > 0 ? leverage : 1;
    if (lev < 2) return null;
    if (marginMode === 'cross') return null;
    const entryN = parseNum(entry);
    const slN = parseNum(stopLoss);
    if (!entryN || !slN) return null;
    const stopMovePct = (Math.abs(entryN - slN) / entryN) * 100;
    const liquidationMovePct = 100 * isolatedLiquidationMove(lev);
    const bufferPct = liquidationMovePct - stopMovePct;
    if (bufferPct <= 0) {
        return {
            stopMovePct,
            liquidationMovePct,
            bufferPct,
            line: `SL is past isolated liquidation at ${lev}x`,
        };
    }
    return {
        stopMovePct,
        liquidationMovePct,
        bufferPct,
        line: `Liq buffer ${bufferPct.toFixed(1)}% · SL uses ${stopMovePct.toFixed(1)}% of ${liquidationMovePct.toFixed(1)}% to liq`,
    };
};

export interface RiskTier {
    riskPercent: number;
    line: string;
}

/** A keeps the full risk, B takes half, C and D mean no trade. */
export const gradeRiskTier = (
    grade: TradeAnalysis['grade'],
    baseRiskPercent: number,
): RiskTier => {
    const base = Number.isFinite(baseRiskPercent) && baseRiskPercent > 0 ? baseRiskPercent : 1;
    if (grade === 'A') return { riskPercent: base, line: `Grade A — full ${base}% risk` };
    if (grade === 'B') return { riskPercent: base / 2, line: `Grade B — half risk (${(base / 2).toFixed(2)}%)` };
    if (grade === 'C' || grade === 'D' || grade === 'F') {
        return { riskPercent: base / 4, line: `Grade ${grade} — quarter risk only (${(base / 4).toFixed(2)}%), treat as no-trade guidance` };
    }
    return { riskPercent: base, line: `${base}% risk` };
};

/** The same with its step for the list of adjustments. */
export const gradeRiskTierWithAdjustment = (
    grade: TradeAnalysis['grade'],
    baseRiskPercent: number,
): RiskTier & { adjustment: SizeAdjustment } => {
    const tier = gradeRiskTier(grade, baseRiskPercent);
    const base = Number.isFinite(baseRiskPercent) && baseRiskPercent > 0 ? baseRiskPercent : 1;
    const multiplier = tier.riskPercent / base;
    const adjustment: SizeAdjustment = {
        type: 'grade-tier',
        label: tier.line,
        fractionEffect: Number.isFinite(multiplier) ? Math.round(multiplier * 100) / 100 : 1,
    };
    return { ...tier, adjustment };
};

export interface KellyAdvisory {
    /** 0 with too little history. */
    fullKelly: number;
    quarterKelly: number;
    halfKelly: number;
    /** Wins plus losses. */
    sampleSize: number;
    /** Empty with too little history. */
    line: string;
}

/**
 * The Kelly size from the journal: win rate − loss rate ÷ (average win ÷ average loss). It is shown at a quarter and a
 * half, and only with 20 closed trades or more, since a few trades say little.
 */
export const kellyAdvisory = (
    wins: number,
    losses: number,
    avgWinUsd: number,
    avgLossUsd: number,
): KellyAdvisory => {
    // Losses are saved as negative numbers.
    const win = Math.abs(avgWinUsd);
    const loss = Math.abs(avgLossUsd);
    const n = wins + losses;
    if (wins < 1 || losses < 1 || n < 20 || win <= 0 || loss <= 0) {
        return { fullKelly: 0, quarterKelly: 0, halfKelly: 0, sampleSize: n, line: '' };
    }
    const w = wins / n;
    const r = win / loss;
    const full = w - (1 - w) / r;
    if (full <= 0) {
        return {
            fullKelly: full,
            quarterKelly: 0,
            halfKelly: 0,
            sampleSize: n,
            line: `Journal edge is negative (W=${(w * 100).toFixed(0)}%, R=${r.toFixed(2)}) — Kelly says no size; risk the minimum or paper-trade.`,
        };
    }
    const half = full / 2;
    const quarter = full / 4;
    return {
        fullKelly: full,
        quarterKelly: quarter,
        halfKelly: half,
        sampleSize: n,
        line: `Kelly f*=${(full * 100).toFixed(1)}% · half ${(half * 100).toFixed(1)}% · quarter ${(quarter * 100).toFixed(1)}% (n=${n}, ${n < 40 ? 'noisy edge — trust the smaller fractions' : 'journal-derived'})`,
    };
};
