/**
 * Corrections to notes in the notebook. One a model makes by itself is applied at once, and one the trader asked for waits
 * for their approval. Each is logged with who made it, why, and the text before and after, so it can be undone.
 */

import { MemoryFile } from '../../types/learning';
import { bytesOf } from '../../utils/memoryBudget';
import { SKILL_FOLDER } from './skills/skillFiles';
import { isHarnessRegeneratedTarget } from './notebook/modelNotes';
import { updateMemoryFileUnlocked } from './notebook/notebookFiles';
import { findFolderByName, uid, getMemoryFiles } from './notebook/notebookState';
import { withNotebookWriteLock } from './notebook/saveNotebook';
import { clearMemoryWriteFailure, recordMemoryWriteFailure } from './notebook/writeFailures';

export interface MemoryAmendment {
    id: string;
    fileId: string;
    fileName: string;
    kind: 'edit' | 'supersede';
    /** The whole new text for an edit, or the section to add for a supersede. */
    proposedContent: string;
    reason: string;
    proposedBy: string;
    status: 'pending' | 'approved' | 'rejected' | 'undone';
    createdAt: string;
    resolvedAt?: string;
    resolvedBy?: 'user' | 'model';
    /** The note before and after, for undo. */
    previousContent?: string;
    appliedContent?: string;
    appliedAt?: string;
    undoneAt?: string;
    sourceTurnId?: string;
}

const KEY_PREFIX = 'memory_amendments_v1';

/** Each user has their own list. Lists from older versions had no user in the key, so that key is still read. */
const keyFor = (): string => {
    const user = (typeof localStorage !== 'undefined' && localStorage.getItem('last_active_user')) || 'default';
    return `${KEY_PREFIX}:${user}`;
};
const LEGACY_KEY = KEY_PREFIX;

const nowIso = (): string => new Date().toISOString();

export const AMENDMENT_EVENT = 'august:memory-amendment';

const load = (): MemoryAmendment[] => {
    if (typeof window === 'undefined' || !window.localStorage) return [];
    try {
        const raw = window.localStorage.getItem(keyFor()) ?? window.localStorage.getItem(LEGACY_KEY);
        const parsed = raw ? JSON.parse(raw) : [];
        return Array.isArray(parsed) ? (parsed as MemoryAmendment[]) : [];
    } catch { return []; }
};

/** Throws when the list cannot be saved, and reports it, so that a correction is never lost without a word. */
const save = (items: MemoryAmendment[]): void => {
    if (typeof window === 'undefined' || !window.localStorage) return;
    const payload = JSON.stringify(items);
    try {
        window.localStorage.setItem(keyFor(), payload);
    } catch (e) {
        recordMemoryWriteFailure(e, 'amendments', bytesOf(payload));
        throw e;
    }
    clearMemoryWriteFailure('amendments');
};

const MAX_AMENDMENTS = 60;

export interface AmendValidation { ok: boolean; errors: string[] }

export const validateAmendment = (input: {
    proposedContent: string;
    reason: string;
    targetFile?: MemoryFile | null;
}): AmendValidation => {
    const errors: string[] = [];
    if (!(input.proposedContent ?? '').trim()) errors.push('proposedContent is required');
    if (input.proposedContent.length > 8000) errors.push('proposedContent exceeds 8000 chars');
    if (!(input.reason ?? '').trim()) errors.push('reason is required');
    if (!input.targetFile) errors.push('target file not found');
    else if (input.targetFile.folderId === findFolderByName(SKILL_FOLDER)?.id) errors.push('use skill_index and skill_write to change skills');
    // Notes a model wrote are auto-managed too, but August does not rebuild those, so they may be corrected.
    else if (isHarnessRegeneratedTarget(input.targetFile)) errors.push('harness-regenerated files (profile memory, pattern memory, recurring mistakes, suggestions) cannot be amended — they are rebuilt by the harness');
    else if (input.proposedContent === input.targetFile.content) errors.push('proposed content is identical to the current content');
    return { ok: errors.length === 0, errors };
};

/** Adds a correction to the list without applying it. Throws the reason when it is not valid, for the model to read. */
export const proposeAmendment = (
    fileId: string,
    kind: 'edit' | 'supersede',
    proposedContent: string,
    reason: string,
    proposedBy: string,
    getFileById: (id: string) => MemoryFile | null,
): MemoryAmendment => {
    const target = getFileById(fileId);
    const v = validateAmendment({ proposedContent, reason, targetFile: target });
    if (!v.ok) throw new Error(`Amendment rejected: ${v.errors.join('; ')}`);
    const items = load();
    const amendment: MemoryAmendment = {
        id: uid(),
        fileId,
        fileName: target!.name,
        kind,
        proposedContent: proposedContent.trim(),
        reason: reason.trim(),
        proposedBy,
        status: 'pending',
        createdAt: nowIso(),
    };
    save([amendment, ...items].slice(0, MAX_AMENDMENTS));
    try {
        window.dispatchEvent(new CustomEvent(AMENDMENT_EVENT, { detail: { id: amendment.id, fileName: amendment.fileName } }));
    } catch { /* non-DOM envs — ignore */ }
    return amendment;
};

