/** Sends the trader's message, to one model or to a panel, or asks an earlier message again. */

import type { Attachment, SendOptions } from '../../../hooks/useChatAttachments';
import { formatModelDisplayName } from '../../../utils/providerUtils';
import { PLAN_MODE_MANDATE } from '../../../utils/toolKinds';
import { noteTraderTurn } from '../../learning/featureUsage';
import { panelSeats } from '../chatPanel';
import { titleFromMessage } from '../chatSessions';
import * as chatStore from '../chatStore';
import type { LiveEntry, LiveSession } from '../chatStore';
import { FULL_ANALYSIS_MANDATE, shouldRequireTools } from '../chatSurface/grounding';
import { entriesForSession } from '../chatThread';
import { composeUserTurnMessage } from '../tradeChatContext';
import { maybeReviewSessions, suggestSessionTitle } from './afterTurn';
import { addRows, beginRun, botOf, endRun, ownModelOf, removeRows } from './chatRows';
import { buildContextBlock } from './chartContext';
import { type ComposerInput, PICTURE_ONLY_TEXT, readComposerInput, readEarlierMessage } from './composerInput';
import { newId } from './entryClock';
import { runPanelRoom } from './panelRoom';
import { finishRewind } from './rewind';
import type { ChatTurnRunnerDeps } from './runnerDeps';
import { runSoloTurn } from './soloTurn';
import { buildTurnEvidence } from './turnEvidence';

/** The most characters of one attached text file that a model gets. */
const MAX_FILE_CHARS = 200_000;

export const attachedFilesText = (attachments: readonly Attachment[]): string => attachments
    .filter(({ kind }) => kind === 'file')
    .map(({ name, payload }) => `\n\n[ATTACHED FILE — ${name}]\n${payload.slice(0, MAX_FILE_CHARS)}`)
    .join('');

/** The conversation this chat writes into, made if there is none. Bots have their own, and a panel has none. */
const bindConversation = (deps: ChatTurnRunnerDeps, chat: LiveSession): string | undefined => {
    if (chat.kind === 'panel' || chat.botId) return chat.conversationId;
    const bound = deps.onSyncConversation?.(chat.conversationId) || chat.conversationId;
    if (bound !== chat.conversationId) chatStore.mutate(chat.id, now => ({ ...now, conversationId: bound }));
    return bound;
};

/** The rows on screen, with those written on the Agents page. */
const rowsOnScreen = (deps: ChatTurnRunnerDeps, chat: LiveSession, conversationId: string | undefined): LiveEntry[] => {
    if (botOf(deps, chat)) return entriesForSession(chat.entries, deps.botThreadRows);
    // A conversation that was only just made, or one that isn't open, has other rows than `conversationRows`.
    const isOpen = conversationId && conversationId === chat.conversationId
        && (!deps.activeConversationId || conversationId === deps.activeConversationId);
    return entriesForSession(chat.entries, isOpen ? deps.conversationRows : undefined);
};

/** Around the question: the live prices, the chart, the evidence, and last the rules for this question. */
const startContext = (deps: ChatTurnRunnerDeps, sid: string, input: ComposerInput, requireTools: boolean) => {
    const { liveTape, evidence } = buildTurnEvidence({ ...deps, invokedSkillSlug: input.skill?.slug });
    const rules = [
        input.focus,
        requireTools ? FULL_ANALYSIS_MANDATE.trim() : '',
        chatStore.getPlanMode(sid) ? PLAN_MODE_MANDATE : '',
    ];
    return async (): Promise<string> =>
        [liveTape, await buildContextBlock(deps, sid), evidence, input.skill?.prompt, ...rules].filter(Boolean).join('\n\n');
};

