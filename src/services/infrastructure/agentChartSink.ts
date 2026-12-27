/**
 * agentChartSink — how the agent bridge reaches the LIVE chart.
 *
 * Chart, watch and plan-card tools run in the desk panel
 * (`services/trade/panelToolExecutor` › `executePanelTool`), because they touch
 * the canvas and a transcript row. The mounted desk panel registers ONE sink
 * here; the bridge (`agentBridgeService`) routes an agent's chart call to it
 * and passes its chart snapshot to market reads, so `get_chart_view` returns
 * what the trader is looking at. No panel mounted → no sink → the bridge says
 * "open the desk in August", never a silent no-op.
 */
import type { ChartSnapshot } from '../../components/trade/chart/chartTypes';
import type { DeskToolCall, DeskToolResult } from '../analysis/deskTools/types';

export interface AgentChartSink {
    /** Run one chart tool for `agent` in the thread on screen. */
    run: (call: DeskToolCall, agent: string) => Promise<DeskToolResult>;
    /** What the canvas paints right now. */
    getChartSnapshot?: () => ChartSnapshot | null;
    /** The chart's symbol and interval when the sink was registered. */
    symbol: string;
    interval: string;
    /** The chat the panel shows, and the saved conversation loaded behind it. */
    chat?: string;
    conversationId?: string | null;
}

let current: AgentChartSink | null = null;

/** Register the mounted panel's sink. The returned function unregisters it,
 *  and only if it is still the current one (a newer mount wins). */
export const setAgentChartSink = (sink: AgentChartSink): (() => void) => {
    current = sink;
    return () => {
        if (current === sink) current = null;
    };
};

export const getAgentChartSink = (): AgentChartSink | null => current;

let openedByAgent = '';
/** An agent's question put this chat on screen: the panel keeps what the
 *  trader is typing, where their own switch to an empty chat clears it. */
export const noteChatOpenedByAgent = (chat: string): void => { openedByAgent = chat; };
export const wasOpenedByAgent = (chat: string): boolean => openedByAgent === chat;
