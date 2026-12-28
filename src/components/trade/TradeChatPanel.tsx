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
import { useChatAttachments } from '../../hooks/useChatAttachments';
import { useQueuedFollowUp } from '../../hooks/useQueuedFollowUp';
import { useSessionGuardVerdict } from '../../hooks/useSessionGuard';
import { saveBot, type AgentBot } from '../../services/agents/agentRoster';
import { wasOpenedByAgent } from '../../services/infrastructure/agentChartSink';
import type { ReasoningEffort } from '../../services/providers/reasoningControls';
import { deleteSessionDrawings } from '../../services/trade/chartDrawings';
import * as chatStore from '../../services/trade/chatStore';
import { isWorkspaceOpening } from '../../services/trade/workspaceOpening';
import type { ChartInterval } from '../../utils/chartIntervals';
import { formatQuotedSelection } from '../../utils/selectionQuoteCore';
import NewBotDialog from '../chat/NewBotDialog';
import JumpToLatestFab from '../shared/JumpToLatestFab';
import ModelPicker from '../shared/ModelPicker';
import ChatPanelHeader from './chatPanel/ChatPanelHeader';
import type { TradeChatPanelProps } from './chatPanel/chatPanelProps';
import ChatPanelWelcome from './chatPanel/ChatPanelWelcome';
import MarketReadRow from './chatPanel/MarketReadRow';
import { undoCompact } from './chatPanel/slashCommands';
import { useChartLink } from './chatPanel/useChartLink';
import { useChatModel } from './chatPanel/useChatModel';
import { useChatRows } from './chatPanel/useChatRows';
import { useContextRing } from './chatPanel/useContextRing';
import { useHarnessWakes } from './chatPanel/useHarnessWakes';
import { useComposerEvents, useDeskRequests } from './chatPanel/usePanelEvents';
import { useQuickChoice } from './chatPanel/useQuickChoice';
import { useSeatPrompt } from './chatPanel/useSeatPrompt';
import { useTranscriptFollow } from './chatPanel/useTranscriptFollow';
import { useTurnRunner } from './chatPanel/useTurnRunner';
import ChatComposer from './panels/ChatComposer';
import ChatTranscriptList from './panels/ChatTranscriptList';
import PanelSeatEditor from './panels/PanelSeatEditor';
import SelectionQuoteBar from './panels/SelectionQuoteBar';
import TurnPlanPill, { useClearTurnPlanOnSettle } from './TurnPlanPill';

/** For tests. */
export { __clearProposalStateForTests } from '../../services/trade/proposalDisposition';

const TradeChatPanel: React.FC<TradeChatPanelProps> = ({
    memoryEnabled: globalMemoryEnabled, strategiesEnabled, layoutMode = 'desk', paneVisible = true, leadingChrome,
    symbol, symbols, onChangeSymbol, interval, onChangeInterval,
    providers, selectedChatModel, onSelectChatModel, onRefreshModels,
    chartLevels, chartDrawings, modelDrawings, addModelDrawings, clearModelDrawings, clearAllDrawings,
    onCaptureChart, getChartSnapshot, onChatLevelsChange, onPlanPresented,
    trades = [], onRunAnalysis, onAnalysisError, onStopRun, getAnalysisMessage, pinnedMessageIds,
    bots = [], groups = [], renderGroupSurface, onNewGroup, onNewChat,
    botThreadRows, conversationRows, activeConversationId,
    onBotTurnCommit, onSoloTurnCommit, onSyncConversation, onParkConversationRows, registerScrollToMessage,
    onToggleCollapsed, expanded, onToggleExpanded, onToggleUtilityRail, utilityRailOpen,
    ...cardActions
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

    const { canonicalRows, entries, busy } = useChatRows(snap, activeSession, {
        isBotChat: !!boundBot, botThreadRows, conversationRows, activeConversationId,
    });
    // The plan checklist belongs to one answer.
    useClearTurnPlanOnSettle(activeId, busy);

    const { getMark, showCardLevels } = useChartLink(getChartSnapshot, onChatLevelsChange);

    const { provider, modelIssue, configForSeat } = useChatModel(providers, selectedChatModel, activeSession, boundBot);
    const { systemPromptFor, getIndexDeltaNote } = useSeatPrompt({ activeId, symbol, provider, trades, memoryEnabled, strategiesEnabled });

    /** What the model is told is on the chart: the trader's drawings and its own. */
    const allDrawings = useMemo(
        () => [...(chartDrawings ?? []), ...(modelDrawings ?? [])],
        [chartDrawings, modelDrawings],
    );

    const systemPrompt = useCallback((): string => systemPromptFor(boundBot), [systemPromptFor, boundBot]);
    const { send, runFullAnalysis, runHarnessTurn } = useTurnRunner({
        symbol, interval, memoryEnabled, effort, selectedChatModel, provider, configForSeat,
        chartLevels, allDrawings, trades, getChartSnapshot, captureChartPng: onCaptureChart,
        systemPromptFor, getIndexDeltaNote, bots, activeId, sessions,
        botThreadRows, conversationRows, activeConversationId,
        draft, setDraft, attachments, attachedImages, clearAttachments, setContextAt,
        addModelDrawings, clearModelDrawings, clearAllDrawings, onPlanPresented,
        onBotTurnCommit, onSoloTurnCommit, onSyncConversation, onParkConversationRows, onRunAnalysis, onAnalysisError,
    }, { session: activeSession, entries, canonicalRows, modelDrawings, systemPrompt });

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
            {!isChatFocus && <MarketReadRow symbol={symbol} interval={interval as ChartInterval} />}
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
                        {...cardActions}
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
                        getMark={getMark}
                        onChatLevels={showCardLevels}
                        pinnedMessageIds={pinnedMessageIds}
                        sessionId={activeId}
                        trades={trades}
                        sessionGuard={sessionGuard}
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