/** `retryOf` is the id of an earlier message to ask again: the answers after it go, and it gets a new context. */
export const sendMessage = async (
    deps: ChatTurnRunnerDeps, raw: string, retryOf?: string, { fullAnalysis = false, held, onUnsent }: SendOptions = {},
): Promise<void> => {
    // An answer to a message of August's own shows that this feature is useful.
    if (!retryOf) noteTraderTurn();
    // From the store and not from the last render: a double click sends twice before React renders again.
    const { activeId: sid, sessions, running } = chatStore.getSnapshot();
    const chat = sessions.find(session => session.id === sid);
    const earlier = retryOf ? chat?.entries.find(entry => entry.id === retryOf && entry.role === 'user') : undefined;
    if (!chat || (retryOf && !earlier)) return;

    const { provider } = deps;
    const input = earlier ? readEarlierMessage(earlier) : readComposerInput(raw, deps);
    const attachments = earlier ? [] : held ?? deps.attachments;
    const picture = earlier?.image
        ? { id: newId('at'), kind: 'image' as const, name: 'chart.png', payload: earlier.image }
        : attachments.find(({ kind }) => kind === 'image');
    const isEmpty = !earlier && !input.text && attachments.length === 0;
    // The Agents page may be answering in the same conversation.
    const isBusy = running[sid] || (chat.conversationId && chatStore.isConversationRunning(chat.conversationId));
    if (isEmpty || isBusy || !provider) return onUnsent?.();

    if (earlier) {
        chatStore.mutate(sid, now => ({
            ...now,
            updatedAt: Date.now(),
            entries: now.entries.slice(0, now.entries.findIndex(entry => entry.id === earlier.id) + 1),
        }));
    } else if (!held) {
        deps.setDraft('');
        deps.clearAttachments();
    }

    const isPanel = chat.kind === 'panel';
    const requireTools = shouldRequireTools(input.question, fullAnalysis);
    const loadContext = startContext(deps, sid, input, requireTools);
    const conversationId = bindConversation(deps, chat);
    const conversation = rowsOnScreen(deps, chat, conversationId);
    // Asking again leaves a rewind waiting.
    const rewind = earlier ? null : finishRewind(deps, chat, conversation, conversationId, raw);
    const kept = rewind?.kept ?? conversation;
    const askedAt = earlier ? kept.findIndex(entry => entry.id === earlier.id) : -1;
    const history = askedAt >= 0 ? kept.slice(0, askedAt) : kept;

    // Before the context is loaded, so that Stop works and the question is on screen meanwhile.
    const run = new AbortController();
    beginRun(sid, run);
    const busyConversation = isPanel || chat.botId ? undefined : conversationId;
    if (busyConversation) chatStore.beginConversationRun(busyConversation, run);
    const endAll = (): void => {
        endRun(sid, run);
        if (busyConversation) chatStore.endConversationRunOwned(busyConversation, run);
    };

    const question: LiveEntry = {
        id: earlier?.id ?? newId('u'), role: 'user', text: input.text || PICTURE_ONLY_TEXT, tools: [],
        image: picture?.payload, at: Date.now(),
    };
    const answer: LiveEntry = { id: newId('a'), role: 'ai', text: '', tools: [], streaming: true, at: Date.now() };
    const newRows = [...(earlier ? [] : [question]), ...(isPanel ? [] : [answer])];
    chatStore.mutate(sid, now => ({
        ...now,
        // The first line of the first question, until a model finds a name. Never in place of the trader's own.
        ...(now.titleSource === 'user' || now.entries.some(entry => entry.role === 'user')
            ? {}
            : { title: titleFromMessage(input.text), titleSource: 'message' as const }),
        updatedAt: Date.now(),
        // Opening the chat again brings these back.
        symbol: deps.symbol,
        interval: deps.interval,
        effort: deps.effort,
        ...(!isPanel && !chat.botId && deps.selectedChatModel ? { soloModel: deps.selectedChatModel } : {}),
        entries: [...now.entries, ...newRows],
    }));

    const contextBlock = await loadContext();
    if (run.signal.aborted) {
        removeRows(sid, new Set(newRows.map(row => row.id)));
        rewind?.undo();
        endAll();
        return onUnsent?.();
    }

    const fileBlocks = attachedFilesText(attachments);
    if (!isPanel) {
        try {
            await runSoloTurn(deps, {
                chat, conversationId, question, answer, input, picture, history, provider, run, requireTools, fullAnalysis,
                prompt: composeUserTurnMessage({ contextBlock, fileBlocks, traderQuestion: input.question }),
            });
        } finally {
            endAll();
        }
        return;
    }

    const seats = panelSeats(chat, formatModelDisplayName, id => deps.bots.find(bot => bot.id === id)?.name);
    if (seats.length < 2) {
        // Nothing was asked. After a rewind the words go back into the composer, otherwise the question stays.
        if (rewind) removeRows(sid, new Set([question.id]));
        rewind?.undo();
        addRows(sid, {
            id: newId('n'), role: 'ai', text: '', notice: true,
            tools: ['This panel has fewer than 2 usable seats — add models or agents in the panel picker above.'],
        });
        endAll();
        return;
    }
    try {
        await runPanelRoom(deps, {
            sid, seats, controller: run, contextBlock, fileBlocks, text: input.text, imageAttachment: picture, requireTools,
        });
    } finally {
        endAll();
        maybeReviewSessions(deps, ownModelOf(deps, chat), sid);
        suggestSessionTitle(sid, provider);
    }
};
