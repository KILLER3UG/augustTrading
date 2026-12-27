/** The tools whose result becomes a card on the Chat row. */

import { type ToolTurnRequest } from '../toolTurn';
import * as chatStore from '../chatStore';
import { isBlockedInPlanMode } from '../../../utils/toolKinds';
import { collectLiveMarketContextForSymbol } from '../scopedRulesRuntime';
import type { DeskToolResult } from '../../analysis/DeskToolsService';
import { runPresentTrade } from '../presentTradeTool';
import { liveMarkForSymbol, sameSymbol } from '../symbolMark';
import { pendingSessionPlan } from '../sessionPlan';
import { pendingRuleProposal } from '../../learning/tradeRules/ruleProposals';
import type { PlanCapture } from '../panelToolExecutor';
import type { ChatSurfaceTurnRequest } from '../chatSurfaceTurn';
import { CHAT_SURFACE_TOOLS } from './surfaceTools';
import { executeChatSurfaceChartTool } from './surfaceDrawing';

type PanelToolCall = Parameters<NonNullable<ToolTurnRequest['transport']['executePanelTool']>>[0];

interface SurfaceToolContext {
    req: Pick<ChatSurfaceTurnRequest, 'symbol' | 'interval' | 'sessionId' | 'trades' | 'signal' | 'patch'>;
    planMode: boolean;
    /** Filled when the turn presents a plan; the training recorder reads it at the end. */
    planCapture: PlanCapture;
    /** Market context for the chat's own coin, null when it has none. */
    liveMark: () => ReturnType<typeof collectLiveMarketContextForSymbol> | null;
}

