/**
 * The Chart AI dock's chat runner: what happens between pressing send and a settled answer.
 *
 * `send` answers a message, solo or as a panel, and also retries one. `runFullAnalysis` starts the
 * ensemble. `runHarnessTurn` lets the model speak about an event the app noticed. `runAgentChartTool`
 * runs one chart tool for an outside agent.
 *
 * It holds no React state: chats live in `chatStore`, so a run keeps going when the panel unmounts.
 * The parts are in `chatTurn/`: the chart context, the recalled evidence, one seat's turn, the panel
 * room and what is learned afterwards.
 */

import type { ChatMessage } from '../providers/GenericProviderService';
import { userContentWithImage } from './userContentWithImage';
import { PLAN_MODE_MANDATE } from '../../utils/toolKinds';
import { settleDockEntry } from '../../utils/rowSettlement';
import { FULL_ANALYSIS_MANDATE, shouldRequireTools } from './chatSurface/grounding';
import { composeUserTurnMessage } from './tradeChatContext';
import { DEFAULT_MAX_HISTORY_IMAGES, pruneHistoryImages } from '../providers/shortenChat/historyImages';
import { executePanelTool } from './panelToolExecutor';
import { getSkill, listSkillFiles } from '../learning/skills/skillFiles';
import { cachedSkillStatusRows, touchSkillUsage } from '../learning/skills/skillStatus';
import { parseComposerRefs, focusLineForRefs, parseSlashSkillInvocation } from '../../utils/composerRefs';
import { recordBotTurnOutcome } from '../agents/botLearning';
import { sanitizeErrorText } from '../../utils/runStatus';
import { getActiveUsername } from '../../utils/activeUser';
import { titleFromMessage } from './chatSessions';
import { entriesForSession } from './chatThread';
import { savedIdsOf } from '../../utils/agentThreads';
import { savedMessages } from './savedChats';
import * as chatStore from './chatStore';
import type { LiveEntry, LiveSession } from './chatStore';
import type { DeskToolCall, DeskToolResult } from '../analysis/deskTools/types';
import { startEntryMirror } from './chatTurnMirror';
import { panelSeats } from './chatPanel';
import { formatModelDisplayName } from '../../utils/providerUtils';
import type { Attachment, SendOptions } from '../../hooks/useChatAttachments';
import { noteTraderTurn } from '../learning/featureUsage';
import { prepareStableSystemPrompt } from './systemPrefixCore';
import { holdQueued } from './queuedFollowUp';
import { commitTurnRevert, splitAtRevert, stageTurnRevert } from './turnRevertStore';
import { buildContextBlock } from './chatTurn/chartContext';
import { maybeReviewSessions, suggestSessionTitle } from './chatTurn/afterTurn';
import { newId, workedMsFor } from './chatTurn/entryClock';
import { panelToolDepsFor, runSeatTurn, turnEffortFor } from './chatTurn/seatTurn';
import { buildTurnEvidence } from './chatTurn/turnEvidence';
import { runPanelRoom } from './chatTurn/panelRoom';
import type { ChatTurnRunnerDeps } from './chatTurn/runnerDeps';

/** The most characters of one attached text file sent to the model. */
const MAX_FILE_CHARS = 200_000;

interface ChatTurnRunner {
    send: (raw: string, retryOf?: string, opts?: SendOptions) => Promise<void>;
    runFullAnalysis: () => Promise<void>;
    runHarnessTurn: (signalText: string, fullAnalysis?: boolean) => Promise<void>;
    /** Run one chart, watch or plan-card tool for an outside agent, on a row that names the agent. */
    runAgentChartTool: (call: DeskToolCall, agent: string) => Promise<DeskToolResult>;
}

/** The event in a harness signal: its first sentence, without tags. The rest is instructions to the
 *  model and must not reach the transcript. */
