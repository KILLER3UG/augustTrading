/** How much chat history is kept, and what is dropped first when there is too much. */

import { storeBackendKind } from '../infrastructure/storeBackend';
import type { ToolAction } from '../../types/message';
import type { ChatSession, StoredChatEntry } from './chatSessionTypes';

/** Most chats kept. There is no limit on the rows in a chat or on the length of its thinking. */
export const MAX_SESSIONS = 12;
/** Two fewer than MAX_SESSIONS, so pins can never push out the chat just opened. */
export const MAX_PINNED_SESSIONS = 10;

/** What saving cost the pinned chats, so the app can tell the trader. */
export interface SessionSaveNotice {
    /** Pinned chats that lost their oldest rows. */
    pinnedTrimmed: string[];
    /** Pinned chats over the limit, by id. */
    pinsDropped: string[];
}
const MAX_IMAGE_CHARS = 1_200_000;

const validToolAction = (a: unknown): a is ToolAction => {
    const v = a as ToolAction;
    return !!v && typeof v === 'object' && typeof v.tool === 'string' && typeof v.ok === 'boolean';
};

export const validEntry = (e: unknown): e is StoredChatEntry => {
    const v = e as StoredChatEntry;
    return !!v && typeof v === 'object'
        && typeof v.id === 'string'
        && (v.role === 'user' || v.role === 'ai')
        && typeof v.text === 'string'
        && Array.isArray(v.tools)
        && v.tools.every(t => typeof t === 'string');
};

export const sanitizeEntry = (e: StoredChatEntry): StoredChatEntry => ({
    ...e,
    reasoning: typeof e.reasoning === 'string' && e.reasoning.trim() ? e.reasoning : undefined,
    actions: Array.isArray(e.actions) ? e.actions.filter(validToolAction).slice(0, 50) : undefined,
    image: typeof e.image === 'string' && e.image.startsWith('data:image/') && e.image.length <= MAX_IMAGE_CHARS ? e.image : undefined,
    notice: e.notice === true ? true : undefined,
});

export const pinnedSet = (pinnedIds: readonly string[]): ReadonlySet<string> =>
    new Set(pinnedIds.filter((id): id is string => typeof id === 'string' && !!id));

/** The session ids of the pinned conversations. Pins are stored by conversation, limits work on
 *  sessions. */
export const pinnedSessionIdsFor = (
    sessions: readonly Pick<ChatSession, 'id' | 'conversationId'>[],
    pinnedConversationIds: readonly string[],
): string[] => {
    const pins = new Set(pinnedConversationIds);
    return sessions
        .filter(s => !!s.conversationId && pins.has(s.conversationId))
        .map(s => s.id);
};

/** Keep every pinned chat, up to MAX_PINNED_SESSIONS, then the newest others up to MAX_SESSIONS. */
export const fitToMaxSessions = (
    sessions: ChatSession[],
    pinned: ReadonlySet<string>,
): { sessions: ChatSession[]; pinsDropped: string[] } => {
    const sanitized = sessions.map(s => ({ ...s, entries: s.entries.filter(validEntry).map(sanitizeEntry) }));
    let keptPins = sanitized.filter(s => pinned.has(s.id));
    let pinsDropped: string[] = [];
    if (keptPins.length > MAX_PINNED_SESSIONS) {
        // Keep the pins used most recently.
        const ordered = [...keptPins].sort((a, b) => b.updatedAt - a.updatedAt);
        keptPins = ordered.slice(0, MAX_PINNED_SESSIONS);
        pinsDropped = ordered.slice(MAX_PINNED_SESSIONS).map(s => s.id);
    }
    const room = Math.max(0, MAX_SESSIONS - keptPins.length);
    const unpinned = sanitized.filter(s => !pinned.has(s.id));
    const keptUnpinned = unpinned.slice(Math.max(0, unpinned.length - room));
    const keptIds = new Set([...keptPins, ...keptUnpinned].map(s => s.id));
    // Keep the oldest-first order. `fitToByteBudget` drops from the front.
    return { sessions: sanitized.filter(s => keptIds.has(s.id)), pinsDropped };
};

/** Most characters saved in a browser, where all of August shares about 5 MB. */
export const MAX_STORED_CHARS = 3_500_000;

/** The size limit here. A desktop file has more room than a browser. */
export const storedCharsBudget = (): number =>
    storeBackendKind() === 'desktop-files' ? 24_000_000 : MAX_STORED_CHARS;

export const serialized = (sessions: ChatSession[]): string => {
    try {
        return JSON.stringify(sessions);
    } catch {
        // Never let this throw during a save. The live copy is still in memory.
        return '';
    }
};

export const fitToByteBudget = (
    sessions: ChatSession[],
    pinned: ReadonlySet<string>,
): { sessions: ChatSession[]; pinnedTrimmed: string[] } => {
    let size = serialized(sessions).length;
    if (size <= storedCharsBudget()) return { sessions, pinnedTrimmed: [] };
    // Chats and rows are oldest first, and each step below drops from the front.
    const work: ChatSession[] = sessions.map(s => ({ ...s, entries: s.entries.map(e => ({ ...e })) }));

    // 1. The oldest pictures, pinned chats included: the words stay.
    //    Subtract each one's size, because measuring everything again per picture is far too slow.
    for (const s of work) {
        for (const e of s.entries) {
            if (size <= storedCharsBudget()) return { sessions: work, pinnedTrimmed: [] };
            if (!e.image) continue;
            size -= e.image.length + '"image":'.length + 2;
            e.image = undefined;
        }
    }

    // 2. All but the last ten rows of the oldest unpinned chats.
    for (const s of work) {
        if (size <= storedCharsBudget()) break;
        if (pinned.has(s.id)) continue;
        if (s.entries.length <= 10) continue;
        const removed = s.entries.slice(0, s.entries.length - 10);
        s.entries = s.entries.slice(-10);
        size -= removed.reduce((n, e) => n + (e.text?.length ?? 0) + e.id.length + 24, 0);
    }

    // 3. Whole unpinned chats, oldest first, but never the last one.
    while (size > storedCharsBudget() && work.length > 1) {
        const idx = work.findIndex(s => !pinned.has(s.id));
        if (idx < 0) break;
        const gone = work.splice(idx, 1)[0];
        size -= gone.entries.reduce((n, e) => n + (e.text?.length ?? 0) + e.id.length + 24, 0);
    }

    // 4. Only pinned chats are left. Cut them to ten rows too, and report it. Saving nothing would be worse.
    const pinnedTrimmed: string[] = [];
    if (size > storedCharsBudget()) {
        for (const s of work) {
            if (size <= storedCharsBudget()) break;
            if (s.entries.length <= 10) continue;
            const removed = s.entries.slice(0, s.entries.length - 10);
            s.entries = s.entries.slice(-10);
            size -= removed.reduce((n, e) => n + (e.text?.length ?? 0) + e.id.length + 24, 0);
            pinnedTrimmed.push(s.title);
        }
    }
    return { sessions: work, pinnedTrimmed };
};

/** For retrying a save that failed. */
export const withoutAnyImages = (sessions: ChatSession[]): ChatSession[] =>
    sessions.map(s => ({ ...s, entries: s.entries.map(e => (e.image ? { ...e, image: undefined } : e)) }));
