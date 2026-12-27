/**
 * The trade plan a model presents, and how it becomes a pending journal trade.
 *
 * It builds an ordinary `TradeAnalysis`, so logging a plan only adds a PENDING message. The outcome
 * autopilot already watches those and records the stop or target when it is hit.
 *
 * Pure: the same plan always gives the same numbers.
 */

import { TradeAnalysis, TradeOutcome, Message, MessageRole, type ProposalGate, type PaperFillAssumptions } from '../../types';
import { asPlaybookId, type PlaybookId } from '../../types/playbook';
import { baseOf, quoteOf } from '../../utils/symbol';
import { coerceToolArguments, recordCoercionAudit } from '../analysis/toolArgCoercionCore';
import type { ProposalConflictFlag } from './proposalConflictSensorCore';
export type { ProposalConflictFlag };
import { csmfRefusalReason, evaluateProposalCsmf, parseCsmfProposalFields, type CsmfSignalContext, type TradeProposalHedge } from './csmfGateCore';
export type { CsmfSignalContext, TradeProposalHedge };
import { plannedRiskReward } from '../../utils/riskReward';
import { clampProbabilityToGate, downgradeConfidenceForProbability } from '../../utils/analysisUtils';
import { computeContractSize, type ContractSize } from '../../utils/ticketSize';
import { netEdgeR, roundTripCostR } from '../../utils/netRiskReward';
import { withDetectedTradeType } from '../analysis/ScalpDetectionService';
import { DEFAULT_PAPER_FILL_ASSUMPTIONS, PAPER_EXECUTION_RECEIPT, normalizePaperFillAssumptions } from '../tracking/paperExecution';

/** Defined in `types/analysis`, because it is saved on the journal row. */
export type { ProposalGate };

/** A trade the model offers the trader. */
export interface TradeProposal {
    symbol: string;
    direction: 'Long' | 'Short';
    entry: number;
    stopLoss: number;
    takeProfits: number[];
    confidence?: 'High' | 'Medium' | 'Low';
    rationale?: string;
    invalidation?: string;
    /** The `scan_playbooks` detector the plan follows, so its results can be measured. It never changes
     *  the size or blocks the plan. */
    playbookId?: PlaybookId;
    /** The skill opened in the turn that presented this plan. */
    skillSlug?: string;
    /** The model or session that presented it, for the model scores. */
    proposedBy?: string;
    /** The market check that limits this plan's probability. Missing until the check answers. */
    gate?: ProposalGate;
    /** The plan's id, made by the app and never by the model. The level watch, the alerts and the journal
     *  row all use it. */
    planId?: string;
    /** The timeframe it was made on, such as '15m'. */
    interval?: string;
    /** What argues against the plan. Set before the card shows. */
    conflictFlags?: ProposalConflictFlag[];
    /** A second model's opinion. A veto stops the level watch until the trader overrides it; `plan` holds
     *  the levels that override would watch. */
    adversary?: {
        verdict: 'APPROVE' | 'CAUTION' | 'VETO' | 'UNAVAILABLE';
        objections: string[];
        invalidationCheck: string;
        at: number;
        overridden?: boolean;
        plan?: { planId: string; symbol: string; direction: 'Long' | 'Short'; entry: number; stopLoss: number; takeProfits: number[]; interval?: string };
    };
    /** What the market looked like when the plan was presented. It arrives a moment later, or not at all.
     *  A missing value stays null or '—' and is never filled in. */
    decisionSnapshot?: {
        regimeId: string | null;
        regimeText: string | null;
        atr: number | null;
        atrTf: string;
        prevDayHigh: number | null;
        prevDayLow: number | null;
        sessionVwap: number | null;
        capturedAt: string;
    };
    /** A paper trade. A desk plan is one unless this is false. */
    simulated?: boolean;
    /** The fees, spread, slippage and gaps assumed for a paper fill. */
    fillAssumptions?: PaperFillAssumptions;
    /** The plan's numbers as August computed them. The card shows the model's own figures beside them, if
     *  it gave any. */
    math?: PresentTradeMath;
    hedgeLeg?: TradeProposalHedge;
    csmfSignal?: CsmfSignalContext;
}

