/**
 * The message box in the Trade chat. The draft and the open menu live in TradeChatPanel, so they survive a change of
 * chat.
 */

import React, { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import type { Attachment } from '../../../hooks/useChatAttachments';
import type { SymbolMeta } from '../../../services/analysis/MarketDataService';
import type { ReasoningEffort } from '../../../services/providers/reasoningControls';
import * as chatStore from '../../../services/trade/chatStore';
import * as composerInbox from '../../../services/trade/composerInboxStore';
import { removePromptHistory } from '../../../services/trade/promptHistoryStore';
import { clearTurnRevert, getStagedTurnRevert, subscribeTurnRevert } from '../../../services/trade/turnRevertStore';
import type { ProviderConfig, RefreshModelsFn } from '../../../types/provider';
import type { ChartInterval } from '../../../utils/chartIntervals';
import type { OutboxFailedItem } from '../../../utils/composerQueueCore';
import { isIncompleteSlashCommand, parseComposerRefs } from '../../../utils/composerRefs';
import { getHarnessSettings, subscribeHarnessSettings } from '../../../utils/harnessSettings';
import { formatModelDisplayName } from '../../../utils/providerUtils';
import type { ContextRingUsage } from '../../../utils/uiFormatting';
import { ArrowUpIcon, StopIcon, TriangleAlert } from '../../shared/Icons';
import ModelChip from '../../shared/ModelChip';
import { AttachMenu, MemoryOffPill, type ChatMemorySwitch } from '../composer/AttachMenu';
import { ContextRing } from '../composer/ContextRing';
import { SlashMenu, useSlashMenu, type SlashSkill } from '../composer/SlashMenu';
import { useFitHeight } from '../composer/useFitHeight';
import { usePromptHistory } from '../composer/usePromptHistory';
import ChatAttachmentStrip from './ChatAttachmentStrip';
import ComposerQueueTray from './ComposerQueueTray';
import ComposerWorkspaceRow from './ComposerWorkspaceRow';
import ConnectModelButton from './ConnectModelButton';
import QuickChoiceStrip, { type QuickChoiceOption } from './QuickChoiceStrip';

interface ChatComposerProps {
    layoutMode?: 'desk' | 'chat';
    /** The column around it already has side padding. */
    embedded?: boolean;
    /** The coin on the chart, which the chat is about. */
    symbol: string;
    symbols?: SymbolMeta[];
    onChangeSymbol?: (symbol: string) => void;
    interval: string;
    onChangeInterval?: (interval: ChartInterval) => void;
    isPanel: boolean;
    /** A model is connected. A panel needs two. */
    ready: boolean;
    /** A run is going, so the send button is a Stop button. */
    busy: boolean;
    draft: string;
    setDraft: React.Dispatch<React.SetStateAction<string>>;
    send: (raw: string, retryOf?: string) => Promise<void>;
    runFullAnalysis: () => Promise<void>;
    /** Also stops a full analysis, which the chat's own stop does not reach. */
    onStopRun?: () => void;
    effort: ReasoningEffort;
    /** Saved with the chat. */
    changeEffort: (next: ReasoningEffort) => void;
    /** Why the picked model cannot answer. */
    modelIssue: string | null;
    provider: ProviderConfig | null;
    selectedChatModel: string;
    /** For this chat, and the default for new ones. */
    changeSoloModel: (value: string) => void;
    providers: ProviderConfig[];
    onRefreshModels?: RefreshModelsFn;
    attachments: Attachment[];
    removeAttachment: (id: string) => void;
    fileInputRef: React.MutableRefObject<HTMLInputElement | null>;
    attachFiles: (files: FileList | null) => void;
    showAttachMenu: boolean;
    setShowAttachMenu: React.Dispatch<React.SetStateAction<boolean>>;
    captureChart: () => void;
    onCaptureChart?: () => string | null;
    composerRef: React.RefObject<HTMLTextAreaElement | null>;
    /** How many models answer together. */
    panelCount: number;
    pickerOpen: boolean;
    onTogglePicker: () => void;
    botName: string | null;
    contextAt: number | null;
    contextRing?: ContextRingUsage | null;
    onRunContext?: () => void;
    /** For tests. */
    installedSkills?: SlashSkill[];
    sessionId?: string;
    /** Buttons that answer the model's last question. */
    quickChoice?: { prompt: string; options: readonly QuickChoiceOption[]; onSelect: (opt: QuickChoiceOption) => void; onDismiss?: () => void } | null;
    chatMemory?: ChatMemorySwitch;
}

const ModelFallbackBanner: React.FC<{
    modelIssue: string | null;
    provider: ProviderConfig | null;
}> = ({ modelIssue, provider }) => (
    modelIssue && provider ? (
        <div className="mb-1.5 flex items-start gap-1.5 rounded-control border border-hairline bg-zinc-800 px-2.5 py-1.5 text-ui-dense leading-4 text-zinc-300" data-testid="model-fallback-warning" role="status">
            <TriangleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span className="min-w-0 flex-1">
                {modelIssue} Answering with <strong className="font-semibold">{provider.name} · {formatModelDisplayName(provider.selectedModel)}</strong> — re-pick a model in the dropdown.
            </span>
        </div>
    ) : null
);

const ChatComposer: React.FC<ChatComposerProps> = ({
    layoutMode = 'desk', embedded = false, symbol, symbols, onChangeSymbol, interval, onChangeInterval, isPanel, ready, busy, draft, setDraft, send, runFullAnalysis, onStopRun,
    effort, changeEffort, modelIssue, provider, selectedChatModel,
    changeSoloModel, providers, onRefreshModels, attachments, removeAttachment, fileInputRef,
    attachFiles, showAttachMenu, setShowAttachMenu, captureChart, onCaptureChart, composerRef,
    panelCount, pickerOpen, onTogglePicker, botName, contextAt, 
    contextRing = null, onRunContext, installedSkills, sessionId = '', quickChoice = null, chatMemory,
}) => {
    const harness = useSyncExternalStore(subscribeHarnessSettings, getHarnessSettings, getHarnessSettings);
    const queueDefault = harness.sendWhileRunning === 'queue';
    const targetSid = sessionId || undefined;
    const inboxState = useSyncExternalStore(
        composerInbox.subscribeComposerInbox,
        () => composerInbox.getComposerInbox(targetSid),
        () => composerInbox.getComposerInbox(targetSid),
    );
    const [revertTick, setRevertTick] = useState(0);
    useEffect(() => subscribeTurnRevert(() => setRevertTick(t => t + 1)), []);
    const stagedRevert = useMemo(() => {
        void revertTick;
        return sessionId ? getStagedTurnRevert(sessionId) : null;
    }, [sessionId, revertTick]);

    const loading = attachments.some(a => a.loading);
    const history = usePromptHistory(draft, setDraft);
    const dispatchSend = (raw: string): void => {
        const trimmed = raw.trim();
        if (!trimmed || loading) return;
        // A staged rewind stays staged here: the chat runner's `send` applies it.
        history.record(trimmed);
        void send(raw).catch(err => {
            removePromptHistory(trimmed);
            composerInbox.recordComposerSendFailure(
                trimmed,
                err instanceof Error ? err.message : 'Send failed',
                targetSid,
            );
        });
    };

    useFitHeight(composerRef, draft);

    const isChatFocus = layoutMode === 'chat';
    const hasContent = draft.trim().length > 0 || attachments.length > 0;
    // The @ references found in the draft, shown before it is sent.
    const { refs } = parseComposerRefs(draft);
    const refChips = [
        ...refs.shapes,
        ...refs.timeframes,
        ...refs.skills.map(slug => `skill:${slug}`),
        ...refs.plans.map(id => `plan:${id}`),
    ];
    const slash = useSlashMenu(draft, ready, installedSkills);
    const stop = (): void => {
        onStopRun?.();
        chatStore.abortActive();
    };

    const handleKeyDown = (ev: React.KeyboardEvent<HTMLTextAreaElement>): void => {
        if (!slash.open && history.handleKey(ev)) return;
        if (ev.key === 'Escape' && busy) {
            ev.preventDefault();
            stop();
            return;
        }
        if (ev.key !== 'Enter' || ev.shiftKey) return;
        ev.preventDefault();
        // A command that still needs its text, such as `/plan`, is not sent. Enter only adds the space.
        if (isIncompleteSlashCommand(draft)) {
            setDraft(`${draft.trim()} `);
            return;
        }
        if (busy && draft.trim()) {
            // Alt+Enter does the opposite of the setting.
            const delivery = queueDefault !== ev.altKey ? 'queue' : 'steer';
            composerInbox.enqueueComposerInbox(draft, delivery, targetSid);
            history.record(draft);
            setDraft('');
            return;
        }
        dispatchSend(draft);
    };

    return (
    <div className={isChatFocus ? (embedded ? 'mx-auto w-full max-w-[740px] shrink-0 pb-5 pt-2' : 'mx-auto w-full max-w-[740px] shrink-0 px-6 pb-5 pt-2') : 'shrink-0 px-4 pb-3.5 pt-2'}>
        <ModelFallbackBanner modelIssue={modelIssue} provider={provider} />
        {attachments.length > 0 && (
            <ChatAttachmentStrip attachments={attachments} onRemove={removeAttachment} />
        )}
        {quickChoice && (
            <QuickChoiceStrip
                prompt={quickChoice.prompt}
                options={quickChoice.options}
                onSelect={quickChoice.onSelect}
                onDismiss={quickChoice.onDismiss}
            />
        )}
        <ComposerQueueTray
            items={inboxState.items}
            lastRemoved={inboxState.lastRemoved}
            failedOutbox={inboxState.failedOutbox}
            stagedRevert={stagedRevert}
            onEditItem={item => {
                setDraft(item.text);
                composerInbox.removeComposerInbox(item.id, targetSid);
                composerRef.current?.focus();
            }}
            onChangeDelivery={(id, delivery) => composerInbox.setComposerInboxDelivery(id, delivery, targetSid)}
            onReorder={(id, delta) => composerInbox.reorderComposerInbox(id, delta, targetSid)}
            onRemove={id => composerInbox.removeComposerInbox(id, targetSid)}
            onUndoRemove={() => composerInbox.undoRemoveComposerInbox(targetSid)}
            onRetryFailed={(item: OutboxFailedItem) => {
                if (loading) return;
                composerInbox.dismissComposerSendFailure(item.id, targetSid);
                dispatchSend(item.text);
            }}
            onRestoreFailed={(item: OutboxFailedItem) => {
                composerInbox.dismissComposerSendFailure(item.id, targetSid);
                setDraft(item.text);
                composerRef.current?.focus();
            }}
            onDismissFailed={id => composerInbox.dismissComposerSendFailure(id, targetSid)}
            onUndoRevert={() => {
                if (sessionId) clearTurnRevert(sessionId);
            }}
        />
        <div className="relative rounded-composer border border-hairline bg-surface-panel px-2 pb-2 pt-2.5 transition-colors duration-150 focus-within:border-line">
            {slash.open && (
                <SlashMenu commands={slash.commands} skills={slash.skills} onPick={name => {
                    // The space lets the trader type the request straight after.
                    setDraft(`/${name} `);
                    composerRef.current?.focus();
                }} />
            )}
            <textarea
                ref={composerRef}
                data-testid="composer-input"
                rows={1} aria-label="Message August"
                value={draft}
                disabled={!ready}
                onChange={ev => {
                    setDraft(ev.target.value);
                    history.reset();
                }}
                onKeyDown={handleKeyDown}
                placeholder={ready ? (isChatFocus ? 'Write a message…' : 'Ask about the chart or a plan…') : isPanel ? 'Add at least 2 panel models above' : 'Connect a model to start asking'}
                className="max-h-40 min-h-[38px] w-full resize-none overflow-y-auto bg-transparent px-2.5 py-0.5 text-ui-base leading-7 text-zinc-100 placeholder:text-zinc-500 focus:outline-none disabled:opacity-50"
            />
            {refChips.length > 0 && (
                <div data-testid="composer-ref-chips" className="mt-1 flex flex-wrap items-center gap-1 px-2.5">
                    {refChips.map(chip => (
                        <span key={chip} className="rounded-badge border border-hairline bg-zinc-800 px-1.5 py-0.5 font-figure text-ui-2xs text-zinc-300">
                            @{chip}
                        </span>
                    ))}
                </div>
            )}
            {busy && (
                <p data-testid="steering-hint" className="mt-0.5 px-2.5 text-ui-xs text-zinc-600">
                    {queueDefault ? 'Enter: queue · Alt+Enter: steer' : 'Enter: steer · Alt+Enter: queue'}
                </p>
            )}
            <div className="mt-1 flex flex-nowrap items-center gap-1">
                <input type="file" multiple accept="image/*,.md,.txt,.csv,.json" ref={fileInputRef} className="hidden"
                    onChange={ev => { attachFiles(ev.target.files); ev.target.value = ''; }} />
                <AttachMenu
                    ready={ready}
                    open={showAttachMenu}
                    setOpen={setShowAttachMenu}
                    onPickFiles={() => fileInputRef.current?.click()}
                    canCapture={!!onCaptureChart}
                    onCaptureChart={captureChart}
                    chatMemory={chatMemory}
                    hasText={!!draft.trim()}
                    canAnalyze={!busy && !!draft.trim() && !loading}
                    onFullAnalysis={() => void runFullAnalysis()}
                />
                {chatMemory?.off && !chatMemory.globallyOff && <MemoryOffPill />}
                <ComposerWorkspaceRow
                    symbol={symbol}
                    symbols={symbols}
                    onChangeSymbol={onChangeSymbol}
                    interval={interval}
                    onChangeInterval={onChangeInterval}
                    isPanel={isPanel}
                    panelCount={panelCount}
                    pickerOpen={pickerOpen}
                    onTogglePicker={onTogglePicker}
                    botName={botName}
                    contextAt={contextAt}
                    marketChips={isChatFocus}
                />
                <div className="ml-auto flex min-w-0 shrink items-center justify-end gap-1" data-testid="composer-model-and-send">
                    {contextRing && contextRing.pctUsed >= 5 && <ContextRing usage={contextRing} onOpen={() => onRunContext?.()} />}
                    {!isPanel && (
                        provider ? <ModelChip providers={providers} value={selectedChatModel} onChange={changeSoloModel}
                            onRefreshModels={onRefreshModels} issue={modelIssue} fallbackLabel={provider.name}
                            effort={effort} onEffortChange={changeEffort} compact={!isChatFocus} /> : <ConnectModelButton />)}
                    <button
                        type="button"
                        onClick={() => (busy ? stop() : dispatchSend(draft))}
                        disabled={(!ready || loading) && !busy}
                        aria-label={busy ? 'Stop' : 'Send'}
                        className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-full transition-colors disabled:opacity-35 ${
                            busy
                                ? 'bg-zinc-100 text-zinc-950 hover:bg-white'
                                : ready && hasContent
                                    ? 'bg-zinc-100 text-zinc-950 hover:bg-white'
                                    : 'bg-zinc-700 text-zinc-400'
                        }`}
                    >
                        {busy ? <StopIcon className="h-3 w-3" fill="currentColor" /> : <ArrowUpIcon className="h-4 w-4" strokeWidth={2.25} aria-hidden="true" />}
                    </button>
                </div>
            </div>
        </div>
    </div>
    );
};

export default React.memo(ChatComposer);