export const listAmendments = (status?: MemoryAmendment['status']): MemoryAmendment[] => {
    const items = load();
    return status ? items.filter(a => a.status === status) : items;
};

/** Changes the note and says whether that worked. It does not update the list. */
export const applyAmendmentContent = async (
    a: MemoryAmendment,
    username: string,
): Promise<{ ok: boolean; error?: string }> => {
    // Read inside the lock, or a change made in the meantime would be overwritten.
    return withNotebookWriteLock(async () => {
        const file = getMemoryFiles().files.find(f => f.id === a.fileId);
        if (!file) return { ok: false, error: 'The note this correction targeted no longer exists, so nothing was changed.' };
        if (file.folderId === findFolderByName(SKILL_FOLDER)?.id) return { ok: false, error: 'Use skill_index and skill_write to change skills.' };
        const next = a.kind === 'supersede'
            ? `${file.content}

## Correction (${nowIso()})

${a.proposedContent}`
            : a.proposedContent;
        try {
            await updateMemoryFileUnlocked(a.fileId, { content: next }, username);
            return { ok: true };
        } catch (e) {
            return { ok: false, error: e instanceof Error ? e.message : String(e) };
        }
    });
};

/** Adds a correction and applies it at once: there is no human approval gate on memory writes. */
export const applyAmendmentNow = async (
    input: {
        fileId: string;
        kind: 'edit' | 'supersede';
        proposedContent: string;
        reason: string;
        proposedBy: string;
        sourceTurnId?: string;
    },
    resolveFile: (id: string) => MemoryFile | null,
    username: string,
): Promise<{ ok: boolean; amendment?: MemoryAmendment; error?: string }> => {
    const amendment = proposeAmendment(
        input.fileId,
        input.kind,
        input.proposedContent,
        input.reason,
        input.proposedBy,
        resolveFile,
    );
    amendment.sourceTurnId = input.sourceTurnId;
    const target = resolveFile(input.fileId);
    const previousContent = target?.content ?? '';
    const applied = await applyAmendmentContent(amendment, username);
    if (!applied.ok) {
        amendment.status = 'rejected';
        amendment.resolvedAt = nowIso();
        amendment.resolvedBy = 'model';
        save(load().map(a => a.id === amendment.id ? amendment : a));
        return { ok: false, amendment, error: applied.error };
    }
    amendment.status = 'approved';
    amendment.resolvedAt = nowIso();
    amendment.appliedAt = amendment.resolvedAt;
    amendment.resolvedBy = 'model';
    amendment.previousContent = previousContent;
    amendment.appliedContent = resolveFile(input.fileId)?.content ?? '';
    save(load().map(a => a.id === amendment.id ? amendment : a));
    return { ok: true, amendment };
};

/** Refuses when the note changed since, because undo would erase that change too. */
export const undoAmendment = async (
    id: string,
    username: string,
): Promise<{ ok: boolean; error?: string }> => {
    const items = load();
    const a = items.find(x => x.id === id);
    if (!a || a.status !== 'approved' || typeof a.previousContent !== 'string') {
        return { ok: false, error: 'that correction is not undoable' };
    }
    return withNotebookWriteLock(async () => {
        const file = getMemoryFiles().files.find(f => f.id === a.fileId);
        if (!file) return { ok: false, error: 'the note no longer exists' };
        if (file.folderId === findFolderByName(SKILL_FOLDER)?.id) return { ok: false, error: 'use skill_index and skill_write to change skills' };
        if (a.appliedContent !== undefined && file.content !== a.appliedContent) {
            return { ok: false, error: 'the note changed after this correction, so undo was refused' };
        }
        try {
            await updateMemoryFileUnlocked(a.fileId, { content: a.previousContent as string }, username);
            a.status = 'undone';
            a.undoneAt = nowIso();
            save(load().map(x => x.id === a.id ? a : x));
            return { ok: true };
        } catch (e) {
            return { ok: false, error: e instanceof Error ? e.message : String(e) };
        }
    });
};

/** Call this only after `applyAmendmentContent` said ok. */
export const approveAmendment = (id: string): MemoryAmendment | undefined => {
    const items = load();
    const a = items.find(x => x.id === id);
    if (!a || a.status !== 'pending') return undefined;
    a.status = 'approved';
    a.resolvedAt = nowIso();
    a.resolvedBy = 'user';
    save(items);
    return a;
};

/** The row stays, so a repeat of the same correction can be seen. */
export const rejectAmendment = (id: string): MemoryAmendment | undefined => {
    const items = load();
    const a = items.find(x => x.id === id);
    if (!a || a.status !== 'pending') return undefined;
    a.status = 'rejected';
    a.resolvedAt = nowIso();
    a.resolvedBy = 'user';
    save(items);
    return a;
};
