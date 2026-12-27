/** What the live chat store holds and hands out. */

import type { ChatSession, OpenTradeRow, ProjectedChatEntry, StoredChatEntry } from './chatSessionTypes';

/** Measured facts about one finished turn, for the trace inspector. */
export interface TurnTrace {
    prefixHash: string;
    /** Same prompt start as the turn before, so the provider's cache applied. Null on the first turn. */
    cacheWarm: boolean | null;
    tier0Revision: string | null;
    totalMs: number;
    tokensIn: number;
    tokensOut: number;
    gateRefusals: number;
    /** Characters saved by shortening old tool output. */
    microCompactChars?: number;
    /** Rules that applied to this turn's market conditions. */
    activeScopedRuleIds?: string[];
    planMode?: boolean;
}

/** The cards a row can show. Declared once, on `ProjectedChatEntry`. */
type ProjectedCardField =
    | 'proposal'
    | 'settlementCorrection'
    | 'tradeAction'
    | 'riskChange'
    | 'aiSettingChange'
    | 'strategyActivation'
    | 'sessionPlan'
    | 'ruleProposal'
    | 'statsCard'
    | 'contextDiagnostic'
    | 'doctorDiagnostic'
    | 'compactReceipt';

export type LiveEntry = StoredChatEntry & Pick<ProjectedChatEntry, ProjectedCardField> & {
    streaming?: boolean;
    trace?: TurnTrace;
    /** The "still working" line of a slow call. Not saved. */
    liveProgress?: string;
};
export type LiveSession = Omit<ChatSession, 'entries'> & {
    entries: LiveEntry[];
    /** Trades logged from this chat that are still open. */
    openTrades?: Record<string, OpenTradeRow>;
    /** Every trade ever logged from this chat, oldest first. */
    loggedTradeIds?: string[];
};

/** What React reads from the store. `running` is keyed by session id. */
export interface ChatSnapshot {
    sessions: LiveSession[];
    activeId: string;
    running: Record<string, true>;
    /** Chat page runs, by conversation id. */
    conversationRunning: Record<string, true>;
    signals: HarnessSignal[];
    /** By session id. */
    planMode: Record<string, true>;
}

/** A market event waiting to be given to the model. */
export interface HarnessSignal {
    text: string;
    /** The chat it belongs to, if any. */
    sid?: string;
    fullAnalysis?: boolean;
}

export interface SidebarSessionMeta {
    id: string;
    conversationId?: string;
    symbol?: string;
    interval?: string;
    hasActivePlan: boolean;
}

export interface SidebarMetaSnapshot {
    sessions: SidebarSessionMeta[];
    signature: string;
}
