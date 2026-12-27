/**
 * Where the archive of graded calls is kept: one file per user on desktop, IndexedDB on the web.
 *
 * A saved archive that can't be read is never written over: it may still be whole, or be repaired by hand.
 * Backups include it through `listCaseArchiveRecords` and `restoreCaseArchive`.
 */
import { openDB, type IDBPDatabase } from 'idb';
import { desktopStore, hash32, type DesktopStoreBridge } from '../../infrastructure/desktopFileStore';
import type { TradeCase } from './tradeCase';
import {
    CASE_ARCHIVE_VERSION,
    caseArchiveKey,
    mergeCaseArchive,
    parseCaseArchive,
    readCaseEnvelope,
    userFromCaseArchiveKey,
    type CaseArchiveEnvelope,
} from './mergeCaseArchive';

const DB_NAME = 'august-case-book';
const STORE_NAME = 'archives';
const DB_VERSION = 1;
const FILE_ROOT = 'case_book';
/** The desktop store refuses longer file names. */
const SEGMENT_MAX = 120;

interface ArchiveRecord {
    user: string;
    envelope: CaseArchiveEnvelope;
    updatedAt: number;
}

export interface ArchiveWrite {
    ok: boolean;
    /** How many calls were new. */
    added: number;
    total: number;
    error?: string;
}

interface ArchiveRead {
    envelope: CaseArchiveEnvelope;
    /** Set when the saved archive could not be read. `envelope` is then only what else was found: show it, don't save it. */
    error?: string;
}

/** Used when there is no IndexedDB, as in tests. */
const memory = new Map<string, CaseArchiveEnvelope>();
let dbPromise: Promise<IDBPDatabase | null> | null = null;

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

const emptyEnvelope = (): CaseArchiveEnvelope => ({ v: CASE_ARCHIVE_VERSION, cases: [] });

/**
 * The user name as a safe file name. The dash is escaped too, so two names can never share a file. `--` never comes
 * out of the escaping, so it can mark an empty or shortened name.
 */
const escapeSegment = (raw: string): string => {
    const escaped = raw.replace(/[^A-Za-z0-9._]/g, ch => `-${ch.codePointAt(0)!.toString(16)}`);
    if (!escaped) return '--';
    if (escaped === '.' || escaped === '..') return `--${escaped}`;
    if (escaped.length <= SEGMENT_MAX) return escaped;
    return `${escaped.slice(0, SEGMENT_MAX - 10)}--${hash32(escaped)}`;
};

const archiveFileKey = (user: string): string => `${FILE_ROOT}/${escapeSegment(user)}`;

/** Null when the file is damaged. An empty `user` means the file does not say whose it is. */
const parseArchiveFile = (raw: string): { user: string; envelope: CaseArchiveEnvelope } | null => {
    try {
        const value: unknown = JSON.parse(raw);
        const file = (value && typeof value === 'object' ? value : {}) as Partial<ArchiveRecord>;
        const envelope = readCaseEnvelope(file.envelope ?? value);
        if (!envelope) return null;
        return { user: typeof file.user === 'string' && file.user.trim() ? file.user : '', envelope };
    } catch {
        return null;
    }
};

const openArchiveDb = (): Promise<IDBPDatabase | null> => {
    if (dbPromise) return dbPromise;
    dbPromise = (async () => {
        if (typeof indexedDB === 'undefined') return null;
        try {
            return await openDB(DB_NAME, DB_VERSION, {
                upgrade(db) {
                    if (!db.objectStoreNames.contains(STORE_NAME)) {
                        db.createObjectStore(STORE_NAME, { keyPath: 'user' });
                    }
                },
            });
        } catch {
            // The archive still works in memory, but is gone after a restart.
            return null;
        }
    })();
    return dbPromise;
};

