/**
 * ChatTranscriptList — the dock's transcript rows, extracted from
 * TradeChatPanel. Props-only: every input is either data (the merged entry
 * list, the analysis-message-id map), the scroller the dock owns, or a
 * callback the shell owns (`send` for the retry chips, the Key Levels → chart
 * channel, the pin toggle, the journal logger). The proposal-card disposition
 * map stays at MODULE scope so it survives a dock unmount, exactly as it did
 * in the panel.
 *
 * VIRTUALIZED. A conversation keeps every turn (owner ruling, 2026-10-27 — the
 * 60-entry cap is gone and `entriesForSession` maps the whole canonical thread),
 * so mounting every row meant mounting every markdown body, every work timeline
 * and every Key Levels card of a month-long thread on each streaming chunk.
 * `react-virtuoso` renders the window instead. It does NOT own the scroll box:
 * `customScrollParent` is the dock's own `role="log"` div, so the composer, the
 * jump FAB and the scroll-to-entry bridge keep addressing one element. The
 * follow-the-bottom behaviour is Virtuoso's (`followOutput` +
 * `atBottomStateChange`), driven by the shell — see TradeChatPanel.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Virtuoso, type FollowOutput, type VirtuosoHandle } from 'react-virtuoso';
import { useTurnHandoff } from '../../../hooks/useTurnHandoff';
import {
    getStagedTurnRevert,
    isEntryDimmedByRevert,
    stageTurnRevert,
    subscribeTurnRevert,
} from '../../../services/trade/turnRevertStore';
import { Camera, FileText, Zap } from '../../shared/Icons';
import { InterruptedRunNotice } from '../../shared/InterruptedRunNotice';
import type { Message } from '../../../types/message';
import type { LiveEntry } from '../../../services/trade/chatStore';
import { parseKeyLevels, type MessageLevelLines } from '../../../services/trade/keyLevels';
import type { TradeProposal } from '../../../services/trade/proposedTrade';
import { formatSeatLabel } from '../../../utils/providerUtils';
import ChatWorkTimeline from './ChatWorkTimeline';
import TradeProposalCard, { TradeProposalLoggedRow, TradeProposalPendingRow } from './TradeProposalCard';
import SettlementCorrectionCard from './SettlementCorrectionCard';
import RiskChangeCard from './RiskChangeCard';
import TradeActionCard from './TradeActionCard';
import { settlementCorrectionStateOf, type SettlementCorrectionProposal } from '../../../services/trade/settlementCorrection';
import { tradeActionStateOf, type TradeActionProposal } from '../../../services/trade/tradeActionProposal';
import { riskChangeStateOf, riskRevertOf, type RiskChangeProposal } from '../../../services/trade/riskChangeProposal';
import {
    aiSettingChangeStateOf, aiSettingRevertOf, type AiSettingProposal,
} from '../../../services/trade/aiSettingProposal';
import AiSettingCard from './AiSettingCard';
import { strategyActivationStateOf, strategyRevertOf, type StrategyActivationProposal } from '../../../services/trade/strategyActivation';
import StrategyActivationCard from './StrategyActivationCard';
import SessionPlanCard from './SessionPlanCard';
import RuleProposalCard from './RuleProposalCard';
import { sessionPlanStateOf, sessionPlanRevertOf, type SessionPlanProposal } from '../../../services/trade/sessionPlan';
import {
    ruleProposalStateOf, ruleProposalRevertOf, type RuleProposal,
} from '../../../services/learning/candidateRuleLoop';
import StatsCard from './StatsCard';
import ToolVisualCard from './ToolVisualCard';
import { readToolPayload } from '../../../services/trade/toolPayloadStore';
import { parseToolVisualsFromPayloads } from '../../../services/trade/toolVisualCore';
import { CompactReceiptCard, ContextDiagnosticCard, DoctorDiagnosticCard } from './DiagnosticCards';
import { hasCompactUndo } from '../../../services/trade/compactUndoStore';
import { getArmedPlans } from '../../../services/trade/levelWatchService';
import type { GuardEnforcement } from '../../../services/validation/SessionGuardService';
import type { LoggedTrade } from '../../../types';
import VerdictAudit, { verdictNeedsAudit } from '../../analysis/VerdictAudit';
import InlineVerdict from '../../analysis/InlineVerdict';
import KeyLevelsCard from '../KeyLevelsCard';
import NextStepStrip from './NextStepStrip';
import SignalCard, { DeskScorecard, signalIdFromActions, signalRowById } from '../SignalCard';
import Disclosure from '../../shared/Disclosure';
import { JUMP_AWAY_PX } from '../../shared/JumpToLatestFab';
import { parsePrice } from '../../../utils/parsePrice';
import { ageMinutes } from '../../../utils/relativeTime';
import { formatAssistantFooterMeta, summarizeCollapsiblePrompt } from '../../../utils/uiFormatting';
import { harnessNoticeDisplay, stripInternalContextMarks } from '../../../utils/chatDisplay';
import { proposalStateOf as sharedProposalStateOf, rememberProposalState, forgetProposalState, proposalSlotOf } from '../../../services/trade/proposalDisposition';
import { markUndoWindow, undoWindowOf, clearUndoWindow } from '../../../services/trade/tradeDecision';
import { CopyChip, PinChip, RetryChip } from '../../shared/chatChips';
import { effortChoiceOf } from '../../shared/effortScale';
import AnswerBody from '../../shared/AnswerBody';
import ChatFailureRow from '../../shared/ChatFailureRow';
import { BotFace } from '../../chat/BotFace';

/** Virtuoso inputs held at MODULE scope: a fresh object or function on every
 *  render makes the virtualizer re-measure and re-render its whole window — a
 *  visible stall on the pane flip at <lg, where the transcript goes from
 *  hidden to full height mid-conversation. */
const INCREASE_VIEWPORT_BY = { top: 600, bottom: 600 } as const;
const computeEntryKey = (_index: number, entry: LiveEntry): string => entry.id;

/** A user message's attached image. A src that will not decode (a probe
 *  placeholder, a stripped backup) used to render the browser's broken-image
 *  glyph with alt="attached" — the UI audit's broken-attachment defect. One
 *  onError state swap: the decoded image when it decodes, a quiet monochrome
 *  chip when it does not. */
const AttachmentImage: React.FC<{ src: string }> = ({ src }) => {
    const [failed, setFailed] = useState(false);
    if (failed) {
        return (
            <span
                data-testid="chat-attachment-fallback"
                className="flex items-center gap-1.5 rounded-control border border-hairline bg-surface-panel/50 px-2.5 py-1.5 text-ui-dense text-zinc-500"
            >
                <Camera className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                Chart snapshot
            </span>
        );
    }
    return (
        <img
            src={src}
            alt="attached chart"
            onError={() => setFailed(true)}
            className="max-h-40 rounded-bubble border border-hairline object-contain"
        />
    );
};

