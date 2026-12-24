/**
 * ChatComposer — the dock's composer, extracted from TradeChatPanel.
 * Props-only: the draft and the attach menu are the SHELL's state (they keep
 * their lifetime across session switches, as before) — only their setters ride
 * in as props. The model control is the shared `ModelChip` — one trigger that
 * names the provider, the model and the thinking tier, and one panel that edits
 * all three — so this file passes a value, a tier and their writers and nothing
 * else. The +
 * attach button (files + images + chart screenshot) and Full analysis behave
 * exactly as they did inline; the send button doubles as
 * Stop while a run is live.
 */

import type { RefreshModelsFn } from '../../../types/provider';
import React, { useEffect, useLayoutEffect, useMemo, useState, useSyncExternalStore } from 'react';
import {ArrowUpIcon, Brain, Camera, FileText, Plus, TriangleAlert, StopIcon, ChartBarIcon} from '../../shared/Icons';
import type { ProviderConfig } from '../../../types/provider';
import type { SymbolMeta } from '../../../services/analysis/MarketDataService';
import type { ChartInterval } from '../../../utils/chartIntervals';
import type { Attachment } from '../../../hooks/useChatAttachments';
import type { ReasoningEffort } from '../../../services/providers/reasoningControls';
import { formatModelDisplayName } from '../../../utils/providerUtils';
import { humanizeSkillTitle } from '../../../utils/uiFormatting';
import type { ContextRingUsage } from '../../../utils/uiFormatting';
import { getHarnessSettings, subscribeHarnessSettings } from '../../../utils/harnessSettings';
import { useEscapeClose } from '../../../hooks/useEscapeClose';
import { listSkillFiles } from '../../../services/learning/SkillFileService';
import { cachedSkillStatusRows, filterArchivedSkillRows } from '../../../services/learning/skillManage';
import { subscribeMemoryFilesChanged } from '../../../services/learning/MemoryFilesService';

import ModelChip from '../../shared/ModelChip';
import ChatAttachmentStrip from './ChatAttachmentStrip';
import ComposerWorkspaceRow from './ComposerWorkspaceRow';
import * as chatStore from '../../../services/trade/chatStore';
import * as composerInbox from '../../../services/trade/composerInboxStore';
import { isIncompleteSlashCommand, parseComposerRefs, SLASH_COMMAND_SUGGESTIONS } from '../../../utils/composerRefs';
import {
    IDLE_HISTORY_CURSOR,
    getPromptHistory,
    recordPromptHistory,
    removePromptHistory,
    stepPromptHistory,
    type PromptHistoryCursor,
} from '../../../services/trade/promptHistoryStore';
import type { OutboxFailedItem } from '../../../utils/composerQueueCore';
import {
    clearTurnRevert,
    getStagedTurnRevert,
    subscribeTurnRevert,
} from '../../../services/trade/turnRevertStore';
import ComposerQueueTray from './ComposerQueueTray';
import ConnectModelButton from './ConnectModelButton';
import QuickChoiceStrip, { type QuickChoiceOption } from './QuickChoiceStrip';

