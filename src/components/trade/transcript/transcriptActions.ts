import type { MessageLevelLines } from '../../../services/trade/keyLevels';
import type { TradeChatPanelProps } from '../chatPanel/chatPanelProps';

/** What the buttons on a row can do. The cards of the panel's host are described in `chatPanelProps`. */
export interface TranscriptActions extends Pick<TradeChatPanelProps,
    | 'onChangeSymbol' | 'onToggleWatch'
    | 'onLogProposedTrade' | 'onRejectProposedTrade' | 'onUndoApproval'
    | 'onConfirmRiskChange' | 'onDismissRiskChange' | 'onRevertRiskChange'
    | 'onConfirmAiSettingChange' | 'onDismissAiSettingChange' | 'onRevertAiSettingChange'
    | 'onConfirmSettlementCorrection' | 'onDismissSettlementCorrection' | 'onVoidSettlementCorrection'
    | 'onConfirmTradeAction' | 'onDismissTradeAction'
    | 'onConfirmStrategyActivation' | 'onDismissStrategyActivation' | 'onRevertStrategyActivation'
    | 'onConfirmSessionPlan' | 'onDismissSessionPlan' | 'onRevertSessionPlan'
    | 'onConfirmRuleProposal' | 'onDismissRuleProposal' | 'onRevertRuleProposal'
> {
    /** `retryOf` is the message to run again. */
    send: (raw: string, retryOf?: string) => Promise<void>;
    /** Fill the message box. */
    setDraftText?: (text: string) => void;
    /** The live price of `forSymbol`, or null: never another coin's price. Without it, the chart's coin. */
    getMark: (forSymbol?: string) => number | null;
    /** Put a message's levels on the chart. */
    onChatLevels: (payload: MessageLevelLines | null, ownerId?: string) => void;
    onUnlockPlanMode?: () => void;
    onUndoCompact?: (undoId: string) => void;
}

/** With what the list itself adds. Card decisions live in their own stores, so a card must ask for a repaint. */
export interface TranscriptRowActions extends TranscriptActions {
    bumpProposalTick: () => void;
    bumpDecisionTick: () => void;
    setAwaitingLogEntryId: (id: string | null) => void;
}
