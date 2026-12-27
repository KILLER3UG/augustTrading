/**
 * Runs `present_trade`: turns a model's plan into a card the trader can log.
 *
 * Both chats use it. Each passes a sink that writes to its own row, because one has a chart and can
 * watch levels and the other cannot. The receipt sent back to the model must describe what really
 * happens next: `tests/tradeChatPanelHarness.test.tsx` pins its wording.
 */

import type { LoggedTrade } from '../../types';
import type { DeskToolCall, DeskToolResult } from '../analysis/DeskToolsService';
import type { ProposalGate } from './proposedTrade';
import { parseTradeProposal, mintPlanId, buildTradePlan, type TradeProposal } from './proposedTrade';
import { evaluateProposalCsmf } from './csmfGateCore';
import { formatPaperFillAssumptions, PAPER_EXECUTION_RECEIPT } from '../tracking/paperExecution';
import { beginGateScan, cancelGateScan, evaluatePlanLocalSync, gateReceiptLine } from './proposalGate';
import { drawingsFromLevelTool, type ChartDrawing } from './chartDrawings';
import { coerceToolArguments, formatTypedRepairRejection, recordCoercionAudit } from '../analysis/toolArgCoercionCore';
import type { WatchPlan } from './tradePlanLevels';
import { sameSymbol } from './symbolMark';
import { computePresentTradeMath, type PresentTradeMathDeps } from './presentTrade/planMath';
import { planConflictFlags } from './presentTrade/planConflicts';

/** What the plan is presented against. */
export interface PresentTradeContext {
    call: DeskToolCall;
    /** The coin this turn is about, which may not be the one on screen. */
    symbol: string;
    trades: LoggedTrade[];
    /** The chart's live price, or null without a chart. */
    drawnPrice: number | null;
    /** The chart shows another coin, so its prices do not apply to this turn. */
    crossCanvas: boolean;
    /** Can this surface watch the plan's levels? Stated outright, never guessed from a missing callback,
     *  because the receipt promises an alert based on it. */
    watchable: boolean;
    /** Read-only Plan Mode: nothing is watched. */
    planMode?: boolean;
    /** Added to the receipt; '' when there is nothing to say. */
    canvasNote: string;
    /** The coin on the chart. A plan can name another coin, and then `drawnPrice` is dropped. */
    canvasSymbol?: string | null;
    /** The timeframe the plan was made on, such as '15m'. Its entry window lasts 24 of these bars. */
    interval?: string;
    /** How many corrected retries the model still has this turn. Default 1. */
    autoRepairRemaining?: number;
}

/** Where the plan is shown. Only `setProposal` is required. */
export interface PresentTradeSink {
    /** Show the plan's card on this turn's row. */
    setProposal(proposal: TradeProposal): void;
    /** Add the check's verdict to that card when it arrives. */
    setGate?(gate: ProposalGate): void;
    /** Draw entry, stop and targets on a live chart. */
    addDrawings?(drawings: ChartDrawing[]): void;
    /** Watch the plan's levels. */
    armPlan?(plan: WatchPlan): void;
    /** Register what a Stop must cancel, so a late verdict cannot bring the card back. */
    onAbort?(fn: () => void): void;
    /** Tell the training recorder which plan this is. Outcomes are matched on this id. */
    onCapturePlan?(plan: { planId: string; symbol: string; playbookId: string | null }): void;
    /** Tell the recorder the market state at decision time. Not awaited, so it can arrive after the turn
     *  has settled. */
    onCaptureSnapshot?(snapshot: {
        regimeId: string | null; regimeText: string | null;
        atr: number | null; atrTf: string;
        prevDayHigh: number | null; prevDayLow: number | null;
        sessionVwap: number | null; capturedAt: string;
    }): void;
}

const receipt = (call: DeskToolCall, name: string, ok: boolean, content: string): DeskToolResult =>
    ({ toolCallId: call.id, name, ok, content });

/** What the receipt says about the plan's playbook tag. A tag that was dropped is named, so the model
 *  does not believe it was recorded. */
export const playbookAttributionLine = (requested: unknown, stamped: string | undefined): string => {
    if (stamped) return ` Attribution: tagged ${stamped} — per-detector stats will count this plan.`;
    const dropped = typeof requested === 'string' && requested.trim() ? requested.trim() : null;
    return dropped
        ? ` Attribution: "${dropped}" is not a scan_playbooks detector id, so NO playbook tag was recorded.`
        : '';
};