interface ChatComposerProps {
    /** Desk dock vs centered Chat focus view. */
    layoutMode?: 'desk' | 'chat';
    /** True when embedded inside `chat-reading-column` (already padded). */
    embedded?: boolean;
    /** The chart the chat talks about (workspace row + model picker). */
    symbol: string;
    symbols?: SymbolMeta[];
    onChangeSymbol?: (symbol: string) => void;
    interval: string;
    onChangeInterval?: (interval: ChartInterval) => void;
    isPanel: boolean;
    /** A send needs a ready provider (panels: at least 2 seats). */
    ready: boolean;
    /** A run is live — the send button is a Stop. */
    busy: boolean;
    draft: string;
    setDraft: React.Dispatch<React.SetStateAction<string>>;
    /** The runner's send — Enter, the scan chip and the send button. */
    send: (raw: string, retryOf?: string) => Promise<void>;
    runFullAnalysis: () => Promise<void>;
    /** Absent ⇒ the Full-analysis option is hidden (no pipeline attached). The
     *  button itself calls `runFullAnalysis`; this is read only for whether a
     *  pipeline exists at all. */
    onRunAnalysis?: (prompt: string, images: Array<{ name: string; dataURL: string }>) => Promise<void>;
    /** Stop the running pipeline as well as the chat turn. Aborting ONLY the
     *  chat controller (what this button used to do) left a Full analysis
     *  streaming — and spending — under a bubble that said it had stopped,
     *  because the pipeline never reads that controller. Absent ⇒ Stop keeps
     *  its old chat-only meaning. */
    onStopRun?: () => void;
    effort: ReasoningEffort;
    /** Writes the tier onto the active chat session — the row the Agents surface
     *  renders too, so one pick is both homes' pick. */
    changeEffort: (next: ReasoningEffort) => void;
    /** Visible explanation when the stored model pick went stale. */
    modelIssue: string | null;
    provider: ProviderConfig | null;
    selectedChatModel: string;
    /** Keeps the app-wide default AND binds the active session. */
    changeSoloModel: (value: string) => void;
    providers: ProviderConfig[];
    onRefreshModels?: RefreshModelsFn;
    attachments: Attachment[];
    removeAttachment: (id: string) => void;
    fileInputRef: React.MutableRefObject<HTMLInputElement | null>;
    attachFiles: (files: FileList | null) => void;
    showAttachMenu: boolean;
    setShowAttachMenu: React.Dispatch<React.SetStateAction<boolean>>;
    /** Captures the chart as the one image that never came off the picker. */
    captureChart: () => void;
    onCaptureChart?: () => string | null;
    /** So a "Try in chat" skill chip can drop its /slug in and refocus. */
    composerRef: React.RefObject<HTMLTextAreaElement | null>;
    /** Workspace-row readouts (panel seats + picker state). */
    panelCount: number;
    pickerOpen: boolean;
    onTogglePicker: () => void;
    botName: string | null;
    contextAt: number | null;
    /** Context-window usage ring summary + click handler for `/context`. */
    contextRing?: ContextRingUsage | null;
    onRunContext?: () => void;
    /** Optional override of installed skills for `/` autocomplete. */
    installedSkills?: Array<{ slug: string; name: string; description: string }>;
    /** Active session id (powers staged turn revert banner). */
    sessionId?: string;
    /** Optional inline structured quick-choice strip above the composer. */
    quickChoice?: { prompt: string; options: readonly QuickChoiceOption[]; onSelect: (opt: QuickChoiceOption) => void; onDismiss?: () => void } | null;
    /** Per-chat memory (`ChatSession.memoryOff`). Absent ⇒ the + menu shows no
     *  Memory row. `globallyOff` hides it like Claude does: there is nothing to
     *  turn off for one chat when Settings already turned it off for all. */
    chatMemory?: {
        off: boolean;
        /** The chat has a transcript — the choice is fixed. */
        locked: boolean;
        globallyOff: boolean;
        onToggle: () => void;
    };
}

/**
 * The amber "your pick is not answering" banner. Exported because the Chat
 * surface composer is a different component and must say the same thing in the
 * same words when the same stored model goes stale — one surface warning and
 * one silently answering from another model is the bug this splits.
 */
