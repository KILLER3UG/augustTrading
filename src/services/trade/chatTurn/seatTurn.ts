/** One model answering into one transcript row, with the live chart's tools. */

import type { ProviderConfig } from '../../../types/provider';
import type { ChatMessage } from '../../providers/GenericProviderService';
import { DESK_TOOL_NAMES, isMarketReadTool } from '../../../utils/toolKinds';
import { collectLiveMarketContextForSymbol, collectScopedRulesForSymbol } from '../scopedRulesRuntime';
import { settleDockEntry } from '../../../utils/rowSettlement';
import { CHART_ACTION_TOOL_DEFS } from '../../analysis/deskTools/toolSchemas/chartToolSchemas';
import { chartDrawGroundingNotice, groundingNotice } from '../chatSurface/grounding';
import { plausibilityNotice } from '../replyPlausibility';
import { startAlertClaimCheck } from '../alertClaimCheck';
import { liveMarkForSymbol } from '../symbolMark';
import { focusedGoal } from '../../goals/GoalService';
import { extractTraderQuestion } from '../tradeChatContext';
import { runToolTurn, type ToolTurnEvents, type ToolTurnRequest } from '../toolTurn';
import { executePanelTool, type PanelToolDeps, type PanelTurnContext, type PlanCapture } from '../panelToolExecutor';
import { contentVersion } from '../../learning/skills/skillMarkdown';
import { truncationNotice, withTruncationWindow } from '../../../utils/finishReason';
import { saveToolPayload } from '../toolPayloadStore';
import * as chatStore from '../chatStore';
import * as composerInbox from '../composerInboxStore';
import type { LiveEntry } from '../chatStore';
import { panelCouldStillBePass } from '../chatPanel';
import { createPanelMailbox } from '../../analysis/PanelMailbox';
import { TASK_BUDGETS } from '../../providers/taskBudgets';
import { resolveComposerEffort } from '../../providers/reasoningControls';
import { recordToolTurnUsage } from '../../../utils/sessionUsage';
import { createDeltaCoalescer } from '../../../utils/streamCoalescerCore';
import { releaseQueued } from '../queuedFollowUp';
import type { ChatTurnRunnerDeps } from './runnerDeps';
import { entryAtRef, newId } from './entryClock';

/** Every tool a dock seat may call: the desk tools and the chart actions.
 *
 *  The chart actions must be named here. `DeskToolsService` offers one only when this list allows it,
 *  and without them a seat over a live chart says it has no canvas to draw on. A focused goal can
 *  remove tools from this list, never add one. */
const TRADE_TOOLS: string[] = [
    ...DESK_TOOL_NAMES,
    ...CHART_ACTION_TOOL_DEFS.map(d => d.function.name),
];

/** The thinking tier of every turn. The request, the tool loop and the row all read this one. */
export const turnEffortFor = (deps: Pick<ChatTurnRunnerDeps, 'effort'>): ReturnType<typeof resolveComposerEffort> =>
    resolveComposerEffort(deps.effort, 'tradingDecision');

/** What the live-chart tools act on. */
export const panelToolDepsFor = (deps: ChatTurnRunnerDeps): PanelToolDeps => ({
    symbol: deps.symbol,
    allowedTools: TRADE_TOOLS,
    trades: deps.trades,
    allDrawings: deps.allDrawings,
    getChartSnapshot: deps.getChartSnapshot,
    captureChartPng: deps.captureChartPng,
    addModelDrawings: deps.addModelDrawings,
    clearModelDrawings: deps.clearModelDrawings,
    clearAllDrawings: deps.clearAllDrawings,
    onPlanPresented: deps.onPlanPresented,
});

export interface SeatTurnParams {
    sid: string;
    entryId: string;
    config: ProviderConfig;
    messages: ChatMessage[];
    mailboxSeat: string;
    mailbox?: ReturnType<typeof createPanelMailbox>;
    onMailSent?: (info: { from: string; to: string; text: string; round: number }) => void;
    /** Told about every write or proposal, so a panel can show it to the other seats. */
    onAction?: (label: string) => void;
    /** Panel seats: show nothing while the reply could still turn out to be a pass. */
    hidePass?: boolean;
    /** The trader's words, without the chart context wrapped around them. */
    rawTraderQuestion?: string;
    /** The answer must rest on market data read this turn. */
    requireTools?: boolean; fullAnalysis?: boolean;
    /** Skills already opened for this turn, such as `/<skill-slug>`. */
    initialViewedSkills?: Array<{ slug: string; body: string; version?: string }>;
}

