/** Which conversations are pinned to the top, per profile. The list decides how they are shown. */

const KEY = 'conversation_pins_v1';

const keyFor = (username?: string): string =>
    `${KEY}:${(username || 'default').trim() || 'default'}`;

/** The pinned ids. Damaged data counts as none. */
export const readConversationPins = (username?: string): string[] => {
    try {
        const raw = localStorage.getItem(keyFor(username));
        const parsed = raw ? JSON.parse(raw) : null;
        if (!Array.isArray(parsed)) return [];
        return parsed.filter((id): id is string => typeof id === 'string' && id.length > 0);
    } catch {
        return [];
    }
};

/** Pins or unpins one. Returns what is really stored; show that. */
export const toggleConversationPin = (id: string, username?: string): string[] => {
    const current = readConversationPins(username);
    const next = current.includes(id)
        ? current.filter(pinned => pinned !== id)
        : [...current, id];
    try {
        localStorage.setItem(keyFor(username), JSON.stringify(next));
    } catch {
        // Storage refused (private mode, quota). Report the truth: unchanged.
        return current;
    }
    return readConversationPins(username);
};