export const ModelFallbackBanner: React.FC<{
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
    layoutMode = 'desk', embedded = false, symbol, symbols, onChangeSymbol, interval, onChangeInterval, isPanel, ready, busy, draft, setDraft, send, runFullAnalysis, onRunAnalysis: _onRunAnalysis, onStopRun,
    effort, changeEffort, modelIssue, provider, selectedChatModel,
    changeSoloModel, providers, onRefreshModels, attachments, removeAttachment, fileInputRef,
    attachFiles, showAttachMenu, setShowAttachMenu, captureChart, onCaptureChart, composerRef,
    panelCount, pickerOpen, onTogglePicker, botName, contextAt, 
    contextRing = null, onRunContext, installedSkills, sessionId = '', quickChoice = null, chatMemory,
}) => {
    const harness = useSyncExternalStore(subscribeHarnessSettings, getHarnessSettings, getHarnessSettings);
    const queueDefault = harness.sendWhileRunning === 'queue';
    const [historyCursor, setHistoryCursor] = useState<PromptHistoryCursor>(IDLE_HISTORY_CURSOR);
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

    const dispatchSend = (raw: string): void => {
        const trimmed = raw.trim();
        if (!trimmed || attachments.some(a => a.loading)) return;
        // A staged rewind is NOT committed here. The turn runner's send is its
        // one consumer (turnRevertStore): committing here consumed the staged
        // row first, so the runner's trim never ran and the rewound turns stayed
        // in the transcript and in the model's history. A slash command or a
        // refused send that never reaches the runner leaves the rewind staged.
        recordPromptHistory(trimmed);
        setHistoryCursor(IDLE_HISTORY_CURSOR);
        void send(raw).catch(err => {
            removePromptHistory(trimmed);
            composerInbox.recordComposerSendFailure(
                trimmed,
                err instanceof Error ? err.message : 'Send failed',
                targetSid,
            );
        });
    };
    // The field is one line at rest and grows with the draft, up to a ceiling;
    // a fixed `min-h-[56px]` gave a one-line "what about now?" two lines of
    // empty card, which is most of what made the composer read as a panel.
    // `rows={1}` stays the SSR/first-paint height; this only replaces it after
    // a real measurement. The observer re-fits when the DOCK is dragged wider
    // or narrower — the height is a function of the current width, not only of
    // the draft, and a stale height after a resize is a tall empty box.
    useLayoutEffect(() => {
        const el = composerRef.current;
        if (!el) return;
        const fit = (): void => {
            el.style.height = 'auto';
            el.style.height = `${Math.min(Math.max(el.scrollHeight, 40), 160)}px`;
        };
        fit();
        const host = el.parentElement;
        if (!host || typeof ResizeObserver === 'undefined') return;
        let lastWidth = host.clientWidth;
        const observer = new ResizeObserver(entries => {
            const width = Math.round(entries[0]?.contentRect.width ?? 0);
            if (width === lastWidth) return;
            lastWidth = width;
            fit();
        });
        observer.observe(host);
        return () => observer.disconnect();
    }, [draft, composerRef]);

    // One shared ModelChip (components/shared/ModelChip.tsx), which is now also
    // the effort dial: the tier rides the trigger's label and is edited on the
    // slider in the same panel, so the Agents surface and this dock cannot end up
    // with a dial the other lacks — or a label that disagrees with the request.
    // Flat by owner ruling (2026-10-27). This block used to sit on a translucent
    // band (`bg-surface-panel/45`) closed off from the transcript by a hairline
    // (`border-t`). Both are gone: the coin row, the card and the note under it
    // now sit on the dock's own panel, and the card's frame is the only boundary
    // in the area — which is the point of the card existing at all.
    const isChatFocus = layoutMode === 'chat';
    const hasContent = draft.trim().length > 0 || attachments.length > 0;
    // Live `@` reference chips: the trader sees exactly what the turn will
    // focus on (@#D1, @4h, @skill:slug, @plan:id) before sending.
    const parsedRefs = parseComposerRefs(draft);
    const refChips = [...parsedRefs.refs.shapes, ...parsedRefs.refs.timeframes, ...parsedRefs.refs.skills.map(sk => `skill:${sk}`), ...parsedRefs.refs.plans.map(pl => `plan:${pl}`)];

    // Slash-command & skill autocomplete: surfaces when typing `/` without whitespace
    // (hides once an exact command/skill is typed or dismissed with Escape).
    const [skillsVersion, setSkillsVersion] = useState(0);
    useEffect(() => {
        if (installedSkills) return;
        return subscribeMemoryFilesChanged(() => setSkillsVersion(v => v + 1));
    }, [installedSkills]);
    const availableSkills = useMemo(() => {
        if (installedSkills) return installedSkills;
        void skillsVersion;
        const statuses = cachedSkillStatusRows();
        const rows = listSkillFiles().map(s => ({ slug: s.slug, name: s.name, description: s.description }));
        return filterArchivedSkillRows(rows, statuses);
    }, [installedSkills, skillsVersion]);

    const [slashDismissedFor, setSlashDismissedFor] = useState<string | null>(null);
    const trimmedLeading = draft.trimStart();
    const slashToken = /^\/([a-z0-9-]*)$/i.exec(trimmedLeading);
    const slashQuery = slashToken ? slashToken[1].toLowerCase() : '';
    const slashMatches = slashToken
        ? SLASH_COMMAND_SUGGESTIONS.filter(s =>
            s.command.startsWith(slashQuery) || s.description.toLowerCase().includes(slashQuery))
        : [];
    const skillMatches = slashToken
        ? availableSkills.filter(s =>
            s.slug.toLowerCase().includes(slashQuery)
            || humanizeSkillTitle(s.name, s.slug).toLowerCase().includes(slashQuery)
            || s.description.toLowerCase().includes(slashQuery))
        : [];
    const exactSlashMatch = slashToken
        ? SLASH_COMMAND_SUGGESTIONS.some(s => s.command === slashQuery)
            || availableSkills.some(s => s.slug.toLowerCase() === slashQuery)
        : false;
    const showSlashMenu = ready
        && (slashMatches.length > 0 || skillMatches.length > 0)
        && !exactSlashMatch
        && slashDismissedFor !== trimmedLeading;

    // Both the attach menu and the slash autocomplete popover own Escape.
    useEscapeClose(showAttachMenu, () => setShowAttachMenu(false));
    useEscapeClose(showSlashMenu, () => setSlashDismissedFor(trimmedLeading));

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
                if (attachments.some(a => a.loading)) return;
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
            {showSlashMenu && (
                <div
                    data-testid="slash-autocomplete-menu"
                    role="listbox"
                    aria-label="Slash commands and skills"
                    className="absolute bottom-full left-0 right-0 z-shield mb-1.5 max-h-64 overflow-y-auto custom-scrollbar rounded-card border border-hairline bg-surface-panel p-1 shadow-elevated"
                >
                    {slashMatches.length > 0 && (
                        <div>
                            <div className="px-2.5 py-1 text-ui-2xs font-semibold text-zinc-500">
                                Commands
                            </div>
                            {slashMatches.map(item => (
                                <button
                                    key={item.command}
                                    type="button"
                                    role="option"
                                    data-testid={`slash-option-${item.command}`}
                                    onClick={() => {
                                        // The space lets the trader type the request straight after.
                                        setDraft(`/${item.command} `);
                                        composerRef.current?.focus();
                                    }}
                                    className="flex w-full items-center justify-between gap-3 rounded-control px-2.5 py-1.5 text-left text-ui-dense transition-colors hover:bg-zinc-800"
                                >
                                    <span className="shrink-0 whitespace-nowrap font-figure font-medium text-zinc-100">{item.usage}</span>
                                    <span className="truncate text-ui-2xs text-zinc-500">{item.description}</span>
                                </button>
                            ))}
                        </div>
                    )}
                    {skillMatches.length > 0 && (
                        <div className={slashMatches.length > 0 ? 'mt-1 border-t border-hairline pt-1' : undefined}>
                            <div className="px-2.5 py-1 text-ui-2xs font-semibold text-zinc-500">
                                Skills
                            </div>
                            {skillMatches.map(skill => (
                                <button
                                    key={skill.slug}
                                    type="button"
                                    role="option"
                                    data-testid={`slash-skill-option-${skill.slug}`}
                                    onClick={() => {
                                        setDraft(`/${skill.slug} `);
                                        composerRef.current?.focus();
                                    }}
                                    className="flex w-full items-center justify-between gap-3 rounded-control px-2.5 py-1.5 text-left text-ui-dense transition-colors hover:bg-zinc-800"
                                >
                                    <span className="shrink-0 font-mono font-medium text-zinc-100">
                                        /{skill.slug}
                                    </span>
                                    <span className="min-w-0 flex-1 truncate text-ui-2xs text-zinc-400">
                                        {humanizeSkillTitle(skill.name, skill.slug)}
                                        {skill.description ? ` — ${skill.description}` : ''}
                                    </span>
                                </button>
                            ))}
                        </div>
                    )}
                </div>
            )}
            <textarea
                ref={composerRef}
                data-testid="composer-input"
                rows={1} aria-label="Message August"
                value={draft}
                disabled={!ready}
                onChange={ev => {
                    setDraft(ev.target.value);
                    if (historyCursor.index !== -1) setHistoryCursor(IDLE_HISTORY_CURSOR);
                }}
                onKeyDown={ev => {
                    // Shell-style ↑/↓ prompt history with unsent draft preservation
                    // when caret sits at the start (↑) or end (↓) and slash menu is closed.
                    if (!showSlashMenu && !ev.shiftKey && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
                        const ta = ev.currentTarget;
                        if (ev.key === 'ArrowUp' && ta.selectionStart === 0 && ta.selectionEnd === 0) {
                            const stepped = stepPromptHistory('up', historyCursor, draft, getPromptHistory());
                            if (stepped) {
                                ev.preventDefault();
                                setHistoryCursor(stepped.cursor);
                                setDraft(stepped.text);
                                return;
                            }
                        } else if (ev.key === 'ArrowDown' && historyCursor.index !== -1 && ta.selectionStart === draft.length && ta.selectionEnd === draft.length) {
                            const stepped = stepPromptHistory('down', historyCursor, draft, getPromptHistory());
                            if (stepped) {
                                ev.preventDefault();
                                setHistoryCursor(stepped.cursor);
                                setDraft(stepped.text);
                                return;
                            }
                        }
                    }
                    // Esc while a run is live aborts it (the keyboard twin of
                    // the Stop control) — and never wipes the draft.
                    if (ev.key === 'Escape' && busy) {
                        ev.preventDefault();
                        onStopRun?.();
                        chatStore.abortActive();
                        return;
                    }
                    if (ev.key === 'Enter' && !ev.shiftKey) {
                        ev.preventDefault();
                        // A command still waiting for its text (`/plan` with
                        // nothing after it) is never sent: Enter adds the space.
                        if (isIncompleteSlashCommand(draft)) {
                            setDraft(`${draft.trim()} `);
                            return;
                        }
                        // Respect the trader's Send-while-running default (Steer vs Queue);
                        // Alt+Enter always invokes the opposite action.
                        if (busy && draft.trim()) {
                            const shouldQueue = queueDefault ? !ev.altKey : ev.altKey;
                            const delivery = shouldQueue ? 'queue' : 'steer';
                            composerInbox.enqueueComposerInbox(draft, delivery, targetSid);
                            recordPromptHistory(draft);
                            setHistoryCursor(IDLE_HISTORY_CURSOR);
                            setDraft('');
                            return;
                        }
                        dispatchSend(draft);
                    }
                }}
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
                <div className="relative">
                    <button type="button" onClick={() => setShowAttachMenu(v => !v)} disabled={!ready}
                        title="Attach to this message" aria-label="Attach to this message" aria-expanded={showAttachMenu}
                        className="flex h-8 w-8 items-center justify-center rounded-full text-zinc-500 transition-colors hover:bg-zinc-800 hover:text-zinc-200 disabled:opacity-40">
                        <Plus className="h-[18px] w-[18px]" aria-hidden="true" />
                    </button>
                    {showAttachMenu && (
                        <>
                            {/* z-shield for backdrop and panel alike (panel
                                renders after, so it paints above): inside the
                                dock's stacking context the rung only has to sit
                                above the composer content while still being ONE
                                rung for every click-outside backdrop — see
                                index.css --z-shield. */}
                            <div className="fixed inset-0 z-shield" aria-hidden onClick={() => setShowAttachMenu(false)} />
                            <div className="motion-popover-in absolute bottom-10 left-0 z-shield w-52 rounded-card border border-hairline bg-surface-panel p-1 shadow-elevated" data-testid="attach-menu">
                                <button type="button" onClick={() => { setShowAttachMenu(false); fileInputRef.current?.click(); }}
                                    className="flex w-full items-center gap-2.5 rounded-control px-2.5 py-2 text-left text-ui-dense text-zinc-300 transition-colors hover:bg-zinc-800 hover:text-zinc-100">
                                    <FileText className="h-3.5 w-3.5 text-zinc-500" aria-hidden="true" /> Upload files &amp; images
                                </button>
                                <button type="button" onClick={() => { setShowAttachMenu(false); captureChart(); }}
                                    disabled={!onCaptureChart} title={onCaptureChart ? undefined : 'Chart not ready'}
                                    className="flex w-full items-center gap-2.5 rounded-control px-2.5 py-2 text-left text-ui-dense text-zinc-300 transition-colors hover:bg-zinc-800 hover:text-zinc-100 disabled:opacity-40">
                                    <Camera className="h-3.5 w-3.5 text-zinc-500" aria-hidden="true" /> Screenshot chart
                                </button>
                                {chatMemory && !chatMemory.globallyOff && (
                                    <button type="button" role="switch" data-testid="composer-memory-toggle"
                                        aria-label="Memory for this chat"
                                        aria-checked={!chatMemory.off}
                                        disabled={chatMemory.locked}
                                        onClick={() => { chatMemory.onToggle(); }}
                                        title={chatMemory.locked
                                            ? `Memory is ${chatMemory.off ? 'off' : 'on'} for this chat — it is set before the first message. Start a new chat to change it.`
                                            : chatMemory.off
                                                ? 'Memory is off for this chat: nothing is read from or saved to memory. Turn it back on before you send.'
                                                : 'Turn memory off for this chat only: nothing is read from or saved to memory. Set before the first message.'}
                                        className="flex w-full items-center gap-2.5 rounded-control px-2.5 py-2 text-left text-ui-dense text-zinc-300 transition-colors hover:bg-zinc-800 hover:text-zinc-100 disabled:opacity-40">
                                        <Brain className="h-3.5 w-3.5 text-zinc-500" aria-hidden="true" />
                                        <span className="flex-1">Memory</span>
                                        <span className="font-figure text-ui-2xs text-zinc-500">{chatMemory.off ? 'off' : 'on'}</span>
                                    </button>
                                )}
                                <div aria-hidden="true" className="my-1 border-t border-hairline" />
                                <button type="button" data-testid="composer-full-analysis"
                                        onClick={() => { setShowAttachMenu(false); void runFullAnalysis(); }}
                                        disabled={busy || !draft.trim() || attachments.some(a => a.loading)}
                                        title={draft.trim()
                                            ? 'Run the full analysis (live market data + tools + trade plan) on this request'
                                            : 'Type a request to run the full analysis'}
                                        className="flex w-full items-center gap-2.5 rounded-control px-2.5 py-2 text-left text-ui-dense text-zinc-300 transition-colors hover:bg-zinc-800 hover:text-zinc-100 disabled:opacity-40">
                                        <ChartBarIcon className="h-3.5 w-3.5 text-zinc-500" aria-hidden="true" /> Full analysis
                                    </button>
                            </div>
                        </>
                    )}
                </div>
                {chatMemory?.off && !chatMemory.globallyOff && (
                    <span data-testid="composer-memory-off-pill"
                        title="Memory is off for this chat: nothing is read from or saved to memory, and past chats are not searched."
                        className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full border border-hairline px-2.5 font-figure text-ui-2xs text-zinc-400">
                        <Brain className="h-3 w-3" aria-hidden="true" /><span className="line-through">memory</span>
                    </span>
                )}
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
                    {contextRing && contextRing.pctUsed >= 5 && (
                        <button
                            type="button"
                            onClick={() => onRunContext?.()}
                            data-testid="composer-context-ring"
                            title={contextRing.tooltip}
                            aria-label={contextRing.tooltip}
                            className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full transition-colors hover:bg-zinc-800"
                        >
                            <svg className="h-[14px] w-[14px] -rotate-90" viewBox="0 0 16 16" aria-hidden="true">
                                <circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeWidth="1.75" className="text-zinc-700" />
                                <circle
                                    cx="8"
                                    cy="8"
                                    r="6"
                                    fill="none"
                                    stroke="currentColor"
                                    strokeWidth="1.75"
                                    strokeLinecap="round"
                                    strokeDasharray={contextRing.circumference}
                                    strokeDashoffset={contextRing.dashOffset}
                                    className={contextRing.pctUsed >= 85 ? 'text-zinc-100' : 'text-zinc-400'}
                                />
                            </svg>
                        </button>
                    )}
                    {!isPanel && (
                        provider ? <ModelChip providers={providers} value={selectedChatModel} onChange={changeSoloModel}
                            onRefreshModels={onRefreshModels} issue={modelIssue} fallbackLabel={provider.name}
                            effort={effort} onEffortChange={changeEffort} compact={!isChatFocus} /> : <ConnectModelButton />)}
                    <button
                        type="button"
                        onClick={() => {
                            if (!busy) { dispatchSend(draft); return; }
                            onStopRun?.();
                            chatStore.abortActive();
                        }}
                        disabled={(!ready || attachments.some(a => a.loading)) && !busy}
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