/** The web's copy. On desktop, an older August kept the archive here. */
const readLegacyRecord = async (user: string): Promise<ArchiveRead> => {
    const inMemory = memory.get(user) ?? emptyEnvelope();
    const db = await openArchiveDb();
    if (!db) return { envelope: inMemory };
    try {
        const record = (await db.get(STORE_NAME, user)) as ArchiveRecord | undefined;
        if (!record) return { envelope: emptyEnvelope() };
        const envelope = readCaseEnvelope(record.envelope);
        return envelope ? { envelope } : { envelope: inMemory, error: 'the saved archive is damaged' };
    } catch (e) {
        return { envelope: inMemory, error: errorText(e) };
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
    } catch {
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

const readArchiveFile = async (
    store: DesktopStoreBridge,
    fileKey: string,
): Promise<{ raw: string | null } | { error: string }> => {
    try {
        const res = await store.read(fileKey);
        return res.ok ? { raw: res.value ?? null } : { error: res.error ?? 'desktop store read failed' };
    } catch (e) {
        return { error: errorText(e) };
    }
};

const readRecord = async (user: string): Promise<ArchiveRead> => {
    const store = desktopStore();
    if (!store) return readLegacyRecord(user);
    const file = await readArchiveFile(store, archiveFileKey(user));
    if ('error' in file) return { ...await readLegacyRecord(user), error: file.error };
    if (file.raw !== null) {
        const saved = parseArchiveFile(file.raw);
        if (saved) return { envelope: saved.envelope };
        return { ...await readLegacyRecord(user), error: 'the saved file is damaged' };
    }
    // No file yet: move an older August's copy over.
    const legacy = await readLegacyRecord(user);
    if (!legacy.error && legacy.envelope.cases.length > 0) await writeFileRecord(store, user, legacy.envelope);
    return legacy;
};

/** Oldest first. */
export const readCaseArchive = async (user: string): Promise<TradeCase[]> => (await readRecord(user)).envelope.cases;

/** Adding the same calls twice changes nothing. */
export const appendCaseArchive = async (user: string, incoming: readonly TradeCase[]): Promise<ArchiveWrite> => {
    const { envelope: existing, error: readError } = await readRecord(user);
    if (readError) {
        const error = `The saved case archive could not be read, so nothing was added to it: ${readError}`;
        return { ok: false, added: 0, total: existing.cases.length, error };
    }
    const before = new Set(existing.cases.map(c => c.id));
    const merged = mergeCaseArchive(existing.cases, incoming);
    const added = merged.filter(c => !before.has(c.id)).length;
    const envelope: CaseArchiveEnvelope = { v: CASE_ARCHIVE_VERSION, cases: merged };
    const store = desktopStore();
    if (store) {
        const written = await writeFileRecord(store, user, envelope);
        if (written.ok) return { ok: true, added, total: merged.length };
        return { ok: false, added: 0, total: existing.cases.length, error: written.error ?? 'desktop store write failed' };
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
        return { ok: false, added: 0, total: existing.cases.length, error: errorText(e) };
    }
};

/** Every user's archive, for a backup. */
export const listCaseArchiveRecords = async (): Promise<Record<string, CaseArchiveEnvelope>> => {
    const out: Record<string, CaseArchiveEnvelope> = {};
    const store = desktopStore();
    if (store) {
        const seen = new Set<string>();
        const unreadable = new Set<string>();
        let listedOk = true;
        if (store.list) {
            let keys: string[] = [];
            try {
                const listed = await store.list(`${FILE_ROOT}/`);
                keys = listed.ok && Array.isArray(listed.keys) ? listed.keys : [];
                listedOk = listed.ok;
            } catch {
                listedOk = false;
            }
            for (const fileKey of keys) {
                if (!fileKey.startsWith(`${FILE_ROOT}/`)) continue;
                const file = await readArchiveFile(store, fileKey);
                const saved = 'raw' in file && file.raw !== null ? parseArchiveFile(file.raw) : null;
                if (!saved?.user) {
                    unreadable.add(fileKey);
                    continue;
                }
                out[caseArchiveKey(saved.user)] = saved.envelope;
                seen.add(saved.user);
            }
        }
        // Move over users who only have an older August's copy. Skipped when the files could not be listed, because
        // the old copy could then replace a newer file.
        if (listedOk) {
            for (const [user, envelope] of await listLegacyRecords()) {
                if (seen.has(user)) continue;
                out[caseArchiveKey(user)] = envelope;
                if (!unreadable.has(archiveFileKey(user))) await writeFileRecord(store, user, envelope);
            }
        }
        return out;
    }
    for (const [user, envelope] of await listLegacyRecords()) out[caseArchiveKey(user)] = envelope;
    return out;
};

/** Adds a backup to what is already here, so calls graded since the backup stay. */
export const restoreCaseArchive = async (key: string, value: unknown): Promise<ArchiveWrite> => {
    const user = userFromCaseArchiveKey(key);
    if (!user) return { ok: false, added: 0, total: 0, error: `not a case-archive key: ${key}` };
    return appendCaseArchive(user, parseCaseArchive(value).cases);
};

/** Tests only. */
export const __resetCaseArchiveForTests = async (): Promise<void> => {
    memory.clear();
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
