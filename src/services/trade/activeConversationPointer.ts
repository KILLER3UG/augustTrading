/**
 * activeConversationPointer — the ONE module that names the two keys behind
 * "which conversation is active".
 *
 * The durable owner is `profile.lastActiveConversationId` (written by the
 * profile save). `trade_chat_active_v1_<user>` is the dock's last-shown
 * session id: a restore CACHE, read here and nowhere else, and consulted only
 * when the durable pointer cannot resolve (cold migration from an old backup).
 * chatStore writes the cache through this module, and the profile loader
 * resolves its boot conversation through it, so the two ids cannot drift into
 * two independent sources again.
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

/** session id -> bound conversation id, from the PERSISTED dock sessions
 *  (this runs at boot, before the live store has loaded). */
export const storedSessionBindings = (): Record<string, string | undefined> => {
    const out: Record<string, string | undefined> = {};
    try {
        for (const s of loadSessions()) {
            if (s.conversationId) out[s.id] = s.conversationId;
        }
    } catch { /* an unreadable store has no bindings to offer */ }
    return out;
};

/**
 * The conversation a boot should open. `profilePointer` is the durable answer;
 * the legacy session cache is READ only when that answer does not resolve, so
 * a healthy profile never depends on the old key.
 */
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