/** The numbers from `presentTrade/planMath`, in a form that can be saved. */
export interface PresentTradeMath {
    grossRatio: number;
    /** Reward at the nearest target after round-trip fees, in R. */
    netRewardR: number | null;
    /** Round-trip taker fees, in R. */
    costR: number | null;
    breakEvenWinRatePct: number | null;
    riskUsd: number | null;
    qty: number | null;
    notionalUsd: number | null;
    leverageNeeded: number | null;
    liquidationPrice: number | null;
    liquidationDistanceAtr: number | null;
    /** One funding payment, in R. The sign shows whether it is paid or received. */
    fundingDragR: number | null;
    fundingRate: number | null;
    fundingIntervalHours: number | null;
    inverted: boolean;
}

/** The size the model mentioned in its own words, in dollars.
 *
 *  Saved so the journal can compare it with August's suggested size. It never changes that size, which
 *  comes only from the trader's equity and risk settings. */
export interface ModelStatedSize {
    /** Dollars the model said to risk. */
    riskUsd?: number;
    /** Dollars the model said the position is worth. */
    notionalUsd?: number;
}

/** A dollar amount, with or without thousands separators. */
const DOLLAR = /\$\s*([\d][\d,]*(?:\.\d+)?)/g;
/** Words that make an amount a risk. */
const RISK_WORD = /\b(?:risk|risking)\b/i;
/** Words that make an amount a position size. */
const SIZE_WORD = /\b(?:size|position|notional)\b/i;

/** Read a dollar size out of the model's text.
 *
 *  Only dollars count: "0.5 BTC" would need a price nobody stated. An amount with no risk or size word
 *  near it is ignored, because it is usually the coin's price. The word may come before or after, and
 *  "risk $250 on a $2,000 position" reads as both. */
export const modelStatedSize = (text?: string): ModelStatedSize => {
    const out: ModelStatedSize = {};
    if (!text) return out;
    // Judge each amount only by the words since the previous one.
    let cursor = 0;
    for (const m of text.matchAll(DOLLAR)) {
        const amount = Number(m[1].replace(/,/g, ''));
        const before = text.slice(cursor, m.index);
        const after = text.slice(m.index + m[0].length, m.index + m[0].length + 20);
        cursor = m.index + m[0].length;
        if (!Number.isFinite(amount) || amount <= 0) continue;
        const window = `${before} ${after}`;
        if (RISK_WORD.test(window)) {
            if (out.riskUsd === undefined) out.riskUsd = amount;
        } else if (SIZE_WORD.test(window)) {
            if (out.notionalUsd === undefined) out.notionalUsd = amount;
        }
    }
    return out;
};

const CONFIDENCE_PROBABILITY: Record<'High' | 'Medium' | 'Low', number> = {
    High: 72, Medium: 58, Low: 44,
};

/** The probability a confidence word starts from, before any limit. The market check and the journal
 *  row both use this one. */
export const probabilityForConfidence = (confidence: 'High' | 'Medium' | 'Low'): number =>
    CONFIDENCE_PROBABILITY[confidence];

/** The plan with everything August works out from it. The card, the journal row, the market check and
 *  the level watch all read this, so they cannot show different numbers. */
export interface TradePlan {
    symbol: string;
    direction: 'Long' | 'Short';
    entry: number;
    stopLoss: number;
    takeProfits: number[];
    invalidation?: string;
    /** Reward to risk at the nearest target. */
    plannedRr: number;
    /** The confidence the model stated. */
    modelConfidence: 'High' | 'Medium' | 'Low';
    /** The probability that word starts from. */
    modelProbability: number;
    /** That probability after the market check's and the skill's limits. */
    probability: number;
    /** The confidence that probability earns, never above what the model stated. */
    confidence: 'High' | 'Medium' | 'Low';
    /** Distance to the stop as a percent of entry. 0 when the levels are unusable. */
    stopDistancePct: number;
    /** Round-trip fees in R. Undefined when the stop cannot be measured. */
    costR?: number;
    /** Expected result in R after fees. Undefined when it cannot be measured. */
    netEdgeR?: number;
    /** How `netEdgeR` was worked out, shown when a plan is refused. */
    netEdgeLabel?: string;
    gate?: ProposalGate;
    /** Every warning, in the order shown. */
    warnings: string[];
}

