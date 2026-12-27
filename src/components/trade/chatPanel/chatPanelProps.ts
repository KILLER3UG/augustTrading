/** Everything the chat panel takes from its host. */

import type React from 'react';
import type { LoggedTrade } from '../../../types';
import type { Message } from '../../../types/message';
import type { ProviderConfig, RefreshModelsFn } from '../../../types/provider';
import type { AgentBot } from '../../../services/agents/agentRoster';
import type { SymbolMeta } from '../../../services/analysis/MarketDataService';
import type { RuleProposal } from '../../../services/learning/tradeRules/ruleProposals';
import type { ReasoningEffort } from '../../../services/providers/reasoningControls';
import type { AiSettingProposal } from '../../../services/trade/aiSettingProposal';
import type { ChartDrawing } from '../../../services/trade/chartDrawings';
import type { ChatTurnRunnerDeps } from '../../../services/trade/chatTurn/runnerDeps';
import type { SoloTurnRow } from '../../../services/trade/chatTurnMirror';
import type { MessageLevelLines } from '../../../services/trade/keyLevels';
import type { PanelTurnContext } from '../../../services/trade/panelToolExecutor';
import type { TradeProposal } from '../../../services/trade/proposedTrade';
import type { RiskChangeProposal } from '../../../services/trade/riskChangeProposal';
import type { SessionPlanProposal } from '../../../services/trade/sessionPlan';
import type { SettlementCorrectionProposal } from '../../../services/trade/settlementCorrection';
import type { StrategyActivationProposal } from '../../../services/trade/strategyActivation';
import type { TradeActionProposal } from '../../../services/trade/tradeActionProposal';
import type { WatchPlan } from '../../../services/trade/tradePlanLevels';
import type { ChartInterval } from '../../../utils/chartIntervals';
import type { ChartSnapshot } from '../chart/chartTypes';