/** Prov line: short session id · model short · thinking tier · notebook
 *  count · relative time. CODE-CALCULATED only — never "Mock" in real UI,
 *  never invented numbers.
 *
 *  CACHED per entry object, bucketed by the minute it prints. Every other part
 *  of the line is fixed for the life of the entry, and the relative time is
 *  printed at minute resolution — so rebuilding it for every rendered row on
 *  every streaming chunk was the same string join thousands of times an
 *  answer. The bucket is the ROUNDED age in minutes, which is exactly the
 *  quantity the label prints: the cache expires on the tick the text would
 *  change (now → 1m ago → … → 1h ago), never a minute late, and no timer is
 *  needed to roll it. A WeakMap so a dropped conversation is collected with
 *  its rows. The printed format is unchanged. */
const provLineCache = new WeakMap<LiveEntry, { mins: number; line: string | null }>();
const provLine = (e: LiveEntry): string | null => {
    const mins = e.at ? Math.max(0, Math.round(ageMinutes(e.at))) : -1;
    const hit = provLineCache.get(e);
    if (hit && hit.mins === mins) return hit.line;
    const effortLabel = e.effort ? effortChoiceOf(e.effort).label : undefined;
    const line = formatAssistantFooterMeta({ speaker: e.speaker, effortLabel, at: e.at });
    provLineCache.set(e, { mins, line });
    return line;
};

/** Per-entry disposition of a model proposal card ('logged' / 'dismissed')
 *  moved to `services/trade/proposalDisposition` when the Agents surface grew a
 *  card of its own. It is STILL module scope, so a 'logged' plan survives a dock
 *  unmount exactly as before — the difference is that both homes now read one
 *  map keyed by the row id `entriesForSession` already shares between them, so
 *  logging a plan on the chart marks it logged in Chat rather than leaving a
 *  second clickable card behind. Re-exported: existing test hooks import this
 *  name from here. */
export { __clearProposalStateForTests } from '../../../services/trade/proposalDisposition';

/** The pushback prompt "Ask why" pre-fills the composer with. It names the
 *  plan's actual numbers so the model answers about THIS setup, not about
 *  trading in general — and it asks for the falsifier, because a plan the
 *  trader cannot break is not a plan, it is a hope. */
const askWhyPrompt = (p: TradeProposal): string => (
    `Why this trade? Walk me through the ${p.direction.toLowerCase()} on ${p.symbol}`
    + ` at ${p.entry} (stop ${p.stopLoss}, targets ${p.takeProfits.join('/')}).`
    + ` What invalidates it, and what makes this entry worth the risk now?`
);

/** Collapsible wrapper for long (> 6 lines or >= 420 chars multiline) user prompts. */
const UserPromptBubble: React.FC<{
    text: string;
    answerStreaming: boolean;
    entryId: string;
    onRetry: (id: string) => void;
    onRewind?: (id: string, text: string) => void;
}> = ({ text, answerStreaming, entryId, onRetry, onRewind }) => {
    const [expanded, setExpanded] = useState(false);
    const summary = summarizeCollapsiblePrompt(text);

    if (summary.collapsible && !expanded) {
        return (
            <div className="user-bubble-measure flex max-w-[78%] flex-col items-end">
                <button
                    type="button"
                    data-testid="collapsed-prompt-pill"
                    onClick={() => setExpanded(true)}
                    aria-expanded={false}
                    title="Expand full message"
                    className="flex items-center gap-2 rounded-bubble bg-zinc-800 px-3 py-2 text-left text-ui-dense text-zinc-200 transition-colors hover:text-zinc-100"
                >
                    <FileText className="h-3.5 w-3.5 shrink-0 text-zinc-400" aria-hidden="true" />
                    <span className="min-w-0 truncate">{summary.preview}</span>
                    <span className="shrink-0 font-figure text-ui-xs text-zinc-500">| {summary.lineCount} lines</span>
                </button>
                {!answerStreaming && (
                    <div className="mt-1 flex items-center justify-end gap-0.5 opacity-0 transition-opacity group-hover/user:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100">
                        <CopyChip text={text} />
                        <RetryChip onRetry={() => onRetry(entryId)} />
                        {onRewind && (
                            <button
                                type="button"
                                data-testid="rewind-prompt-btn"
                                onClick={() => onRewind(entryId, text)}
                                title="Rewind session to this prompt (undoable)"
                                className="hover-instant inline-flex h-6 min-w-6 items-center rounded-control px-1.5 text-ui-2xs text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200"
                            >
                                Rewind
                            </button>
                        )}
                    </div>
                )}
            </div>
        );
    }

    return (
        <div className="user-bubble-measure flex max-w-[78%] flex-col items-end">
            <p className={`min-w-0 rounded-bubble bg-zinc-800 px-4 py-2.5 text-ui-base leading-relaxed text-zinc-100 ${summary.collapsible ? 'whitespace-pre-wrap' : ''}`}>
                {text}
            </p>
            {(!answerStreaming || summary.collapsible) && (
                <div className="mt-1 flex items-center justify-end gap-1 opacity-0 transition-opacity group-hover/user:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100">
                    {summary.collapsible && (
                        <button
                            type="button"
                            data-testid="collapse-prompt-btn"
                            onClick={() => setExpanded(false)}
                            className="inline-flex h-6 items-center rounded-control px-1.5 text-ui-2xs text-zinc-500 transition-colors hover:bg-zinc-800 hover:text-zinc-200"
                        >
                            Collapse · {summary.lineCount} lines
                        </button>
                    )}
                    {!answerStreaming && (
                        <>
                            <CopyChip text={text} />
                            <RetryChip onRetry={() => onRetry(entryId)} />
                            {onRewind && (
                                <button
                                    type="button"
                                    data-testid="rewind-prompt-btn"
                                    onClick={() => onRewind(entryId, text)}
                                    title="Rewind session to this prompt (undoable)"
                                    className="hover-instant inline-flex h-6 min-w-6 items-center rounded-control px-1.5 text-ui-2xs text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200"
                                >
                                    Rewind
                                </button>
                            )}
                        </>
                    )}
                </div>
            )}
        </div>
    );
};

/** Hovering a plan tile spotlights the same AI plan line on the chart. The
 *  chart listens on the window (no prop chain, no re-render): one event per
 *  hover, one primitive repaint. */
const spotlightPlanLevel = (symbol: string, level: 'entry' | 'stop' | 'tp' | null): void => {
    window.dispatchEvent(new CustomEvent('august:chart-plan-spotlight', { detail: { symbol, level } }));
};

/** Memoized tool-visuals row: reads stored tool payloads strictly when `toolIds`
 *  changes, never on streamed text or reasoning tokens. */
const ToolVisualsRow = React.memo<{
    toolIds?: string[];
    onChangeSymbol?: (symbol: string) => void;
}>(({ toolIds, onChangeSymbol }) => {
    const visuals = useMemo(() => {
        if (!toolIds || toolIds.length === 0) return [];
        const payloads = toolIds
            .map(id => (id ? readToolPayload(id) : null))
            .filter((p): p is NonNullable<typeof p> => p !== null);
        if (payloads.length === 0) return [];
        return parseToolVisualsFromPayloads(payloads);
    }, [toolIds]);

    if (visuals.length === 0) return null;
    return (
        <>
            {visuals.map(visual => (
                <ToolVisualCard
                    key={visual.toolCallId}
                    visual={visual}
                    onJumpToSymbol={onChangeSymbol}
                />
            ))}
        </>
    );
});

