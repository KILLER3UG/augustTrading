/**
 * The chat panel: August beside the chart, and the whole Chat page when no chart is shown.
 *
 * A chat is one model, a panel of up to five that answer each other, a bot, or a group room. This file wires
 * the chat store, the turn runner (`services/trade/chatTurnRunner`) and the screen together. The parts are in
 * `chatPanel/` and `panels/`.
 *
 * Nothing here places an order. An answer can carry a plan card, and the trader decides on it.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useChatAttachments, type SendOptions } from '../../hooks/useChatAttachments';
import { useQueuedFollowUp } from '../../hooks/useQueuedFollowUp';
import { useSessionGuardVerdict } from '../../hooks/useSessionGuard';
import { saveBot, type AgentBot } from '../../services/agents/agentRoster';
import { setAgentChartSink, wasOpenedByAgent } from '../../services/infrastructure/agentChartSink';
import type { ReasoningEffort } from '../../services/providers/reasoningControls';
import { deleteSessionDrawings } from '../../services/trade/chartDrawings';
import * as chatStore from '../../services/trade/chatStore';
import type { LiveEntry } from '../../services/trade/chatStore';
import { entriesForSession } from '../../services/trade/chatThread';
import { createChatTurnRunner } from '../../services/trade/chatTurnRunner';
import type { MessageLevelLines } from '../../services/trade/keyLevels';
import { holdDockSend } from '../../services/trade/queuedFollowUp';
import { liveMarkForSymbol } from '../../services/trade/symbolMark';
import { isWorkspaceOpening } from '../../services/trade/workspaceOpening';
import type { ChartInterval } from '../../utils/chartIntervals';
import { isLocalSlash, slashTemplateOf } from '../../utils/composerRefs';
import { computeChatModelFallback, seatConfig } from '../../utils/providerUtils';
import { formatQuotedSelection } from '../../utils/selectionQuoteCore';
import NewBotDialog from '../chat/NewBotDialog';
import JumpToLatestFab from '../shared/JumpToLatestFab';
import ModelPicker from '../shared/ModelPicker';
import SessionChip from '../shared/SessionChip';
import BiasChips from './BiasChips';
import ChatPanelHeader from './chatPanel/ChatPanelHeader';
import type { TradeChatPanelProps } from './chatPanel/chatPanelProps';
import ChatPanelWelcome from './chatPanel/ChatPanelWelcome';
import { runSlashCommand, undoCompact } from './chatPanel/slashCommands';
import { useContextRing } from './chatPanel/useContextRing';
import { useHarnessWakes } from './chatPanel/useHarnessWakes';
import { useComposerEvents, useDeskRequests } from './chatPanel/usePanelEvents';
import { useQuickChoice } from './chatPanel/useQuickChoice';
import { useSeatPrompt } from './chatPanel/useSeatPrompt';
import { useTranscriptFollow } from './chatPanel/useTranscriptFollow';
import ChatComposer from './panels/ChatComposer';
import ChatTranscriptList from './panels/ChatTranscriptList';
import PanelSeatEditor from './panels/PanelSeatEditor';
import SelectionQuoteBar from './panels/SelectionQuoteBar';
import TurnPlanPill, { useClearTurnPlanOnSettle } from './TurnPlanPill';

/** For tests. */
export { __clearProposalStateForTests } from '../../services/trade/proposalDisposition';