/** Stream one turn into its row and settle it. Resolves with the text later seats should read. */
export const runSeatTurn = async (deps: ChatTurnRunnerDeps, params: SeatTurnParams): Promise<string> => {
    const { symbol, interval, chartLevels, allDrawings, trades, getChartSnapshot, captureChartPng } = deps;
    const turnEffort = turnEffortFor(deps);
    const panelToolDeps = panelToolDepsFor(deps);
    const { sid, entryId, config, messages, mailboxSeat, mailbox, onMailSent, onAction, hidePass, rawTraderQuestion, requireTools, fullAnalysis, initialViewedSkills } = params;
    const controller = chatStore.getController(sid);
    if (!controller) return '';
    // One read of the canvas for the mark and the forming candle, so they agree.
    const sendSnap = getChartSnapshot?.() ?? null;
    const sendCandles = sendSnap?.candles ?? [];
    // Frozen at the start: every card, drawing and alert lands on this row and this symbol, even if the
    // trader has moved to another chat or chart.
    const turnCtx: PanelTurnContext = { sid, entryId, symbol, interval };
    // The row's own creation time, so a Stop, a failure and a clean finish report the same duration.
    const turnStartedAt: number = entryAtRef(sid, entryId) ?? Date.now();
    // Streamed text publishes at most once per frame and does not trigger a save. `chatStore.mutate`
    // flushes it first, so order holds.
    const patch = (fn: (e: LiveEntry) => LiveEntry): void => {
        chatStore.mutateEphemeral(sid, s => ({ ...s, updatedAt: Date.now(), entries: s.entries.map(e => (e.id === entryId ? fn(e) : e)) }));
    };
    // Filled when the turn presents a plan; read when it ends.
    const planCapture: PlanCapture = { planId: null, symbol: null, playbookId: null, snapshot: null };
    const transport: ToolTurnRequest['transport'] = {
        defaultSymbol: symbol,
        // The same key the turn-plan pill reads.
        sessionId: sid,
        allowedTools: TRADE_TOOLS,
        goalAllowedTools: focusedGoal()?.policy.allowedTools,
        maxTokens: TASK_BUDGETS.chat,
        temperature: 0.4,
        reasoningEffort: turnEffort,
        chartInterval: interval,
        chartLevels,
        chartDrawings: allDrawings,
        liveMarkPrice: sendSnap?.markPrice ?? null,
        formingCandle: sendCandles.length > 0 ? sendCandles[sendCandles.length - 1] : null,
        // Read again on every tool call: a long turn can spend a minute in tools, and the values above
        // would by then be old prices called live.
        getLiveMarkPrice: () => getChartSnapshot?.()?.markPrice ?? null,
        getFormingCandle: () => {
            const cs = getChartSnapshot?.()?.candles ?? [];
            return cs.length > 0 ? cs[cs.length - 1] : null;
        },
        getChartSnapshot,
        captureChartPng,
        executePanelTool: call => executePanelTool(call, turnCtx, panelToolDeps, planCapture),
        trades,
        mailbox,
        mailboxSeat,
        mailboxRound: 0,
        onMailSent,
        planMode: chatStore.getPlanMode(sid),
        ...(initialViewedSkills?.length ? { initialViewedSkills } : {}),
    };
    // Every event below flushes streamed text first, so nothing is dropped or reordered.
    let sawMarketTool = false;
    let sawDrawTool = false;
    const alertClaim = startAlertClaimCheck();
    const deltaCoalescer = createDeltaCoalescer({
        onFlush: batch => {
            patch(e => ({
                ...e,
                ...(batch.text !== undefined ? { text: batch.text } : {}),
                ...(batch.reasoningDelta ? { reasoning: (e.reasoning ?? '') + batch.reasoningDelta } : {}),
            }));
        },
    });
    const events: ToolTurnEvents = {
        setText: text => deltaCoalescer.setText(text),
        addReasoning: chunk => deltaCoalescer.appendReasoning(chunk),
        addToolCall: name => {
            deltaCoalescer.flush();
            if (isMarketReadTool(name)) sawMarketTool = true;
            alertClaim.look();
            if (name === 'draw_on_chart' || name === 'mark_trade_levels' || name === 'draw_tool_levels' || name === 'draw_detected') {
                sawDrawTool = true;
            }
        },
        // Add the line and its id together. A payload finds its row by id, never by position: the tool loop
        // returns results in a different order from the lines shown here.
        addToolLine: line => {
            deltaCoalescer.flush();
            patch(e => ({ ...e, tools: [...e.tools, line], toolIds: [...(e.toolIds ?? []), ''], liveProgress: undefined }));
        },
        addLiveToolLine: line => {
            deltaCoalescer.flush();
            patch(e => ({ ...e, liveProgress: line }));
        },
        attachPayload: payload => {
            deltaCoalescer.flush();
            // Its line is already on the row: the tool loop adds that first.
            try {
                saveToolPayload(payload);
            } catch {
                // The store records the refusal and the row reports it. The transcript write must go on.
            }
            patch(e => {
                const ids = [...(e.toolIds ?? [])];
                // A replayed call can bring a payload with no new line. Pad, or every later id moves to the
                // wrong row.
                while (ids.length < e.tools.length) ids.push('');
                ids[Math.max(0, e.tools.length - 1)] = payload.toolCallId;
                return { ...e, toolIds: ids };
            });
        },
        addAction: action => {
            deltaCoalescer.flush();
            patch(e => ({ ...e, actions: [...(e.actions ?? []), action] }));
            onAction?.(`${action.ok ? action.verb : 'rejected'} ${action.tool === 'skill_write' ? `skill ${action.label}` : action.tool === 'write_memory_note' ? `memory note ${action.label}` : action.tool === 'amend_memory' ? `memory amendment ${action.label}` : action.tool === 'forge_tool' ? `tool ${action.label}` : action.label}`);
        },
    };
    const onAbortFlush = (): void => { deltaCoalescer.flush(); };
    controller.signal.addEventListener('abort', onAbortFlush, { once: true });
    const lastUser = [...messages].reverse().find(m => m && m.role === 'user');
    const lastUserContent = typeof lastUser?.content === 'string'
        ? lastUser.content
        : Array.isArray(lastUser?.content)
            ? lastUser.content.map(p => (typeof p === 'string' ? p : (p as { text?: string }).text ?? '')).join('\n')
            : undefined;
    const lastUserMessage = (rawTraderQuestion && rawTraderQuestion.trim())
        ? rawTraderQuestion.trim()
        : (lastUserContent ? extractTraderQuestion(lastUserContent) : undefined);
    // Counted for this run alone. A provider that stops at its token limit returns an ordinary success,
    // so this is the only sign that the answer was cut off.
    let outcome: Awaited<ReturnType<typeof runToolTurn>>;
    let summary: Awaited<ReturnType<typeof withTruncationWindow>>['summary'];
    try {
        const wrapped = await withTruncationWindow(async (recordFinishReason) => await runToolTurn({
            config,
            messages,
            signal: controller.signal,
            startedAt: turnStartedAt,
            effort: turnEffort,
            keepTextHidden: hidePass ? panelCouldStillBePass : undefined,
            transport: {
                ...transport,
                onFinishReason: recordFinishReason,
                // The loop takes a steering message between rounds. Show it at that moment, so the transcript
                // reads in the order things happened.
                takeSteering: () => composerInbox.takeSteering(sid),
                onSteered: text => {
                    deltaCoalescer.flush();
                    events.addToolLine?.('trader steered mid-turn — remaining lookups skipped');
                    chatStore.mutate(sid, st => ({
                        ...st,
                        updatedAt: Date.now(),
                        entries: [...st.entries, {
                            id: newId('u'), role: 'user' as const, text, tools: [], at: Date.now(),
                        }],
                    }));
                },
            },
            events,
            memoryEnabled: deps.memoryEnabled !== false,
            lastUserMessage,
            capturePlan: () => (planCapture.planId
                ? { planId: planCapture.planId, symbol: planCapture.symbol ?? '', playbookId: planCapture.playbookId, snapshot: planCapture.snapshot }
                : null),
        }));
        outcome = wrapped.value;
        summary = wrapped.summary;
    } finally {
        controller.signal.removeEventListener('abort', onAbortFlush);
        deltaCoalescer.flush();
        chatStore.flushEphemeral(sid);
    }
    recordToolTurnUsage({
        startedAt: turnStartedAt,
        workedMs: outcome.workedMs,
        modelId: config.selectedModel,
        usage: outcome.usage,
        usageCalls: outcome.usageCalls,
        answer: outcome.text,
        seats: 1,
        rates: {
            inputUsdPer1k: config.inputUsdPer1k,
            outputUsdPer1k: config.outputUsdPer1k,
        },
    });
    // Say on the row that the answer was cut off, unless the loop already repaired it.
    const cutOff = outcome.recoveredFromTruncation ? '' : truncationNotice(summary);
    const ungrounded = !cutOff
        ? groundingNotice({
            fullAnalysis: fullAnalysis === true,
            requireTools: requireTools === true,
            sawMarketTool,
            interrupted: outcome.interrupted,
            answer: outcome.text,
        })
        : null;
    const ungroundedDraw = !cutOff
        ? chartDrawGroundingNotice({
            sawDrawTool,
            interrupted: outcome.interrupted,
            answer: outcome.text,
        })
        : null;
    // An answer that says an alert is armed when none is would leave the trader waiting for it.
    const unarmed = cutOff ? null : await alertClaim.settle({ answer: outcome.text, interrupted: outcome.interrupted });
    // Check the answer's prices against the coin they are about: a plan names its own symbol, which may
    // not be the chart's. No price for that coin means no check, never the chart's price instead.
    const judgedSymbol = planCapture.symbol || symbol;
    const implausible = !cutOff
        ? plausibilityNotice({
            answer: outcome.text,
            mark: liveMarkForSymbol(judgedSymbol, getChartSnapshot?.() ?? null)
                ?? collectLiveMarketContextForSymbol(judgedSymbol, { interval })?.markPrice
                ?? null,
            symbol: judgedSymbol,
            interrupted: outcome.interrupted,
        })
        : null;
    // Measured facts for the trace row. "Cache warm" means the system prompt is the same as this chat's
    // previous turn, as seen by this running app.
    const systemMsg = messages.find(m => m.role === 'system');
    const prefixHash = contentVersion(typeof systemMsg?.content === 'string' ? systemMsg.content : '');
    const prevHash = chatStore.getTraceHash(sid);
    const cacheWarm = prevHash === null ? null : prevHash === prefixHash;
    chatStore.setTraceHash(sid, prefixHash);
    const scoped = collectScopedRulesForSymbol(symbol, { evalCandles: sendSnap?.evalCandles ?? sendSnap?.candles ?? null });
    const trace: import('../chatStore').TurnTrace = {
        prefixHash,
        cacheWarm,
        tier0Revision: getChartSnapshot?.()?.revision ?? null,
        totalMs: outcome.workedMs,
        tokensIn: outcome.usage.promptTokens,
        tokensOut: outcome.usage.completionTokens,
        gateRefusals: 0,
        ...(chatStore.getPlanMode(sid) ? { planMode: true } : {}),
        ...(scoped.activeRules.length > 0 ? { activeScopedRuleIds: scoped.activeRules.map(r => r.id) } : {}),
    };
    chatStore.mutate(sid, s => ({
        ...s,
        updatedAt: Date.now(),
        entries: s.entries.map(e => {
            if (e.id !== entryId) return e;
            const extraNotices = [outcome.notice, ungrounded, ungroundedDraw, unarmed, implausible, cutOff].filter((n): n is string => Boolean(n));
            return settleDockEntry({
                ...e,
                trace: { ...trace, gateRefusals: e.tools.filter(t => t.includes('rejected')).length, microCompactChars: outcome.microCompactChars },
                workedMs: outcome.workedMs,
                // From the executor, not resolved again, so the row shows the tier actually sent.
                effort: outcome.effort,
                // What the request really asked for, so a row with no reasoning can say why.
                ...(outcome.wireAudit?.length ? { wireAudit: outcome.wireAudit } : {}),
                ...(outcome.interrupted
                    // Keep what was already shown. A seat still hiding a possible pass must not reveal it on Stop.
                    ? {}
                    : {
                        text: outcome.text,
                        reasoning: outcome.leaked
                            ? (outcome.reasoning || e.reasoning)
                            : (e.reasoning || outcome.reasoning),
                    }),
                ...(extraNotices.length > 0 ? { tools: [...e.tools, ...extraNotices] } : {}),
            }, outcome.interrupted ? 'stopped' : 'completed');
        }),
    }));
    // Queued messages may go once the run ends.
    if (!outcome.interrupted) releaseQueued(sid);
    return outcome.carry;
};
