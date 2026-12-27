/** Everything the Trade page takes from App. */

import type React from 'react';
import type { DecisionCardHandlers } from '../../../hooks/useDecisionCardHandlers';
import type { AgentBot } from '../../../services/agents/agentRoster';
import type { SoloTurnRow } from '../../../services/trade/chatTurnMirror';
import type { LoggedTrade, Message, TradeAnalysis } from '../../../types';
import type { ProviderConfig, ReasoningEffort, RefreshModelsFn } from '../../../types/provider';
import type { TradeMode } from './tradeMode';

export interface TradeViewProps {
    /** The memory switch in Settings. */
    memoryEnabled?: boolean;
    /** The strategies switch in Settings. */
    strategiesEnabled?: boolean;
    providers: ProviderConfig[];
    selectedChatModel: string;
    onSelectChatModel: (modelId: string) => void;
    /** Its entry, stop and targets are drawn when it is for the coin on screen. */
    verdict?: TradeAnalysis | null;
    bots?: AgentBot[];
    trades?: LoggedTrade[];
    /** Run a full analysis from the chat panel. It resolves when the run ends, and the answer arrives as rows. */
    onRunAnalysis?: (prompt: string, images: Array<{ name: string; dataURL: string }>) => Promise<void>;
    /** Why an analysis could not start. */
    onAnalysisError?: (message: string) => void;
    /** Stops the analysis. Aborting only the chat turn would leave it running. */
    onStopRun?: () => void;
    onNewGroup?: () => void;
    /** The messages of the bot the chat belongs to. */
    botThreadRows?: Message[];
    onBotTurnCommit?: (bot: AgentBot, row: SoloTurnRow) => void;
    /** Save a turn to the chat's conversation, both while it streams and when it is done. */
    onSoloTurnCommit?: (row: SoloTurnRow, conversationId: string) => void;
    /** Give a chat a conversation, so it appears on the Chat page. */
    onSyncConversation?: (conversationId?: string) => string | null;
    /** Keep the turns a rewind dropped. Returns the undo. */
    onParkConversationRows?: (conversationId: string, rowIds: readonly string[]) => (() => void);
    /** The messages of the Chat page's conversation, shown when the open chat is that conversation. */
    conversationRows?: Message[];
    /** Which conversation `conversationRows` holds. */
    activeConversationId?: string | null;
    /** New chat, shared with the sidebar. */
    onNewChat?: (opts?: { symbol?: string; interval?: string; effort?: ReasoningEffort; soloModel?: string }) => void;
    /** The full message behind an answer, for the evidence its verdict used. */
    getAnalysisMessage?: (messageId: string) => Message | undefined;
    /** What each card's buttons do. */
    decisionCards?: DecisionCardHandlers;
    /** Shows a group room in the chat panel. */
    renderGroupSurface?: (groupId: string) => React.ReactNode;
    groups?: Array<{ id: string; name: string }>;
    /** Gives App a function that scrolls to a message. */
    registerScrollToMessage?: (fn: ((messageId: string) => boolean) | null) => void;
    onRefreshModels?: RefreshModelsFn;
    /** Asks for a pane on a small window. A new `n` makes it count again. */
    modeRequest?: { mode: TradeMode; n: number };
    activeUsername?: string;
    /** Tells App which pane is showing. */
    onTradeModeChange?: (mode: TradeMode) => void;
    /** Opens the pinned signals. */
    onOpenWatchList?: () => void;
    watchOpenCount?: number;
    watchOpenR?: string;
    /** Pin or unpin an analysis. */
    onToggleWatch?: (messageId: string) => void;
    pinnedMessageIds?: ReadonlySet<string>;
    onToggleUtilityRail?: () => void;
    utilityRailOpen?: boolean;
    /** Buttons for the hidden sidebar. */
    leadingChrome?: React.ReactNode;
}