/** Run the tools that change this chat's row. Null for any other tool, which the desk executor handles. */
export const runSurfacePanelTool = async (call: PanelToolCall, ctx: SurfaceToolContext): Promise<DeskToolResult | null> => {
    const { req, planMode, planCapture, liveMark } = ctx;
    if (planMode && isBlockedInPlanMode(call.name)) {
        return {
            toolCallId: call.id,
            name: call.name,
            ok: false,
            content: JSON.stringify({
                ok: false,
                error: 'plan_mode_locked',
                tool: call.name,
                reason: `${call.name} is locked on a /plan turn (read-only). Send the request without /plan to execute or write.`,
            }),
        };
    }
    // Stored, not drawn: see `surfaceDrawing`.
    if (call.name === 'draw_on_chart' || call.name === 'mark_trade_levels'
        || call.name === 'draw_tool_levels' || call.name === 'clear_chart_drawings') {
        // The dock's open chat, because that is the one the chart loads.
        const dockSid = chatStore.getActiveId() || req.sessionId || 'chat-surface';
        return executeChatSurfaceChartTool(call, { sessionId: dockSid, symbol: req.symbol, interval: req.interval });
    }
    // The desk executor checks and records the proposal; here it becomes a card on this row. Nothing
    // changes until the trader confirms the card.
    if (call.name === 'correct_trade_outcome' || call.name === 'update_trade' || call.name === 'close_trade' || call.name === 'propose_risk_change' || call.name === 'propose_strategy_activation'
        || call.name === 'propose_session_plan' || call.name === 'propose_rule_change'
        || call.name === 'propose_ai_setting_change' || (call.name === 'propose_self_change' && call.arguments?.kind === 'setting')
        || call.name === 'get_setup_history_stats' || call.name === 'playbook_attribution' || call.name === 'get_trade_log' || call.name === 'risk_state') {
        const { executeDeskTool } = await import('../../analysis/DeskToolsService');
        const result = await executeDeskTool(call, {
            defaultSymbol: req.symbol ?? null,
            allowedTools: CHAT_SURFACE_TOOLS,
            trades: req.trades,
        });
        if (result.ok) {
            if (call.name === 'correct_trade_outcome') {
                const { pendingSettlementCorrection } = await import('../settlementCorrection');
                const tradeId = typeof call.arguments?.tradeId === 'string' ? call.arguments.tradeId : '';
                const proposal = pendingSettlementCorrection(tradeId);
                if (proposal) req.patch(m => ({ ...m, settlementCorrection: proposal }));
            } else if (call.name === 'propose_risk_change') {
                const { pendingRiskChange } = await import('../riskChangeProposal');
                const target = typeof call.arguments?.target === 'string' ? call.arguments.target : '';
                const proposal = pendingRiskChange(target as never);
                if (proposal) req.patch(m => ({ ...m, riskChange: proposal }));
            } else if (call.name === 'propose_ai_setting_change' || (call.name === 'propose_self_change' && call.arguments?.kind === 'setting')) {
                const { pendingAiSettingChange } = await import('../aiSettingProposal');
                const target = typeof call.arguments?.target === 'string' ? call.arguments.target : '';
                const proposal = pendingAiSettingChange(target as never);
                if (proposal) req.patch(m => ({ ...m, aiSettingChange: proposal }));
            } else if (call.name === 'propose_session_plan') {
                const key = typeof call.arguments?.dateKey === 'string' ? call.arguments.dateKey : undefined;
                const proposal = pendingSessionPlan(key) ?? pendingSessionPlan();
                if (proposal) req.patch(m => ({ ...m, sessionPlan: proposal }));
            } else if (call.name === 'propose_rule_change') {
                // Look up the pattern just proposed. Without the key this returns the oldest pending rule.
                const key = typeof call.arguments?.patternKey === 'string' ? call.arguments.patternKey : undefined;
                const proposal = pendingRuleProposal(key);
                if (proposal) req.patch(m => ({ ...m, ruleProposal: proposal }));
            } else if (call.name === 'get_setup_history_stats' || call.name === 'playbook_attribution'
                || call.name === 'get_trade_log' || call.name === 'risk_state') {
                // Turn the numbers already returned into a card. Running the tool again could give others.
                if (result.ok) {
                    const { statsCardFromReceipt } = await import('../statsCard');
                    const card = statsCardFromReceipt(call.name, result.content);
                    if (card.ok) req.patch(m => ({ ...m, statsCard: card.snapshot }));
                }
                return result;
            } else if (call.name === 'propose_strategy_activation') {
                const { pendingStrategyActivation } = await import('../strategyActivation');
                const slug = typeof call.arguments?.slug === 'string' ? call.arguments.slug : '';
                const proposal = pendingStrategyActivation(slug.trim());
                if (proposal) req.patch(m => ({ ...m, strategyActivation: proposal }));
            } else {
                const { pendingTradeAction } = await import('../tradeActionProposal');
                const planId = typeof call.arguments?.planId === 'string' ? call.arguments.planId : '';
                const proposal = pendingTradeAction(planId);
                if (proposal) req.patch(m => ({ ...m, tradeAction: proposal }));
            }
        }
        return result;
    }
    if (call.name !== 'present_trade') return null;
    const mintedRef: { proposal: import('../proposedTrade').TradeProposal | null } = { proposal: null };
    const result = await runPresentTrade(
        {
            call,
            symbol: req.symbol || call.arguments?.symbol?.toString() || 'BTCUSDT',
            interval: req.interval,
            trades: req.trades,
            drawnPrice: null,
            crossCanvas: false,
            canvasNote: '',
            // No chart here to watch the levels, so the receipt must not promise an alert.
            watchable: false,
            planMode,
        },
        {
            setProposal: proposal => {
                mintedRef.proposal = proposal;
                req.patch(m => ({ ...m, proposal }));
            },
            setGate: gate => req.patch(m => (m.proposal ? { ...m, proposal: { ...m.proposal, gate } } : m)),
            // A Stop also cancels the check, or its late verdict would bring the card back.
            onAbort: fn => req.signal.addEventListener('abort', fn, { once: true }),
            // For the training recorder.
            onCapturePlan: p => {
                planCapture.planId = p.planId;
                planCapture.symbol = p.symbol;
                planCapture.playbookId = p.playbookId;
            },
            onCaptureSnapshot: snap => { planCapture.snapshot = snap; },
        },
    );
    // Ask a model to argue against the plan only when two or more checks conflict.
    if (mintedRef.proposal?.planId) {
        const reviewed = mintedRef.proposal;
        const conflictFlags = reviewed.conflictFlags ?? [];
        const reviewedPlan = {
            planId: reviewed.planId!,
            symbol: reviewed.symbol,
            direction: reviewed.direction,
            entry: reviewed.entry,
            stopLoss: reviewed.stopLoss,
            takeProfits: reviewed.takeProfits,
        };
        if (conflictFlags.length < 2) {
            const clearAdversary = {
                verdict: 'APPROVE' as const,
                objections: [] as string[],
                invalidationCheck: 'Deterministic 5-check conflict sensor clear (<2 flags); LLM critique skipped.',
                at: Date.now(),
                plan: reviewedPlan,
            };
            req.patch(m => (m.proposal && m.proposal.planId === reviewed.planId
                ? { ...m, proposal: { ...m.proposal, adversary: clearAdversary } }
                : m));
        } else {
            const liveCtx = liveMark();
            // Use the plan's own coin or no price at all: the chat may be about another coin.
            void import('../adversaryReview').then(ar => ar.runAdversaryReview({
                plan: reviewedPlan,
                markPrice: liveCtx && sameSymbol(liveCtx.symbol, reviewedPlan.symbol)
                    ? liveCtx.markPrice
                    : liveMarkForSymbol(reviewedPlan.symbol),
                atr: null,
                candles: [],
                calibration: null,
                conflictFlags,
            })).then(review => {
                const adversary = { ...review, plan: reviewedPlan };
                req.patch(m => (m.proposal && m.proposal.planId === reviewed.planId
                    ? { ...m, proposal: { ...m.proposal, adversary } }
                    : m));
            }).catch(() => { /* absent review is honest */ });
        }
    }
    return result;
};