const TradeChatPanel: React.FC<TradeChatPanelProps> = ({
    memoryEnabled: globalMemoryEnabled, strategiesEnabled, symbol, symbols, onChangeSymbol, interval, onChangeInterval, providers, selectedChatModel, onSelectChatModel,
    chartLevels, chartDrawings, modelDrawings, addModelDrawings, clearModelDrawings, clearAllDrawings,
    onCaptureChart, getChartSnapshot, bots = [], trades = [], onRunAnalysis, onAnalysisError, onStopRun, getAnalysisMessage, onLogProposedTrade, onRejectProposedTrade, onUndoApproval, onConfirmRiskChange, onDismissRiskChange, onRevertRiskChange, onConfirmAiSettingChange, onDismissAiSettingChange, onRevertAiSettingChange, onPlanPresented,
    onChatLevelsChange,
    renderGroupSurface, groups = [],
    registerScrollToMessage,
    onToggleCollapsed, expanded, onToggleExpanded,
    onNewGroup, botThreadRows, conversationRows, activeConversationId, onNewChat, onBotTurnCommit,
    onSoloTurnCommit,
    onSyncConversation,
    onParkConversationRows,
    onToggleWatch, pinnedMessageIds, onToggleUtilityRail, utilityRailOpen,
    onConfirmSettlementCorrection, onDismissSettlementCorrection, onVoidSettlementCorrection,
    onConfirmTradeAction, onDismissTradeAction,
    onConfirmStrategyActivation, onDismissStrategyActivation, onRevertStrategyActivation,
    onConfirmSessionPlan, onDismissSessionPlan, onRevertSessionPlan,
    onConfirmRuleProposal, onDismissRuleProposal, onRevertRuleProposal,
    layoutMode = 'desk',
    paneVisible = true,
    onRefreshModels,
    leadingChrome,
}) => {
    // Chats live in the store, so an answer keeps streaming while this panel is unmounted.
    const snap = useSyncExternalStore(chatStore.subscribe, chatStore.getSnapshot, chatStore.getSnapshot);
    // Whether a new trade may be approved now. App checks the same rule again before it logs one.
    const sessionGuard = useSessionGuardVerdict(trades);
    const sessions = snap.sessions;
    const activeId = snap.activeId;
    const [draft, setDraft] = useState('');
    const [contextAt, setContextAt] = useState<number | null>(null);
    const {
        attachments, fileInputRef, attachFiles, add: addAttachment,
        remove: removeAttachment, clear: clearAttachments, images: attachedImages,
    } = useChatAttachments();
    const [showAttachMenu, setShowAttachMenu] = useState(false);
    const [showNewBot, setShowNewBot] = useState(false);
    const [panelPickerFor, setPanelPickerFor] = useState<string | null>(null);
    /** The levels card that last drew on the chart. Only that card may clear the lines. */
    const chatLevelsOwnerRef = useRef<string | null>(null);

    const activeSession = sessions.find(s => s.id === activeId) ?? sessions[0];
    const isPanel = activeSession.kind === 'panel';
    /** Kept on the chat, not in this component, so the Chat page shows the same choice. */
    const effort: ReasoningEffort = activeSession.effort ?? 'auto';
    /** Off when Settings or this chat says so. Everything below reads this one value. */
    const memoryEnabled = globalMemoryEnabled !== false && activeSession.memoryOff !== true;
    /** Starts empty: the bot's messages come from `botThreadRows`. */
    const openBotSession = useCallback((botId: string): void => {
        chatStore.addSession({ botId });
    }, []);

    const boundBot = activeSession.botId ? bots.find(b => b.id === activeSession.botId) : undefined;

    // A bot's chat, and a chat opened from the Chat page, belong to App's `messages`. This panel shows those
    // rows plus the answer still streaming, merged by `entriesForSession`, which the runner uses for the
    // model's history too. Other chats are undefined here and keep their own rows.
    const canonicalRows = boundBot
        ? botThreadRows
        : (activeSession.conversationId && (!activeConversationId || activeSession.conversationId === activeConversationId)
            ? conversationRows
            : undefined);
    const entries = useMemo<LiveEntry[]>(
        () => entriesForSession(activeSession.entries, canonicalRows),
        [activeSession.entries, canonicalRows],
    );
    /** True for an answer started on the Chat page too, so Stop shows and a second send is refused. */
    const conversationBusy = !!activeSession.conversationId && !!snap.conversationRunning[activeSession.conversationId];
    const busy = !!snap.running[activeId] || conversationBusy;
    // The plan checklist belongs to one answer.
    useClearTurnPlanOnSettle(activeId, busy);

    /** The live price, read from the chart. With a symbol it answers for that coin only, or null: never the
     *  price of the coin on screen. */
    const getMarkForDist = useCallback((forSymbol?: string): number | null => {
        const snap = getChartSnapshot?.() ?? null;
        if (forSymbol) return liveMarkForSymbol(forSymbol, snap);
        const m = snap?.markPrice ?? null;
        return typeof m === 'number' && Number.isFinite(m) && m > 0 ? m : null;
    }, [getChartSnapshot]);

    /** Draws a card's levels on the chart. The newest card wins, and only it can clear them, so an older card
     *  leaving the screen does not wipe its lines. */
    const handleCardLevels = useCallback((payload: MessageLevelLines | null, ownerId?: string): void => {
        if (payload) {
            chatLevelsOwnerRef.current = ownerId ?? null;
            onChatLevelsChange?.(payload);
        } else if (!ownerId || chatLevelsOwnerRef.current === ownerId) {
            chatLevelsOwnerRef.current = null;
            onChatLevelsChange?.(null);
        }
    }, [onChatLevelsChange]);

    // If the picked model is gone, the first ready provider answers and `modelIssue` says so.
    const fallback = useMemo(() => computeChatModelFallback(providers, selectedChatModel), [providers, selectedChatModel]);
    const provider = fallback.provider;
    // Panels and bots have their own models, so a stale pick here is not their problem.
    const threadBot = activeSession?.botId ? bots?.find(b => b.id === activeSession.botId) : undefined;
    const botIssue = threadBot && !seatConfig(providers, threadBot.providerId, threadBot.modelId)
        ? `${threadBot.name} uses "${threadBot.modelId}", which is no longer configured.` : null;
    const modelIssue = isPanel ? null : activeSession?.botId ? botIssue : fallback.issue;

    const { systemPromptFor, getIndexDeltaNote } = useSeatPrompt({ activeId, symbol, provider, trades, memoryEnabled, strategiesEnabled });

    /** What the model is told is on the chart: the trader's drawings and its own. */
    const allDrawings = useMemo(
        () => [...(chartDrawings ?? []), ...(modelDrawings ?? [])],
        [chartDrawings, modelDrawings],
    );

    const configForSeat = useCallback((providerId: string, modelId: string) => seatConfig(providers, providerId, modelId), [providers]);

    // The runner is built before `send`, so it reaches it through this ref.
    const slashSendRef = useRef<((raw: string, retryOf?: string, opts?: SendOptions) => Promise<void>) | null>(null);
    const sendQueued = useCallback((raw: string, opts?: SendOptions): Promise<void> | void => slashSendRef.current?.(raw, undefined, opts), []);
    const runner = useMemo(() => createChatTurnRunner({
        symbol,
        interval,
        memoryEnabled,
        effort,
        selectedChatModel,
        chartLevels,
        allDrawings,
        trades,
        getChartSnapshot,
        captureChartPng: onCaptureChart,
        provider,
        configForSeat,
        systemPromptFor,
        getIndexDeltaNote,
        bots,
        activeId,
        draft,
        sessions,
        botThreadRows,
        conversationRows,
        activeConversationId,
        attachments,
        attachedImages,
        clearAttachments,
        setDraft,
        setContextAt,
        addModelDrawings,
        clearModelDrawings,
        clearAllDrawings,
        onPlanPresented,
        onBotTurnCommit,
        onSoloTurnCommit,
        onSyncConversation,
        onParkConversationRows,
        onRunAnalysis,
        onAnalysisError,
        sendQueued,
    }), [symbol, interval, memoryEnabled, effort, selectedChatModel, chartLevels, allDrawings, trades, getChartSnapshot, onCaptureChart, provider, configForSeat, systemPromptFor, getIndexDeltaNote, bots, activeId, draft, sessions, botThreadRows, conversationRows, activeConversationId, attachments, attachedImages, clearAttachments, setDraft, setContextAt, addModelDrawings, clearModelDrawings, clearAllDrawings, onPlanPresented, onBotTurnCommit, onSoloTurnCommit, onSyncConversation, onParkConversationRows, onRunAnalysis, onAnalysisError, sendQueued]);
    const { send: runnerSend, runFullAnalysis, runHarnessTurn } = runner;
    // Lets an outside agent draw, watch and show plan cards in the chat on screen.
    useEffect(() => setAgentChartSink({ run: runner.runAgentChartTool, getChartSnapshot, symbol, interval, chat: activeId, conversationId: activeConversationId }), [runner, getChartSnapshot, symbol, interval, activeId, activeConversationId]);
    const send = React.useCallback(async (raw: string, retryOf?: string, opts?: SendOptions): Promise<void> => {
        const waiting = holdDockSend(raw, attachments, () => slashSendRef.current?.(raw, retryOf, { ...opts, held: attachments }));
        if (waiting) { if (!retryOf && provider) { setDraft(''); if (!isLocalSlash(raw)) clearAttachments(); } return waiting; }
        const template = slashTemplateOf(raw);
        if (!template) return runnerSend(raw, retryOf, opts);
        return runSlashCommand(template, raw, {
            symbol,
            interval,
            session: activeSession,
            entries,
            canonicalRows,
            provider,
            effort,
            modelDrawings,
            getChartSnapshot,
            systemPrompt: () => systemPromptFor(boundBot),
            clearDraft: () => { if (!opts?.held) setDraft(''); },
            send: text => runnerSend(text, retryOf, opts),
        });
    }, [runnerSend, getChartSnapshot, symbol, interval, activeSession, systemPromptFor, boundBot, entries, canonicalRows, provider, effort, modelDrawings, attachments, clearAttachments]);
    slashSendRef.current = send;

    const composerRef = useRef<HTMLTextAreaElement | null>(null);
    /** Saved as the app's default and on this chat, so returning to the chat picks it again. */
    const changeSoloModel = useCallback((value: string): void => {
        onSelectChatModel(value);
        chatStore.setActiveSoloModel(value);
    }, [onSelectChatModel]);
    const changeEffort = useCallback((next: ReasoningEffort): void => {
        chatStore.mutate(activeId, sess => ({ ...sess, effort: next }));
    }, [activeId]);

    const {
        scrollRef, scrollEl, setScrollerRef, virtuosoRef,
        followOutput, onAtBottomChange, onTotalHeightChanged, transcriptMounted,
        scrolledAway, forgetScrolledAway, jumpToLatest,
    } = useTranscriptFollow({ entries, activeId, busy, paneVisible, registerScrollToMessage });

    const activeQuickChoice = useQuickChoice();

    // The "ctx" time belongs to the last coin and chat it was fetched for.
    useEffect(() => {
        setContextAt(null);
    }, [symbol, activeId]);

    // On a switch, clear what was typed if the new chat is empty, unless the app or an agent switched it.
    const prevSessionSwitchRef = useRef(activeId);
    useEffect(() => {
        if (prevSessionSwitchRef.current === activeId) return;
        prevSessionSwitchRef.current = activeId;
        setPanelPickerFor(null);
        forgetScrolledAway();
        if (activeSession.entries.length === 0 && !busy && !isWorkspaceOpening() && !wasOpenedByAgent(activeId)) {
            setDraft('');
            clearAttachments();
        }
    }, [activeId, activeSession.entries.length, busy, clearAttachments]);

    // Unmounting does not stop the answer. Only Stop or deleting the chat does.

    useHarnessWakes({ busy, signals: snap.signals, sessions, activeId, runHarnessTurn });

    const addSession = useCallback((kind: 'solo' | 'panel' = 'solo'): void => {
        setPanelPickerFor(null);
        forgetScrolledAway();
        setDraft('');
        clearAttachments();
        if (kind === 'solo' && onNewChat) {
            onNewChat({
                symbol,
                interval,
                effort,
                ...(selectedChatModel ? { soloModel: selectedChatModel } : {}),
            });
            return;
        }
        // The chat remembers the chart and model it was opened with.
        const id = chatStore.addSession({
            kind,
            symbol,
            interval,
            effort,
            ...(kind === 'solo' && selectedChatModel ? { soloModel: selectedChatModel } : {}),
        });
        if (kind === 'panel') setPanelPickerFor(id);
    }, [symbol, interval, effort, selectedChatModel, onNewChat, clearAttachments]);

    const removeSession = useCallback((id: string): void => {
        // First, so a tool still running cannot save drawings after they are deleted.
        chatStore.removeSession(id);
        void deleteSessionDrawings(id);
    }, []);

    const captureChart = (): void => {
        const png = onCaptureChart?.() ?? null;
        if (!png) return;
        addAttachment({ kind: 'image', name: 'chart.png', payload: png });
    };

    const ready = !!provider && (activeSession.kind !== 'panel' || (activeSession.panelModels?.length ?? 0) >= 2);
    useQueuedFollowUp(activeSession, ready, { symbol, interval, conversationId: activeConversationId }, send);
    useDeskRequests(send, busy, ready);

    const isChatFocus = layoutMode === 'chat';
    /** An empty Chat page has the message box in the middle. It moves down with the first message. */
    const emptyCentered = isChatFocus && entries.length === 0 && !panelPickerFor;
    const activePlanMode = snap.planMode[activeId] === true;
    const handleUnlockPlanMode = useCallback((): void => {
        chatStore.setPlanMode(false, activeId);
    }, [activeId]);
    const handleRunContext = useCallback((): void => {
        void send('/context');
    }, [send]);

    useComposerEvents({ send, setDraft, addAttachment, composerRef, symbol, interval, paneVisible });

    const systemPrompt = useCallback((): string => systemPromptFor(boundBot), [systemPromptFor, boundBot]);
    const contextRing = useContextRing(entries, busy, provider, systemPrompt);

    const composerNode = (
        <>
        <SelectionQuoteBar
            containerRef={scrollRef}
            onQuote={selected => {
                setDraft(prev => formatQuotedSelection(selected, prev));
                composerRef.current?.focus();
            }}
        />
        <ChatComposer
            layoutMode={layoutMode}
            embedded={emptyCentered}
            sessionId={activeId}
            quickChoice={activeQuickChoice}
            symbol={symbol}
            symbols={symbols}
            onChangeSymbol={onChangeSymbol}
            interval={interval}
            onChangeInterval={onChangeInterval}
            isPanel={isPanel}
            ready={ready}
            busy={busy}
            draft={draft}
            setDraft={setDraft}
            send={send}
            runFullAnalysis={runFullAnalysis}
            onRunAnalysis={onRunAnalysis}
            onStopRun={onStopRun}
            effort={effort}
            changeEffort={changeEffort}
            modelIssue={modelIssue}
            provider={provider}
            selectedChatModel={selectedChatModel}
            changeSoloModel={changeSoloModel}
            providers={providers}
            onRefreshModels={onRefreshModels}
            attachments={attachments}
            removeAttachment={removeAttachment}
            fileInputRef={fileInputRef}
            attachFiles={attachFiles}
            showAttachMenu={showAttachMenu}
            setShowAttachMenu={setShowAttachMenu}
            captureChart={captureChart}
            onCaptureChart={onCaptureChart}
            composerRef={composerRef}
            panelCount={activeSession.panelModels?.length ?? 0}
            pickerOpen={panelPickerFor === activeId}
            onTogglePicker={() => setPanelPickerFor(panelPickerFor === activeId ? null : activeId)}
            botName={boundBot ? boundBot.name : null}
            contextAt={contextAt}
            contextRing={contextRing}
            onRunContext={handleRunContext}
            chatMemory={{
                off: activeSession.memoryOff === true,
                // `entries` includes rows shared with the Chat page, which the store cannot see.
                locked: chatStore.isMemoryChoiceLocked(activeSession.id, entries.length > 0),
                globallyOff: globalMemoryEnabled === false,
                onToggle: () => { chatStore.setActiveMemoryOff(activeSession.memoryOff !== true, entries.length > 0); },
            }}
        />
        </>
    );

    return (
        <div
            className={`relative flex h-full min-h-0 flex-col ${isChatFocus ? 'bg-transparent' : 'bg-surface-panel/25'}`}
            data-testid="trade-chat-panel"
        >
            <ChatPanelHeader
                activeId={activeId}
                activeSession={activeSession}
                sessions={sessions}
                entries={entries}
                isChatFocus={isChatFocus}
                providers={providers}
                leadingChrome={leadingChrome}
                onNewSession={addSession}
                onRemoveSession={removeSession}
                onToggleCollapsed={onToggleCollapsed}
                canRerun={ready && !busy}
                onRerun={userEntryId => void send('', userEntryId)}
                onEditSeats={() => setPanelPickerFor(activeId)}
                onNewBot={() => setShowNewBot(true)}
                bots={bots}
                onOpenBot={openBotSession}
                onNewGroup={onNewGroup}
                groups={renderGroupSurface ? groups : []}
                expanded={expanded}
                onToggleExpanded={onToggleExpanded}
                onToggleUtilityRail={onToggleUtilityRail}
                utilityRailOpen={utilityRailOpen}
            />

            {panelPickerFor && (
                <PanelSeatEditor
                    sessionId={panelPickerFor}
                    sessions={sessions}
                    bots={bots}
                    provider={provider}
                    renderSeatPicker={({ onChange, disabledValues }) => (
                        <ModelPicker providers={providers} value="" mode="provider-model" onChange={onChange} compact
                            disabledValues={disabledValues}
                            onRefreshModels={onRefreshModels}
                            placeholder="+ add model" />
                    )}
                    onClose={() => setPanelPickerFor(null)}
                />
            )}

            {activeSession.kind === 'group' && (
                <div className="min-h-0 flex-1 overflow-y-auto custom-scrollbar" data-testid="chat-group-surface">
                    <div
                        data-testid={isChatFocus ? 'chat-reading-column' : undefined}
                        className={isChatFocus ? 'mx-auto flex min-h-full w-full min-w-0 max-w-[740px] flex-col' : 'flex min-h-full min-w-0 flex-col'}
                    >
                        {renderGroupSurface?.(activeSession.groupId ?? '')}
                    </div>
                </div>
            )}
            {activeSession.kind !== 'group' && (
            <>
            {/* The market read. Hidden on the Chat page, which has no chart. */}
            {layoutMode !== 'chat' && (
            <div className="flex min-w-0 items-center" data-testid="bias-row">
                <div className="min-w-0 flex-1">
                    <BiasChips symbol={symbol} interval={interval as ChartInterval} />
                </div>
                <div className="shrink-0 pr-2">
                    <SessionChip />
                </div>
            </div>
            )}
            {/* The bottom padding is for the jump button, so it never covers a line. */}
            <div className="relative flex min-h-0 flex-1 flex-col pb-10">
            <div ref={setScrollerRef} className="min-h-0 flex-1 overflow-y-auto overscroll-contain custom-scrollbar"
                role="log" aria-live="polite" aria-busy={entries.some(e => e.streaming)}
                aria-label="Chart AI conversation">
                <div
                    data-testid={isChatFocus ? 'chat-reading-column' : undefined}
                    className={isChatFocus
                        ? 'mx-auto flex min-h-full w-full min-w-0 max-w-[740px] flex-col px-6 pt-7 pb-16'
                        : 'flex min-h-full w-full min-w-0 flex-col px-4 pt-5 pb-12'}
                >
                {entries.length === 0 && !panelPickerFor && (
                    <ChatPanelWelcome
                        isChatFocus={isChatFocus}
                        composer={composerNode}
                        symbol={symbol}
                        interval={interval}
                        ready={ready}
                        onSend={text => void send(text)}
                        onDraft={text => {
                            setDraft(text);
                            composerRef.current?.focus();
                        }}
                    />
                )}
                {scrollEl && transcriptMounted && (
                    <ChatTranscriptList
                        key={activeId}
                        layoutMode={layoutMode}
                        entries={entries}
                        scrollParent={scrollEl}
                        virtuosoRef={virtuosoRef}
                        followOutput={followOutput}
                        onAtBottomChange={onAtBottomChange}
                        onTotalHeightChanged={onTotalHeightChanged}
                        send={send}
                        setDraftText={setDraft}
                        getAnalysisMessage={getAnalysisMessage}
                        resolveVerdictByIdentity={!!activeSession.conversationId}
                        symbol={symbol}
                        interval={interval}
                        onChangeSymbol={onChangeSymbol}
                        getMark={getMarkForDist}
                        onChatLevels={handleCardLevels}
                        onToggleWatch={onToggleWatch}
                        pinnedMessageIds={pinnedMessageIds}
                        sessionId={activeId}
                        onLogProposedTrade={onLogProposedTrade}
                        onRejectProposedTrade={onRejectProposedTrade}
                        onUndoApproval={onUndoApproval}
                        onConfirmRiskChange={onConfirmRiskChange}
                        onDismissRiskChange={onDismissRiskChange}
                        onRevertRiskChange={onRevertRiskChange}
                        onConfirmAiSettingChange={onConfirmAiSettingChange}
                        onDismissAiSettingChange={onDismissAiSettingChange}
                        onRevertAiSettingChange={onRevertAiSettingChange}
                        trades={trades}
                        sessionGuard={sessionGuard}
                        onConfirmSettlementCorrection={onConfirmSettlementCorrection}
                        onDismissSettlementCorrection={onDismissSettlementCorrection}
                        onVoidSettlementCorrection={onVoidSettlementCorrection}
                        onConfirmTradeAction={onConfirmTradeAction}
                        onDismissTradeAction={onDismissTradeAction}
                        onConfirmStrategyActivation={onConfirmStrategyActivation}
                        onDismissStrategyActivation={onDismissStrategyActivation}
                        onRevertStrategyActivation={onRevertStrategyActivation}
                        onConfirmSessionPlan={onConfirmSessionPlan}
                        onDismissSessionPlan={onDismissSessionPlan}
                        onRevertSessionPlan={onRevertSessionPlan}
                        onConfirmRuleProposal={onConfirmRuleProposal}
                        onDismissRuleProposal={onDismissRuleProposal}
                        onRevertRuleProposal={onRevertRuleProposal}
                        planMode={activePlanMode}
                        onUnlockPlanMode={handleUnlockPlanMode}
                        onUndoCompact={undoCompact}
                    />
                )}
                </div>
            </div>
            <JumpToLatestFab
                visible={scrolledAway || entries.some(e => e.streaming)}
                running={entries.some(e => e.streaming)}
                onJump={jumpToLatest}
            />
            </div>

            <div className={isChatFocus ? 'mx-auto w-full max-w-[740px] px-6' : 'px-4'}>
                <TurnPlanPill sessionId={activeId} />
            </div>
            {!emptyCentered && composerNode}
            </>
            )}
            {showNewBot && (
                <NewBotDialog
                    open
                    onClose={() => setShowNewBot(false)}
                    providers={providers}
                    onCreate={draft => {
                        const bot: AgentBot = { ...draft, id: `bot-${Date.now()}`, createdAt: new Date().toISOString() };
                        saveBot(bot);
                        setShowNewBot(false);
                        openBotSession(bot.id);
                    }}
                />
            )}
        </div>
    );
};

export default React.memo(TradeChatPanel);
