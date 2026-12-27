/**
 * Where the archive of graded calls is kept: one file per user on desktop, IndexedDB on the web.
 *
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

/** Null when the file does not say whose it is. */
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
const readLegacyRecord = async (user: string): Promise<CaseArchiveEnvelope> => {
    if (typeof indexedDB === 'undefined') return memory.get(user) ?? emptyEnvelope();
    const db = await openArchiveDb();
    if (!db) return memory.get(user) ?? emptyEnvelope();
    try {
        const record = (await db.get(STORE_NAME, user)) as ArchiveRecord | undefined;
        return parseCaseArchive(record?.envelope);
    } catch {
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

const readRecord = async (user: string): Promise<CaseArchiveEnvelope> => {
    const store = desktopStore();
    if (!store) return readLegacyRecord(user);
    let file: { ok: boolean; value?: string | null };
    try {
        file = await store.read(archiveFileKey(user));
    } catch {
        file = { ok: false };
    }
    if (file.ok && file.value != null) return envelopeFromRaw(file.value);
    // The file may still hold the archive, so nothing is written here.
    if (!file.ok) return readLegacyRecord(user);
    // No file yet: move an older August's copy over.
    const legacy = await readLegacyRecord(user);
    if (legacy.cases.length > 0) await writeFileRecord(store, user, legacy);
    return legacy;
};

/** Oldest first. */
export const readCaseArchive = async (user: string): Promise<TradeCase[]> => (await readRecord(user)).cases;

/** Adding the same calls twice changes nothing. */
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
                try {
                    const res = await store.read(fileKey);
                    if (!res.ok || res.value == null) continue;
                    const record = recordFromRaw(res.value);
                    if (!record) continue;
                    out[caseArchiveKey(record.user)] = record.envelope;
                    seen.add(record.user);
                } catch { /* this file is skipped */ }
            }
        }
        // Move over users who only have an older August's copy. Skipped when the files could not be listed, because
        // the old copy could then replace a newer file.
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
