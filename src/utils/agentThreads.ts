/**
 * The chats with single bots and groups, picked out of the one list of messages.
 * An answer belongs to a bot when that bot alone made it. A question belongs to the answer after it. Answers by several
 * models stay in the team chat.
 */

import { MessageRole } from '../types/enums';
import { Message } from '../types/message';

/** `team` is the main chat, `bot` a chat with one bot, `group` a room with several. */
export type ThreadSelection =
    | { kind: 'team' }
    | { kind: 'bot'; botId: string }
    | { kind: 'group'; groupId: string };

/**
 * The messages of one provider, or of one model, in their order. The message objects stay the same, so nothing is
 * redrawn.
 */
export const threadForProvider = (
    messages: Message[],
    providerId: string,
    modelId?: string,
    /** A message that is marked for another bot is never taken, even when both use the same model. */
    botId?: string,
): Message[] => {
    const out: Message[] = [];
    // Questions without an answer yet.
    let pendingUser: Message[] = [];
    let pendingSystem: Message[] = [];
    /** The mark on a message counts more than its model. */
    const otherBot = (m: Message): boolean => !!botId && !!m.botId && m.botId !== botId;
    for (const m of messages) {
        if (m.role === MessageRole.USER) {
            pendingUser.push(m);
            continue;
        }
        if (m.role === MessageRole.SYSTEM) {
            // An error that names its model belongs to that model's chat.
            const sysKeys = m.modelsUsed ? Object.keys(m.modelsUsed) : [];
            if (sysKeys.length === 1 && sysKeys[0] === providerId
                && (!modelId || m.modelsUsed?.[sysKeys[0]] === modelId)
                && !otherBot(m)) {
                out.push(...pendingUser, ...pendingSystem, m);
                pendingUser = [];
                pendingSystem = [];
                continue;
            }
            // Other system messages go with the next answer.
            pendingSystem.push(m);
            continue;
        }
        const keys = m.modelsUsed ? Object.keys(m.modelsUsed) : [];
        const model = keys.length === 1 ? m.modelsUsed?.[keys[0]] : undefined;
        const mine = keys.length === 1
            && keys[0] === providerId
            && (!modelId || model === modelId)
            && !otherBot(m);
        if (mine) {
            out.push(...pendingUser, ...pendingSystem, m);
            pendingUser = [];
            pendingSystem = [];
        } else {
            // Another chat's answer. The questions before it belong there too.
            pendingUser = [];
            pendingSystem = [];
        }
    }
    // Questions without an answer stay in the team chat.
    return out;
};

/** The main chat: everything that isn't marked for a bot or a room. */
export const deskThread = (
    messages: Message[],
    bots: ReadonlyArray<{ id?: string; providerId: string; modelId: string }>,
): Message[] => {
    const owned = new Set(bots.map(b => b.id).filter(Boolean));
    return messages.filter(m => {
        if (m.roomId) return false; // It belongs to its room.
        if (m.role !== MessageRole.AI) return true;
        // Only the mark removes a message. Going by the model would hide the main chat's own answers when a bot uses
        // the same model.
        return !m.botId || !owned.has(m.botId);
    });
};

interface GroupMemberKey {
    providerId: string;
    modelId: string;
}

/**
 * The messages of one room. They carry the room's id, and an answer must also come from a member. Unlike in a bot's
 * chat, a question without an answer is kept, because the answer may be on its way. A room that is deleted and made
 * again starts empty.
 */
export const threadForGroup = (
    messages: Message[],
    members: GroupMemberKey[],
    roomId: string,
): Message[] => {
    const out: Message[] = [];
    let pendingUser: Message[] = [];
    const memberMatch = (m: Message): boolean => {
        const keys = m.modelsUsed ? Object.keys(m.modelsUsed) : [];
        return keys.length === 1 && members.some(
            mem => keys[0] === mem.providerId && (!mem.modelId || m.modelsUsed?.[keys[0]] === mem.modelId),
        );
    };
    for (const m of messages) {
        if (m.role === MessageRole.USER) {
            if (m.roomId === roomId) pendingUser.push(m);
            continue;
        }
        // A failed answer shows in the room too.
        if (m.role === MessageRole.SYSTEM) {
            if (m.roomId === roomId && memberMatch(m)) {
                out.push(...pendingUser, m);
                pendingUser = [];
            }
            continue;
        }
        if (m.roomId !== roomId) continue;
        if (memberMatch(m)) {
            out.push(...pendingUser, m);
            pendingUser = [];
        } else {
            // An answer by someone who is no member uses up the question.
            pendingUser = [];
        }
    }
    return [...out, ...pendingUser];
};

export interface GroupThread {
    prompt: Message;
    replies: Message[];
}

/** Each question starts a new thread. */
export const splitGroupThreads = (slice: Message[]): GroupThread[] => {
    const threads: GroupThread[] = [];
    let current: GroupThread | null = null;
    for (const m of slice) {
        if (m.role === MessageRole.USER) {
            current = { prompt: m, replies: [] };
            threads.push(current);
        } else {
            if (!current) {
                // Answers before the first question get a thread without one.
                current = { prompt: m, replies: [] };
                threads.push(current);
            }
            current.replies.push(m);
        }
    }
    return threads;
};

/** When each chat was last opened, by provider. */
type AgentThreadOpenedMap = Record<string, string>;

/** Returns a new map. The caller saves it. */
export const markThreadOpened = (map: AgentThreadOpenedMap, providerId: string): AgentThreadOpenedMap => ({
    ...map,
    [providerId]: new Date().toISOString(),
});

const openedKey = (username: string): string =>
    `agent_threads_opened_v1_${(username || 'default').trim() || 'default'}`;

export const loadThreadOpenedMap = (username: string): AgentThreadOpenedMap => {
    try {
        const raw = localStorage.getItem(openedKey(username));
        const parsed = raw ? JSON.parse(raw) : null;
        return parsed && typeof parsed === 'object' ? parsed as AgentThreadOpenedMap : {};
    } catch {
        return {};
    }
};

export const saveThreadOpenedMap = (username: string, map: AgentThreadOpenedMap): void => {
    try {
        localStorage.setItem(openedKey(username), JSON.stringify(map));
    } catch {
        // Storage is full or blocked.
    }
};

/** Up to version 1.11.3 the turn of a bot was saved under a made-up id. */
type Row = { id: string; role: string; text: string };
export const isOldBotCopy = (saved: Row, e: Omit<Row, 'id'>): boolean =>
    /^db[ua]-/.test(saved.id) && (saved.role === 'user') === (e.role === 'user') && saved.text === e.text;

/**
 * The saved ids of the rows that go. Rows that stay are matched first, so a question that was asked twice keeps its
 * earlier copy.
 */
export const savedIdsOf = (saved: readonly Row[], kept: readonly Row[], gone: readonly Row[]): string[] => {
    const free = [...saved];
    const claim = (e: Row): string[] => {
        let at = free.findIndex(m => m.id === e.id);
        if (at < 0) at = free.findIndex(m => isOldBotCopy(m, e));
        return at < 0 ? [] : free.splice(at, 1).map(m => m.id);
    };
    kept.forEach(claim);
    return gone.flatMap(claim);
};
