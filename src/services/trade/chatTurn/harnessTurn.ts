/** August speaks by itself about something the app noticed, such as a price that reached a watched level. */

import { settleDockEntry } from '../../../utils/rowSettlement';
import { sanitizeErrorText } from '../../../utils/runStatus';
import type { ChatMessage } from '../../providers/GenericProviderService';
import * as chatStore from '../chatStore';
import type { LiveEntry } from '../chatStore';
import { FULL_ANALYSIS_MANDATE } from '../chatSurface/grounding';
import { entriesForSession } from '../chatThread';
import { savedMessages } from '../savedChats';
import { buildContextBlock } from './chartContext';
import { addRows, beginRun, botOf, changeRow, endRun, findRow, ownModelOf, removeRows } from './chatRows';
import { newId, workedMsFor } from './entryClock';
import type { ChatTurnRunnerDeps } from './runnerDeps';
import { runSeatTurn } from './seatTurn';
import { HISTORY_ROWS } from './soloTurn';

/** The first sentence of the signal, without its marks. The rest is meant for the model and must not be shown. */
const noticeOf = (signal: string): string => {
    const line = signal.split('\n')[0]
        .replace(/^harness note \(this app, not the trader\):\s*/i, '')
        .replace(/^\[[^\]]*\]\s*/, '')
        .replace(/^⚡\s*/, '')
        .trim();
    const end = line.indexOf('. ');
    return end === -1 ? line : line.slice(0, end + 1);
};

/**
 * Shows what happened, then the model's words about it. The signal goes to the model as a message and is never shown as
 * one. If the chat is busy, nothing happens and the signal stays queued.
 */
export const runHarnessTurn = async (deps: ChatTurnRunnerDeps, signal: string, fullAnalysis = false): Promise<void> => {
    const { activeId: sid, sessions, running } = chatStore.getSnapshot();
    const chat = sessions.find(session => session.id === sid);
    if (!chat || running[sid]) return;
    const config = ownModelOf(deps, chat) ?? deps.provider;
    if (!config) return;

    const bot = botOf(deps, chat);
    const { conversationId } = chat;
    // Just after a switch, this chat's conversation may not be the open one yet.
    const chatRows = conversationId && conversationId === deps.activeConversationId
        ? deps.conversationRows
        : savedMessages(conversationId);
    const history = entriesForSession(chat.entries, bot ? deps.botThreadRows : chatRows);

    const notice: LiveEntry = { id: newId('n'), role: 'ai', text: '', tools: [noticeOf(signal)], notice: true, at: Date.now() };
    const answer: LiveEntry = {
        id: newId('a'), role: 'ai', text: '', tools: [], streaming: true, at: Date.now(), ...(bot ? { speaker: bot.name } : {}),
    };
    addRows(sid, notice, answer);
    const run = new AbortController();
    beginRun(sid, run);
    try {
        const contextBlock = await buildContextBlock(deps, sid);
        if (run.signal.aborted) return;
        const messages: ChatMessage[] = [
            { role: 'system', content: deps.systemPromptFor(bot) },
            ...history.slice(-HISTORY_ROWS)
                .filter(entry => entry.text.trim() && !entry.notice)
                .map(({ role, text }): ChatMessage => ({ role: role === 'user' ? 'user' : 'assistant', content: text })),
            {
                role: 'user',
                content: [contextBlock, fullAnalysis ? FULL_ANALYSIS_MANDATE.trim() : '', signal].filter(Boolean).join('\n\n'),
            },
        ];
        await runSeatTurn(deps, {
            sid, entryId: answer.id, config, messages, mailboxSeat: '', requireTools: fullAnalysis, fullAnalysis,
        });
    } catch (error) {
        if (!run.signal.aborted) {
            const reason = sanitizeErrorText(error);
            changeRow(sid, answer.id, entry => settleDockEntry(entry, 'failed', { error: reason, hasText: Boolean(entry.text) }));
        }
    } finally {
        const stopped = run.signal.aborted;
        // Stopped before the first word: the notice already says what happened.
        if (stopped && !findRow(sid, answer.id)?.text.trim()) removeRows(sid, new Set([answer.id]));
        changeRow(sid, answer.id, entry => settleDockEntry(
            { ...entry, workedMs: entry.workedMs ?? workedMsFor(answer.at) },
            stopped ? 'stopped' : 'completed',
        ));
        endRun(sid, run);
    }
};
