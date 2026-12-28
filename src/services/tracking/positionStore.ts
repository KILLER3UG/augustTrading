/**
 * Stores tracked positions, post-mortems and the post-mortem queue, apart from the user profile so that a
 * profile save cannot overwrite them. Mobile uses the `tracking_store` SQLite table; desktop and web use
 * `storeBackend`.
 *
 * - Every write is read back before it counts as saved.
 * - If a read fails, the write is refused, so a damaged store is not replaced by an empty one.
 * - Closed positions are limited to the newest `TRACKED_MAX_CLOSED_POSITIONS`. Open positions, post-mortems and
 *   the queue are never cut.
 */

import type {
    DiagnosisQueueItem,
    TrackedDiagnosis,
    TrackedPosition,
} from '../../types/tracking';
import { TRACKED_MAX_CLOSED_POSITIONS } from '../../types/tracking';
import { parseTrackedDiagnosis, parseTrackedPosition } from '../../schemas/tracking';
import {
    jsonStoreKey,
    parseJsonValue,
    readJsonRaw,
    removeJson,
    writeJson,
    type JsonStoreKey,
} from '../infrastructure/jsonStore';
import { isNativePlatform } from '../infrastructure/runtimePlatform';
import { getSqliteDb } from '../infrastructure/profileStore/sqlite/connection';
import { runExclusiveWrite } from '../infrastructure/writeLock';
import { getPreference, removePreference } from '../infrastructure/PreferencesService';
import { isTerminal } from './positionBasics';

export type TrackingKind = 'positions' | 'diagnoses' | 'diagnosis_queue';

export type TrackingRead<T> =
    | { ok: true; value: T; skipped: number }
    | { ok: false; error: string };

export type TrackingWrite =
    | { ok: true }
    | { ok: false; error: string };

const storeKey = <T>(kind: TrackingKind, username: string): JsonStoreKey<T> =>
    jsonStoreKey<T>(`tracked_${kind}_v1_${username}`);

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** One queue of writes per key, so two saves at the same time do not lose one. */
const writeChains = new Map<string, Promise<unknown>>();
const withKeyLock = <T>(key: string, body: () => Promise<T>): Promise<T> => {
    const previous = writeChains.get(key) ?? Promise.resolve();
    const next = previous.then(body, body);
    writeChains.set(key, next.then(() => undefined, () => undefined));
    return next;
};

const nativeRead = async (
    kind: TrackingKind,
    username: string,
): Promise<{ ok: true; value: string | null } | { ok: false; error: string }> => {
    const db = getSqliteDb();
    if (!db) return { ok: false, error: 'SQLite is not initialized' };
    try {
        const result = await db.query(
            'SELECT payload FROM tracking_store WHERE username = ? AND kind = ?',
            [username, kind],
        );
        const payload = result.values?.[0]?.payload;
        if (typeof payload === 'string') return { ok: true, value: payload };
        // A restored backup puts its copy in Preferences. Move it into SQLite once; an existing SQLite row always wins.
        let legacy: string | null = null;
        try {
            legacy = await getPreference(storeKey(kind, username));
        } catch {
            legacy = null;
        }
        if (legacy === null) return { ok: true, value: null };
        await runExclusiveWrite(async () => {
            await db.run(
                'INSERT OR REPLACE INTO tracking_store (username, kind, payload, updatedAt) VALUES (?, ?, ?, ?)',
                [username, kind, legacy, new Date().toISOString()],
            );
        });
        return { ok: true, value: legacy };
    } catch (e) {
        return { ok: false, error: errorText(e) };
    }
};

