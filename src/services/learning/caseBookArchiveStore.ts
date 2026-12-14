/**
 * caseBookArchiveStore — the durable half of the case-book archive.
 *
 * STORAGE. On desktop (`window.electronAPI.store`, Tauri or Electron) the
 * archive is plain atomic files in the desktop file store, one per user:
 * `case_book/<escaped-user>` holds the JSON of `{ user, envelope, updatedAt }`.
 * The record carries its own `user` so a listing never has to un-escape a
 * filename (the escaping is injective, but a truncated segment is not
 * reversible). Off desktop it is the dedicated IndexedDB database
 * (`august-case-book`, one `archives` object store keyed by user), the same
 * pattern as the message-image side store: the profile database
 * (`FuturesAI-DB`) is the trader's profile, and bumping ITS schema version for
 * a learning archive would put every profile read at risk.
 *
 * MIGRATION. The first read of a user whose file is missing falls back to the
 * pre-file IndexedDB record and writes it to the file, so an existing archive
 * moves over seamlessly and a backup never sees a half-migrated desk.
 *
 * FALLBACK. Node unit tests have no `indexedDB`; there the store is an
 * in-memory map with the same API. That is the ONLY degradation, and
 * `__resetCaseArchiveForTests` clears it so tests cannot leak into each other.
 *
 * BACKUP. The archive is not localStorage, so the Preferences sweep cannot see
 * it. `ExportService` asks `listCaseArchiveRecords` for the backup sidecar and
 * puts each record back through `restoreCaseArchive`, which is what keeps a
 * restored profile's learned history whole.
 */
import { openDB, type IDBPDatabase } from 'idb';
import type { TradeCase } from './caseBook';
import {
    CASE_ARCHIVE_VERSION,
    caseArchiveKey,
    mergeCaseArchive,
    parseCaseArchive,
    userFromCaseArchiveKey,
    type CaseArchiveEnvelope,
} from './caseBookArchiveCore';

const DB_NAME = 'august-case-book';
const STORE_NAME = 'archives';
const DB_VERSION = 1;
/** Desktop file-store root. One file per user under it. */
const FILE_ROOT = 'case_book';
/** The file store refuses a path segment longer than this (crates/august-runtime/src/store.rs). */
const SEGMENT_MAX = 120;

interface ArchiveRecord {
    user: string;
    envelope: CaseArchiveEnvelope;
    updatedAt: number;
}

/** The slice of `window.electronAPI.store` this module uses. */
interface DesktopStoreBridge {
    read: (key: string) => Promise<{ ok: boolean; value?: string | null; error?: string }>;
    write: (key: string, value: string) => Promise<{ ok: boolean; error?: string }>;
    remove: (key: string) => Promise<{ ok: boolean; error?: string }>;
    list?: (prefix: string) => Promise<{ ok: boolean; keys?: string[]; error?: string }>;
}

export interface ArchiveWrite {
    ok: boolean;
    /** Ids this write added (already-archived ids are not new). */
    added: number;
    /** The archive's size after the write. */
    total: number;
    error?: string;
}

/** The Node-test fallback: no indexedDB, so the archive lives for the process. */
const memory = new Map<string, CaseArchiveEnvelope>();
let dbPromise: Promise<IDBPDatabase | null> | null = null;
let lastFailure: string | null = null;

/** Why the durable store degraded, if it did. Read by tests and by a caller
 *  that wants to say so; never thrown. */
export const caseArchiveFailure = (): string | null => lastFailure;

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

const emptyEnvelope = (): CaseArchiveEnvelope => ({ v: CASE_ARCHIVE_VERSION, cases: [] });

const desktopStore = (): DesktopStoreBridge | undefined => {
    if (typeof window === 'undefined') return undefined;
    return (window as unknown as { electronAPI?: { store?: DesktopStoreBridge } }).electronAPI?.store;
};

/** FNV-1a, 8 hex digits: only ever used to keep a truncated segment unique. */
const hash32 = (text: string): string => {
    let hash = 0x811c9dc5;
    for (let i = 0; i < text.length; i += 1) {
        hash ^= text.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0).toString(16).padStart(8, '0');
};

/**
 * One path segment the desktop file store will accept: every character
 * outside `[A-Za-z0-9._]` becomes `-<hex>`. Unlike `fileKeyFor` the escape
 * marker itself is escaped, so the mapping is injective (`a b` and `a-20b`
 * cannot collide). `--` is impossible in escaped output, which is why it marks
 * the empty name and a truncated segment.
 */
const escapeSegment = (raw: string): string => {
    const escaped = raw.replace(/[^A-Za-z0-9._]/g, ch => `-${ch.codePointAt(0)!.toString(16)}`);
    if (!escaped) return '--';
    if (escaped === '.' || escaped === '..') return `--${escaped}`;
    if (escaped.length <= SEGMENT_MAX) return escaped;
    return `${escaped.slice(0, SEGMENT_MAX - 10)}--${hash32(escaped)}`;
};