interface TranscriptRowActions {
    send: (raw: string, retryOf?: string) => Promise<void>;
    setDraftText?: (text: string) => void;
    onChangeSymbol?: (symbol: string) => void;
    /** No argument: the viewed chart's mark. With a symbol: that symbol's
     *  mark, or null — never another coin's price. */
    getMark: (forSymbol?: string) => number | null;
    onChatLevels: (payload: MessageLevelLines | null, ownerId?: string) => void;
    onToggleWatch?: (messageId: string) => void;
    onLogProposedTrade?: (proposal: TradeProposal, sessionId?: string) => Promise<string | false> | string | false | void;
    onRejectProposedTrade?: (proposal: TradeProposal, reason?: string) => boolean;
    onUndoApproval?: (decision: { rowId: string; planId?: string; entryId: string; sessionId?: string }) => void;
    onConfirmRiskChange?: (proposal: RiskChangeProposal, sessionId?: string) => void;
    onDismissRiskChange?: (proposal: RiskChangeProposal) => void;
    onRevertRiskChange?: (proposal: RiskChangeProposal, sessionId?: string) => void;
    onConfirmAiSettingChange?: (proposal: AiSettingProposal, sessionId?: string) => void;
    onDismissAiSettingChange?: (proposal: AiSettingProposal) => void;
    onRevertAiSettingChange?: (proposal: AiSettingProposal, sessionId?: string) => void;
    onConfirmSettlementCorrection?: (proposal: SettlementCorrectionProposal) => void;
    onDismissSettlementCorrection?: (proposal: SettlementCorrectionProposal) => void;
    onVoidSettlementCorrection?: (proposal: SettlementCorrectionProposal) => void;
    onConfirmTradeAction?: (proposal: TradeActionProposal) => void;
    onDismissTradeAction?: (proposal: TradeActionProposal) => void;
    onConfirmStrategyActivation?: (proposal: StrategyActivationProposal, sessionId?: string) => void;
    onDismissStrategyActivation?: (proposal: StrategyActivationProposal) => void;
    onRevertStrategyActivation?: (proposal: StrategyActivationProposal, sessionId?: string) => void;
    onConfirmSessionPlan?: (proposal: SessionPlanProposal, sessionId?: string) => void;
    onDismissSessionPlan?: (proposal: SessionPlanProposal) => void;
    onRevertSessionPlan?: (proposal: SessionPlanProposal, sessionId?: string) => void;
    onConfirmRuleProposal?: (proposal: RuleProposal, sessionId?: string) => void;
    onDismissRuleProposal?: (proposal: RuleProposal) => void;
    onRevertRuleProposal?: (proposal: RuleProposal, sessionId?: string) => void;
    onUnlockPlanMode?: () => void;
    onUndoCompact?: (undoId: string) => void;
    bumpProposalTick: () => void;
    bumpDecisionTick: () => void;
    setAwaitingLogEntryId: (id: string | null) => void;
}

interface TranscriptRowProps {
    index: number;
    isLast: boolean;
    layoutMode: 'desk' | 'chat';
    entry: LiveEntry;
    prevUserEntry: { id: string; text: string } | null;
    answerStreaming: boolean;
    analysisId?: string;
    verdict?: Message;
    projected: boolean;
    symbol: string;
    interval?: string;
    sessionId?: string;
    pinned: boolean;
    hasPinnedSet: boolean;
    awaitingLog: boolean;
    planMode: boolean;
    dimmedByRevert?: boolean;
    proposalState?: 'logged' | 'dismissed';
    proposalTick: number;
    decisionTick: number;
    trades?: LoggedTrade[];
    sessionGuard?: GuardEnforcement;
    actionsRef: React.MutableRefObject<TranscriptRowActions>;
}

const hasRowDecisionCard = (e: LiveEntry): boolean => Boolean(
    e.settlementCorrection
    || e.tradeAction
    || e.riskChange
    || e.aiSettingChange
    || e.strategyActivation
    || e.sessionPlan
    || e.ruleProposal,
);

/** Memoized transcript row: settled prior messages skip re-rendering completely
 *  while the trailing assistant bubble streams tokens. */
