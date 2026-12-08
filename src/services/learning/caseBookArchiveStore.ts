/**
 * caseBookArchiveStore — the durable half of the case-book archive.
 *
 * STORAGE. A dedicated IndexedDB database (`august-case-book`, one `archives`
 * object store keyed by user), the same pattern as the message-image side
 * store: the profile database (`FuturesAI-DB`) is the trader's profile, and
 * bumping ITS schema version for a learning archive would put every profile
 * read at risk. IndexedDB is available in the Electron renderer, the web build
 * and the Capacitor WebView, so this needs no native dependency.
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

interface ArchiveRecord {
    user: string;
    envelope: CaseArchiveEnvelope;
    updatedAt: number;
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

/** Why the durable store degraded to memory, if it did. Read by tests and by
 *  a caller that wants to say so; never thrown. */
export const caseArchiveFailure = (): string | null => lastFailure;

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
            lastFailure = e instanceof Error ? e.message : String(e);
            return null;
        }
    })();
    return dbPromise;
};

const readRecord = async (user: string): Promise<CaseArchiveEnvelope> => {
    const db = await openArchiveDb();
    if (!db) return memory.get(user) ?? { v: CASE_ARCHIVE_VERSION, cases: [] };
    try {
        const record = (await db.get(STORE_NAME, user)) as ArchiveRecord | undefined;
        return parseCaseArchive(record?.envelope);
    } catch (e) {
        lastFailure = e instanceof Error ? e.message : String(e);
        return memory.get(user) ?? { v: CASE_ARCHIVE_VERSION, cases: [] };
    }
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
    const db = await openArchiveDb();
    if (!db) {
        memory.set(user, envelope);
        return { ok: true, added, total: merged.length };
    }
    try {
        await db.put(STORE_NAME, { user, envelope, updatedAt: Date.now() } satisfies ArchiveRecord);
        return { ok: true, added, total: merged.length };
    } catch (e) {
        lastFailure = e instanceof Error ? e.message : String(e);
        return { ok: false, added: 0, total: existing.cases.length, error: lastFailure };
    }
};

/** Every archive as backup-ready records keyed by their backup namespace. */
export const listCaseArchiveRecords = async (): Promise<Record<string, CaseArchiveEnvelope>> => {
    const out: Record<string, CaseArchiveEnvelope> = {};
    const db = await openArchiveDb();
    if (!db) {
        for (const [user, envelope] of memory) out[caseArchiveKey(user)] = envelope;
        return out;
    }
    try {
        const records = (await db.getAll(STORE_NAME)) as ArchiveRecord[];
        for (const record of records) {
            if (!record?.user) continue;
            out[caseArchiveKey(record.user)] = parseCaseArchive(record.envelope);
        }
    } catch (e) {
        lastFailure = e instanceof Error ? e.message : String(e);
    }
    return out;
};

/** Put one backup record back. A restore MERGES with what is already archived:
 *  a backup taken yesterday must not delete the calls graded since. */
export const restoreCaseArchive = async (key: string, value: unknown): Promise<ArchiveWrite> => {
    const user = userFromCaseArchiveKey(key);
    if (!user) return { ok: false, added: 0, total: 0, error: `not a case-archive key: ${key}` };
    return appendCaseArchive(user, parseCaseArchive(value).cases);
};

/** Test-only: clear both the durable store and the in-memory fallback. */
export const __resetCaseArchiveForTests = async (): Promise<void> => {
    memory.clear();
    lastFailure = null;
    const db = await openArchiveDb();
    if (db) await db.clear(STORE_NAME);
};