const nativeWrite = async (
    kind: TrackingKind,
    username: string,
    payload: string,
): Promise<TrackingWrite> => {
    const db = getSqliteDb();
    if (!db) return { ok: false, error: 'SQLite is not initialized' };
    try {
        await runExclusiveWrite(async () => {
            await db.run(
                'INSERT OR REPLACE INTO tracking_store (username, kind, payload, updatedAt) VALUES (?, ?, ?, ?)',
                [username, kind, payload, new Date().toISOString()],
            );
        });
        const back = await nativeRead(kind, username);
        if (!back.ok) return { ok: false, error: back.error };
        if (back.value !== payload) {
            return { ok: false, error: 'the store write could not be read back' };
        }
        return { ok: true };
    } catch (e) {
        return { ok: false, error: errorText(e) };
    }
};

const readRaw = async (
    kind: TrackingKind,
    username: string,
): Promise<{ ok: true; value: string | null } | { ok: false; error: string }> => {
    if (isNativePlatform()) return nativeRead(kind, username);
    return readJsonRaw(storeKey<string | null>(kind, username));
};

const writeRaw = async (
    kind: TrackingKind,
    username: string,
    value: unknown,
): Promise<TrackingWrite> => {
    const payload = JSON.stringify(value);
    if (isNativePlatform()) return nativeWrite(kind, username, payload);
    const wrote = await writeJson(storeKey(kind, username), value);
    if (!wrote.ok) return { ok: false, error: wrote.error };
    const back = await readRaw(kind, username);
    if (!back.ok) return { ok: false, error: back.error };
    if (back.value !== payload) {
        return { ok: false, error: 'the store write could not be read back' };
    }
    return { ok: true };
};

const readArray = async <T>(
    kind: TrackingKind,
    username: string,
    parse: (raw: unknown) => T | null,
): Promise<TrackingRead<T[]>> => {
    const raw = await readRaw(kind, username);
    if (!raw.ok) return raw;
    if (raw.value === null) return { ok: true, value: [], skipped: 0 };
    const parsedResult = parseJsonValue(raw.value, kind);
    if (!parsedResult.ok) return parsedResult;
    const parsed = parsedResult.value;
    if (!Array.isArray(parsed)) {
        return { ok: false, error: `stored ${kind} is not an array` };
    }
    const value: T[] = [];
    let skipped = 0;
    for (const item of parsed) {
        const valid = parse(item);
        if (valid === null) skipped += 1;
        else value.push(valid);
    }
    if (skipped > 0) {
        // Returning only the readable rows would let the next save delete the others. Refuse and keep the file as it is.
        console.warn(`[positionStore] ${skipped} unreadable ${kind} row(s); refusing to serve a partial list a save would overwrite`);
        return { ok: false, error: `stored ${kind} has ${skipped} unreadable row(s); refusing to overwrite them` };
    }
    return { ok: true, value, skipped };
};

/** Every running position plus the newest finished ones. */
export const prunePositions = (positions: readonly TrackedPosition[]): TrackedPosition[] => {
    const byId = new Map<string, TrackedPosition>();
    for (const p of positions) byId.set(p.id, p);
    const all = [...byId.values()];
    const terminal = all
        .filter(isTerminal)
        .sort((a, b) => (b.closedAt ?? b.openedAt) - (a.closedAt ?? a.openedAt));
    const keep = new Set(terminal.slice(0, TRACKED_MAX_CLOSED_POSITIONS).map(p => p.id));
    return all.filter(p => !isTerminal(p) || keep.has(p.id));
};

export const readTrackedPositions = async (
    username: string,
): Promise<TrackingRead<TrackedPosition[]>> =>
    readArray('positions', username, parseTrackedPosition);

/** Add or replace one position. */
export const saveTrackedPosition = async (
    username: string,
    position: TrackedPosition,
): Promise<TrackingWrite> => {
    const key = storeKey('positions', username);
    return withKeyLock(key, async () => {
        const read = await readTrackedPositions(username);
        if (!read.ok) return { ok: false as const, error: read.error };
        const next = read.value.filter(p => p.id !== position.id);
        next.push(position);
        return writeRaw('positions', username, prunePositions(next));
    });
};