const TranscriptRow = React.memo<TranscriptRowProps>(({
    index, isLast, layoutMode, entry: e, prevUserEntry, answerStreaming,
    analysisId, verdict, projected, symbol, interval, sessionId,
    pinned, hasPinnedSet, awaitingLog, planMode, dimmedByRevert = false, proposalState,
    proposalTick, decisionTick, trades, sessionGuard, actionsRef,
}) => {
    const act = actionsRef.current;
    const aiLevels = useMemo(
        () => (e.role === 'ai' && !e.notice ? parseKeyLevels(e.text) : null),
        [e.role, e.notice, e.text],
    );
    const shownText = aiLevels?.hadBlock
        ? stripInternalContextMarks(aiLevels.clean)
        : stripInternalContextMarks(e.text);
    const seatLabel = e.speaker
        ? formatSeatLabel(e.speaker.split(':')[1] ?? e.speaker)
        : 'desk';
    const deskSpeaker = !e.speaker || e.speaker.trim().toLowerCase() === 'desk';
    const [revealProgress, setRevealProgress] = useState<{ revealed: number; total: number }>({
        revealed: shownText.length,
        total: shownText.length,
    });
    const onRevealProgress = useCallback((revealed: number, total: number) => {
        setRevealProgress(prev => (prev.revealed === revealed && prev.total === total ? prev : { revealed, total }));
    }, []);
    const handoffWorking = useTurnHandoff({
        runKey: e.role === 'ai' ? e.id : '',
        streaming: !!e.streaming,
        revealedLen: revealProgress.revealed,
        totalLen: shownText.length,
    });

    // The plan card's slot (see `proposalSlotOf`): under the answer once the
    // turn settles, one pending line under the work card while it runs.
    const proposalSlot = proposalSlotOf(e, proposalState, !!undoWindowOf(e.id));
    const proposalCard = proposalSlot === 'card' && e.proposal ? (
        <TradeProposalCard
                    proposal={e.proposal}
                    entryId={e.id}
                    onHighlightLevel={(level) => spotlightPlanLevel(e.proposal!.symbol, level)}
                    canLog={!!act.onLogProposedTrade}
                    guardBlock={sessionGuard?.block ?? null}
                    guardWarnings={sessionGuard?.warnings ?? []}
                    planMode={planMode}
                    onUnlockPlanMode={act.onUnlockPlanMode}
                    logNote={e.error
                        ? 'This plan arrived on a run that stopped before it finished — the rest of the answer never came.'
                        : undefined}
                    awaitingLog={awaitingLog}
                    getMark={act.getMark}
                    presentedAt={e.at}
                    undoTick={proposalTick}
                    onUndoWindowClose={act.bumpProposalTick}
                    onApprove={async () => {
                        if (sharedProposalStateOf(e.id) || awaitingLog) return;
                        const stamped = e.proposal!;
                        act.setAwaitingLogEntryId(e.id);
                        let approved: string | null;
                        try {
                            const res = await act.onLogProposedTrade?.(stamped, sessionId);
                            approved = typeof res === 'string' ? res : null;
                        } catch {
                            approved = null;
                        } finally {
                            act.setAwaitingLogEntryId(null);
                        }
                        if (!approved) return;
                        markUndoWindow(e.id, approved, stamped.planId);
                        rememberProposalState(e.id, 'logged');
                        act.bumpProposalTick();
                    }}
                    onReject={(reason) => {
                        if (sharedProposalStateOf(e.id)) return;
                        const recorded = act.onRejectProposedTrade
                            ? act.onRejectProposedTrade(e.proposal!, reason)
                            : true;
                        if (!recorded) return;
                        rememberProposalState(e.id, 'dismissed');
                        act.bumpProposalTick();
                    }}
                    onAskWhy={() => {
                        act.setDraftText?.(askWhyPrompt(e.proposal!));
                    }}
                    onUndo={() => {
                        const w = undoWindowOf(e.id);
                        if (!w) return;
                        clearUndoWindow(e.id);
                        act.onUndoApproval?.({ rowId: w.rowId, planId: w.planId, entryId: e.id, sessionId });
                        forgetProposalState(e.id);
                        act.bumpProposalTick();
                    }}
                />
    ) : proposalSlot === 'logged' ? <TradeProposalLoggedRow /> : null;

    return (
        <div
            className={`chat-fade-in${!isLast ? (layoutMode === 'chat' ? ' pb-8' : ' pb-6') : ''}${dimmedByRevert ? ' opacity-45 transition-opacity' : ''}`}
            data-entry-id={e.id}
            data-message-id={analysisId ?? e.id}
            data-entry-index={index}
            data-reverted-preview={dimmedByRevert ? 'true' : undefined}
            data-testid={`chat-entry-${e.role}`}
        >
            {e.role === 'user' ? (
                <div className="group/user flex flex-col items-end gap-1.5">
                    {e.image && (
                        <div className="flex flex-col items-end gap-1">
                            <AttachmentImage src={e.image} />
                            {!answerStreaming && (
                                <div className="flex items-center justify-end gap-0.5 opacity-60 transition-opacity group-hover/user:opacity-100 focus-within:opacity-100">
                                    <RetryChip onRetry={() => void act.send('', e.id)} />
                                </div>
                            )}
                        </div>
                    )}
                    {!e.image && e.imageOmitted && (
                        <div
                            data-testid="chat-image-omitted"
                            className="rounded-control border border-hairline bg-surface-panel/50 px-2.5 py-1.5 text-ui-dense text-zinc-500"
                        >
                            image not backed up ({e.imageOmitted.mime}, {Math.max(1, Math.round(e.imageOmitted.bytes / 1024))} KB)
                        </div>
                    )}
                    {e.text && e.text !== '(chart screenshot)' && (
                        <UserPromptBubble
                            text={e.text}
                            answerStreaming={answerStreaming}
                            entryId={e.id}
                            onRetry={(id) => void act.send('', id)}
                            onRewind={sessionId ? (id, prompt) => {
                                stageTurnRevert(sessionId, id, prompt);
                                act.setDraftText?.(prompt);
                            } : undefined}
                        />
                    )}
                </div>
            ) : e.notice ? (
                <p className="flex items-center gap-1.5 text-ui-xs text-zinc-500" data-testid="chat-notice">
                    <Zap className="h-3 w-3 shrink-0 text-zinc-600" aria-hidden="true" />
                    <span>{harnessNoticeDisplay(e.tools[0] ?? 'Harness event') || 'Harness event'}</span>
                </p>
            ) : e.error && !e.text ? (
                <ChatFailureRow error={e.error} />
            ) : (
                <div className="group/ai min-w-0 space-y-2.5">
                    {(!deskSpeaker || e.streaming) && (
                        <div className="flex items-center gap-2">
                            <span
                                className="shrink-0"
                                title={seatLabel}
                                aria-label={seatLabel}
                                data-testid="row-avatar"
                            >
                                <BotFace
                                    face={deskSpeaker ? { shape: 'circle', hue: '#b8b3ff' } : 'auto'}
                                    name={e.speaker ?? 'desk'}
                                    size={18}
                                    working={!!e.streaming}
                                />
                            </span>
                            {!deskSpeaker && (
                                <span className="truncate text-ui-xs font-medium text-zinc-400">
                                    {seatLabel}
                                </span>
                            )}
                        </div>
                    )}
                    <div className="min-w-0 space-y-2.5">
                    {(() => {
                        const sid = signalIdFromActions(e.actions);
                        if (!sid) return null;
                        const row = signalRowById(sid);
                        if (!row) return null;
                        return (
                            <SignalCard
                                signal={row.signal}
                                row={row}
                            />
                        );
                    })()}
                    <ChatWorkTimeline entry={e} symbol={symbol} interval={interval} />
                    {proposalSlot === 'pending' && e.proposal && <TradeProposalPendingRow proposal={e.proposal} />}
                    <ToolVisualsRow toolIds={e.toolIds} onChangeSymbol={act.onChangeSymbol} />
                    {isLast && !e.streaming && (
                        <NextStepStrip
                            toolIds={e.toolIds}
                            sessionId={sessionId}
                            getMark={act.getMark}
                            send={(text) => act.send(text)}
                        />
                    )}
                    {e.interrupted && !e.streaming && (
                        <InterruptedRunNotice
                            cause={e.error}
                            onEditPrompt={prevUserEntry?.text ? () => act.setDraftText?.(prevUserEntry.text) : undefined}
                            onTryAgain={prevUserEntry && prevUserEntry.text.trim()
                                ? () => { void act.send('', prevUserEntry.id); }
                                : undefined}
                        />
                    )}
                    <div className="max-w-[68ch] text-ui-base leading-relaxed text-zinc-200" data-testid="chat-answer-prose">
                        {shownText
                            ? <AnswerBody text={shownText} streaming={!!e.streaming} onRevealProgress={onRevealProgress} />
                            : null}
                    </div>
                    {proposalCard}
                    {!e.streaming && <DeskScorecard />}
                    {verdict?.analysis && (projected ? (
                        <InlineVerdict analysis={verdict.analysis} />
                    ) : verdictNeedsAudit(verdict.analysis) ? (
                        <Disclosure
                            summary="Inspect evidence & gate"
                            label="Inspect evidence and gate"
                            testId="inspect-evidence-gate"
                            className="mt-1.5"
                            summaryClassName="flex cursor-pointer items-center gap-1.5 py-1 text-ui-sm font-semibold text-zinc-500 transition-colors hover:text-zinc-300"
                            bodyClassName="mt-1.5 border-t border-hairline pt-1.5"
                        >
                            <VerdictAudit
                                analysis={verdict.analysis}
                                className="mt-1"
                            />
                        </Disclosure>
                    ) : null)}
                    {aiLevels && aiLevels.levels.length > 0 && !e.streaming && (
                        <KeyLevelsCard
                            messageId={e.id}
                            levels={aiLevels.levels}
                            symbol={symbol}
                            getMark={act.getMark}
                            onChatLevels={act.onChatLevels}
                            sessionId={sessionId}
                        />
                    )}
                    {shownText && !e.streaming && !handoffWorking && (
                        <div className="motion-action-bar mt-2 flex flex-wrap items-center gap-1.5 pt-0.5" data-testid="message-action-bar">
                            {deskSpeaker && (
                                <span
                                    className="mr-0.5 inline-flex shrink-0 items-center opacity-70"
                                    title={seatLabel}
                                    aria-label={seatLabel}
                                    data-testid="row-avatar"
                                >
                                    <BotFace
                                        face={{ shape: 'circle', hue: '#b8b3ff' }}
                                        name={e.speaker ?? 'desk'}
                                        size={16}
                                        working={false}
                                    />
                                </span>
                            )}
                            <CopyChip text={shownText} />
                            {act.onToggleWatch && analysisId && hasPinnedSet && (
                                <PinChip pinned={pinned} onToggle={() => act.onToggleWatch?.(analysisId)} />
                            )}
                            {(() => {
                                const prov = provLine(e);
                                return prov ? (
                                    <span className="ml-1 font-figure text-ui-2xs tabular-nums text-zinc-600" data-testid="prov-line">{prov}</span>
                                ) : null;
                            })()}
                        </div>
                    )}
                    {!shownText && !e.streaming && deskSpeaker && (
                        <span
                            className="inline-flex shrink-0 items-center opacity-70"
                            title={seatLabel}
                            aria-label={seatLabel}
                            data-testid="row-avatar"
                        >
                            <BotFace
                                face={{ shape: 'circle', hue: '#b8b3ff' }}
                                name={e.speaker ?? 'desk'}
                                size={16}
                                working={false}
                            />
                        </span>
                    )}
                    {(() => {
                        void decisionTick;
                        const p = e.settlementCorrection;
                        if (!p || settlementCorrectionStateOf(p.tradeId) !== undefined) return null;
                        const row = trades?.find(t => t.id === p.tradeId);
                        return (
                            <SettlementCorrectionCard
                                proposal={p}
                                current={row ? { outcome: row.outcome, pnlAmount: row.pnlAmount, pnlPercent: row.pnlPercent, entry: parsePrice(row.analysis?.entryPoints?.[0]?.price ?? '') || undefined } : undefined}
                                onConfirm={() => { act.onConfirmSettlementCorrection?.(p); act.bumpDecisionTick(); }}
                                onDismiss={() => { act.onDismissSettlementCorrection?.(p); act.bumpDecisionTick(); }}
                                onVoid={() => { act.onVoidSettlementCorrection?.(p); act.bumpDecisionTick(); }}
                            />
                        );
                    })()}
                    {(() => {
                        void decisionTick;
                        const p = e.tradeAction;
                        if (!p || tradeActionStateOf(p.planId) !== undefined) return null;
                        const plan = getArmedPlans().find(x => x.planId === p.planId);
                        return (
                            <TradeActionCard
                                proposal={p}
                                current={plan ? { entry: plan.entry, stopLoss: plan.stopLoss, takeProfits: plan.takeProfits } : undefined}
                                onConfirm={() => { act.onConfirmTradeAction?.(p); act.bumpDecisionTick(); }}
                                onDismiss={() => { act.onDismissTradeAction?.(p); act.bumpDecisionTick(); }}
                            />
                        );
                    })()}
                    {(() => {
                        void decisionTick;
                        const p = e.riskChange;
                        if (!p) return null;
                        const state = riskChangeStateOf(p.id);
                        const revert = riskRevertOf(p.id);
                        if (!state && !revert) {
                            return (
                                <RiskChangeCard
                                    proposal={p}
                                    onConfirm={() => { act.onConfirmRiskChange?.(p, sessionId); act.bumpDecisionTick(); }}
                                    onDismiss={() => { act.onDismissRiskChange?.(p); act.bumpDecisionTick(); }}
                                />
                            );
                        }
                        if (state === 'confirmed') {
                            return (
                                <RiskChangeCard
                                    proposal={p}
                                    applied
                                    revert={revert}
                                    onRevert={revert ? () => { act.onRevertRiskChange?.(p, sessionId); act.bumpDecisionTick(); } : undefined}
                                />
                            );
                        }
                        return null;
                    })()}
                    {(() => {
                        void decisionTick;
                        const ap = e.aiSettingChange;
                        if (!ap) return null;
                        const state = aiSettingChangeStateOf(ap.id);
                        const revert = aiSettingRevertOf(ap.id);
                        if (!state && !revert) {
                            return (
                                <AiSettingCard
                                    proposal={ap}
                                    onConfirm={() => { act.onConfirmAiSettingChange?.(ap, sessionId); act.bumpDecisionTick(); }}
                                    onDismiss={() => { act.onDismissAiSettingChange?.(ap); act.bumpDecisionTick(); }}
                                />
                            );
                        }
                        if (state === 'confirmed') {
                            return (
                                <AiSettingCard
                                    proposal={ap}
                                    applied
                                    revert={revert}
                                    onRevert={revert ? () => { act.onRevertAiSettingChange?.(ap, sessionId); act.bumpDecisionTick(); } : undefined}
                                />
                            );
                        }
                        return null;
                    })()}
                    {(() => {
                        void decisionTick;
                        const sp = e.strategyActivation;
                        if (!sp) return null;
                        const state = strategyActivationStateOf(sp.id);
                        const revert = strategyRevertOf(sp.id);
                        if (!state && !revert) {
                            return (
                                <StrategyActivationCard
                                    proposal={sp}
                                    onConfirm={() => { act.onConfirmStrategyActivation?.(sp, sessionId); act.bumpDecisionTick(); }}
                                    onDismiss={() => { act.onDismissStrategyActivation?.(sp); act.bumpDecisionTick(); }}
                                />
                            );
                        }
                        if (state === 'confirmed') {
                            return (
                                <StrategyActivationCard
                                    proposal={sp}
                                    applied
                                    revert={revert}
                                    onRevert={revert ? () => { act.onRevertStrategyActivation?.(sp, sessionId); act.bumpDecisionTick(); } : undefined}
                                />
                            );
                        }
                        return null;
                    })()}
                    {(() => {
                        void decisionTick;
                        const p = e.sessionPlan;
                        if (!p) return null;
                        const state = sessionPlanStateOf(p.id);
                        const revert = sessionPlanRevertOf(p.id);
                        if (!state && !revert) {
                            return (
                                <SessionPlanCard
                                    proposal={p}
                                    onConfirm={() => { act.onConfirmSessionPlan?.(p, sessionId); act.bumpDecisionTick(); }}
                                    onDismiss={() => { act.onDismissSessionPlan?.(p); act.bumpDecisionTick(); }}
                                />
                            );
                        }
                        if (state === 'confirmed') {
                            return (
                                <SessionPlanCard
                                    proposal={p}
                                    applied
                                    revert={revert}
                                    onRevert={revert ? () => { act.onRevertSessionPlan?.(p, sessionId); act.bumpDecisionTick(); } : undefined}
                                />
                            );
                        }
                        return null;
                    })()}
                    {(() => {
                        void decisionTick;
                        const p = e.ruleProposal;
                        if (!p) return null;
                        const state = ruleProposalStateOf(p.id);
                        const revert = ruleProposalRevertOf(p.id);
                        if (!state && !revert) {
                            return (
                                <RuleProposalCard
                                    proposal={p}
                                    onConfirm={() => { act.onConfirmRuleProposal?.(p, sessionId); act.bumpDecisionTick(); }}
                                    onDismiss={() => { act.onDismissRuleProposal?.(p); act.bumpDecisionTick(); }}
                                />
                            );
                        }
                        if (state === 'confirmed') {
                            return (
                                <RuleProposalCard
                                    proposal={p}
                                    applied
                                    revert={revert}
                                    onRevert={revert ? () => { act.onRevertRuleProposal?.(p, sessionId); act.bumpDecisionTick(); } : undefined}
                                />
                            );
                        }
                        return null;
                    })()}
                    {e.statsCard && (
                        <StatsCard snapshot={e.statsCard} />
                    )}
                    {e.contextDiagnostic && (
                        <ContextDiagnosticCard snapshot={e.contextDiagnostic} />
                    )}
                    {e.doctorDiagnostic && (
                        <DoctorDiagnosticCard snapshot={e.doctorDiagnostic} />
                    )}
                    {e.compactReceipt && (
                        <CompactReceiptCard
                            snapshot={e.compactReceipt}
                            canUndo={!!(e.compactReceipt.undoId && hasCompactUndo(e.compactReceipt.undoId))}
                            onUndo={e.compactReceipt.undoId && act.onUndoCompact
                                ? () => act.onUndoCompact?.(e.compactReceipt!.undoId!)
                                : undefined}
                        />
                    )}
                    </div>
                </div>
            )}
        </div>
    );
}, (prev, next) => (
    prev.entry === next.entry
    && prev.index === next.index
    && prev.isLast === next.isLast
    && prev.layoutMode === next.layoutMode
    && prev.answerStreaming === next.answerStreaming
    && prev.analysisId === next.analysisId
    && prev.verdict === next.verdict
    && prev.projected === next.projected
    && prev.symbol === next.symbol
    && prev.interval === next.interval
    && prev.sessionId === next.sessionId
    && prev.pinned === next.pinned
    && prev.hasPinnedSet === next.hasPinnedSet
    && prev.awaitingLog === next.awaitingLog
    && prev.planMode === next.planMode
    && prev.dimmedByRevert === next.dimmedByRevert
    && prev.proposalState === next.proposalState
    && prev.prevUserEntry?.id === next.prevUserEntry?.id
    && prev.prevUserEntry?.text === next.prevUserEntry?.text
    && (!next.entry.proposal || (prev.proposalTick === next.proposalTick && prev.sessionGuard === next.sessionGuard))
    && (!hasRowDecisionCard(next.entry) || (prev.decisionTick === next.decisionTick && prev.trades === next.trades))
));

