/**
 * The market check that limits how much confidence a presented plan may claim.
 *
 * It fetches candles for several timeframes, so `present_trade` starts it and shows the levels at once,
 * with no probability until it answers. Logging the trade waits for it, so nothing is recorded without
 * its limit.
 *
 * Do not use `quickGateCheck` here: it scores a failed fetch as 0%. "Measured low" and "could not
 * measure" must stay different.
 */

import { fetchGateInputData, runProgrammaticGate } from '../validation/GateKeeperService';
import type { GateInput } from '../validation/GateKeeperService';
import { validateRiskReward } from '../validation/AccuracyValidationService';
import type { ConfidenceLevel } from '../validation/AccuracyValidationService';
import { plannedRiskRewardSigned } from '../../utils/riskReward';
import type { LoggedTrade, ProposalGate } from '../../types';
import type { TradeProposal } from './proposedTrade';
import { buildTradePlan } from './proposedTrade';
import { getHarnessSettings } from '../../utils/harnessSettings';

/** The parts of a plan the check reads. */
type PlanForGate = Pick<TradeProposal, 'symbol' | 'direction' | 'entry' | 'stopLoss' | 'takeProfits' | 'confidence'>;

/** How long the check may take before it counts as unavailable. */
export const GATE_FETCH_TIMEOUT_MS = 10_000;

/** How old a result may be before logging runs the check again. Two minutes is about as long as the
 *  market stays the same. */
export const GATE_STAMP_STALE_MS = 120_000;

const withTimeout = async <T>(p: Promise<T>, ms: number): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            p,
            new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new Error(`gate fetch timed out after ${ms}ms`)), ms);
            }),
        ]);
    } finally {
        if (timer) clearTimeout(timer);
    }
};

const unavailable = (reason: string, minEdge?: MinEdgeVerdict, shape?: PlanShapeVerdict): ProposalGate => ({
    status: 'unavailable', confidenceCap: 1, reason, stampedAt: new Date().toISOString(),
    // Levels that contradict each other are refused even without market data.
    ...(shape?.refusal ? { refusal: shape.refusal } : (minEdge?.refusal ? { refusal: minEdge.refusal } : {})),
    ...(shape?.warnings && shape.warnings.length ? { warnings: shape.warnings } : {}),
    ...(minEdge?.netEdgeR !== undefined ? { netEdgeR: minEdge.netEdgeR } : {}),
    ...(minEdge?.thresholdR !== undefined ? { minEdgeThresholdR: minEdge.thresholdR } : {}),
});

interface MinEdgeVerdict {
    refusal?: string;
    netEdgeR?: number;
    thresholdR?: number;
}

/** Is the plan worth its fees? Needs no market data. A plan that cannot be measured is not refused. */
const assessMinEdge = (proposal: PlanForGate, cap: number): MinEdgeVerdict => {
    const thresholdR = getHarnessSettings().minEdgeR;
    // Ask the plan the card and journal use, with this limit applied, so they cannot disagree.
    const plan = buildTradePlan({
        ...proposal,
        gate: { status: 'evaluated', confidenceCap: cap, reason: 'min-edge', stampedAt: new Date().toISOString() },
    } as TradeProposal);
    if (typeof plan.netEdgeR !== 'number' || !Number.isFinite(plan.netEdgeR)) {
        return { thresholdR, netEdgeR: undefined };
    }
    const refused = plan.netEdgeR <= thresholdR;
    return {
        thresholdR,
        netEdgeR: plan.netEdgeR,
        ...(refused
            ? { refusal: `net expectancy ${plan.netEdgeR.toFixed(2)}R at ${plan.probability.toFixed(0)}% is at or below your ${thresholdR.toFixed(2)}R floor — ${plan.netEdgeLabel ?? 'after fees'}` }
            : {}),
    };
};

/** The ATR that stop distances are compared with: 1h, as in the rest of the check, else another
 *  timeframe. 0 means unknown, and the stop is not judged. */