export const readDiagnoses = async (
    username: string,
): Promise<TrackingRead<TrackedDiagnosis[]>> =>
    readArray('diagnoses', username, parseTrackedDiagnosis);

export const saveDiagnosis = async (
    username: string,
    diagnosis: TrackedDiagnosis,
): Promise<TrackingWrite> => {
    const key = storeKey('diagnoses', username);
    return withKeyLock(key, async () => {
        const read = await readDiagnoses(username);
        if (!read.ok) return { ok: false as const, error: read.error };
        const next = read.value.filter(d => d.id !== diagnosis.id);
        next.push(diagnosis);
        // The post-mortems are the record that skills point to, so they are never cut.
        return writeRaw('diagnoses', username, next);
    });
};

const parseQueueItem = (raw: unknown): DiagnosisQueueItem | null => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const item = raw as Partial<DiagnosisQueueItem>;
    if (typeof item.id !== 'string' || !item.id) return null;
    if (typeof item.tradeId !== 'string' || !item.tradeId) return null;
    if (typeof item.queuedAt !== 'number' || !Number.isFinite(item.queuedAt)) return null;
    if (item.status !== 'pending' && item.status !== 'running'
        && item.status !== 'done' && item.status !== 'failed') return null;
    return {
        id: item.id,
        tradeId: item.tradeId,
        ...(item.source === 'journal' || item.source === 'signal' ? { source: item.source } : {}),
        queuedAt: item.queuedAt,
        attempts: typeof item.attempts === 'number' && Number.isFinite(item.attempts) ? item.attempts : 0,
        status: item.status,
        ...(typeof item.lastError === 'string' ? { lastError: item.lastError } : {}),
        ...(typeof item.startedAt === 'number' ? { startedAt: item.startedAt } : {}),
        ...(typeof item.finishedAt === 'number' ? { finishedAt: item.finishedAt } : {}),
    };
};

export const readDiagnosisQueue = async (
    username: string,
): Promise<TrackingRead<DiagnosisQueueItem[]>> =>
    readArray('diagnosis_queue', username, parseQueueItem);

export const writeDiagnosisQueue = async (
    username: string,
    queue: readonly DiagnosisQueueItem[],
): Promise<TrackingWrite> => {
    const key = storeKey('diagnosis_queue', username);
    return withKeyLock(key, async () =>
        writeRaw('diagnosis_queue', username, [...queue]),
    );
};

export interface TrackingSnapshot {
    positions: string | null;
    diagnoses: string | null;
    diagnosis_queue: string | null;
}

/** The stored documents as raw text, for backups. Read through the tracker's own backend: on mobile that is SQLite. */
export const readTrackingSnapshot = async (
    username: string,
): Promise<{ ok: true; snapshot: TrackingSnapshot } | { ok: false; error: string }> => {
    const positions = await readRaw('positions', username);
    if (!positions.ok) return positions;
    const diagnoses = await readRaw('diagnoses', username);
    if (!diagnoses.ok) return diagnoses;
    const queue = await readRaw('diagnosis_queue', username);
    if (!queue.ok) return queue;
    return {
        ok: true,
        snapshot: {
            positions: positions.value,
            diagnoses: diagnoses.value,
            diagnosis_queue: queue.value,
        },
    };
};

/** For tests: delete this user's tracking data. */
export const __clearTrackingForTests = async (username: string): Promise<void> => {
    for (const kind of ['positions', 'diagnoses', 'diagnosis_queue'] as const) {
        if (isNativePlatform()) {
            const db = getSqliteDb();
            if (db) {
                try {
                    await runExclusiveWrite(async () => {
                        await db.run('DELETE FROM tracking_store WHERE username = ? AND kind = ?', [username, kind]);
                    });
                } catch { /* best effort */ }
            }
            try { await removePreference(storeKey(kind, username)); } catch { /* best effort */ }
        } else {
            await removeJson(storeKey(kind, username));
        }
    }
};
