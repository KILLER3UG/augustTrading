/** Small changes to the rows of a live chat, and taking and freeing its place for a run. */

import type { ProviderConfig } from '../../../types/provider';
import type { AgentBot } from '../../agents/agentRoster';
import * as chatStore from '../chatStore';
import type { LiveEntry, LiveSession } from '../chatStore';
import { holdQueued } from '../queuedFollowUp';
import type { ChatTurnRunnerDeps } from './runnerDeps';

export const changeRow = (sid: string, entryId: string, change: (entry: LiveEntry) => LiveEntry): void => {
    chatStore.mutate(sid, chat => ({
        ...chat, entries: chat.entries.map(entry => (entry.id === entryId ? change(entry) : entry)),
    }));
};

export const addRows = (sid: string, ...rows: LiveEntry[]): void => {
    chatStore.mutate(sid, chat => ({ ...chat, updatedAt: Date.now(), entries: [...chat.entries, ...rows] }));
};

export const removeRows = (sid: string, ids: ReadonlySet<string>): void => {
    chatStore.mutate(sid, chat => ({ ...chat, entries: chat.entries.filter(entry => !ids.has(entry.id)) }));
};

export const findRow = (sid: string, entryId: string): LiveEntry | undefined => chatStore.getSnapshot().sessions
    .find(chat => chat.id === sid)?.entries.find(entry => entry.id === entryId);

/** Queued messages wait while a run is going, and also after one was stopped. */
export const beginRun = (sid: string, run: AbortController): void => {
    holdQueued(sid);
    chatStore.beginRun(sid, run);
};

/** Frees the chat only if this run still has it: a queued message may already have started the next one. */
export const endRun = (sid: string, run: AbortController): void => {
    if (run.signal.aborted) holdQueued(sid);
    chatStore.endRunOwned(sid, run);
};

export const botOf = (deps: ChatTurnRunnerDeps, chat: LiveSession): AgentBot | undefined =>
    (chat.botId ? deps.bots.find(bot => bot.id === chat.botId) : undefined);

/** The model a chat names itself: the first seat of a panel, or the model of its bot. Null if Settings no longer has it. */
export const ownModelOf = (deps: ChatTurnRunnerDeps, chat: LiveSession): ProviderConfig | null => {
    const seat = chat.kind === 'panel' ? chat.panelModels?.[0] : undefined;
    const bot = botOf(deps, chat);
    return (seat ? deps.configForSeat(seat.providerId, seat.modelId) : null)
        ?? (bot ? deps.configForSeat(bot.providerId, bot.modelId) : null);
};