export const buildTradePlan = (p: TradeProposal): TradePlan => {
    const plannedRr = computeRrRatio(p);
    const stopDistancePct = p.entry > 0 ? Math.abs((p.entry - p.stopLoss) / p.entry) * 100 : 0;
    const modelConfidence = p.confidence ?? 'Medium';
    const modelProbability = probabilityForConfidence(modelConfidence);
    let probability = modelProbability;
    let confidence: 'High' | 'Medium' | 'Low' = modelConfidence;
    const warnings: string[] = [];

    const gateCap = p.gate?.status === 'evaluated' ? p.gate.confidenceCap : 1;
    if (p.gate?.status === 'evaluated') {
        const clamp = clampProbabilityToGate(probability, gateCap, plannedRr);
        if (clamp.wasClamped) {
            probability = clamp.probability;
            const next = downgradeConfidenceForProbability(clamp.probability, confidence);
            confidence = next === 'Avoid' ? confidence : next;
            warnings.push(`Gate enforcement: ${clamp.reason}`);
        }
    } else if (p.gate?.status === 'unavailable') {
        warnings.push(`Gate unavailable — this plan is UNCAPPED (${p.gate.reason})`);
    } else {
        warnings.push('Gate never ran for this plan — logged UNCAPPED');
    }
    const csmfRefusal = csmfRefusalReason(evaluateProposalCsmf(p));
    if (p.gate?.refusal) warnings.push(`REFUSED by the gate: ${p.gate.refusal}`);
    if (csmfRefusal && csmfRefusal !== p.gate?.refusal) warnings.push(`REFUSED by the gate: ${csmfRefusal}`);
    for (const w of p.gate?.warnings ?? []) warnings.push(w);

    const cost = roundTripCostR({ stopDistancePct });
    const edge = netEdgeR({
        winProbability: probability / 100,
        rewardRatio: plannedRr,
        stopDistancePct,
    });
    return {
        symbol: p.symbol,
        direction: p.direction,
        entry: p.entry,
        stopLoss: p.stopLoss,
        takeProfits: [...p.takeProfits],
        ...(p.invalidation ? { invalidation: p.invalidation } : {}),
        plannedRr,
        modelConfidence,
        modelProbability,
        probability,
        confidence,
        stopDistancePct,
        ...(cost.known && cost.costR !== null ? { costR: cost.costR } : {}),
        ...(edge.known && edge.netEdgeR !== null ? { netEdgeR: edge.netEdgeR, netEdgeLabel: edge.label } : {}),
        ...(p.gate ? { gate: p.gate } : {}),
        warnings,
    };
};

/** Reward to risk at the nearest target. The model may list its targets in any order. */
export const computeRrRatio = (p: Pick<TradeProposal, 'direction' | 'entry' | 'stopLoss' | 'takeProfits'>): number =>
    plannedRiskReward({ entry: p.entry, stopLoss: p.stopLoss, takeProfits: p.takeProfits });

/** Make a plan id. Every way of presenting a plan must use this, or duplicates are not caught. */
export const mintPlanId = (symbol: string): string =>
    `${baseOf(symbol).toLowerCase()}-${Date.now().toString(36)}`;

