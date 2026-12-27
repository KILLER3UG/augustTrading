/** Presenting a trade plan on the dock: the card, the drawings, the review and the level watch. */

import type { DeskToolResult } from '../../analysis/DeskToolsService';
import * as chatStore from '../chatStore';
import * as levelWatch from '../levelWatchService';
import { runPresentTrade } from '../presentTradeTool';
import { liveMarkForSymbol, sameSymbol } from '../symbolMark';
import type { ChartDrawing } from '../chartDrawings';
import { planValidityMs, type WatchPlan } from '../tradePlanLevels';
import type { PanelToolRun } from './run';

/** Run `present_trade`. With two or more conflict flags a second model reviews the plan first, and a
 *  veto keeps its levels unwatched. Otherwise they are watched at once, except in Plan Mode. */
export const presentPlan = async (run: PanelToolRun): Promise<DeskToolResult> => {
    const { call, turn, drawnPrice, canvasSymbol, crossCanvas, canvasNote, planCapture, deps } = run;
    const { trades, getChartSnapshot, addModelDrawings, onPlanPresented } = deps;
    const planModeActive = chatStore.getPlanMode(turn.sid);
    let mintedPlanId = '';
    const mintedRef: { proposal: import('../proposedTrade').TradeProposal | null } = { proposal: null };
    const result = await runPresentTrade(
        { call, symbol: turn.symbol, interval: turn.interval, trades, drawnPrice, crossCanvas, canvasNote, canvasSymbol: canvasSymbol || null, watchable: !planModeActive, planMode: planModeActive },
        {
            setProposal: p => {
                mintedPlanId = p.planId ?? '';
                mintedRef.proposal = p;
                // This turn's row, even if the trader has moved to another chat.
                if (turn.entryId) chatStore.mutate(turn.sid, s => ({ ...s, entries: s.entries.map(en => (en.id === turn.entryId ? { ...en, proposal: p } : en)) }));
            },
            setGate: gate => {
                // Only while the row still shows this plan. After a Stop or a cancel, a late answer changes nothing.
                if (!mintedPlanId) return;
                chatStore.mutate(turn.sid, s => ({
                    ...s,
                    entries: s.entries.map(en => (en.id === turn.entryId && en.proposal?.planId === mintedPlanId
                        ? { ...en, proposal: { ...en.proposal, gate } } : en)),
                }));
            },
            ...(addModelDrawings ? { addDrawings: (list: ChartDrawing[]) => addModelDrawings(list, turn) } : {}),
            ...(!planModeActive && onPlanPresented ? { armPlan: (plan: WatchPlan) => onPlanPresented(plan, turn) } : {}),
            // A Stop also cancels the check, or its late verdict would bring the card back.
            onAbort: fn => { chatStore.getController(turn.sid)?.signal.addEventListener('abort', fn, { once: true }); },
            // For the training recorder.
            ...(planCapture ? {
                onCapturePlan: p => {
                    planCapture.planId = p.planId;
                    planCapture.symbol = p.symbol;
                    planCapture.playbookId = p.playbookId;
                },
                onCaptureSnapshot: snap => { planCapture.snapshot = snap; },
            } : {}),
        },
    );
    if (mintedRef.proposal?.planId && !planModeActive && typeof result.content === 'string') {
        // Tell the model how often its entries are actually reached.
        const fills = levelWatch.planFillStats();
        const n = fills.filled + fills.expired;
        result.content += `
Entry window: ${Math.round(planValidityMs(turn.interval) / 3_600_000)} h; untouched by then the plan expires as a no-fill. Presented plans so far: ${fills.filled} reached entry, ${fills.expired} expired untouched${fills.fillRate !== null ? ` (fill rate ${Math.round(fills.fillRate * 100)}% of ${n})` : ' (too few to read a rate)'}.`;
    }
    if (mintedRef.proposal?.planId) {
        const reviewedProposal = mintedRef.proposal;
        const conflictFlags = reviewedProposal.conflictFlags ?? [];
        const reviewedPlan = {
            planId: reviewedProposal.planId!,
            symbol: reviewedProposal.symbol,
            direction: reviewedProposal.direction,
            entry: reviewedProposal.entry,
            stopLoss: reviewedProposal.stopLoss,
            takeProfits: reviewedProposal.takeProfits,
            ...(reviewedProposal.interval ? { interval: reviewedProposal.interval } : {}),
        };
        if (conflictFlags.length < 2) {
            const clearAdversary = {
                verdict: 'APPROVE' as const,
                objections: [] as string[],
                invalidationCheck: 'Deterministic 5-check conflict sensor clear (<2 flags); LLM critique skipped.',
                at: Date.now(),
                plan: reviewedPlan,
            };
            if (onPlanPresented && !chatStore.getPlanMode(turn.sid)) {
                onPlanPresented(reviewedPlan, turn);
            }
            chatStore.mutate(turn.sid, st => ({
                ...st,
                entries: st.entries.map(en => (en.id === turn.entryId && en.proposal?.planId === mintedPlanId
                    ? { ...en, proposal: { ...en.proposal!, adversary: clearAdversary } } : en)),
            }));
        } else {
            const snap = getChartSnapshot?.() ?? null;
            // Review the plan with its own coin's data or none: another coin's prices can veto a sound plan.
            const onCanvas = !!snap && sameSymbol(snap.symbol, reviewedPlan.symbol);
            void import('../adversaryReview').then(ar => ar.runAdversaryReview({
                plan: reviewedPlan,
                markPrice: liveMarkForSymbol(reviewedPlan.symbol, snap),
                atr: onCanvas ? snap?.atr14 ?? null : null,
                candles: onCanvas ? snap?.evalCandles ?? [] : [],
                calibration: null,
                conflictFlags,
            })).then(review => {
                const adversary = { ...review, plan: reviewedPlan };
                if (review.verdict !== 'VETO' && onPlanPresented && !chatStore.getPlanMode(turn.sid)) {
                    onPlanPresented(reviewedPlan, turn);
                }
                chatStore.mutate(turn.sid, st => ({
                    ...st,
                    entries: st.entries.map(en => (en.id === turn.entryId && en.proposal?.planId === mintedPlanId
                        ? { ...en, proposal: { ...en.proposal!, adversary } } : en)),
                }));
            }).catch(() => { /* an absent review is the honest state */ });
        }
    }
    return result;
};
