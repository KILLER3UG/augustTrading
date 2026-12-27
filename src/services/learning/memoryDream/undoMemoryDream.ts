/** Undoes a clean-up: both memory files and the skills it demoted. The last one can be undone until August restarts. */

import { getActiveUsername } from '../../../utils/activeUser';
import { undoMemorySnapshot } from '../curatedMemory/editCuratedMemory';
import { recordRejectedFingerprint } from '../rejectedFingerprints';
import { undoSkillMetaSnapshot, type SkillMeta } from '../skills/skillStatus';
import { skillDemotionFingerprintParts } from './demoteLosingSkills';
import type { DreamRunResult } from './runMemoryDream';

export interface DreamUndoPayload {
    beforeSnapshot: { userMd: string; memoryMd: string };
    skillMetaUndoSnapshot?: Record<string, SkillMeta>;
    demotedSlugs?: string[];
}

const lastDreamUndoByUser = new Map<string, DreamUndoPayload>();
const dreamUndoListeners = new Set<() => void>();

export const setLastDreamUndo = (username: string, payload: DreamUndoPayload | null): void => {
    const clean = username || 'default';
    if (payload) lastDreamUndoByUser.set(clean, payload);
    else lastDreamUndoByUser.delete(clean);
    for (const fn of dreamUndoListeners) {
        try { fn(); } catch { /* one listener must not stop the others */ }
    }
};

export const getLastDreamUndo = (username = getActiveUsername() || 'default'): DreamUndoPayload | null =>
    lastDreamUndoByUser.get(username || 'default') ?? null;

export const subscribeLastDreamUndo = (listener: () => void): (() => void) => {
    dreamUndoListeners.add(listener);
    return () => { dreamUndoListeners.delete(listener); };
};

/** What is needed to undo this run, or null if it changed nothing. */
export const buildDreamUndoPayload = (result: DreamRunResult): DreamUndoPayload | null => {
    if (!result?.ran || !result.undoSnapshot) return null;
    const demotedSlugs = result.demotedSkills?.map(d => d.slug).filter(Boolean) ?? [];
    return {
        beforeSnapshot: result.undoSnapshot,
        ...(result.skillMetaUndoSnapshot ? { skillMetaUndoSnapshot: result.skillMetaUndoSnapshot } : {}),
        ...(demotedSlugs.length > 0 ? { demotedSlugs } : {}),
    };
};

/** Returns true when everything was put back. The skills go on the rejected list, so they are not demoted again. */
export const undoMemoryDream = async (
    beforeSnapshot: { userMd: string; memoryMd: string },
    username = getActiveUsername() || 'default',
    opts?: { skillMetaUndoSnapshot?: Record<string, SkillMeta>; demotedSlugs?: readonly string[] },
): Promise<boolean> => {
    const user = await undoMemorySnapshot('user', beforeSnapshot.userMd, username);
    const memory = await undoMemorySnapshot('memory', beforeSnapshot.memoryMd, username);
    const skillsRestored = opts?.skillMetaUndoSnapshot
        ? await undoSkillMetaSnapshot(opts.skillMetaUndoSnapshot, username)
        : true;
    for (const slug of opts?.demotedSlugs ?? []) {
        await recordRejectedFingerprint(
            skillDemotionFingerprintParts(slug),
            'user_undo',
            `Undid /dream stale demotion for ${slug}`,
            username,
        ).catch(() => { /* the undo itself still counts */ });
    }
    const ok = user.ok && memory.ok && skillsRestored;
    if (ok) setLastDreamUndo(username, null);
    return ok;
};

export const applyDreamUndo = async (
    payload: DreamUndoPayload,
    username = getActiveUsername() || 'default',
): Promise<boolean> => undoMemoryDream(payload.beforeSnapshot, username, payload);
