/**
 * Reads and writes which conversation is open. `profile.lastActiveConversationId` decides;
 * `trade_chat_active_v1_<user>`, the last session of the dock, is only for when that one can't be found. Only this file
 * may touch both.
 */
import { getActiveUsername } from '../../utils/activeUser';
import { loadSessions } from './chatSessions';
import { resolveActiveConversationPointer, type ActivePointerResolution } from './activeConversationCore';

/** The dock's last-shown session id. A CACHE, never the owner. */
export const ACTIVE_SESSION_KEY_PREFIX = 'trade_chat_active_v1';

export const activeSessionKey = (user: string = getActiveUsername()): string =>
    `${ACTIVE_SESSION_KEY_PREFIX}_${user}`;

export const readActiveSessionCache = (user: string = getActiveUsername()): string => {
    try { return localStorage.getItem(activeSessionKey(user)) || ''; } catch { return ''; }
};

export const writeActiveSessionCache = (id: string, user: string = getActiveUsername()): void => {
    try { localStorage.setItem(activeSessionKey(user), id); } catch { /* private mode */ }
};

/** Which conversation each stored session belongs to. Read from the store, because this runs at start. */
export const storedSessionBindings = (): Record<string, string | undefined> => {
    const out: Record<string, string | undefined> = {};
    try {
        for (const s of loadSessions()) {
            if (s.conversationId) out[s.id] = s.conversationId;
        }
    } catch { /* an unreadable store has no bindings to offer */ }
    return out;
};

/** The conversation to open at start. The dock's session is read only when `profilePointer` leads nowhere. */
export const resolveBootActiveConversation = (
    profilePointer: string | null | undefined,
    knownConversationIds: readonly string[],
    user: string = getActiveUsername(),
): ActivePointerResolution => {
    const profileResolves = !!profilePointer && knownConversationIds.includes(profilePointer);
    return resolveActiveConversationPointer({
        profilePointer,
        legacySessionId: profileResolves ? null : readActiveSessionCache(user),
        sessionBindings: profileResolves ? undefined : storedSessionBindings(),
        knownConversationIds,
    });
};
