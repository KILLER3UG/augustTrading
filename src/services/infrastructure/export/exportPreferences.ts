import { getActiveUsername } from '../../../utils/activeUser';
import { readTrackingSnapshot } from '../../tracking/positionStore';
import { PROFILE_KEY_PREFIX } from '../profileStore/filesStore';
import { getAllKeys, listedKeyFor, PREF_KEYS } from '../PreferencesService';
import { readStore } from '../storeBackend';
import { DRAWING_PREFIXES, EXPORT_KEY_CAPS } from './backupKeys';
import { readForBackup } from './rawStorage';
import { redactForBackup } from './redact';

type Put = (key: string, value: unknown) => void;

const byteLength = (text: string): number => new TextEncoder().encode(text).length;

const warn = (what: string, error: unknown): void => console.warn(`[ExportService] ${what}:`, error);

/** The keys with a fixed name. */
const putSettings = async (put: Put): Promise<void> => {
    for (const key of Object.values(PREF_KEYS)) {
        try {
            put(key, await readForBackup(key));
        } catch (error) {
            warn(`Failed to export key ${key}`, error);
        }
    }
};

const listLocalStorage = (): string[] =>
    Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i)).filter((key): key is string => Boolean(key));

/** Every other key, from `localStorage` and from Preferences. On a phone the two differ. */
const putOtherKeys = async (put: Put): Promise<void> => {
    const keys = new Set([...listLocalStorage(), ...await getAllKeys().catch(() => [])]);
    // On the desktop a key can be listed twice, once in the spelling of its file. The normal spelling wins, because
    // only that one leads to the newest data.
    const byFileName = new Map<string, string>();
    for (const key of keys) {
        // A profile has its own place in the backup, and those of others don't belong in it.
        if (!key || key.startsWith(PROFILE_KEY_PREFIX)) continue;
        const fileName = listedKeyFor(key);
        if (!byFileName.has(fileName) || byFileName.get(fileName) === fileName) byFileName.set(fileName, key);
    }
    const settings: readonly string[] = Object.values(PREF_KEYS);
    for (const key of byFileName.values()) {
        if (!settings.includes(key)) put(key, await readForBackup(key));
    }
};

/** On the desktop these are files that the lists above may not name. They replace what was found there. */
const putChatsAndDrawings = async (user: string, put: Put): Promise<void> => {
    const chatKey = `trade_chat_sessions_v1_${user}`;
    const file = await readStore(chatKey);
    const chats: unknown = file.ok && file.value ? JSON.parse(file.value) : null;
    if (!Array.isArray(chats)) return;
    put(chatKey, chats);
    for (const chat of chats) {
        const id = (chat as { id?: unknown } | null)?.id;
        if (typeof id !== 'string' || !id) continue;
        for (const prefix of DRAWING_PREFIXES) {
            const key = `${prefix}${user}_${id}`;
            put(key, await readForBackup(key));
        }
    }
};

/** The plans that August follows. On phones they are in SQLite, where only their own store finds them. */
const putFollowedPlans = async (user: string, put: Put): Promise<void> => {
    const read = await readTrackingSnapshot(user);
    if (!read.ok) {
        warn('Tracker-store read failed', read.error);
        return;
    }
    for (const kind of ['positions', 'diagnoses', 'diagnosis_queue'] as const) {
        const raw = read.snapshot[kind];
        if (raw === null) continue;
        try {
            put(`tracked_${kind}_v1_${user}`, JSON.parse(raw));
        } catch (error) {
            warn(`Tracker ${kind} is not JSON; left out of the backup`, error);
        }
    }
};

/** The archive of old trades has a database of its own. Without it a restored August would forget what it learned. */
const putCaseArchive = async (put: Put): Promise<void> => {
    const { listCaseArchiveRecords } = await import('../../learning/caseBook/caseArchiveStore');
    for (const [key, value] of Object.entries(await listCaseArchiveRecords())) put(key, value);
};

/** Everything that isn't in the profile. One part that fails doesn't stop the others. */
export const exportPreferencesData = async (): Promise<Record<string, unknown>> => {
    const backup: Record<string, unknown> = {};
    const notices: string[] = [];

    const put: Put = (key, raw) => {
        if (raw === null) return;
        const value = redactForBackup(key, raw);
        const cap = EXPORT_KEY_CAPS.find(c => key.startsWith(c.prefix))?.bytes ?? Infinity;
        const bytes = cap === Infinity ? 0 : byteLength(JSON.stringify(value));
        if (bytes > cap) {
            const stripped = key.startsWith('trade_chat_sessions_v1') ? ' even after images were stripped' : '';
            notices.push(`${key}: NOT IN THIS BACKUP — ${bytes} bytes is over the ${cap}-byte cap${stripped}`);
            return;
        }
        backup[key] = value;
    };
    /** Drops the same file in its other spelling. */
    const replace: Put = (key, value) => {
        const fileName = listedKeyFor(key);
        if (value !== null && fileName !== key) delete backup[fileName];
        put(key, value);
    };

    const user = getActiveUsername();
    const parts: Array<[string, () => Promise<void>]> = [
        ['Settings export', () => putSettings(put)],
        ['Per-user key sweep', () => putOtherKeys(put)],
        ['Session-store sweep', () => putChatsAndDrawings(user, replace)],
        ['Tracker-store sweep', () => putFollowedPlans(user, put)],
        ['Case-book archive export', () => putCaseArchive(put)],
    ];
    for (const [name, run] of parts) {
        try { await run(); } catch (error) { warn(`${name} failed`, error); }
    }
    // A restore skips and reports this one.
    if (notices.length) backup._backup_notices = notices;
    return backup;
};
