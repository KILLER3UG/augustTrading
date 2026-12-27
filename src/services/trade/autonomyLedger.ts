/**
 * The activity feed: what August changed in the background, and how to undo each change.
 *
 * August makes these changes without asking, so each record holds what is needed to put the old state back. It is plain
 * data, so undo still works after a restart.
 */

import { getActiveUsername } from '../../utils/activeUser';
import { createEmitter } from '../../utils/emitter';
import { getPreferenceObject, setPreferenceObject } from '../infrastructure/PreferencesService';
import { skillLibraryVersion, listSkillFiles, getSkill } from '../learning/skills/skillFiles';
import { contentVersion } from '../learning/skills/skillMarkdown';
import { writeSkillFile } from '../learning/skills/writeSkill';

/** `agent` is an outside agent that writes through Agent access. */
export type AutonomySubsystem = 'memory' | 'skill' | 'chart' | 'watch' | 'sentinel' | 'learning' | 'agent';

/** How to undo a change, by the kind of thing that changed. */
export type AutonomyUndo =
    | { kind: 'memory-forget'; slug: string }
    | { kind: 'memory-restore'; entry: { slug: string; name?: string; title?: string; description: string; kind: string; body: string } }
    | { kind: 'memory-update'; slug: string; previous: { description: string; body: string; title?: string; version?: number } }
    | { kind: 'skill-restore'; slug: string; previous: { body: string; description: string; name?: string } }
    | { kind: 'chart-restore'; sessionId: string; symbol: string; drawings: unknown[] }
    | { kind: 'none' };

export interface AutonomyRecord {
    id: string;
    at: number;
    subsystem: AutonomySubsystem;
    /** The line the feed shows. */
    summary: string;
    undo?: AutonomyUndo;
    undoneAt?: number;
}

const KEY_PREFIX = 'autonomy_ledger_v1_';
const LEDGER_CAP = 100;

const ledgerChanges = createEmitter({ isolateErrors: false });
let cache: { user: string; records: AutonomyRecord[] } | null = null;

const keyFor = (username: string): string => `${KEY_PREFIX}${(username || 'default').trim() || 'default'}`;

export const subscribeAutonomyLedger = ledgerChanges.subscribe;

/** The save in progress. Readers wait for it, so they see a record that was just added. */
let pendingWrite: Promise<void> = Promise.resolve();

const readRecords = async (username: string): Promise<AutonomyRecord[]> => {
    if (cache && cache.user === username) return cache.records;
    try {
        const raw = await getPreferenceObject<{ records?: AutonomyRecord[] }>(keyFor(username));
        const records = Array.isArray(raw?.records) ? raw!.records! : [];
        cache = { user: username, records };
        return records;
    } catch {
        cache = { user: username, records: [] };
        return [];
    }
};

const writeRecords = async (username: string, records: AutonomyRecord[]): Promise<void> => {
    cache = { user: username, records };
    try {
        await setPreferenceObject(keyFor(username), { records });
    } catch { /* the audit trail never blocks the mutation it recorded */ }
    ledgerChanges.emit();
};

/** Adds a record at the top and drops the oldest over the limit. Saving happens in the background. */
export const appendAutonomyRecord = (
    record: Omit<AutonomyRecord, 'id' | 'at' | 'undoneAt'> & { at?: number },
    username: string = getActiveUsername(),
): AutonomyRecord => {
    const full: AutonomyRecord = {
        ...record,
        id: `auto-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
        at: record.at ?? Date.now(),
    };
    if (cache && cache.user === username) {
        cache = { user: username, records: [full, ...cache.records].slice(0, LEDGER_CAP) };
        ledgerChanges.emit();
    }
    pendingWrite = (async () => {
        await pendingWrite.catch(() => { /* the previous write already reported */ });
        const records = await readRecords(username);
        if (!records.some(r => r.id === full.id)) {
            await writeRecords(username, [full, ...records].slice(0, LEDGER_CAP));
        } else {
            await writeRecords(username, records);
        }
    })();
    return full;
};

export const listAutonomyRecords = async (username: string = getActiveUsername()): Promise<AutonomyRecord[]> => {
    await pendingWrite.catch(() => { /* a failed persist still serves the cache */ });
    return readRecords(username);
};

export const isAutonomyRecordUndone = (record: AutonomyRecord): boolean =>
    typeof record.undoneAt === 'number';

/** Whether to show the Undo button. */
export const canUndoAutonomyRecord = (record: AutonomyRecord): boolean =>
    !!record.undo && record.undo.kind !== 'none' && !isAutonomyRecordUndone(record);

/**
 * Undoes one change, through the same code that made it. The record stays in the feed, marked as undone. When undoing
 * throws, it is not marked, so the trader can try again.
 */
export const undoAutonomyRecord = async (
    id: string,
    username: string = getActiveUsername(),
): Promise<void> => {
    const records = await readRecords(username);
    const record = records.find(r => r.id === id);
    if (!record || !canUndoAutonomyRecord(record)) return;
    const undo = record.undo!;
    switch (undo.kind) {
        case 'memory-forget': {
            const { forgetProfileMemory } = await import('../learning/facts/writeFacts');
            forgetProfileMemory(undo.slug, username, 'model');
            break;
        }
        case 'memory-restore': {
            const { rememberProfileMemory } = await import('../learning/facts/writeFacts');
            const e = undo.entry;
            rememberProfileMemory({
                slug: e.slug, name: e.name, title: e.title,
                description: e.description, kind: e.kind as never, body: e.body,
                source: 'auto', tag: 'inferred', author: 'model',
            }, username);
            break;
        }
        case 'memory-update': {
            const { updateProfileMemory } = await import('../learning/facts/writeFacts');
            const { getProfileMemory } = await import('../learning/facts/readFacts');
            const current = getProfileMemory(undo.slug, username);
            updateProfileMemory({
                slug: undo.slug,
                mode: 'replace',
                body: undo.previous.body,
                ...(current ? { ifVersion: current.version } : {}),
            }, username);
            break;
        }
        case 'skill-restore': {
            // The save refuses a version that is not the current one, so pass the version as it is now.
            const current = getSkill(undo.slug);
            const all = listSkillFiles();
            await writeSkillFile({
                slug: undo.slug,
                name: undo.previous.name ?? undo.slug,
                description: undo.previous.description,
                body: undo.previous.body,
                ...(current ? { ifVersion: contentVersion(current.file.content) } : {}),
            }, username, {
                indexVersion: skillLibraryVersion(all),
                opened: new Map([[undo.slug, contentVersion(current ? current.file.content : undo.previous.body)]]),
            });
            break;
        }
        case 'chart-restore': {
            const { drawingsControl } = await import('./drawingsControl');
            drawingsControl('model', undo.sessionId, undo.symbol, username).replace(undo.drawings as never);
            if (typeof window !== 'undefined') {
                window.dispatchEvent(new CustomEvent('august:agent-drawings-changed', { detail: { sessionId: undo.sessionId, symbol: undo.symbol } }));
            }
            break;
        }
        case 'none':
            return;
    }
    const next = records.map(r => (r.id === id ? { ...r, undoneAt: Date.now() } : r));
    pendingWrite = writeRecords(username, next);
    await pendingWrite;
};

export const __resetAutonomyLedgerForTests = async (username: string = getActiveUsername()): Promise<void> => {
    await pendingWrite.catch(() => { /* whatever was in flight is obsolete */ });
    cache = null;
    try { await setPreferenceObject(keyFor(username), { records: [] }); } catch { /* fresh run */ }
    ledgerChanges.emit();
};