/** Turn the model's arguments into a plan, or say why they are unusable. The model reads the reason. */
export const parseTradeProposal = (rawArgs: Record<string, unknown>): { proposal?: TradeProposal; error?: string } => {
    const { args, coercions } = coerceToolArguments('present_trade', rawArgs);
    recordCoercionAudit('present_trade', coercions);
    const num = (v: unknown): number | null => {
        const n = typeof v === 'number' ? v : Number(v);
        return Number.isFinite(n) ? n : null;
    };
    const direction = args.direction === 'Short' ? 'Short' : args.direction === 'Long' ? 'Long' : null;
    if (!direction) return { error: 'direction must be "Long" or "Short"' };
    const entry = num(args.entry);
    const stopLoss = num(args.stopLoss);
    if (entry === null) return { error: 'entry price is required' };
    if (stopLoss === null) return { error: 'stopLoss price is required' };
    if (entry <= 0) return { error: 'entry price must be positive' };
    if (stopLoss <= 0) return { error: 'stopLoss price must be positive' };
    const takeProfits = Array.isArray(args.takeProfits)
        ? args.takeProfits.map(num).filter((n): n is number => n !== null).slice(0, 5)
        : [];
    if (takeProfits.length === 0) return { error: 'at least one takeProfits price is required' };
    // A negative target would pass the Short check below and look like a huge reward.
    if (takeProfits.some(tp => tp <= 0)) return { error: 'every takeProfits price must be positive' };
    // Stop and targets must be on the right sides of the entry.
    if (direction === 'Long' && (stopLoss >= entry || takeProfits.some(tp => tp <= entry))) {
        return { error: 'for a Long, the stop must sit below entry and every target above it' };
    }
    if (direction === 'Short' && (stopLoss <= entry || takeProfits.some(tp => tp >= entry))) {
        return { error: 'for a Short, the stop must sit above entry and every target below it' };
    }
    const confidence = args.confidence === 'High' || args.confidence === 'Medium' || args.confidence === 'Low'
        ? args.confidence : 'Medium';
    // Models often answer "BTC". Store the full pair, or the level watch never matches a price and cannot
    // be cancelled.
    const rawSymbol = String(args.symbol ?? '').trim();
    const rawSkillSlug = typeof args.skillSlug === 'string'
        ? args.skillSlug.trim()
        : typeof args.skill_slug === 'string'
            ? args.skill_slug.trim()
            : '';
    return {
        proposal: {
            symbol: rawSymbol ? `${baseOf(rawSymbol)}${quoteOf(rawSymbol)}` : 'BTCUSDT',
            direction, entry, stopLoss, takeProfits, confidence,
            rationale: typeof args.rationale === 'string' ? args.rationale.slice(0, 600) : undefined,
            invalidation: typeof args.invalidation === 'string' ? args.invalidation.slice(0, 300) : undefined,
            proposedBy: typeof args.proposedBy === 'string' ? args.proposedBy.slice(0, 60) : undefined,
            // Drop an unknown id: a typo would become a detector of its own. The receipt names what was dropped.
            playbookId: asPlaybookId(args.playbook) ?? undefined,
            ...(rawSkillSlug ? { skillSlug: rawSkillSlug.slice(0, 80) } : {}),
            ...parseCsmfProposalFields(args),
            simulated: args.simulated === false ? false : true,
            fillAssumptions: normalizePaperFillAssumptions(
                args.fillAssumptions && typeof args.fillAssumptions === 'object'
                    ? (args.fillAssumptions as Partial<PaperFillAssumptions>)
                    : DEFAULT_PAPER_FILL_ASSUMPTIONS,
            ),
        },
    };
};

/** The snapshot's ATR with its timeframe, or null. Small values keep significant digits, so a real ATR
 *  never prints as 0.00. */
const snapshotAtr = (s: TradeProposal['decisionSnapshot']): string | null => {
    if (!s || s.atr == null) return null;
    const v = s.atr >= 0.01 ? s.atr.toFixed(2) : String(Number(s.atr.toPrecision(4)));
    return `ATR ${v} (${s.atrTf})`;
};

/** The previous UTC day's low and high, or null. */
const snapshotPrevDayRange = (s: TradeProposal['decisionSnapshot']): string | null => {
    if (!s || s.prevDayHigh == null || s.prevDayLow == null) return null;
    return `prev day ${s.prevDayLow}–${s.prevDayHigh}`;
};

/** The VWAP of the last 24 hours, or null. */
const snapshotSessionVwap = (s: TradeProposal['decisionSnapshot']): string | null => {
    if (!s || s.sessionVwap == null) return null;
    return `session VWAP ${Number(s.sessionVwap.toPrecision(6))}`;
};