const archiveFileKey = (user: string): string => `${FILE_ROOT}/${escapeSegment(user)}`;

/** Read an envelope from a stored JSON string: the record, the envelope
 *  itself, a bare case list, or garbage. */
const envelopeFromRaw = (raw: string | null | undefined): CaseArchiveEnvelope => {
    if (!raw) return emptyEnvelope();
    try {
        const value: unknown = JSON.parse(raw);
        const holder = value && typeof value === 'object' && 'envelope' in value
            ? (value as { envelope: unknown }).envelope
            : value;
        return parseCaseArchive(holder);
    } catch {
        return emptyEnvelope();
    }
};

/** The record behind a file, or null when it carries no user (unlistable). */
const recordFromRaw = (raw: string | null | undefined): ArchiveRecord | null => {
    if (!raw) return null;
    try {
        const value: unknown = JSON.parse(raw);
        if (!value || typeof value !== 'object') return null;
        const record = value as Partial<ArchiveRecord>;
        if (typeof record.user !== 'string' || !record.user.trim()) return null;
        return {
            user: record.user,
            envelope: parseCaseArchive(record.envelope ?? value),
            updatedAt: typeof record.updatedAt === 'number' ? record.updatedAt : 0,
        };
    } catch {
        return null;
    }
};

const openArchiveDb = (): Promise<IDBPDatabase | null> => {
    if (dbPromise) return dbPromise;
    dbPromise = (async () => {
        if (typeof indexedDB === 'undefined') {
            lastFailure = 'indexedDB is unavailable in this runtime';
            return null;
        }
        try {
            return await openDB(DB_NAME, DB_VERSION, {
                upgrade(db) {
                    if (!db.objectStoreNames.contains(STORE_NAME)) {
                        db.createObjectStore(STORE_NAME, { keyPath: 'user' });
                    }
                },
            });
        } catch (e) {
            // Private mode / quota / a blocked upgrade: the archive still works
            // for this session, it just cannot promise the next boot.
            lastFailure = errorText(e);
            return null;
        }
    })();
    return dbPromise;
};

/** The pre-file record: the IndexedDB row, or the in-memory map in Node tests. */
const readLegacyRecord = async (user: string): Promise<CaseArchiveEnvelope> => {
    if (typeof indexedDB === 'undefined') return memory.get(user) ?? emptyEnvelope();
    const db = await openArchiveDb();
    if (!db) return memory.get(user) ?? emptyEnvelope();
    try {
        const record = (await db.get(STORE_NAME, user)) as ArchiveRecord | undefined;
        return parseCaseArchive(record?.envelope);
    } catch (e) {
        lastFailure = errorText(e);
        return memory.get(user) ?? emptyEnvelope();
    }
};

const listLegacyRecords = async (): Promise<Array<[string, CaseArchiveEnvelope]>> => {
    if (typeof indexedDB === 'undefined') return [...memory.entries()];
    const db = await openArchiveDb();
    if (!db) return [...memory.entries()];
    try {
        const records = (await db.getAll(STORE_NAME)) as ArchiveRecord[];
        const out: Array<[string, CaseArchiveEnvelope]> = [];
        for (const record of records) {
            if (!record?.user) continue;
            out.push([record.user, parseCaseArchive(record.envelope)]);
        }
        return out;
    } catch (e) {
        lastFailure = errorText(e);
        return [...memory.entries()];
    }
};

const writeFileRecord = async (
    store: DesktopStoreBridge,
    user: string,
    envelope: CaseArchiveEnvelope,
): Promise<{ ok: boolean; error?: string }> => {
    try {
        const res = await store.write(
            archiveFileKey(user),
            JSON.stringify({ user, envelope, updatedAt: Date.now() } satisfies ArchiveRecord),
        );
        return res.ok ? { ok: true } : { ok: false, error: res.error ?? 'desktop store write failed' };
    } catch (e) {
        return { ok: false, error: errorText(e) };
    }
};

const readRecord = async (user: string): Promise<CaseArchiveEnvelope> => {
    const store = desktopStore();
    if (!store) return readLegacyRecord(user);
    let file: { ok: boolean; value?: string | null; error?: string };
    try {
        file = await store.read(archiveFileKey(user));
    } catch (e) {
        file = { ok: false, error: errorText(e) };
    }
    if (file.ok && file.value != null) return envelopeFromRaw(file.value);
    if (!file.ok) {
        // The file may still hold the archive; never overwrite what could not
        // be read. Serve the legacy copy and let the caller decide.
        lastFailure = file.error ?? 'desktop store read failed';
        return readLegacyRecord(user);
    }
    // First read since the file store appeared: migrate the IndexedDB record.
    const legacy = await readLegacyRecord(user);
    if (legacy.cases.length > 0) {
        const written = await writeFileRecord(store, user, legacy);
        if (!written.ok) lastFailure = written.error ?? lastFailure;
    }
    return legacy;
};

