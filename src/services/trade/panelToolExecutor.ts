/**
 * Runs the tools that need the dock's live chart or this turn's row: drawing, alerts, cards and plans.
 *
 * Any other tool returns null and goes to the desk executor. The handlers are in `panelTools/`.
 */

import type { LoggedTrade } from '../../types';
import type { ChartSnapshot } from '../../components/trade/chart/chartTypes';
import type { DeskToolCall, DeskToolResult } from '../analysis/DeskToolsService';
import { isBlockedInPlanMode } from '../../utils/toolKinds';
import * as chatStore from './chatStore';
import type { ChartDrawing } from './chartDrawings';
import type { WatchPlan } from './tradePlanLevels';
import type { CaptureSnapshot } from './toolTurn';
import { inspectChart } from './panelTools/inspectChart';
import { runWatchTool } from './panelTools/watchTools';
import { runProposalTool, runStatsTool } from './panelTools/cardTools';
import { presentPlan } from './panelTools/presentPlan';
import { runDrawTool } from './panelTools/drawTools';
import type { PanelToolRun } from './panelTools/run';

/** What the dock gives these tools. */
export interface PanelToolDeps {
    /** The chart on screen. */
    symbol: string;
    /** Every tool the dock may call. */
    allowedTools: string[];
    /** The trader's logged trades. */
    trades: LoggedTrade[];
    /** The trader's drawings and the model's marks together. */
    allDrawings: ChartDrawing[];
    /** What the chart shows right now, as plain data. */
    getChartSnapshot?: () => ChartSnapshot | null;
    /** The chart as a PNG. */
    captureChartPng?: () => string | null;
    /** Add the model's drawings to the chart. */
    addModelDrawings?: (drawings: ChartDrawing[], turn?: PanelTurnContext) => void;
    /** Clear only the model's own drawings. */
    clearModelDrawings?: (turn?: PanelTurnContext) => void;
    /** Clear the trader's drawings too. Only when the trader asks for it. */
    clearAllDrawings?: (turn?: PanelTurnContext) => void;
    /** Watch a presented plan's levels. */
    onPlanPresented?: (plan: WatchPlan, turn?: PanelTurnContext) => void;
}

/** The plan a turn presented, for the training recorder to read when the turn ends. */
export interface PlanCapture {
    planId: string | null;
    symbol: string | null;
    playbookId: string | null;
    snapshot: CaptureSnapshot | null;
}

/** Which turn a tool call belongs to, fixed when the turn starts.
 *
 *  Every card, drawing and alert must use this, never the chat or chart on screen: a turn keeps running
 *  after the trader moves to another one. */
export interface PanelTurnContext {
    /** The chat it runs in. */
    sid: string;
    /** The row it writes to. */
    entryId: string;
    /** The chart it started on. */
    symbol: string;
    interval: string;
}

type PanelToolHandler = (run: PanelToolRun) => DeskToolResult | Promise<DeskToolResult>;

const HANDLERS: Readonly<Record<string, PanelToolHandler>> = {
    inspect_chart_image: inspectChart,
    watch_price: runWatchTool,
    wake_me: runWatchTool,
    cancel_watch: runWatchTool,
    correct_trade_outcome: runProposalTool,
    update_trade: runProposalTool,
    close_trade: runProposalTool,
    propose_risk_change: runProposalTool,
    propose_strategy_activation: runProposalTool,
    propose_ai_setting_change: runProposalTool,
    propose_session_plan: runProposalTool,
    propose_rule_change: runProposalTool,
    get_setup_history_stats: runStatsTool,
    playbook_attribution: runStatsTool,
    get_trade_log: runStatsTool,
    risk_state: runStatsTool,
    present_trade: presentPlan,
    clear_chart_drawings: runDrawTool,
    mark_trade_levels: runDrawTool,
    draw_detected: runDrawTool,
    draw_tool_levels: runDrawTool,
    draw_on_chart: runDrawTool,
};

/** Who runs this tool here, or undefined for the desk executor. A change August proposes to itself is
 *  a card only when it is a setting. */
const handlerFor = (call: DeskToolCall): PanelToolHandler | undefined => {
    if (call.name === 'propose_self_change') return call.arguments?.kind === 'setting' ? runProposalTool : undefined;
    return Object.hasOwn(HANDLERS, call.name) ? HANDLERS[call.name] : undefined;
};

export const executePanelTool = async (call: DeskToolCall, turn: PanelTurnContext, deps: PanelToolDeps, planCapture?: PlanCapture): Promise<DeskToolResult | null> => {
    const name = call.name;
    if (chatStore.getPlanMode(turn.sid) && isBlockedInPlanMode(name)) {
        return {
            toolCallId: call.id,
            name,
            ok: false,
            content: JSON.stringify({
                ok: false,
                error: 'plan_mode_locked',
                tool: name,
                reason: `${name} is locked on a /plan turn (read-only). Send the request without /plan to execute or write.`,
            }),
        };
    }
    const handler = handlerFor(call);
    if (!handler) return null;
    const args = call.arguments ?? {};
    const receipt = (ok: boolean, content: string): DeskToolResult => ({ toolCallId: call.id, name, ok, content });
    // The live price is stored on each drawing, so the model can later see how far price has moved.
    const snap = deps.getChartSnapshot?.() ?? null;
    const drawnPrice = snap?.markPrice ?? null;
    // The trader may have changed coins since the turn started. Then the chart's prices are not this
    // turn's, and the receipt says so.
    const canvasSymbol = snap && typeof snap.symbol === 'string' && snap.symbol ? snap.symbol : '';
    const crossCanvas = !!canvasSymbol && !!turn.symbol && canvasSymbol !== turn.symbol;
    const canvasNote = crossCanvas
        ? ` NOTE: the canvas shows ${canvasSymbol}; this snapshot was taken while the turn was on ${turn.symbol} — treat its prices/bar times as stale for ${turn.symbol}, not as its live mark.`
        : '';
    return handler({ call, name, args, turn, deps, planCapture, receipt, snap, drawnPrice, canvasSymbol, crossCanvas, canvasNote });
};