/** Build the journal's analysis from a plan.
 *
 *  The market check's limit applies here, where the confidence word becomes a number. A plan whose check
 *  failed or never ran is recorded without a limit and with a warning. */
export const buildProposedTradeAnalysis = (p: TradeProposal, createdAt = new Date().toISOString()): TradeAnalysis => {
    const plan = buildTradePlan(p);
    return withDetectedTradeType({
        coinName: plan.symbol,
        direction: plan.direction,
        confidence: plan.confidence,
        probability: plan.probability,
        strategy: 'Chart AI proposal',
        activeStrategies: [],
        entryPoints: [{ description: p.proposedBy ? `Proposed by ${p.proposedBy}` : 'Chart AI proposal', price: String(plan.entry) }],
        stopLoss: String(plan.stopLoss),
        // Negative for both directions, like every other row: it is the move against the trade.
        ...(plan.stopDistancePct > 0 ? { stopLossPercentage: `-${plan.stopDistancePct.toFixed(2)}%` } : {}),
        takeProfit: plan.takeProfits.map(tp => ({ price: String(tp) })),
        // Only what the snapshot measured. It has no RSI, MACD or sentiment, so those stay '—'.
        marketConditions: {
            pattern: p.decisionSnapshot?.regimeText ?? '—',
            candleBehavior: '—',
            timeframeAlignment: p.decisionSnapshot?.regimeId ?? '—',
            rsi: '—',
            macd: '—',
            sentiment: '—',
            atr: snapshotAtr(p.decisionSnapshot),
            prevDayRange: snapshotPrevDayRange(p.decisionSnapshot),
            sessionVwap: snapshotSessionVwap(p.decisionSnapshot),
        },
        historicalCorrelation: p.rationale ? `Chart AI: ${p.rationale}` : 'Proposed from the live chart in Chart AI.',
        createdAt,
        rrRatio: plan.plannedRr,
        // What the model stated, next to what the check allowed. Sizing uses both to see a downgrade.
        originalConfidence: plan.modelConfidence,
        ...(plan.gate ? { gate: plan.gate } : {}),
        ...(plan.warnings.length > 0 ? { validationWarnings: plan.warnings } : {}),
        ...(p.playbookId ? { playbookId: p.playbookId } : {}),
        ...(p.interval ? { chartInterval: p.interval } : {}),
        simulated: p.simulated !== false,
        fillAssumptions: normalizePaperFillAssumptions(p.fillAssumptions),
    });
};

/** The size August suggests for a plan, from the trader's equity and risk settings.
 *
 *  With no equity set the size is zero and the reason says so. Never guess one. */
export const proposedTicketSize = (
    p: TradeProposal,
    equityUsd: number,
    leverage: number,
    riskPercent: number,
    riskAmountUsd = 0,
): ContractSize =>
    computeContractSize(buildProposedTradeAnalysis(p), equityUsd, leverage, riskPercent, [], riskAmountUsd);

/** The pending message that "Log this trade" adds. The autopilot finds it by id and watches it.
 *
 *  It only names the plan, because the card and the journal row already show the numbers. */
export const buildProposedTradeMessage = (
    p: TradeProposal,
    id: string,
    /** The message that presented the plan. Its model details are copied so the journal can credit the
     *  right model. */
    source?: Pick<Message, 'modelsUsed' | 'runStats'>,
): Message => ({
    id,
    role: MessageRole.AI,
    text: `Logged from Chart AI — ${p.direction} ${p.symbol}${p.planId ? ` · plan ${p.planId}` : ''} · ${PAPER_EXECUTION_RECEIPT}`,
    createdAt: new Date().toISOString(),
    analysis: buildProposedTradeAnalysis(p),
    outcome: TradeOutcome.PENDING,
    // The text shows the id to the reader; this field is what the code uses.
    ...(p.planId ? { planId: p.planId } : {}),
    ...(source?.modelsUsed ? { modelsUsed: source.modelsUsed } : {}),
    ...(source?.runStats ? { runStats: source.runStats } : {}),
});