const atrForGate = (indicators: GateInput['indicators'] | undefined): number => {
    for (const tf of ['1h', '4h', '15m', '1d'] as const) {
        const atr = indicators?.[tf]?.atr;
        if (typeof atr === 'number' && Number.isFinite(atr) && atr > 0) return atr;
    }
    return 0;
};

interface PlanShapeVerdict {
    warnings?: string[];
    refusal?: string;
}

/** Judge the plan's reward to risk and stop distance.
 *
 *  These only warn, because the trader decides. Only levels on the wrong side of the entry are refused.
 *  The limits themselves live in `AccuracyValidationService.validateRiskReward`. */
const assessPlanShape = (proposal: PlanForGate, atr: number): PlanShapeVerdict => {
    // Checked here too: some callers skip `parseTradeProposal`.
    if (!proposal.takeProfits.some(tp => Number.isFinite(tp) && tp > 0)) {
        return { refusal: 'no positive target price — there is no ratio to grade.' };
    }
    const planned = plannedRiskRewardSigned({
        entry: proposal.entry,
        stopLoss: proposal.stopLoss,
        takeProfits: proposal.takeProfits,
        direction: proposal.direction,
    });
    if (planned.inverted) {
        // Do not show `planned.fixes`. It describes repairs, and nothing was repaired here.
        const sides = proposal.direction === 'Long'
            ? 'the stop below the entry and the target above it'
            : 'the stop above the entry and the target below it';
        return {
            refusal: `levels are inverted for a ${proposal.direction} plan — a ${proposal.direction} risks with ${sides}, and these levels are not. There is no ratio to grade.`,
        };
    }
    const verdict = validateRiskReward(
        proposal.entry,
        proposal.stopLoss,
        proposal.takeProfits,
        atr,
        (proposal.confidence ?? 'Medium') as ConfidenceLevel,
        proposal.direction as 'Long' | 'Short' | undefined,
    );
    const warnings = verdict.warnings.map(w => w.trim()).filter(w => w.length > 0);
    return warnings.length > 0 ? { warnings } : {};
};

export interface SyncPlanLocalEvaluation {
    inverted: boolean;
    refusal?: string;
    warnings: string[];
    netEdgeR?: number;
    minEdgeThresholdR?: number;
}

/** The checks that need no network. `present_trade` runs them before it shows anything. */
export const evaluatePlanLocalSync = (proposal: PlanForGate, atr = 0): SyncPlanLocalEvaluation => {
    const planned = plannedRiskRewardSigned({
        entry: proposal.entry,
        stopLoss: proposal.stopLoss,
        takeProfits: proposal.takeProfits,
        direction: proposal.direction,
    });
    const shape = assessPlanShape(proposal, atr);
    const minEdge = assessMinEdge(proposal, 1);
    const warnings = [...(shape.warnings ?? [])];
    if (!shape.refusal && minEdge.refusal) {
        warnings.push(minEdge.refusal);
    }
    return {
        inverted: planned.inverted,
        ...(shape.refusal ? { refusal: shape.refusal } : (minEdge.refusal ? { refusal: minEdge.refusal } : {})),
        warnings,
        ...(minEdge.netEdgeR !== undefined ? { netEdgeR: minEdge.netEdgeR } : {}),
        ...(minEdge.thresholdR !== undefined ? { minEdgeThresholdR: minEdge.thresholdR } : {}),
    };
};

/** Run the check once. Never throws: a failure returns an `unavailable` result with the reason, and the
 *  trader can still log the plan after confirming. `skillGate` runs alongside and can lower the limit. */