interface ChatTranscriptListProps {
    /** Desk dock vs centered Chat focus view. */
    layoutMode?: 'desk' | 'chat';
    /** The merged conversation rows (a bot session is a VIEW of the
     *  canonical conversation — the merge happened in the shell). */
    entries: LiveEntry[];
    /** The dock's OWN scroll box — the `role="log"` div in TradeChatPanel.
     *  Virtuoso renders into it (`customScrollParent`) instead of growing a
     *  second scroller, so the jump FAB, the composer's growth and App's
     *  scroll-to-entry bridge all keep addressing one element. It is a real
     *  HTMLElement, never null: the shell mounts this list only once its
     *  callback ref has handed the node over. */
    scrollParent: HTMLElement;
    /** The shell's handle on the list, for the two imperative jumps it owns
     *  (the FAB's "back to the newest row" and App's Locate). */
    virtuosoRef: React.Ref<VirtuosoHandle>;
    /** Virtuoso's follow-the-output decision, owned by the shell so the pin
     *  and the FAB read one state. */
    followOutput: FollowOutput;
    /** Virtuoso's own at-bottom measurement, on the same JUMP_AWAY_PX
     *  threshold the FAB uses. */
    onAtBottomChange: (atBottom: boolean) => void;
    /** Every change to the list's measured height — the follow path for growth
     *  too small to cross JUMP_AWAY_PX, which never flips the bottom state. */
    onTotalHeightChanged: () => void;
    /** The shell's send — retry chips re-run a user bubble through it. */
    send: (raw: string, retryOf?: string) => Promise<void>;
    /** Prefill the composer with the interrupted prompt — "Edit prompt" on an
     *  interrupted run. Optional: a surface with no composer omits the control
     *  rather than drawing a dead one. */
    setDraftText?: (text: string) => void;
    /** Resolve an analysis message id into the App-side message (the
     *  verdict audit block). Absent ⇒ the audit block does not render. */
    getAnalysisMessage?: (messageId: string) => Message | undefined;
    /** True when this list may hold rows projected from a conversation, i.e. the
     *  session is bound to one. Every analysis row is one now — the pipeline
     *  writes the conversation, both homes render it — so the entry id IS the
     *  message id and no side map is needed. See the `analysisId` derivation. */
    resolveVerdictByIdentity?: boolean;
    /** The chart the transcript talks about (Key Levels card rows). */
    symbol: string;
    /** Active chart interval (passed to ChatWorkTimeline for descriptive summaries). */
    interval?: string;
    /** Jump chart to a symbol clicked inside an inline ToolVisualCard. */
    onChangeSymbol?: (symbol: string) => void;
    /** The freshest mark for the levels card's Dist column — the canvas
     *  snapshot's markPrice, never a re-fetch. Given a symbol (a decision
     *  card's own coin) it answers for that coin only, or null. */
    getMark: (forSymbol?: string) => number | null;
    /** The ownership-arbitrated Key Levels → chart channel (dock-owned). */
    onChatLevels: (payload: MessageLevelLines | null, ownerId?: string) => void;
    /** Pin / unpin the signal behind an entry (App-side message ids only). */
    onToggleWatch?: (messageId: string) => void;
    /** Message ids currently pinned, so the chip shows the real state. */
    pinnedMessageIds?: ReadonlySet<string>;
    /** Approve on a decision card → App runs the gated human log path and
     *  returns the journal ROW id it wrote (or false/null/void when the gate
     *  refused or the trader cancelled a confirm). The row id opens the
     *  card's undo window. `sessionId` is the dock session the card lives
     *  in — the approval-receipt harness turn is routed to that thread.
     *  Absent ⇒ the Approve button is hidden (no journal attached). */
    onLogProposedTrade?: (proposal: TradeProposal, sessionId?: string) => Promise<string | false> | string | false | void;
    /** The dock session id the transcript belongs to — routed to the approve
     *  handler so the receipt lands in the conversation that presented the
     *  plan. */
    sessionId?: string;
    /** Reject on a decision card → App records the decline (the HOLD ledger,
     *  source 'desk') with the card's optional reason. Returns whether the
     *  record landed — false keeps the card live (a decline that failed to
     *  write is not a decline). The disposition that takes the card off
     *  screen stays here, and only runs when the record landed. */
    onRejectProposedTrade?: (proposal: TradeProposal, reason?: string) => boolean;
    /** Undo inside the approval window → App deletes the pending row and its
     *  receipt message, disarms the plan watch and clears the receipt dedupe
     *  (a later re-approve is a fresh decision). */
    onUndoApproval?: (decision: { rowId: string; planId?: string; entryId: string; sessionId?: string }) => void;
    /** Confirm a PROPOSED risk-limit / guard-preset change → App writes it
     *  through the ONE settings writer the trader's own Settings screen uses,
     *  stamps the revert window and notes the thread. The card's asymmetry
     *  (one tap to tighten, an explicit re-confirm to loosen) is the card's. */
    onConfirmRiskChange?: (proposal: RiskChangeProposal, sessionId?: string) => void;
    /** Dismiss a PROPOSED risk change — the setting is untouched. */
    onDismissRiskChange?: (proposal: RiskChangeProposal) => void;
    /** Revert a confirmed change inside its window → App restores the
     *  replaced value through the same settings writer and notes the thread. */
    onRevertRiskChange?: (proposal: RiskChangeProposal, sessionId?: string) => void;
    /** Confirm a PROPOSED AI-behavior setting toggle → App writes it through
     *  the same settings path the trader's Settings screen uses. */
    onConfirmAiSettingChange?: (proposal: AiSettingProposal, sessionId?: string) => void;
    /** Dismiss a PROPOSED AI setting change — nothing was toggled. */
    onDismissAiSettingChange?: (proposal: AiSettingProposal) => void;
    /** Restore the replaced setting inside the 60s revert window. */
    onRevertAiSettingChange?: (proposal: AiSettingProposal, sessionId?: string) => void;
    /** The journal rows, so a settlement-correction card can show the "before"
     *  half of what it changes (the same input the Chat row gets). */
    trades?: LoggedTrade[];
    /** The session-guard enforcement verdict over those rows: non-null
     *  `block` disables the proposal card's Approve (the log writer refuses on
     *  the same computation); `warnings` print without blocking. */
    sessionGuard?: GuardEnforcement;
    /** Confirm a PROPOSED settlement fix. The handler applies it through the
     *  SAME journal hooks a human edit calls; this list only renders the card
     *  and reports the tap. Absent ⇒ the Confirm button is hidden. */
    onConfirmSettlementCorrection?: (proposal: SettlementCorrectionProposal) => void;
    /** Dismiss a PROPOSED settlement fix — the row is untouched. */
    onDismissSettlementCorrection?: (proposal: SettlementCorrectionProposal) => void;
    /** VOID a PROPOSED settlement fix — the trader deletes the row instead of
     *  applying the correction (P-6's separate explicit delete). */
    onVoidSettlementCorrection?: (proposal: SettlementCorrectionProposal) => void;
    /** Confirm a PROPOSED action on an armed plan (move levels / close).
     *  Applied through App's watch/journal writers, never from this row. */
    onConfirmTradeAction?: (proposal: TradeActionProposal) => void;
    /** Dismiss a PROPOSED trade action — the armed plan is untouched. */
    onDismissTradeAction?: (proposal: TradeActionProposal) => void;
    /** Confirm a PROPOSED strategy activation/retirement. Applied through the
     *  SAME writer the Settings screen uses (setStrategyStatus); this list
     *  only renders the card and reports the tap. */
    onConfirmStrategyActivation?: (proposal: StrategyActivationProposal, sessionId?: string) => void;
    /** Dismiss a PROPOSED strategy change — the plan is untouched. */
    onDismissStrategyActivation?: (proposal: StrategyActivationProposal) => void;
    /** Put the replaced status back inside the revert window. */
    onRevertStrategyActivation?: (proposal: StrategyActivationProposal, sessionId?: string) => void;
    /** Confirm a PROPOSED session plan. The plan is persisted only by this
     *  tap, through the sessionPlan store; the list renders and reports. */
    onConfirmSessionPlan?: (proposal: SessionPlanProposal, sessionId?: string) => void;
    onDismissSessionPlan?: (proposal: SessionPlanProposal) => void;
    onRevertSessionPlan?: (proposal: SessionPlanProposal, sessionId?: string) => void;
    /** Confirm a PROPOSED trading rule. Confirm starts its TTL in the
     *  candidateRuleLoop store; the card itself writes nothing. */
    onConfirmRuleProposal?: (proposal: RuleProposal, sessionId?: string) => void;
    onDismissRuleProposal?: (proposal: RuleProposal) => void;
    onRevertRuleProposal?: (proposal: RuleProposal, sessionId?: string) => void;
    /** Read-only Plan Mode state + unlock handler for TradeProposalCard. */
    planMode?: boolean;
    onUnlockPlanMode?: () => void;
    /** 1-click Undo callback for in-place `/compact` checkpoint receipts. */
    onUndoCompact?: (undoId: string) => void;
}

