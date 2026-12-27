/** What the dock hands its chat runner. */

import type { LoggedTrade } from '../../../types';
import type { Message } from '../../../types/message';
import type { ProviderConfig } from '../../../types/provider';
import { type ChartDrawing } from '../chartDrawings';
import { type PanelTurnContext } from '../panelToolExecutor';
import { type WatchPlan } from '../tradePlanLevels';
import type { LiveSession } from '../chatStore';
import { type SoloTurnRow } from '../chatTurnMirror';
import type { ChartSnapshot } from '../../../components/trade/chart/chartTypes';
import type { AgentBot } from '../../agents/agentRoster';
import { type ReasoningEffort } from '../../providers/reasoningControls';
import type { Attachment, SendOptions } from '../../../hooks/useChatAttachments';

/** Everything the runner needs from the dock. Chat state is not here: the runner reads `chatStore`
 *  at call time, so a second send in the same React tick still sees the first one running. */
export interface ChatTurnRunnerDeps {
    /** The chart on screen. Every turn and every session write is stamped with it. */
    symbol: string;
    interval: string;
    /** The Settings memory switch. False: no recall hints, and memory tools are refused. */
    memoryEnabled?: boolean;
    /** The composer's thinking-effort choice. */
    effort: ReasoningEffort | 'auto';
    /** The solo model, stored on the session when sending. */
    selectedChatModel: string;
    /** Levels drawn on the chart, for the desk tools. */
    chartLevels?: { label: string; price: number }[];
    /** The trader's drawings and the model's marks together. */
    allDrawings: ChartDrawing[];
    /** The trader's logged trades, for recall and learning. */
    trades: LoggedTrade[];
    /** What the canvas shows right now, as plain data. */
    getChartSnapshot?: () => ChartSnapshot | null;
    /** The chart as a PNG, drawings included. Omit it on a surface without a live canvas, and
     *  `inspect_chart_image` is not offered. */
    captureChartPng?: () => string | null;
    /** The composer's selected model, used when a seat has none of its own. */
    provider: ProviderConfig | null;
    /** Resolve a provider and model id to a runnable config; null when Settings no longer has it. */
    configForSeat: (providerId: string, modelId: string) => ProviderConfig | null;
    /** The system prompt for a seat of this chat. */
    systemPromptFor: (bot?: AgentBot, roleNote?: string) => string;
    /** Skills or memory added since the system prompt was frozen, if any. */
    getIndexDeltaNote?: () => string;
    /** The agent roster: a solo persona, or agent seats on a panel. */
    bots: AgentBot[];
    /** The chat on screen at render. Only `runFullAnalysis` uses it; the others read the store. */
    activeId: string;
    /** The composer's text, which `runFullAnalysis` sends and clears. */
    draft: string;
    /** Chats as of the last render, for the learning pass. Turns read the store instead. */
    sessions: LiveSession[];
    /** The bot conversation's live rows. A bot must answer from the thread the trader is looking at, so
     *  these are merged in by `entriesForSession`, as the dock's own render does. */
    botThreadRows?: Message[];
    /** The same, for a chat bound to a conversation by `conversationId`. */
    conversationRows?: Message[];
    /** The conversation `conversationRows` belongs to. One created mid-send must not merge the rows of
     *  the conversation that was open before it. */
    activeConversationId?: string | null;
    /** The composer's attachments: read when sending, then cleared. */
    attachments: Attachment[];
    /** Attached images in the shape the analysis pipeline takes. */
    attachedImages: () => Array<{ name: string; dataURL: string }>;
    clearAttachments: () => void;
    setDraft: (value: string) => void;
    /** Stamp when the chart context was read, for the composer's badge. */
    setContextAt: (atMs: number) => void;
    /** Add the model's drawings to the chart. */
    addModelDrawings?: (drawings: ChartDrawing[], turn?: PanelTurnContext) => void;
    /** Clear only the model's own drawings. */
    clearModelDrawings?: (turn?: PanelTurnContext) => void;
    /** Clear the trader's drawings too. Only when the trader asks for it. */
    clearAllDrawings?: (turn?: PanelTurnContext) => void;
    /** Watch a presented plan's levels. A later touch comes back through `runHarnessTurn`. */
    onPlanPresented?: (plan: WatchPlan, turn?: PanelTurnContext) => void;
    /** Write a bot turn asked here into the bot's conversation. */
    onBotTurnCommit?: (bot: AgentBot, row: SoloTurnRow) => void;
    /** Write a solo turn asked here into the conversation this chat is bound to, live and settled.
     *
     *  Reuse the entry's own id: `entriesForSession` merges by id, so a new id would show the same answer
     *  twice in the pane that wrote it. `onBotTurnCommit` follows the same rule. */
    onSoloTurnCommit?: (row: SoloTurnRow, conversationId: string) => void;
    /** Open this chat's conversation on the Agents surface, creating one if it has none, and return its
     *  id. Null means the host has none to give, and the turn stays in the dock. */
    onSyncConversation?: (conversationId?: string) => string | null;
    /** Hide the rows a "Rewind to here" dropped from the bound conversation, and return the undo.
     *  Without it the merge brings those rows straight back. */
    onParkConversationRows?: (conversationId: string, rowIds: readonly string[]) => (() => void);
    /** Run the full ensemble. It writes its rows into the open conversation itself, so this resolves
     *  when the run ends and carries no answer. */
    onRunAnalysis?: (prompt: string, images: Array<{ name: string; dataURL: string }>) => Promise<void>;
    /** Report a run that failed before it started. Once running, the pipeline shows its own errors. */
    onAnalysisError?: (message: string) => void;
    /** The dock's slash-aware send, which a bot chat's Full analysis goes through. */
    sendQueued?: (raw: string, opts?: SendOptions) => Promise<void> | void;
}
