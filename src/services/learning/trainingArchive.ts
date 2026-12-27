/**
 * trainingArchive — durable persistence and cross-store synchronization for
 * the unified append-only training corpus.
 *
 * STORAGE:
 *  - Desktop: atomic JSON file under `<userData>/store/training_archive/<user>`
 *    (outside localStorage's 5 MiB quota).
 *  - Web: dedicated IndexedDB database (`august-training-archive`).
 *  - Node tests: in-memory map (`__resetTrainingArchiveForTests`).
 */

import { openDB, type IDBPDatabase } from 'idb';
import type { SignalRow } from '../../types/signal';
import type { LoggedTrade } from '../../types/trade';
import type { TrainingArchiveEnvelope, UnifiedTrainingRecord } from '../../types/training';
import type { DeclineRecord } from '../trade/declineLog';
import { readSignals } from '../signals/signalLedger';
import { listDeclines } from '../trade/declineLog';
import { desktopStore, hash32 } from '../infrastructure/desktopFileStore';
import { getActiveUsername } from '../../utils/activeUser';
import {
    mergeTrainingArchive,
    TRAINING_ARCHIVE_MAX_RECORDS,
    TRAINING_ARCHIVE_VERSION,
    trainingRecordFromDecline,
    trainingRecordFromLoggedTrade,
    trainingRecordFromSignal,
} from './trainingArchiveCore';

export {
    archiveKeyOf,
    isUnifiedTrainingRecord,
    mergeTrainingArchive,
    TRAINING_ARCHIVE_MAX_RECORDS,
    TRAINING_ARCHIVE_VERSION,
    trainingRecordFromDecline,
    trainingRecordFromLoggedTrade,
    trainingRecordFromSignal,
} from './trainingArchiveCore';

const DB_NAME = 'august-training-archive';
const STORE_NAME = 'archives';
const DB_VERSION = 1;
const FILE_ROOT = 'training_archive';
const SEGMENT_MAX = 120;
const WINDOWS_RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;

const memoryStore = new Map<string, TrainingArchiveEnvelope>();
let dbPromise: Promise<IDBPDatabase | null> | null = null;

const isRecord = (v: unknown): v is Record<string, unknown> =>
    Boolean(v) && typeof v === 'object' && !Array.isArray(v);

/** Safe desktop store filename segment (escapes special chars & Windows reserved device names). */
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

const parseEnvelope = (raw: unknown): TrainingArchiveEnvelope => {
    const list = Array.isArray(raw)
        ? raw
        : isRecord(raw) && Array.isArray(raw.records)
            ? raw.records
            : isRecord(raw) && isRecord(raw.envelope) && Array.isArray(raw.envelope.records)
                ? raw.envelope.records
                : [];
    return { v: TRAINING_ARCHIVE_VERSION, records: mergeTrainingArchive([], list as UnifiedTrainingRecord[]) };
};

export const readTrainingArchive = async (
    user: string = getActiveUsername(),
): Promise<UnifiedTrainingRecord[]> => {
    const desk = desktopStore();
    if (desk) {
        const res = await desk.read(fileKeyForUser(user));
        if (res.ok && res.value) {
            try { return parseEnvelope(JSON.parse(res.value)).records; } catch { /* fall through */ }
        }
    }
    const db = await openArchiveDb();
    if (db) {
        try {
            const row = await db.get(STORE_NAME, user) as { envelope?: unknown } | undefined;
            if (row) return parseEnvelope(row.envelope ?? row).records;
        } catch { /* fall through */ }
    }
    return memoryStore.get(user)?.records ?? [];
};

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
    const existing = await readTrainingArchive(user);
    const merged = mergeTrainingArchive(existing, incoming, TRAINING_ARCHIVE_MAX_RECORDS);
    const added = Math.max(0, merged.length - existing.length);
    const envelope: TrainingArchiveEnvelope = { v: TRAINING_ARCHIVE_VERSION, records: merged };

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
            return { ok: false, added: 0, total: existing.length, error: err instanceof Error ? err.message : String(err) };
        }
    }
    memoryStore.set(user, envelope);
    return { ok: true, added, total: merged.length };
});

/** Load PaperAccount closedTrades + pastTrades into LoggedTrade[] so reset-archived paper trades are never missed. */
const loadPaperTradesForArchive = async (user: string): Promise<LoggedTrade[]> => {
    try {
        const [{ getPaperAccount }, { mergePaperSettlements }] = await Promise.all([
            import('../paper/PaperBrokerService'),
            import('../paper/paperJournal'),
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

/** Sync live signals, declines, paper account (including pastTrades), and logged trades into the archive. */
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

    // Deduplicate paperTrades against passedTrades (prefer passedTrades which may carry manual notes/lessons)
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

/** Test-only reset of the in-memory store. */
export const __resetTrainingArchiveForTests = (user?: string): void => {
    if (user) memoryStore.delete(user);
    else memoryStore.clear();
};