/** Every archived case for one user, deduped and oldest-first. */
export const readCaseArchive = async (user: string): Promise<TradeCase[]> => (await readRecord(user)).cases;

/**
 * Append cases idempotently. The write is a merge, so calling it twice with
 * the same evidence adds nothing; a failed write leaves the archive unchanged
 * and reports why.
 */
export const appendCaseArchive = async (user: string, incoming: readonly TradeCase[]): Promise<ArchiveWrite> => {
    const existing = await readRecord(user);
    const before = new Set(existing.cases.map(c => c.id));
    const merged = mergeCaseArchive(existing.cases, incoming);
    const added = merged.filter(c => !before.has(c.id)).length;
    const envelope: CaseArchiveEnvelope = { v: CASE_ARCHIVE_VERSION, cases: merged };
    const store = desktopStore();
    if (store) {
        const written = await writeFileRecord(store, user, envelope);
        if (written.ok) return { ok: true, added, total: merged.length };
        lastFailure = written.error ?? 'desktop store write failed';
        return { ok: false, added: 0, total: existing.cases.length, error: lastFailure };
    }
    const db = await openArchiveDb();
    if (!db) {
        memory.set(user, envelope);
        return { ok: true, added, total: merged.length };
    }
    try {
        await db.put(STORE_NAME, { user, envelope, updatedAt: Date.now() } satisfies ArchiveRecord);
        return { ok: true, added, total: merged.length };
    } catch (e) {
        lastFailure = errorText(e);
        return { ok: false, added: 0, total: existing.cases.length, error: lastFailure };
    }
};

/** Every archive as backup-ready records keyed by their backup namespace. */
export const listCaseArchiveRecords = async (): Promise<Record<string, CaseArchiveEnvelope>> => {
    const out: Record<string, CaseArchiveEnvelope> = {};
    const store = desktopStore();
    if (store) {
        const seen = new Set<string>();
        let listedOk = true;
        if (store.list) {
            let keys: string[] = [];
            try {
                const listed = await store.list(`${FILE_ROOT}/`);
                keys = listed.ok && Array.isArray(listed.keys) ? listed.keys : [];
                listedOk = listed.ok;
            } catch (e) {
                listedOk = false;
                lastFailure = errorText(e);
            }
            for (const fileKey of keys) {
                if (!fileKey.startsWith(`${FILE_ROOT}/`)) continue;
                try {
                    const res = await store.read(fileKey);
                    if (!res.ok || res.value == null) continue;
                    const record = recordFromRaw(res.value);
                    if (!record) continue;
                    out[caseArchiveKey(record.user)] = record.envelope;
                    seen.add(record.user);
                } catch (e) {
                    lastFailure = errorText(e);
                }
            }
        }
        // Records still only in IndexedDB: a backup must not omit them, so
        // they are migrated (and returned) on the way out. Only when the file
        // listing succeeded: otherwise a legacy row could overwrite a file
        // whose read merely failed.
        if (listedOk) {
            for (const [user, envelope] of await listLegacyRecords()) {
                if (seen.has(user)) continue;
                out[caseArchiveKey(user)] = envelope;
                await writeFileRecord(store, user, envelope);
            }
        }
        return out;
    }
    for (const [user, envelope] of await listLegacyRecords()) out[caseArchiveKey(user)] = envelope;
    return out;
};

/** Put one backup record back. A restore MERGES with what is already archived:
 *  a backup taken yesterday must not delete the calls graded since. */
export const restoreCaseArchive = async (key: string, value: unknown): Promise<ArchiveWrite> => {
    const user = userFromCaseArchiveKey(key);
    if (!user) return { ok: false, added: 0, total: 0, error: `not a case-archive key: ${key}` };
    return appendCaseArchive(user, parseCaseArchive(value).cases);
};

/** Test-only: clear the durable store, the desktop files and the in-memory
 *  fallback. */
export const __resetCaseArchiveForTests = async (): Promise<void> => {
    memory.clear();
    lastFailure = null;
    const store = desktopStore();
    if (store?.list) {
        try {
            const listed = await store.list(`${FILE_ROOT}/`);
            for (const key of listed.ok ? listed.keys ?? [] : []) {
                if (key.startsWith(`${FILE_ROOT}/`)) await store.remove(key);
            }
        } catch {
            /* test cleanup is best-effort */
        }
    }
    if (typeof indexedDB !== 'undefined') {
        const db = await openArchiveDb();
        if (db) await db.clear(STORE_NAME);
    }
};
