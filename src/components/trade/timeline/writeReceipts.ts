/**
 * What the tools of a turn wrote: memory, skills and paper orders. Read from each tool's stored result, which is also
 * where the bytes for an undo are. Without them a row can be viewed but not undone.
 */

import type { CuratedMemoryTarget } from '../../../services/learning/curatedMemory/curatedFiles';
import { undoMemorySnapshot } from '../../../services/learning/curatedMemory/editCuratedMemory';
import { applyDreamUndo, type DreamUndoPayload } from '../../../services/learning/memoryDream/undoMemoryDream';
import { recordRejectedFingerprint } from '../../../services/learning/rejectedFingerprints';
import { undoSkillManageMutation, type SkillManageUndoSnapshot } from '../../../services/learning/skills/manageSkill';
import type { PaperReceipt } from '../../../services/paper/paperCore';
import { readToolPayload } from '../../../services/trade/toolPayloadStore';

export type WriteKind = 'memory' | 'skill_manage' | 'paper' | 'memory_dream';

interface MemoryReceipt {
    ok?: boolean;
    target?: string;
    applied?: number;
    undoSnapshot?: string;
    /** What the write added. After an undo the same suggestion is refused. */
    rejectedContent?: string;
    error?: string;
}

interface SkillReceipt {
    ok?: boolean;
    action?: string;
    slug?: string;
    undoSkill?: SkillManageUndoSnapshot;
    priorBody?: string;
    rejectedContent?: string;
    error?: string;
}

interface DreamReceipt {
    ok?: boolean;
    summary?: string;
    undoDream?: DreamUndoPayload;
    error?: string;
}

type AnyReceipt = MemoryReceipt | SkillReceipt | PaperReceipt | DreamReceipt;

export interface WriteRow {
    key: string;
    kind: WriteKind;
    label: string;
    receipt: AnyReceipt | null;
    /** Too large to keep, so an excerpt was stored. */
    clipped: boolean;
    /** Nothing was stored. */
    missing: boolean;
}

const labelOf = (kind: WriteKind, toolName: string, receipt: AnyReceipt | null): string => {
    switch (kind) {
        case 'paper': return toolName === 'paper_account' ? 'Paper account' : 'Paper order';
        case 'memory_dream': return 'Dream consolidation';
        case 'memory': return (receipt as MemoryReceipt | null)?.target === 'user' ? 'USER.md' : 'MEMORY.md';
        case 'skill_manage': return String((receipt as SkillReceipt | null)?.slug ?? 'skill');
    }
};

export const readWriteRows = (toolIds: readonly string[]): WriteRow[] => {
    const out: WriteRow[] = [];
    for (const id of toolIds) {
        if (!id) continue;
        const payload = readToolPayload(id);
        if (!payload) continue;
        const isPaper = payload.name === 'paper_order' || payload.name === 'paper_account';
        const isDream = payload.name === 'memory_dream';
        if (!isPaper && !isDream && payload.name !== 'memory' && payload.name !== 'skill_manage') continue;
        const kind: WriteKind = isPaper ? 'paper' : isDream ? 'memory_dream' : payload.name as 'memory' | 'skill_manage';
        let receipt: AnyReceipt | null = null;
        if (payload.text) {
            try {
                const parsed: unknown = JSON.parse(payload.text);
                if (parsed && typeof parsed === 'object') receipt = parsed as AnyReceipt;
            } catch { /* plain text can still be viewed */ }
        }
        const clipped = !payload.text && (!!payload.artifact || typeof payload.kept === 'number');
        out.push({ key: id, kind, label: labelOf(kind, payload.name, receipt), receipt, clipped, missing: !payload.text && !clipped });
    }
    return out;
};

export const canUndo = (row: WriteRow): boolean => {
    switch (row.kind) {
        case 'paper': return false; // A filled paper order is final, as a real one is.
        case 'memory': return typeof (row.receipt as MemoryReceipt | null)?.undoSnapshot === 'string';
        case 'memory_dream': return !!(row.receipt as DreamReceipt | null)?.undoDream;
        case 'skill_manage': return !!(row.receipt as SkillReceipt | null)?.undoSkill;
    }
};

/** Puts back what the write replaced. `note` is for the trader. */
export const undoWrite = async (row: WriteRow, username: string): Promise<{ ok: boolean; note: string }> => {
    if (row.kind === 'memory') {
        const r = row.receipt as MemoryReceipt;
        const target: CuratedMemoryTarget = r.target === 'user' ? 'user' : 'memory';
        const snapshot = r.undoSnapshot ?? '';
        const result = await undoMemorySnapshot(target, snapshot, username);
        if (!result.ok) return { ok: false, note: 'Memory undo was refused — nothing was restored.' };
        await recordRejectedFingerprint(
            { kind: 'memory', target, content: r.rejectedContent ?? '' },
            'user_undo', `memory · ${target}`, username,
        );
    } else if (row.kind === 'memory_dream') {
        const r = row.receipt as DreamReceipt;
        const payload = r.undoDream as DreamUndoPayload;
        const ok = await applyDreamUndo(payload, username);
        if (!ok) return { ok: false, note: 'Dream undo was refused — nothing was restored.' };
    } else {
        const r = row.receipt as SkillReceipt;
        const snapshot = r.undoSkill as SkillManageUndoSnapshot;
        const result = await undoSkillManageMutation(snapshot, username);
        if (!result.ok) return { ok: false, note: result.error ?? 'Skill undo was refused — nothing was restored.' };
        await recordRejectedFingerprint(
            {
                kind: 'skill_manage',
                target: r.slug ?? snapshot.slug ?? '',
                content: r.rejectedContent ?? '',
            },
            'user_undo', `skill · ${r.slug ?? snapshot.slug ?? ''}`, username,
        );
    }
    return {
        ok: true,
        note: row.kind === 'memory' ? 'Memory write undone.' : row.kind === 'memory_dream' ? 'Consolidation undone.' : 'Skill change undone.',
    };
};
