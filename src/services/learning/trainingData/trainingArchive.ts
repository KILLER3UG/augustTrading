/**
 * The training archive: every signal, skipped idea and trade, with what happened after.
 *
 * One file per user on desktop, IndexedDB on the web, and plain memory in tests. A saved archive that can't be read
 * is never written over: it may still be whole, or be repaired by hand.
 */

import { openDB, type IDBPDatabase } from 'idb';
import type { SignalRow } from '../../../types/signal';
import type { LoggedTrade } from '../../../types/trade';
import type { TrainingArchiveEnvelope, UnifiedTrainingRecord } from '../../../types/training';
import type { DeclineRecord } from '../../trade/declineLog';
import { readSignals } from '../../signals/signalLedger';
import { listDeclines } from '../../trade/declineLog';
import { desktopStore, hash32 } from '../../infrastructure/desktopFileStore';
import { getActiveUsername } from '../../../utils/activeUser';
import { isRecord } from '../../../utils/isRecord';
import { trainingRecordFromDecline, trainingRecordFromLoggedTrade, trainingRecordFromSignal } from './archiveRecords';
import { mergeTrainingArchive } from './mergeArchive';

// Callers load this file only when they need it, and use these together with it.
export { trainingRecordFromLoggedTrade, trainingRecordFromSignal };

const ARCHIVE_VERSION = 1;
const DB_NAME = 'august-training-archive';
const STORE_NAME = 'archives';
const DB_VERSION = 1;
const FILE_ROOT = 'training_archive';
const SEGMENT_MAX = 120;
const WINDOWS_RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

const memoryStore = new Map<string, TrainingArchiveEnvelope>();
let dbPromise: Promise<IDBPDatabase | null> | null = null;

/** The user name as a safe file name. Windows refuses names such as `con` and `nul`. */
const escapeSegment = (raw: string): string => {
    let escaped = raw.replace(/[^A-Za-z0-9._]/g, ch => `-${ch.codePointAt(0)!.toString(16)}`);
    if (!escaped || escaped === '.' || escaped === '..' || WINDOWS_RESERVED_RE.test(escaped)) {
        escaped = `--${escaped}`;
    }
    if (escaped.length <= SEGMENT_MAX) return escaped;
    return `${escaped.slice(0, SEGMENT_MAX - 10)}--${hash32(escaped)}`;
};

const fileKeyForUser = (user: string): string => `${FILE_ROOT}/${escapeSegment(user)}`;

const openArchiveDb = async (): Promise<IDBPDatabase | null> => {
    if (typeof indexedDB === 'undefined') return null;
    if (!dbPromise) {
        dbPromise = openDB(DB_NAME, DB_VERSION, {
            upgrade(db) {
                if (!db.objectStoreNames.contains(STORE_NAME)) {
                    db.createObjectStore(STORE_NAME, { keyPath: 'user' });
                }
            },
        }).catch(() => null);
    }
    return dbPromise;
};

/** Null when this is not an archive at all. */
const recordsIn = (raw: unknown): UnifiedTrainingRecord[] | null => {
    const list = Array.isArray(raw)
        ? raw
        : isRecord(raw) && Array.isArray(raw.records)
            ? raw.records
            : isRecord(raw) && isRecord(raw.envelope) && Array.isArray(raw.envelope.records)
                ? raw.envelope.records
                : null;
    return list && mergeTrainingArchive([], list as UnifiedTrainingRecord[]);
};

interface ArchiveRead {
    records: UnifiedTrainingRecord[];
    /** Set when the saved archive could not be read. `records` is then only what else was found: show it, don't save it. */
    error?: string;
}

/** The web's copy, or what this session has in memory. */
const loadBrowserArchive = async (user: string): Promise<ArchiveRead> => {
    const inMemory = memoryStore.get(user)?.records ?? [];
    const db = await openArchiveDb();
    if (!db) return { records: inMemory };
    try {
        const row = await db.get(STORE_NAME, user) as { envelope?: unknown } | undefined;
        if (!row) return { records: inMemory };
        const records = recordsIn(row.envelope ?? row);
        return records ? { records } : { records: inMemory, error: 'the saved archive is damaged' };
    } catch (err) {
        return { records: inMemory, error: errorText(err) };
    }
};

const loadArchive = async (user: string): Promise<ArchiveRead> => {
    const desk = desktopStore();
    if (!desk) return loadBrowserArchive(user);
    let problem: string;
    try {
        const res = await desk.read(fileKeyForUser(user));
        // No file yet.
        if (res.ok && res.value == null) return loadBrowserArchive(user);
        const records = res.ok ? recordsIn(JSON.parse(res.value ?? '')) : null;
        if (records) return { records };
        problem = res.ok ? 'the saved file is damaged' : res.error ?? 'read failed';
    } catch (err) {
        problem = err instanceof SyntaxError ? 'the saved file is damaged' : errorText(err);
    }
    return { ...await loadBrowserArchive(user), error: problem };
};

