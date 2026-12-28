/**
 * Everything the Chart AI dock can start: a message, a full analysis, August speaking by itself, and a chart tool of an
 * outside agent. The parts are in `chatTurn/`. Nothing here belongs to React: chats live in `chatStore`, so an answer goes
 * on when the panel closes.
 */

import type { SendOptions } from '../../hooks/useChatAttachments';
import type { DeskToolCall, DeskToolResult } from '../analysis/deskTools/types';
import * as chatStore from './chatStore';
import { addRows, beginRun, endRun } from './chatTurn/chatRows';
import { newId } from './chatTurn/entryClock';
import { runHarnessTurn } from './chatTurn/harnessTurn';
import type { ChatTurnRunnerDeps } from './chatTurn/runnerDeps';
import { panelToolDepsFor } from './chatTurn/seatTurn';
import { attachedFilesText, sendMessage } from './chatTurn/sendMessage';
import { executePanelTool } from './panelToolExecutor';

interface ChatTurnRunner {
    send: (raw: string, retryOf?: string, opts?: SendOptions) => Promise<void>;
    runFullAnalysis: () => Promise<void>;
    runHarnessTurn: (signal: string, fullAnalysis?: boolean) => Promise<void>;
    /** Runs one chart, watch or plan-card tool for an outside agent, on a row that names the agent. */
    runAgentChartTool: (call: DeskToolCall, agent: string) => Promise<DeskToolResult>;
}

/**
 * Starts the full analysis with the composer's text. It writes the question and the answer into the open conversation
 * itself, so this only keeps the chat busy meanwhile. In a bot's chat the bot answers instead.
 */
const runFullAnalysis = async (deps: ChatTurnRunnerDeps): Promise<void> => {
    const { activeId: sid, attachments, bots, sessions } = deps;
    const text = deps.draft.trim();
    // From the store and not from the last render, because of double clicks.
    if (!text || !deps.onRunAnalysis || chatStore.getSnapshot().running[sid]) return;
    const botId = sessions.find(chat => chat.id === sid)?.botId;
    if (bots.some(bot => bot.id === botId)) {
        await deps.sendQueued?.(text, { fullAnalysis: true });
        return;
    }
    const pictures = deps.attachedImages();
    deps.setDraft('');
    deps.clearAttachments();
    const run = new AbortController();
    beginRun(sid, run);
    try {
        await deps.onRunAnalysis(text + attachedFilesText(attachments), pictures);
    } catch (error) {
        deps.onAnalysisError?.(error instanceof Error ? error.message : String(error));
    } finally {
        endRun(sid, run);
    }
};

const runAgentChartTool = async (deps: ChatTurnRunnerDeps, call: DeskToolCall, agent: string): Promise<DeskToolResult> => {
    const { symbol, interval } = deps;
    const refused = (reason: string): DeskToolResult => ({ toolCallId: call.id, name: call.name, ok: false, content: reason });
    const sid = chatStore.getActiveId();
    if (!chatStore.getSnapshot().sessions.some(chat => chat.id === sid)) {
        return refused(`${call.name} rejected: no desk thread is open in August.`);
    }
    // Says who acted, and holds the plan card. Not a notice, because cards don't show on one.
    const entryId = newId('g');
    // Looking at the chart changes nothing, so it leaves no row.
    if (call.name !== 'inspect_chart_image') {
        addRows(sid, {
            id: entryId, role: 'ai', text: `${agent} (agent) ran ${call.name}.`, tools: [call.name], at: Date.now(), speaker: agent,
        });
    }
    const result = await executePanelTool(call, { sid, entryId, symbol, interval }, panelToolDepsFor(deps));
    return result ?? refused(`${call.name} is not a chart action the desk panel runs.`);
};

export const createChatTurnRunner = (deps: ChatTurnRunnerDeps): ChatTurnRunner => ({
    send: (...args) => sendMessage(deps, ...args),
    runFullAnalysis: () => runFullAnalysis(deps),
    runHarnessTurn: (...args) => runHarnessTurn(deps, ...args),
    runAgentChartTool: (...args) => runAgentChartTool(deps, ...args),
});
