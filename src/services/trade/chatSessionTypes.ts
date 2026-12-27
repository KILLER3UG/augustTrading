/** The shapes of a saved chat and its rows. */

import type { ToolAction } from '../../types/message';
import type { ReasoningEffort, WireAuditEntry } from '../../types/provider';
import type { SessionTitleSource } from '../../types/trade';
import type { SettlementCorrectionProposal } from './settlementCorrection';
import type { TradeActionProposal } from './tradeActionProposal';
import type { RiskChangeProposal } from './riskChangeProposal';
import type { AiSettingProposal } from './aiSettingProposal';
import type { TradeProposal } from './proposedTrade';
import type { StrategyActivationProposal } from './strategyActivation';
import type { SessionPlanProposal } from './sessionPlan';
import type { RuleProposal } from '../learning/tradeRules/ruleProposals';
import type { StatsCardSnapshot } from './statsCard';
import type { ContextDiagnosticSnapshot, DoctorDiagnosticSnapshot } from './diagnosticsCore';
import type { CompactReceiptSnapshot } from './compactCore';

/** One row of a chat. A new field here is saved with no other change. A new session field is not: it must
 *  also be added to `loadSessions`. */
export interface StoredChatEntry {
    id: string;
    role: 'user' | 'ai';
    text: string;
    /** Tool lines shown under the answer. */
    tools: string[];
    /** In a panel, the seat that spoke. */
    speaker?: string;
    /** The model's thinking, for the Thought row. */
    reasoning?: string;
    /** What each request asked for. Explains an answer with no thinking. */
    wireAudit?: WireAuditEntry[];
    /** Why the turn failed. Kept apart from `text`, so it does not read as the model's words. */
    error?: string;
    /** What the model did or proposed, as status rows. */
    actions?: ToolAction[];
    /** An attached picture, as a data URL. */
    image?: string;
    /** Only in backups, which leave pictures out: says one was here. */
    imageOmitted?: { bytes: number; mime: string };
    /** A system line, not an answer. */
    notice?: boolean;
    /** When the row was made, in epoch ms. Used to match memories to the answer they shaped. */
    at?: number;
    /** How long the answer took, in ms. */
    workedMs?: number;
    /** The full output behind each line in `tools`, in the same order. '' means there is none. */
    toolIds?: string[];
    /** The thinking level this answer was made with. The session's `effort` is what the next one will use. */
    effort?: ReasoningEffort;
    /** Stopped before it finished. The row offers to edit the prompt or try again. */
    interrupted?: boolean;
}

export type SessionKind = 'solo' | 'panel' | 'group';

/** One panel seat. */
export interface PanelSeatRef { providerId: string; modelId: string; botId?: string }

/** A row as the dock shows it: the saved row, whether it is still arriving, and its cards. The cards are
 *  never saved with the chat. */
export type ProjectedChatEntry = StoredChatEntry & {
    streaming?: boolean;
    settlementCorrection?: SettlementCorrectionProposal;
    tradeAction?: TradeActionProposal;
    riskChange?: RiskChangeProposal;
    aiSettingChange?: AiSettingProposal;
    proposal?: TradeProposal;
    strategyActivation?: StrategyActivationProposal;
    sessionPlan?: SessionPlanProposal;
    ruleProposal?: RuleProposal;
    statsCard?: StatsCardSnapshot;
    contextDiagnostic?: ContextDiagnosticSnapshot;
    doctorDiagnostic?: DoctorDiagnosticSnapshot;
    compactReceipt?: CompactReceiptSnapshot;
};

export interface ChatSession {
    id: string;
    title: string;
    /** Who named the chat. A name the trader chose is never replaced. Missing means the first message. */
    titleSource?: SessionTitleSource;
    createdAt: number;
    updatedAt: number;
    entries: StoredChatEntry[];
    /** Missing on old rows, which are solo. */
    kind?: SessionKind;
    /** A panel's seats, at most PANEL_MAX_MODELS. */
    panelModels?: PanelSeatRef[];
    /** The bot this solo chat belongs to. */
    botId?: string;
    /** The group room this chat shows. */
    groupId?: string;
    /** The Chat page conversation this is. Unset means the chat has only its own rows. */
    conversationId?: string;
    /** The chart it was about, restored when the chat is opened. */
    symbol?: string;
    interval?: string;
    /** The thinking level for the next answer. Missing means 'auto'. */
    effort?: ReasoningEffort;
    /** The model it answers with, as providerId:modelId. */
    soloModel?: string;
    /** Memory is off: nothing remembered is read, and nothing is learned from the chat. Set before the first
     *  message and fixed after it. The chat stays in history and can still be searched. */
    memoryOff?: boolean;
    /** Live state, never saved. */
    openTrades?: Record<string, OpenTradeRow>;
    loggedTradeIds?: string[];
}

/** An open trade that was logged from a chat. */
export interface OpenTradeRow {
    tradeId: string;
    symbol: string;
    direction: string;
    entry: string;
    stopLoss: string;
    takeProfits: string[];
    openedAt: string;
}