/** Check a plan, compute its numbers, show its card and describe the result to the model. */
export const runPresentTrade = async (
    ctx: PresentTradeContext,
    sink: PresentTradeSink,
    mathDeps: PresentTradeMathDeps = {},
): Promise<DeskToolResult> => {
    const { call } = ctx;
    const name = call.name;
    const { args, coercions } = coerceToolArguments('present_trade', call.arguments ?? {});
    recordCoercionAudit('present_trade', coercions);
    const autoRepairRemaining = ctx.autoRepairRemaining ?? 1;
    const { proposal, error } = parseTradeProposal({ ...args, symbol: args.symbol || ctx.symbol });
    if (error || !proposal) {
        const reason = error ?? 'invalid proposal';
        const isInverted = /below entry|above entry|above it|below it|inverted/i.test(reason);
        return receipt(
            call,
            name,
            false,
            formatTypedRepairRejection({
                tool: 'present_trade',
                errorCode: isInverted ? 'inverted_bracket' : 'invalid_proposal_args',
                field: /direction/i.test(reason) ? 'direction'
                    : /stopLoss/i.test(reason) ? 'stopLoss'
                    : /takeProfits/i.test(reason) ? 'takeProfits'
                    : /entry/i.test(reason) ? 'entry'
                    : 'bracket',
                expectedConstraint: reason,
                repairHint: isInverted
                    ? 'Ensure Long has stopLoss < entry < takeProfits[0] (or Short has takeProfits[0] < entry < stopLoss) and retry once.'
                    : 'Pass valid direction ("Long"|"Short"), positive entry, stopLoss, and takeProfits array, then retry once.',
                autoRepairRemaining,
                message: `present_trade rejected: ${reason}`,
            }),
        );
    }

    const localCheck = evaluatePlanLocalSync(proposal);
    if (localCheck.inverted) {
        return receipt(
            call,
            name,
            false,
            formatTypedRepairRejection({
                tool: 'present_trade',
                errorCode: 'inverted_bracket',
                field: 'stopLoss/takeProfits',
                expectedConstraint: localCheck.refusal ?? 'levels are inverted for the stated direction.',
                repairHint: proposal.direction === 'Long'
                    ? 'For Long, place stopLoss < entry < takeProfits[0] and retry once.'
                    : 'For Short, place takeProfits[0] < entry < stopLoss and retry once.',
                autoRepairRemaining,
                message: `present_trade rejected: ${localCheck.refusal ?? 'levels are inverted for the stated direction.'}`,
            }),
        );
    }
    const csmf = evaluateProposalCsmf(proposal);
    if (csmf && !csmf.ok) return receipt(call, name, false, formatTypedRepairRejection({ tool: 'present_trade', errorCode: csmf.errorCode ?? 'csmf_neutral_gate', field: 'csmfSignal/hedgeLeg', expectedConstraint: csmf.repairHint ?? 'CSMF gate blocked proposal.', repairHint: csmf.repairHint ?? 'Align with causal CSMF signal and opposing hedge.', autoRepairRemaining, message: `present_trade rejected: ${csmf.repairHint ?? csmf.errorCode}` }));

    // Compute the numbers here, and refuse levels on the wrong side of the entry.
    const math = await computePresentTradeMath(proposal, mathDeps);
    if (math.snapshot.inverted) {
        return receipt(
            call,
            name,
            false,
            formatTypedRepairRejection({
                tool: 'present_trade',
                errorCode: 'inverted_bracket',
                field: 'stopLoss/takeProfits',
                expectedConstraint: 'inverted bracket (harness math) — stop and targets must sit on opposite sides of entry.',
                repairHint: 'Fix stopLoss and takeProfits ordering relative to entry for the stated direction and retry once.',
                autoRepairRemaining,
                message: 'present_trade rejected: inverted bracket (harness math) — the stop and/or targets sit on the wrong side of the entry for the stated direction.',
            }),
        );
    }
    proposal.math = math.snapshot;

    proposal.conflictFlags = planConflictFlags(proposal, math, ctx.trades, mathDeps.getConflictInputs);

    // This id ties together the watched levels, the receipt, the journal row and the check below.
    const planId = mintPlanId(proposal.symbol);
    proposal.planId = planId;
    if (ctx.interval) proposal.interval = ctx.interval;
    sink.onCapturePlan?.({ planId, symbol: proposal.symbol, playbookId: proposal.playbookId ?? null });

    // Not awaited, so the card shows at once. If it fails, the plan simply has no snapshot.
    void import('../analysis/marketTools').then(mt => mt.buildDecisionSnapshot(proposal.symbol))
        .then(snap => {
            if (snap) {
                proposal.decisionSnapshot = snap;
                sink.onCaptureSnapshot?.(snap);
            }
        })
        .catch(() => { /* absent snapshot is the honest state */ });

    // Started, not awaited: it fetches candles for several timeframes. Logging the trade waits for it.
    let cancelled = false;
    void beginGateScan(planId, proposal, ctx.trades).then(gate => {
        // The scan still finishes after a Stop, so ignore its answer.
        if (!cancelled) sink.setGate?.(gate);
    });
    // The drawings, the receipt and the card all take their numbers from this one plan.
    const planView = buildTradePlan(proposal);
    if (sink.addDrawings) {
        // Use the chart's price only if the chart shows the plan's coin.
        const planDrawnPrice = ctx.canvasSymbol && !sameSymbol(ctx.canvasSymbol, planView.symbol)
            ? null : ctx.drawnPrice;
        const { drawings } = drawingsFromLevelTool(
            { entry: planView.entry, stopLoss: planView.stopLoss, takeProfits: planView.takeProfits },
            { drawnPrice: planDrawnPrice, symbol: planView.symbol },
        );
        sink.addDrawings(drawings);
    }
    const watching = ctx.watchable && !ctx.planMode;
    // Nothing is watched yet. The caller has the plan reviewed first, and a veto holds the watch until the
    // trader overrides it on the card.
    sink.setProposal(proposal);
    sink.onAbort?.(() => {
        cancelled = true;
        cancelGateScan(planId);
    });
    // Measured to the nearest target, as on the card and in the journal. The model may list its targets in
    // any order.
    const ratio = planView.plannedRr;
    const rr = ratio > 0 ? ratio.toFixed(1) : '—';
    const levelIds = [`${proposal.planId}:ENTRY`, `${proposal.planId}:SL`,
        ...proposal.takeProfits.map((_, i) => `${proposal.planId}:TP${i + 1}`)];
    const watchLine = ctx.planMode
        ? 'Plan Mode is active (read-only) — NO background price watch was armed. The trader can review the card and click "Unlock execution" to exit Plan Mode.'
        : !watching
        ? 'NO level-watch applies — this surface has no chart. The trader still sees the plan and can log it from the card.'
        : `The plan is PENDING REVIEW: the isolated adversary review clears it next — APPROVE/CAUTION/UNAVAILABLE arm the harness watch on ids ${levelIds.join(', ')} (a [HARNESS SIGNAL] names the level id when one is reached); a VETO holds the watch for the trader's explicit override on the card. Refer to levels by those ids and never re-announce one that already fired.`;
    // Give no probability until the scan has set its limit, or the model sees two for one plan.
    const syncWarnLine = localCheck.warnings.length > 0
        ? ` Sync plan check warning(s): ${localCheck.warnings.join('; ')}.`
        : '';
    const gateLine = proposal.gate
        ? gateReceiptLine(proposal.gate)
        : `Gate: scanning now — no probability is shown on the card or recorded on the row until the scan answers, and the logged plan is capped by it.${syncWarnLine}`;
    const playbookLine = playbookAttributionLine(args.playbook, proposal.playbookId);
    const skillLine = proposal.skillSlug ? ` Skill: ${proposal.skillSlug}.` : '';
    const paperLine = proposal.simulated !== false
        ? ` Paper lane: ${formatPaperFillAssumptions(proposal.fillAssumptions)} (${PAPER_EXECUTION_RECEIPT})`
        : '';
    // The model must quote these numbers, not its own.
    const m = math.snapshot;
    const conflictLine = (proposal.conflictFlags?.length ?? 0) > 0
        ? ` Conflict sensor (${proposal.conflictFlags!.length} flag${proposal.conflictFlags!.length === 1 ? '' : 's'}): ${proposal.conflictFlags!.map(f => f.label).join('; ')}.`
        : '';
    const mathLine = ` Harness math: gross ${m.grossRatio}:1, net ${m.netRewardR ?? '—'}R (fees ${m.costR ?? '—'}R${m.fundingDragR !== null ? `, funding ${m.fundingDragR >= 0 ? '+' : ''}${m.fundingDragR}R${m.fundingIntervalHours !== null ? ` at the measured ${m.fundingIntervalHours}h interval` : ''}` : ''}), break-even ${m.breakEvenWinRatePct ?? '—'}%, risk $${m.riskUsd ?? '—'} → qty ${m.qty ?? '—'} @ ${m.leverageNeeded ?? '—'}x (notional $${m.notionalUsd ?? '—'}), liq ~${m.liquidationPrice ?? '—'}${m.liquidationDistanceAtr !== null ? ` (${m.liquidationDistanceAtr} ATR)` : ''}.`;
    return receipt(
        call,
        name,
        true,
        `Presented ${proposal.direction} ${proposal.symbol} @ ${proposal.entry}, SL ${proposal.stopLoss}, TP ${proposal.takeProfits.join('/')}, R:R ~${rr}:1.${mathLine}${conflictLine} ${gateLine} The user sees a "Log this trade" card.${playbookLine}${skillLine}${paperLine} ${watchLine}${ctx.canvasNote}`,
    );
};