export const readTrainingArchive = async (
    user: string = getActiveUsername(),
): Promise<UnifiedTrainingRecord[]> => (await loadArchive(user)).records;

// One write at a time: each reads the archive, adds to it and saves it.
let writeChain: Promise<unknown> = Promise.resolve();
const withWriteLock = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = writeChain.then(fn, fn);
    writeChain = next.then(() => undefined, () => undefined);
    return next;
};

export interface TrainingArchiveWriteResult {
    ok: boolean;
    added: number;
    total: number;
    error?: string;
}

export const upsertTrainingRecords = (
    incoming: readonly UnifiedTrainingRecord[],
    user: string = getActiveUsername(),
): Promise<TrainingArchiveWriteResult> => withWriteLock(async () => {
    const { records: existing, error: readError } = await loadArchive(user);
    if (readError) {
        const error = `The saved training archive could not be read, so nothing was added to it: ${readError}`;
        return { ok: false, added: 0, total: existing.length, error };
    }
    const merged = mergeTrainingArchive(existing, incoming);
    const added = Math.max(0, merged.length - existing.length);
    const envelope: TrainingArchiveEnvelope = { v: ARCHIVE_VERSION, records: merged };

    const desk = desktopStore();
    if (desk) {
        const payload = JSON.stringify({ user, envelope, updatedAt: Date.now() });
        const res = await desk.write(fileKeyForUser(user), payload);
        if (!res.ok) return { ok: false, added: 0, total: existing.length, error: res.error ?? 'write failed' };
        memoryStore.set(user, envelope);
        return { ok: true, added, total: merged.length };
    }
    const db = await openArchiveDb();
    if (db) {
        try {
            await db.put(STORE_NAME, { user, envelope, updatedAt: Date.now() });
            memoryStore.set(user, envelope);
            return { ok: true, added, total: merged.length };
        } catch (err) {
            return { ok: false, added: 0, total: existing.length, error: errorText(err) };
        }
    }
    memoryStore.set(user, envelope);
    return { ok: true, added, total: merged.length };
});

/** Closed paper trades, including those from before an account reset. */
const loadPaperTradesForArchive = async (user: string): Promise<LoggedTrade[]> => {
    try {
        const [{ getPaperAccount }, { mergePaperSettlements }] = await Promise.all([
            import('../../paper/PaperBrokerService'),
            import('../../paper/paperJournal'),
        ]);
        const acct = await getPaperAccount(user);
        const allSlices = [...acct.closedTrades, ...(acct.pastTrades ?? [])];
        if (allSlices.length === 0) return [];
        const openIds = new Set(acct.positions.map(p => p.id));
        return mergePaperSettlements([], allSlices, openIds);
    } catch {
        return [];
    }
};

/** Adds every signal, skipped idea and trade August knows about, and returns the whole archive. */
export const syncTrainingArchive = async (opts: {
    user?: string;
    trades?: readonly LoggedTrade[];
    signals?: readonly SignalRow[];
    declines?: readonly DeclineRecord[];
    includePaperAccount?: boolean;
} = {}): Promise<UnifiedTrainingRecord[]> => {
    const user = opts.user ?? getActiveUsername();
    const signals = opts.signals ?? readSignals(user);
    const declines = opts.declines ?? listDeclines(user);
    const passedTrades = opts.trades ?? [];
    const paperTrades = opts.includePaperAccount !== false ? await loadPaperTradesForArchive(user) : [];

    // A trade passed in may carry the trader's notes, so it wins over the paper account's copy.
    const seenTradeIds = new Set(passedTrades.map(t => t.id));
    const mergedTrades = [...passedTrades, ...paperTrades.filter(t => !seenTradeIds.has(t.id))];

    const incoming: UnifiedTrainingRecord[] = [
        ...signals.map(s => trainingRecordFromSignal(s)),
        ...declines.map(d => trainingRecordFromDecline(d)),
        ...mergedTrades.map(t => trainingRecordFromLoggedTrade(t)),
    ];
    if (incoming.length > 0) {
        await upsertTrainingRecords(incoming, user);
    }
    return readTrainingArchive(user);
};

/** Tests only. */
export const __resetTrainingArchiveForTests = (user?: string): void => {
    if (user) memoryStore.delete(user);
    else memoryStore.clear();
};