export interface TradeChatPanelProps {
    /** The memory switch in Settings. */
    memoryEnabled?: boolean;
    /** The strategies switch in Settings. Off leaves plans and books out of the prompt. */
    strategiesEnabled?: boolean;
    symbol: string;
    symbols?: SymbolMeta[];
    onChangeSymbol?: (symbol: string) => void;
    interval: string;
    onChangeInterval?: (interval: ChartInterval) => void;
    providers: ProviderConfig[];
    selectedChatModel: string;
    onSelectChatModel: (modelId: string) => void;
    /** The price feed is connected. */
    live?: boolean;
    /** The entry, stop and targets on the chart. */
    chartLevels?: { label: string; price: number }[];
    /** What the trader drew. */
    chartDrawings?: ChartDrawing[];
    /** What the model drew. */
    modelDrawings?: ChartDrawing[];
    /** `turn` says which chat and coin the drawing belongs to, which may not be the one on screen. */
    addModelDrawings?: (drawings: ChartDrawing[], turn?: PanelTurnContext) => void;
    /** Clears the model's drawings only. */
    clearModelDrawings?: (turn?: PanelTurnContext) => void;
    /** Clears the trader's drawings too. */
    clearAllDrawings?: (turn?: PanelTurnContext) => void;
    /** The chart as a PNG data URL. */
    onCaptureChart?: () => string | null;
    /** What the chart is showing, so the model reads the same numbers as the trader. */
    getChartSnapshot?: () => ChartSnapshot | null;
    bots?: AgentBot[];
    /** The trade log, for the tools that look at past trades. */
    trades?: LoggedTrade[];
    /** Run a full analysis in this chat. It resolves when the run ends, and the answer arrives as rows. Missing
     *  hides the option. */
    onRunAnalysis?: (prompt: string, images: Array<{ name: string; dataURL: string }>) => Promise<void>;
    /** Why an analysis could not start. */
    onAnalysisError?: (message: string) => void;
    /** Stops the analysis. Aborting only the chat turn would leave it running. */
    onStopRun?: () => void;
    /** The full message behind an answer, for the evidence its verdict used. Looked up rather than copied, to
     *  keep saved chats small. */
    getAnalysisMessage?: (messageId: string) => Message | undefined;
    /** The trader approved a plan card. Returns the journal row's id, or false when it was refused or canceled.
     *  Missing hides the button. */
    onLogProposedTrade?: (proposal: TradeProposal, sessionId?: string) => Promise<string | false> | string | false | void;
    /** The trader rejected a plan card. False keeps the card open. */
    onRejectProposedTrade?: (proposal: TradeProposal, reason?: string) => boolean;
    /** Takes back an approval: the row, the receipt and the price watch. */
    onUndoApproval?: (decision: { rowId: string; planId?: string; entryId: string; sessionId?: string }) => void;
    /** The trader accepted a new risk limit. */
    onConfirmRiskChange?: (proposal: RiskChangeProposal, sessionId?: string) => void | Promise<void>;
    onDismissRiskChange?: (proposal: RiskChangeProposal) => void;
    onRevertRiskChange?: (proposal: RiskChangeProposal, sessionId?: string) => void | Promise<void>;
    /** The same three for a setting of the AI. */
    onConfirmAiSettingChange?: (proposal: AiSettingProposal, sessionId?: string) => void;
    onDismissAiSettingChange?: (proposal: AiSettingProposal) => void;
    onRevertAiSettingChange?: (proposal: AiSettingProposal, sessionId?: string) => void;
    /** Watch the price for this plan. */
    onPlanPresented?: (plan: WatchPlan, turn?: PanelTurnContext) => void;
    /** Levels a card wants on the chart. Null clears them. */
    onChatLevelsChange?: (payload: MessageLevelLines | null) => void;
    /** Shows a group room in this panel. Missing hides rooms. */
    renderGroupSurface?: (groupId: string) => React.ReactNode;
    groups?: Array<{ id: string; name: string }>;
    /** Gives App a function that scrolls to a message, and null when the panel goes away. */
    registerScrollToMessage?: (fn: ((messageId: string) => boolean) | null) => void;
    /** The panel is hidden rather than unmounted when collapsed, so the draft and the scroll position stay. */
    onToggleCollapsed?: () => void;
    expanded?: boolean;
    onToggleExpanded?: () => void;
    onNewGroup?: () => void;
    /** The messages of the bot this chat belongs to, always current. */
    botThreadRows?: Message[];
    /** The messages of the Chat page's conversation. Used when this chat is that conversation. */
    conversationRows?: Message[];
    /** Which conversation `conversationRows` holds. */
    activeConversationId?: string | null;
    /** New chat, shared with the sidebar and the keyboard shortcut. */
    onNewChat?: (opts?: { symbol?: string; interval?: string; effort?: ReasoningEffort; soloModel?: string }) => void;
    /** Save a bot's turn to its conversation. Called for the question, then for the answer. */
    onBotTurnCommit?: (bot: AgentBot, row: SoloTurnRow) => void;
    /** The same for a chat shared with the Chat page. */
    onSoloTurnCommit?: ChatTurnRunnerDeps['onSoloTurnCommit'];
    /** Give this chat a conversation, so it appears on the Chat page. */
    onSyncConversation?: ChatTurnRunnerDeps['onSyncConversation'];
    /** Keep the turns that "Rewind to here" dropped. */
    onParkConversationRows?: ChatTurnRunnerDeps['onParkConversationRows'];
    onRefreshModels?: RefreshModelsFn;
    /** Pin or unpin an analysis. A plain answer has nothing to track. */
    onToggleWatch?: (messageId: string) => void;
    pinnedMessageIds?: ReadonlySet<string>;
    onToggleUtilityRail?: () => void;
    utilityRailOpen?: boolean;
    onConfirmSettlementCorrection?: (proposal: SettlementCorrectionProposal) => void;
    onDismissSettlementCorrection?: (proposal: SettlementCorrectionProposal) => void;
    onVoidSettlementCorrection?: (proposal: SettlementCorrectionProposal) => void;
    onConfirmTradeAction?: (proposal: TradeActionProposal) => void;
    onDismissTradeAction?: (proposal: TradeActionProposal) => void;
    layoutMode?: 'desk' | 'chat';
    /** False while another pane covers this one on a small window. The transcript then unmounts in the same
     *  render, because its list loops for ever when it has no size. */
    paneVisible?: boolean;
    onConfirmStrategyActivation?: (proposal: StrategyActivationProposal, sessionId?: string) => void;
    onDismissStrategyActivation?: (proposal: StrategyActivationProposal) => void;
    onRevertStrategyActivation?: (proposal: StrategyActivationProposal, sessionId?: string) => void;
    onConfirmSessionPlan?: (proposal: SessionPlanProposal, sessionId?: string) => void;
    onDismissSessionPlan?: (proposal: SessionPlanProposal) => void;
    onRevertSessionPlan?: (proposal: SessionPlanProposal, sessionId?: string) => void;
    onConfirmRuleProposal?: (proposal: RuleProposal, sessionId?: string) => void;
    onDismissRuleProposal?: (proposal: RuleProposal) => void;
    onRevertRuleProposal?: (proposal: RuleProposal, sessionId?: string) => void;
    /** Buttons for the hidden sidebar, shown in the title row on the Chat page. */
    leadingChrome?: React.ReactNode;
}