const ChatTranscriptList: React.FC<ChatTranscriptListProps> = ({
    layoutMode = 'desk', entries, scrollParent, virtuosoRef, followOutput, onAtBottomChange, onTotalHeightChanged,
    send, setDraftText, getAnalysisMessage, resolveVerdictByIdentity, symbol, interval, onChangeSymbol, getMark, onChatLevels,
    onToggleWatch, pinnedMessageIds, onLogProposedTrade, sessionId, onRejectProposedTrade, onUndoApproval, trades,
    sessionGuard,
    onConfirmRiskChange, onDismissRiskChange, onRevertRiskChange,
    onConfirmAiSettingChange, onDismissAiSettingChange, onRevertAiSettingChange,
    onConfirmSettlementCorrection, onDismissSettlementCorrection, onVoidSettlementCorrection,
    onConfirmTradeAction, onDismissTradeAction,
    onConfirmStrategyActivation, onDismissStrategyActivation, onRevertStrategyActivation,
    onConfirmSessionPlan, onDismissSessionPlan, onRevertSessionPlan,
    onConfirmRuleProposal, onDismissRuleProposal, onRevertRuleProposal,
    planMode = false, onUnlockPlanMode, onUndoCompact,
}) => {
    /** Re-render trigger for the module-scope proposal dispositions (see
     *  proposalDisposition): the disposition itself must SURVIVE a dock
     *  unmount, the state here only makes React repaint the card. */
    const [proposalTick, setProposalTick] = useState(0);
    /** Which entry's Log click is currently awaiting the gate stamp. Local (not
     *  the module map) on purpose: it is a transient, and a pending await that
     *  survived an unmount would disable a button that no longer exists. */
    const [awaitingLogEntryId, setAwaitingLogEntryId] = useState<string | null>(null);
    /** Re-render trigger for the module-scope decision-card stores (the
     *  settlement-correction and trade-action dispositions). Like
     *  `proposalTick`: the decision survives a dock unmount in its own store,
     *  the state here only makes the resolved card leave the screen. */
    const [decisionTick, setDecisionTick] = useState(0);
    /** Proposal card disposition for one entry — read from the MODULE map
     *  (see proposalDisposition), so the 'logged' state survives a dock
     *  unmount/remount and "Log this trade" can never be clicked twice for
     *  the same plan. proposalTick is the repaint trigger. */
    const proposalStateOf = (id: string): 'logged' | 'dismissed' | undefined => {
        void proposalTick;
        return sharedProposalStateOf(id);
    };
    // "Is any LATER entry still streaming?" — the retry/copy chips on a USER
    // bubble stay hidden while the whole following generation runs (a PANEL
    // turn streams seat 2 while seat 1 has settled, and a mid-turn retry
    // could wipe the live room). Computed ONCE per render with a single
    // reverse pass; the old per-row `entries.slice(i + 1).some(...)` was
    // O(n²) on every streaming chunk.
    // (The rows themselves stay unmemoized on purpose: they read the module
    // proposalDisposition map through the proposalTick counter, so they are
    // not props-pure — a memo boundary would have to thread module state
    // through props. Virtuoso is what bounds the work now: a conversation has
    // no entry cap, and only the mounted window renders at all.)
    const answerStreamingFlags = React.useMemo<boolean[]>(() => {
        const flags = new Array<boolean>(entries.length);
        let seen = false;
        for (let i = entries.length - 1; i >= 0; i -= 1) {
            flags[i] = seen;
            if (entries[i].streaming) seen = true;
        }
        return flags;
    }, [entries]);
    /** Open on the NEWEST row, the way the hand-rolled scroller did
     *  (`scrollTop = scrollHeight`). Decided ONCE, at mount, and only when the
     *  box can actually scroll: the dock stays mounted while it is collapsed
     *  to a rail, and Virtuoso's initial-location handshake waits for a scroll
     *  that a zero-height box can never make — it would leave the list
     *  `visibility: hidden` behind the rail. With no height we start at the top
     *  and the shell's follow re-pin lands on the newest row as soon as the
     *  dock is expanded and the content measures. */
    const [initialTopMostItemIndex] = useState<number | { index: 'LAST'; align: 'end' }>(
        () => (scrollParent.clientHeight > 0 ? { index: 'LAST', align: 'end' } : 0),
    );
    const bumpProposalTick = useCallback(() => setProposalTick(t => t + 1), []);
    const bumpDecisionTick = useCallback(() => setDecisionTick(t => t + 1), []);
    const rowActions: TranscriptRowActions = {
        send, setDraftText, onChangeSymbol, getMark, onChatLevels, onToggleWatch,
        onLogProposedTrade, onRejectProposedTrade, onUndoApproval,
        onConfirmRiskChange, onDismissRiskChange, onRevertRiskChange,
        onConfirmAiSettingChange, onDismissAiSettingChange, onRevertAiSettingChange,
        onConfirmSettlementCorrection, onDismissSettlementCorrection, onVoidSettlementCorrection,
        onConfirmTradeAction, onDismissTradeAction,
        onConfirmStrategyActivation, onDismissStrategyActivation, onRevertStrategyActivation,
        onConfirmSessionPlan, onDismissSessionPlan, onRevertSessionPlan,
        onConfirmRuleProposal, onDismissRuleProposal, onRevertRuleProposal,
        onUnlockPlanMode, onUndoCompact,
        bumpProposalTick, bumpDecisionTick, setAwaitingLogEntryId,
    };
    const actionsRef = useRef<TranscriptRowActions>(rowActions);
    actionsRef.current = rowActions;

    const [revertTick, setRevertTick] = useState(0);
    useEffect(() => subscribeTurnRevert(() => setRevertTick(t => t + 1)), []);
    const stagedRevert = useMemo(() => {
        void revertTick;
        return sessionId ? getStagedTurnRevert(sessionId) : null;
    }, [sessionId, revertTick]);

    const renderEntry = (i: number, e: LiveEntry): React.ReactNode => {
        const analysisId = resolveVerdictByIdentity && e.role === 'ai' ? e.id : undefined;
        const verdict = e.streaming || e.notice ? undefined
            : (analysisId ? getAnalysisMessage?.(analysisId) : undefined);
        const prev = i > 0 ? entries[i - 1] : undefined;
        const prevUserEntry = prev?.role === 'user' ? { id: prev.id, text: prev.text } : null;
        const dimmedByRevert = isEntryDimmedByRevert(entries, e.id, stagedRevert);
        return (
            <TranscriptRow
                index={i}
                isLast={i === entries.length - 1}
                layoutMode={layoutMode}
                entry={e}
                prevUserEntry={prevUserEntry}
                answerStreaming={answerStreamingFlags[i]}
                analysisId={analysisId}
                verdict={verdict}
                projected={!!resolveVerdictByIdentity}
                symbol={symbol}
                interval={interval}
                sessionId={sessionId}
                pinned={!!(analysisId && pinnedMessageIds?.has(analysisId))}
                hasPinnedSet={!!pinnedMessageIds}
                awaitingLog={awaitingLogEntryId === e.id}
                planMode={planMode}
                dimmedByRevert={dimmedByRevert}
                proposalState={proposalStateOf(e.id)}
                proposalTick={proposalTick}
                decisionTick={decisionTick}
                trades={trades}
                sessionGuard={sessionGuard}
                actionsRef={actionsRef}
            />
        );
    };

    // `itemContent` must keep ONE identity for the life of this list: a fresh
    // function each render sends Virtuoso through a full window remount, which
    // is exactly what the <lg Chart|AI|Book flip exposed mid-conversation.
    // The ref carries the latest closure (ticks, handlers, props) into the
    // stable callback, and the context changes only when transcript state
    // changes — so a resize/visibility flip repaints cleanly with no remount.
    const renderEntryRef = useRef(renderEntry);
    renderEntryRef.current = renderEntry;
    const itemContent = useCallback((index: number, entry: LiveEntry) => renderEntryRef.current(index, entry), []);
    const virtuosoContext = useMemo(() => ({
        proposalTick, decisionTick, revertTick, awaitingLogEntryId, pinnedMessageIds, sessionGuard,
        trades, symbol, resolveVerdictByIdentity, answerStreamingFlags, planMode,
    }), [proposalTick, decisionTick, revertTick, awaitingLogEntryId, pinnedMessageIds, sessionGuard, trades, symbol, resolveVerdictByIdentity, answerStreamingFlags, planMode]);

    return (
        <Virtuoso
            ref={virtuosoRef}
            // The dock's own log box scrolls; Virtuoso renders into it rather
            // than growing a second scroller inside it.
            customScrollParent={scrollParent}
            data={entries}
            // The entry id is the row's identity across the merge, so a
            // recycled row never inherits another turn's DOM.
            computeItemKey={computeEntryKey}
            initialTopMostItemIndex={initialTopMostItemIndex}
            followOutput={followOutput}
            atBottomStateChange={onAtBottomChange}
            totalListHeightChanged={onTotalHeightChanged}
            // ONE follow distance for both homes (components/shared/JumpToLatestFab):
            // "at the bottom" means within JUMP_AWAY_PX of it, which is the same
            // threshold that decides whether the jump control is offered.
            atBottomThreshold={JUMP_AWAY_PX}
            // A dock row is tall (markdown, a work timeline, cards). Render a
            // little above and below the fold so a flick lands on content
            // rather than on a blank strip.
            increaseViewportBy={INCREASE_VIEWPORT_BY}
            itemContent={itemContent}
            // Changing context repaints the mounted rows without changing the
            // itemContent identity — no window remount on a pane flip.
            context={virtuosoContext}
        />
    );
};

export default React.memo(ChatTranscriptList);