export const runGateScan = async (
    proposal: PlanForGate,
    tradeHistory: LoggedTrade[] = [],
    signal?: AbortSignal,
): Promise<ProposalGate> => {
    if (signal?.aborted) return unavailable('stopped before the gate ran', assessMinEdge(proposal, 1), assessPlanShape(proposal, 0));
    try {
        const input = await withTimeout(fetchGateInputData(proposal.symbol, tradeHistory), GATE_FETCH_TIMEOUT_MS);
        // The fetch itself cannot be cancelled, so ignore its result after a Stop.
        if (signal?.aborted) return unavailable('stopped before the gate ran', assessMinEdge(proposal, 1), assessPlanShape(proposal, 0));
        if (!input) return unavailable('market data fetch returned nothing', assessMinEdge(proposal, 1), assessPlanShape(proposal, 0));
        const shape = assessPlanShape(proposal, atrForGate(input.indicators));
        const out = runProgrammaticGate(input);
        const minEdge = assessMinEdge(proposal, out.confidenceCap);
        const reason = out.pass
            ? `${(out.confidenceCap * 100).toFixed(0)}% cap — ${out.warnings.length > 0 ? out.warnings[0] : 'no penalties'}`
            : `insufficient data (${out.reason})`;
        return {
            status: 'evaluated',
            confidenceCap: out.confidenceCap,
            reason,
            stampedAt: new Date().toISOString(),
            ...(shape.refusal ? { refusal: shape.refusal } : (minEdge.refusal ? { refusal: minEdge.refusal } : {})),
            ...(shape.warnings ? { warnings: shape.warnings } : {}),
            ...(minEdge.netEdgeR !== undefined ? { netEdgeR: minEdge.netEdgeR } : {}),
            ...(minEdge.thresholdR !== undefined ? { minEdgeThresholdR: minEdge.thresholdR } : {}),
        };
    } catch (e) {
        return unavailable(
            e instanceof Error ? e.message : String(e),
            assessMinEdge(proposal, 1),
            assessPlanShape(proposal, 0),
        );
    }
};

/** Running checks by plan id, so showing a plan twice does not fetch twice. */
const inFlight = new Map<string, { promise: Promise<ProposalGate>; controller: AbortController }>();

/** Start the check for a plan, or join the one already running. */
export const beginGateScan = (
    planId: string,
    proposal: PlanForGate,
    tradeHistory: LoggedTrade[] = [],
): Promise<ProposalGate> => {
    const live = inFlight.get(planId);
    if (live) return live.promise;
    const controller = new AbortController();
    const entry = { promise: runGateScan(proposal, tradeHistory, controller.signal), controller };
    inFlight.set(planId, entry);
    // Forget it once answered, so an old result can be checked again.
    void entry.promise.finally(() => { if (inFlight.get(planId) === entry) inFlight.delete(planId); });
    return entry.promise;
};

/** Stop the check. The card then shows it as unavailable instead of waiting. */
export const cancelGateScan = (planId: string): void => {
    const live = inFlight.get(planId);
    if (!live) return;
    inFlight.delete(planId);
    live.controller.abort();
};

export const isStampFresh = (gate?: ProposalGate): boolean => {
    if (!gate) return false;
    const at = Date.parse(gate.stampedAt);
    return Number.isFinite(at) && Date.now() - at <= GATE_STAMP_STALE_MS;
};

/** The result to log a plan with: a fresh one, the one running now, or a new one. Every way of logging
 *  must call this first. */
export const ensureStamp = async (
    proposal: TradeProposal,
    tradeHistory: LoggedTrade[] = [],
    signal?: AbortSignal,
): Promise<ProposalGate> => {
    if (isStampFresh(proposal.gate)) return proposal.gate as ProposalGate;
    if (proposal.planId) return await beginGateScan(proposal.planId, proposal, tradeHistory);
    return await runGateScan(proposal, tradeHistory, signal);
};

/** The check's result in one line. */
export const gateReceiptLine = (gate: ProposalGate): string => {
    if (gate.refusal) return `Gate: REFUSED — ${gate.refusal}. The card will not offer "Log this trade"; do not ask the user to log it.`;
    const cap = gate.confidenceCap;
    return gate.status === 'evaluated'
        ? `Gate: confidence capped at ${(cap * 100).toFixed(0)}% (${gate.reason}).`
        : `Gate unavailable (${gate.reason}) — logging this plan needs an explicit confirm and it will be recorded UNCAPPED.`;
};