const harnessNoticeLine = (signalText: string): string => {
    const firstLine = signalText.split('\n')[0]
        .replace(/^harness note \(this app, not the trader\):\s*/i, '')
        .replace(/^\[[^\]]*\]\s*/, '')
        .replace(/^⚡\s*/, '')
        .trim();
    const cut = firstLine.indexOf('. ');
    const sentence = cut === -1 ? firstLine : firstLine.slice(0, cut + 1);
    return sentence.trim();
};

export const createChatTurnRunner = (deps: ChatTurnRunnerDeps): ChatTurnRunner => {
    const {
        symbol, interval, effort, selectedChatModel, allDrawings, trades, getChartSnapshot,
        provider, configForSeat, systemPromptFor, bots, activeId, draft, sessions,
        botThreadRows, conversationRows, activeConversationId,
        attachments, attachedImages, clearAttachments, setDraft,
        onBotTurnCommit, onSoloTurnCommit, onSyncConversation, onParkConversationRows, onRunAnalysis, onAnalysisError,
    } = deps;

    const turnEffort = turnEffortFor(deps);

    const mutate = (id: string, fn: (s: LiveSession) => LiveSession): void => {
        chatStore.mutate(id, fn);
    };

    // Starting a run, or stopping one, keeps queued messages waiting. Ending is by owner: a queued run
    // may already have taken this chat's slot.
    const beginRun = (sid: string, run: AbortController): void => { holdQueued(sid); chatStore.beginRun(sid, run); };
    const endRunOwned = (sid: string, run: AbortController): void => { if (run.signal.aborted) holdQueued(sid); chatStore.endRunOwned(sid, run); };

    /** Send a message. `retryOf` is an earlier user row to answer again: its old answers are dropped and
     *  the same text and image go out with fresh context. */
    const send = async (raw: string, retryOf?: string, { fullAnalysis = false, held, onUnsent }: SendOptions = {}): Promise<void> => {
        // Answering the app's own message shows that feature is useful.
        if (!retryOf) noteTraderTurn();
        // Read the store, not the render: a double-click sends twice in one React tick, and the second must
        // see the first one running.
        const live = chatStore.getSnapshot();
        const sid = live.activeId;
        const session0 = live.sessions.find(s => s.id === sid);
        if (!session0) return;
        const retryEntry = retryOf
            ? session0.entries.find(e => e.id === retryOf && e.role === 'user')
            : undefined;
        if (retryOf && !retryEntry) return;
        // References such as @#D1, @4h, @skill:slug and @plan:id leave the visible text and reach the model
        // as a focus line.
        const parsedInput = retryEntry ? null : parseComposerRefs(raw);
        const allInstalledSkills = listSkillFiles();
        const skillStatuses = cachedSkillStatusRows();
        const slashSkillInv = retryEntry
            ? null
            : parseSlashSkillInvocation(
                parsedInput?.cleaned ?? raw,
                allInstalledSkills
                    .filter(sk => skillStatuses[sk.slug]?.status !== 'archived')
                    .map(sk => sk.slug),
            );
        const invokedSkill = slashSkillInv ? getSkill(slashSkillInv.slug) : null;
        if (invokedSkill) {
            void touchSkillUsage(invokedSkill.slug).catch(() => { /* best-effort */ });
        }
        const initialViewedSkills = invokedSkill
            ? [{ slug: invokedSkill.slug, body: invokedSkill.body, version: invokedSkill.version }]
            : undefined;
        const invokedSkillBlock = invokedSkill
            ? `[INVOKED PLAYBOOK — /${invokedSkill.slug} (${invokedSkill.name}, v${invokedSkill.version}) — loaded deterministically by slash trigger]\n${invokedSkill.body}`
            : '';
        const visibleUserText = retryEntry
            ? (retryEntry.text === '(chart screenshot)' ? '' : retryEntry.text.trim())
            : (parsedInput?.cleaned.trim() || raw.trim());
        const text = visibleUserText;
        const modelQuestionText = invokedSkill
            ? (slashSkillInv?.rest || `Apply /${invokedSkill.slug} to ${symbol} ${interval}.`)
            : text;
        const requireTools = shouldRequireTools(modelQuestionText, fullAnalysis);
        const refFocusLine = parsedInput ? focusLineForRefs(parsedInput.refs) : '';
        const planModeTail = chatStore.getPlanMode(sid) ? PLAN_MODE_MANDATE : '';
        const { liveTape: liveTapeTail, evidence } = buildTurnEvidence({
            symbol, interval, allDrawings, getChartSnapshot, memoryEnabled: deps.memoryEnabled, invokedSkillSlug: invokedSkill?.slug,
        });
        // The message's order: live tape, chart context, evidence, then directives, which sit last so they
        // are next to the question they govern.
        const evidenceTail = [evidence, invokedSkillBlock].filter(Boolean).join('\n\n');
        const directiveTail = [
            refFocusLine,
            requireTools ? FULL_ANALYSIS_MANDATE.trim() : '',
            planModeTail,
        ].filter(Boolean).join('\n\n');
        const sentAttachments: Attachment[] = retryEntry
            ? (retryEntry.image ? [{ id: newId('at'), kind: 'image', name: 'chart.png', payload: retryEntry.image }] : [])
            : (held ?? attachments);
        if ((!text && sentAttachments.length === 0 && !retryEntry) || live.running[sid]) return onUnsent?.();
        // A run belongs to the thread. If the Agents surface is answering in it, a second writer would share
        // the same answer.
        if (session0.conversationId && chatStore.isConversationRunning(session0.conversationId)) return onUnsent?.();
        if (!provider) return onUnsent?.();
        if (retryEntry) {
            // The retried question stays; everything after it goes.
            mutate(sid, s => {
                const idx = s.entries.findIndex(e => e.id === retryEntry.id);
                return idx < 0 ? s : { ...s, updatedAt: Date.now(), entries: s.entries.slice(0, idx + 1) };
            });
        } else if (!held) {
            setDraft('');
            clearAttachments();
        }
        const session = session0;
        // A solo chat speaks into a conversation the Agents surface can open, so bind one now and open it
        // there. Bots have their own conversation, and a panel is a room, not a thread.
        let turnConversationId = session.conversationId;
        if (session.kind !== 'panel' && !session.botId && onSyncConversation) {
            const synced = onSyncConversation(turnConversationId);
            if (synced && synced !== session.conversationId) {
                turnConversationId = synced;
                mutate(sid, s => (s.conversationId === synced ? s : { ...s, conversationId: synced }));
            }
        }
        // The model that learns from this turn: a panel's first seat, else the bot's, else the chat's own.
        const learnerSeat = session.kind === 'panel' ? session.panelModels?.[0] : undefined;
        const learnerBot = session.botId ? bots.find(b => b.id === session.botId) : undefined;
        const learnerCfg = (learnerSeat ? configForSeat(learnerSeat.providerId, learnerSeat.modelId) : null)
            ?? (learnerBot ? configForSeat(learnerBot.providerId, learnerBot.modelId) : null)
            ?? (session.kind !== 'panel' ? provider : null);
        // Answer from the thread the trader is looking at, which may include rows written on the Agents
        // surface.
        const canUseCanonicalRows = !!(
            turnConversationId
            && session.conversationId === turnConversationId
            && (!activeConversationId || turnConversationId === activeConversationId)
        );
        const conversation = entriesForSession(
            session.entries,
            session.botId && bots.some(b => b.id === session.botId)
                ? botThreadRows
                : (canUseCanonicalRows ? conversationRows : undefined),
        );
        // Commit a staged "Rewind to here" now: after every refusal above, which must leave it staged, and
        // before the history is cut. The dropped rows leave this chat, the bound conversation (parked, not
        // deleted) and this request. A retry branches by itself and leaves the rewind staged.
        const committedRevert = retryEntry ? null : commitTurnRevert(sid);
        const { kept: liveConversation, rewound } = committedRevert
            ? splitAtRevert(conversation, committedRevert.entryId)
            : { kept: conversation, rewound: [] };
        const rewoundIds = new Set(rewound.map(e => e.id));
        const rewoundLocal = session.entries.filter(e => rewoundIds.has(e.id));
        let unparkRewound: (() => void) | null = null;
        if (rewoundIds.size > 0) {
            mutate(sid, s => ({ ...s, updatedAt: Date.now(), entries: s.entries.filter(e => !rewoundIds.has(e.id)) }));
            // A bot chat reads the open conversation; any other chat reads the one it is bound to. An unbound
            // panel has none.
            const parkIn = session.botId ? activeConversationId : turnConversationId;
            if (parkIn && onParkConversationRows) {
                const old = session.botId ? savedIdsOf(botThreadRows ?? [], liveConversation, rewound).filter(id => !rewoundIds.has(id)) : [];
                unparkRewound = onParkConversationRows(parkIn, [...rewoundIds, ...old]);
            }
        }
        /** The message never reached the model: bring the rewound rows back, stage the rewind again and
         *  return the words to the composer. */
        const rollBackRewind = (): void => {
            if (!committedRevert) return;
            if (rewoundLocal.length > 0) {
                mutate(sid, s => {
                    const have = new Set(s.entries.map(e => e.id));
                    return { ...s, entries: [...s.entries, ...rewoundLocal.filter(e => !have.has(e.id))] };
                });
            }
            unparkRewound?.();
            stageTurnRevert(sid, committedRevert.entryId, committedRevert.promptText);
            setDraft(raw);
        };
        const retryIdx = retryEntry ? liveConversation.findIndex(e => e.id === retryEntry.id) : -1;
        const history = retryIdx >= 0 ? liveConversation.slice(0, retryIdx) : liveConversation;
        const imageAttachment = sentAttachments.find(a => a.kind === 'image');
        const fileBlocks = sentAttachments.filter(a => a.kind === 'file')
            .map(a => `\n\n[ATTACHED FILE — ${a.name}]\n${a.payload.slice(0, MAX_FILE_CHARS)}`)
            .join('');
        const userEntry: LiveEntry = { id: retryEntry?.id ?? newId('u'), role: 'user', text: text || '(chart screenshot)', tools: [], image: imageAttachment?.payload, at: Date.now() };
        // Armed before the context fetch, so Stop works while it is loading.
        const controller = new AbortController();
        beginRun(sid, controller);
        // Register the conversation as busy too, so the Agents surface shows the run and can stop it.
        const registersConversation = session.kind !== 'panel' && !session.botId && !!turnConversationId;
        if (registersConversation && turnConversationId) {
            chatStore.beginConversationRun(turnConversationId, controller);
        }
        // Show the question and a thinking row before the fetch, or the dock looks dead while it loads.
        const isSolo = session.kind !== 'panel';
        const soloAiEntry: LiveEntry = { id: newId('a'), role: 'ai', text: '', tools: [], streaming: true, at: Date.now() };
        // One start time for every way this turn can end.
        const soloStartedAt: number | undefined = soloAiEntry.at;
        mutate(sid, s => ({
            ...s,
            // The first line of the question, until a model suggests a name. Never replaces the trader's own.
            ...(s.titleSource === 'user' || s.entries.some(e => e.role === 'user')
                ? {}
                : { title: titleFromMessage(text), titleSource: 'message' as const }),
            updatedAt: Date.now(),
            // Remember the chart and composer settings, so reopening the chat restores them.
            symbol,
            interval,
            effort,
            ...(isSolo && !session.botId && selectedChatModel ? { soloModel: selectedChatModel } : {}),
            entries: [...s.entries, ...(retryEntry ? [] : [userEntry]), ...(isSolo ? [soloAiEntry] : [])],
        }));
        const contextBlockRaw = await buildContextBlock(deps, sid);
        const contextBlock = [liveTapeTail, contextBlockRaw, evidenceTail, directiveTail]
            .filter(Boolean).join('\n\n');
        if (controller.signal.aborted) {
            // Stopped while loading: take back the rows painted above. A retried question stays.
            mutate(sid, s => ({ ...s, entries: s.entries.filter(e => e.id !== soloAiEntry.id && (retryEntry || e.id !== userEntry.id)) }));
            rollBackRewind();
            endRunOwned(sid, controller);
            // Without this the conversation stays busy for good, and its composer stays blocked.
            if (registersConversation && turnConversationId) {
                chatStore.endConversationRunOwned(turnConversationId, controller);
            }
            return onUnsent?.();
        }
        const userText = composeUserTurnMessage({
            contextBlock,
            fileBlocks,
            traderQuestion: modelQuestionText,
        });

        // Solo, possibly as a bot.
        if (isSolo) {
            const aiEntry = soloAiEntry;
            const bot = bots.find(b => b.id === session.botId);
            const soloProvider = bot
                ? (configForSeat(bot.providerId, bot.modelId) ?? provider)
                : provider;
            const rawSystemPrompt = systemPromptFor(bot);
            const dynamicSplitIdx = rawSystemPrompt.indexOf('\n\n**SKILLS');
            // The history rows sent below: the last ten.
            const sentHistoryChars = history.slice(-10).reduce((n, e) => n + e.text.length, 0);
            const stablePrepared = dynamicSplitIdx > 0
                ? prepareStableSystemPrompt(sid, rawSystemPrompt.slice(0, dynamicSplitIdx), [
                    { key: 'dynamic_context', content: rawSystemPrompt.slice(dynamicSplitIdx + 2) },
                ], sentHistoryChars)
                : prepareStableSystemPrompt(sid, rawSystemPrompt, [], sentHistoryChars);
            const systemPrompt = stablePrepared.system;
            const userContent = userContentWithImage(userText, imageAttachment, soloProvider.selectedModel);
            // Name who answered: the bot by its name, otherwise the model.
            mutate(sid, s => ({ ...s, entries: s.entries.map(en => (en.id === aiEntry.id ? { ...en, speaker: bot?.name ?? `${soloProvider.id}:${soloProvider.selectedModel}` } : en)) }));

            // Put the question in the conversation now, so the Agents surface shows it while it is answered.
            if (bot) onBotTurnCommit?.(bot, { id: userEntry.id, role: 'user', text });
            else if (turnConversationId) {
                onSoloTurnCommit?.({ id: userEntry.id, role: 'user', text, at: userEntry.at }, turnConversationId);
            }
            // Copy the answer into the conversation as it streams, under the same id. Stopped in `finally`,
            // which writes the settled row.
            const mirror = !bot && turnConversationId && onSoloTurnCommit
                ? startEntryMirror({
                    sid,
                    entryId: aiEntry.id,
                    conversationId: turnConversationId,
                    speakerKey: soloProvider.id,
                    commit: onSoloTurnCommit,
                })
                : null;
            // Earlier screenshots go again as images, so a follow-up about "that pattern" can still see it. A
            // text-only model is told the image exists.
            const rawMessages: ChatMessage[] = [
                { role: 'system', content: systemPrompt },
                ...history.slice(-10).flatMap(e => {
                    if (!e.text.trim() && !e.image) return [];
                    const role = e.role === 'user' ? 'user' : 'assistant';
                    const content = e.role === 'user' && e.image
                        ? userContentWithImage(e.text, { kind: 'image', payload: e.image }, soloProvider.selectedModel)
                        : e.text;
                    return [{ role, content } as ChatMessage];
                }),
                ...(stablePrepared.delta ? [{ role: 'user' as const, content: stablePrepared.delta }] : []),
                { role: 'user', content: userContent },
            ];
            const messages = pruneHistoryImages(rawMessages, DEFAULT_MAX_HISTORY_IMAGES).messages;
            try {
                await runSeatTurn(deps, { sid, entryId: aiEntry.id, config: soloProvider, messages, mailboxSeat: '', rawTraderQuestion: modelQuestionText, requireTools, fullAnalysis, initialViewedSkills });
            } catch (e) {
                // A Stop is not a failure: the row keeps what streamed.
                if (!controller.signal.aborted) {
                    // Redacted, because a provider's message can carry a key and this row is saved and backed up.
                    const message = sanitizeErrorText(e);
                    // The reason goes in the error field, never the text, where it would read as advice. Set it even
                    // when some text arrived: half a plan with no stop must not look finished.
                    mutate(sid, s => ({
                        ...s,
                        entries: s.entries.map(en => en.id === aiEntry.id
                            ? settleDockEntry({
                                ...en,
                                workedMs: workedMsFor(soloStartedAt),
                            }, 'failed', { error: message, hasText: !!(en.text && en.text.trim()) })
                            : en),
                    }));
                }
            } finally {
                mutate(sid, s => ({ ...s, entries: s.entries.map(en => (en.id === aiEntry.id ? settleDockEntry({ ...en, ...(en.workedMs === undefined ? { workedMs: workedMsFor(soloStartedAt) } : {}) }, 'completed') : en)) }));
                endRunOwned(sid, controller);
                maybeReviewSessions(deps, learnerCfg, sid);
                const usernameNow = getActiveUsername();
                const settledText = chatStore.getSnapshot().sessions
                    .find(x => x.id === sid)?.entries.find(en => en.id === aiEntry.id)?.text ?? '';
                // Commit only a real answer, never the full-analysis placeholder.
                const settled = !!settledText.trim() && !/^Running the full ensemble/.test(settledText);
                if (bot) {
                    if (settled) {
                        // Keep the row's decision cards on the saved message, so a reload shows them.
                        const entry = chatStore.getSnapshot().sessions.find(x => x.id === sid)?.entries.find(e => e.id === aiEntry.id);
                        const cards = entry ? {
                            ...(entry.proposal ? { proposal: entry.proposal } : {}),
                            ...(entry.settlementCorrection ? { settlementCorrection: entry.settlementCorrection } : {}),
                            ...(entry.tradeAction ? { tradeAction: entry.tradeAction } : {}),
                            ...(entry.riskChange ? { riskChange: entry.riskChange } : {}),
                            ...(entry.aiSettingChange ? { aiSettingChange: entry.aiSettingChange } : {}),
                            ...(entry.strategyActivation ? { strategyActivation: entry.strategyActivation } : {}),
                            ...(entry.sessionPlan ? { sessionPlan: entry.sessionPlan } : {}),
                            ...(entry.ruleProposal ? { ruleProposal: entry.ruleProposal } : {}),
                            ...(entry.statsCard ? { statsCard: entry.statsCard } : {}),
                        } : undefined;
                        onBotTurnCommit?.(bot, { id: aiEntry.id, role: 'ai', text: settledText, workedMs: workedMsFor(soloStartedAt), effort: turnEffort, ...(Object.keys(cards ?? {}).length > 0 ? { cards } : {}) });
                    }
                } else if (settled && turnConversationId) {
                    // The same id as the row on screen (see `onSoloTurnCommit`). `streaming: false` matters when no
                    // mirror is running to settle it.
                    onSoloTurnCommit?.(
                        { id: aiEntry.id, role: 'ai', text: settledText, streaming: false, workedMs: workedMsFor(soloStartedAt), effort: turnEffort },
                        turnConversationId,
                    );
                }
                // Also writes the final state, so no row is left streaming.
                mirror?.stop();
                if (registersConversation && turnConversationId) {
                    // Only if this run still owns it: a pipeline run may have taken the conversation.
                    chatStore.endConversationRunOwned(turnConversationId, controller);
                }
                suggestSessionTitle(sid, provider);
                if (bot && usernameNow) {
                    const answered = chatStore.getSnapshot().sessions
                        .find(x => x.id === sid)?.entries.find(en => en.id === aiEntry.id)?.text ?? '';
                    if (answered.trim()) {
                        void recordBotTurnOutcome(bot, text, answered, {
                            username: usernameNow,
                            trades,
                        });
                    }
                }
            }
            return;
        }

        // Panel: several models, then a synthesis.
        const seats = panelSeats(session, formatModelDisplayName, id => bots.find(b => b.id === id)?.name);
        if (seats.length < 2) {
            // Nothing was asked, so a rewind committed above is undone. Say why, or the trader is left looking
            // at their own message.
            if (committedRevert) {
                mutate(sid, s => ({ ...s, entries: s.entries.filter(e => e.id !== userEntry.id) }));
                rollBackRewind();
            }
            mutate(sid, s => ({
                ...s,
                entries: [...s.entries, {
                    id: newId('n'), role: 'ai' as const, text: '',
                    tools: ['This panel has fewer than 2 usable seats — add models or agents in the panel picker above.'],
                    notice: true,
                }],
            }));
            endRunOwned(sid, controller);
            return;
        }
        try {
            await runPanelRoom(deps, { sid, seats, controller, contextBlock, fileBlocks, text, imageAttachment, requireTools });
        } finally {
            endRunOwned(sid, controller);
            maybeReviewSessions(deps, learnerCfg, sid);
            suggestSessionTitle(sid, provider);
        }
    };

    /** Run the full ensemble from the composer. The pipeline writes the question and answer into the open
     *  conversation, which the dock also shows, so this only holds the chat's run slot. In a bot chat the
     *  bot answers instead. */
    const runFullAnalysis = async (): Promise<void> => {
        const text = draft.trim();
        // Read the store, as in `send`.
        if (!text || !onRunAnalysis || chatStore.getSnapshot().running[activeId]) return;
        if (bots.some(b => b.id === sessions.find(s => s.id === activeId)?.botId)) return deps.sendQueued?.(text, { fullAnalysis: true });
        setDraft('');
        const sentAttachments = attachments;
        const images = attachedImages();
        clearAttachments();
        const fileNote = sentAttachments.filter(a => a.kind === 'file')
            .map(a => `\n\n[ATTACHED FILE — ${a.name}]\n${a.payload.slice(0, MAX_FILE_CHARS)}`)
            .join('');
        const sid = activeId;
        const controller = new AbortController();
        beginRun(sid, controller);
        try {
            await onRunAnalysis(text + fileNote, images);
        } catch (e) {
            onAnalysisError?.(e instanceof Error ? e.message : String(e));
        } finally {
            chatStore.endRunOwned(sid, controller);
        }
    };

    /** Answer a queued app event, such as a watched level being touched: a notice row for the event, then
     *  the model's warning. The signal is sent as the user message and never shown as one. A busy chat
     *  leaves it queued. */
    const runHarnessTurn = async (signalText: string, fullAnalysis = false): Promise<void> => {
        const sid = chatStore.getActiveId();
        const current = chatStore.getSnapshot();
        if (current.running[sid]) return; // busy — stays queued, flushed on idle
        const session = current.sessions.find(s => s.id === sid);
        if (!session) return;
        // The dock has one transcript, so an event speaks in the open chat even if its plan came from
        // another.
        const bot = bots.find(b => b.id === session.botId);
        const seatModel = session.kind === 'panel' ? session.panelModels?.[0] : undefined;
        const config = (seatModel ? configForSeat(seatModel.providerId, seatModel.modelId) : null)
            ?? (bot ? configForSeat(bot.providerId, bot.modelId) : null)
            ?? provider;
        if (!config) return;
        const history = entriesForSession(session.entries, bot ? botThreadRows
            // Just after a switch, this chat's conversation may not be the open one yet, so read the saved rows.
            : session.conversationId === activeConversationId && session.conversationId ? conversationRows : savedMessages(session.conversationId));
        const noticeLine = harnessNoticeLine(signalText);
        const noticeEntry: LiveEntry = { id: newId('n'), role: 'ai', text: '', tools: [noticeLine], notice: true, at: Date.now() };
        const aiEntry: LiveEntry = { id: newId('a'), role: 'ai', text: '', tools: [], streaming: true, at: Date.now(), ...(bot ? { speaker: bot.name } : {}) };
        const harnessStartedAt: number | undefined = aiEntry.at;
        mutate(sid, s => ({ ...s, updatedAt: Date.now(), entries: [...s.entries, noticeEntry, aiEntry] }));
        const controller = new AbortController();
        beginRun(sid, controller);
        const contextBlock = await buildContextBlock(deps, sid);
        if (controller.signal.aborted) {
            mutate(sid, s => ({ ...s, entries: s.entries.filter(e => e.id !== aiEntry.id) }));
            endRunOwned(sid, controller);
            return;
        }
        const messages: ChatMessage[] = [
            { role: 'system', content: systemPromptFor(bot) },
            ...history.slice(-10).flatMap(e =>
                e.text.trim() && !e.notice ? [{ role: e.role === 'user' ? 'user' : 'assistant', content: e.text } as ChatMessage] : []),
            { role: 'user', content: [contextBlock, fullAnalysis ? FULL_ANALYSIS_MANDATE.trim() : '', signalText].filter(Boolean).join('\n\n') },
        ];
        try {
            await runSeatTurn(deps, { sid, entryId: aiEntry.id, config, messages, mailboxSeat: '', requireTools: fullAnalysis, fullAnalysis });
        } catch (e) {
            if (!controller.signal.aborted) {
                const message = e instanceof Error ? e.message : String(e);
                // The reason goes in the error field, not the text. A partial warning keeps its words.
                mutate(sid, s => ({ ...s, entries: s.entries.map(en => (en.id === aiEntry.id
                    ? settleDockEntry(en, 'failed', { error: message, hasText: !!en.text })
                    : en)) }));
            }
        } finally {
            const stopped = controller.signal.aborted;
            mutate(sid, s => ({
                ...s,
                entries: s.entries
                    // Stopped before a word: the notice above already reports the event, so drop the empty row.
                    .filter(en => !(stopped && en.id === aiEntry.id && !en.text.trim()))
                    .map(en => (en.id === aiEntry.id
                        ? settleDockEntry(
                            { ...en, ...(en.workedMs === undefined ? { workedMs: workedMsFor(harnessStartedAt) } : {}) },
                            stopped ? 'stopped' : 'completed',
                        )
                        : en)),
            }));
            endRunOwned(sid, controller);
        }
    };

    const runAgentChartTool = async (call: DeskToolCall, agent: string): Promise<DeskToolResult> => {
        const sid = chatStore.getActiveId();
        if (!chatStore.getSnapshot().sessions.some(s => s.id === sid)) {
            return { toolCallId: call.id, name: call.name, ok: false, content: `${call.name} rejected: no desk thread is open in August.` };
        }
        // Shows who acted and gives a plan card a row. Not a notice, because cards do not render on one.
        const entry: LiveEntry = { id: newId('g'), role: 'ai', text: `${agent} (agent) ran ${call.name}.`, tools: [call.name], at: Date.now(), speaker: agent };
        // Looking at the chart changes nothing, so it leaves no row.
        if (call.name !== 'inspect_chart_image') mutate(sid, s => ({ ...s, updatedAt: Date.now(), entries: [...s.entries, entry] }));
        const res = await executePanelTool(call, { sid, entryId: entry.id, symbol, interval }, panelToolDepsFor(deps));
        return res ?? { toolCallId: call.id, name: call.name, ok: false, content: `${call.name} is not a chart action the desk panel runs.` };
    };

    return { send, runFullAnalysis, runHarnessTurn, runAgentChartTool };
};
