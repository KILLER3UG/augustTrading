/**
 * Changes to USER.md and MEMORY.md. A change that would make a file too long is refused and nothing is saved.
 * Text is never cut to fit, because a memory that silently loses lines is wrong about what it kept.
 */

import { getActiveUsername } from '../../../utils/activeUser';
import {
    formatCuratedEntry,
    maxCharsForTarget,
    targetLabel,
    tidy,
    type CuratedMemoryTarget,
} from './curatedFiles';
import { readBlob, withCuratedMemoryWriteLock, writeBlob, type CuratedMemoryBlob } from './curatedStore';

/** One step of a `memory` tool call. `add` writes a dated entry, `patch` replaces `old_text`, `remove` deletes it. */
export interface CuratedMemoryOp {
    action: 'add' | 'patch' | 'remove';
    /** patch and remove: the exact text to find. It must occur once. */
    old_text?: string;
    /** add: the entry. patch: the new text. */
    content?: string;
}

export type CuratedMemoryFailure =
    | 'capacity_exceeded'
    | 'unknown_target'
    | 'invalid_op'
    | 'missing_old_text'
    | 'ambiguous_old_text'
    | 'empty_content';

/** What a change did, or why it was refused. */
export interface CuratedMemoryReceipt {
    ok: boolean;
    target: CuratedMemoryTarget;
    /** How many steps were applied. 0 when refused. */
    applied: number;
    usageChars: number;
    maxChars: number;
    /** The file's text before the change, for `undoMemorySnapshot`. */
    undoSnapshot: string;
    error?: CuratedMemoryFailure;
    /**
     * The text this change proposed. Undoing it saves this in the list of rejected ideas, so the background review
     * does not propose it again. It must be built the same way as the review's own check in `learningPassWiring`.
     */
    rejectedContent?: string;
    /** Only for `capacity_exceeded`. */
    currentChars?: number;
    attemptedChars?: number;
    message?: string;
}

export interface ApplyCuratedMemoryOptions {
    username?: string;
    /** The time used for the date on an added entry. */
    nowMs?: number;
}

const MAX_OPS_PER_CALL = 8;

const saveText = async (
    username: string,
    base: CuratedMemoryBlob,
    target: CuratedMemoryTarget,
    text: string,
): Promise<void> => {
    await writeBlob(username, target === 'user' ? { ...base, user: text } : { ...base, memory: text });
};

/** The answer when `attempted` characters do not fit. */
const tooLong = (
    target: CuratedMemoryTarget,
    current: string,
    attempted: number,
    message: string,
): CuratedMemoryReceipt => ({
    ok: false,
    target,
    applied: 0,
    usageChars: current.length,
    maxChars: maxCharsForTarget(target),
    undoSnapshot: current,
    error: 'capacity_exceeded',
    currentChars: current.length,
    attemptedChars: attempted,
    message,
});

type EditResult = { text: string } | { error: CuratedMemoryFailure; message: string };

/** The file's text after one step. `index` is the step's place in the call, for the error message. */
const applyOp = (
    text: string,
    op: CuratedMemoryOp,
    index: number,
    target: CuratedMemoryTarget,
    nowMs: number | undefined,
): EditResult => {
    const action = op?.action;
    if (action !== 'add' && action !== 'patch' && action !== 'remove') {
        return { error: 'invalid_op', message: `operations[${index}].action must be add | patch | remove.` };
    }
    if (action === 'add') {
        const content = (op.content ?? '').trim();
        if (!content) {
            return { error: 'empty_content', message: `operations[${index}].content is empty — an added entry needs text.` };
        }
        const entry = formatCuratedEntry(content, nowMs ?? Date.now());
        return { text: tidy(text ? `${text}\n\n${entry}` : entry) };
    }

    const oldText = op.old_text ?? '';
    if (!oldText.trim()) {
        return {
            error: 'missing_old_text',
            message: `operations[${index}] (${action}) needs old_text — the exact text to ${action === 'patch' ? 'replace' : 'remove'}.`,
        };
    }
    const first = text.indexOf(oldText);
    if (first < 0) {
        return {
            error: 'missing_old_text',
            message: `operations[${index}]: old_text was not found in ${targetLabel(target)}. Copy it exactly from the snapshot.`,
        };
    }
    if (text.indexOf(oldText, first + 1) >= 0) {
        return {
            error: 'ambiguous_old_text',
            message: `operations[${index}]: old_text occurs more than once in ${targetLabel(target)} — include more surrounding text so the edit is unambiguous.`,
        };
    }
    if (action === 'remove') return { text: tidy(text.replace(oldText, '')) };

    const content = op.content ?? '';
    if (!content.trim()) {
        return {
            error: 'empty_content',
            message: `operations[${index}].content is empty — a patch needs replacement text (use action "remove" to delete).`,
        };
    }
    return { text: tidy(text.replace(oldText, content)) };
};

const applyOpsUnlocked = async (
    target: CuratedMemoryTarget,
    operations: CuratedMemoryOp[],
    options: ApplyCuratedMemoryOptions,
): Promise<CuratedMemoryReceipt> => {
    const username = options.username || getActiveUsername() || 'default';
    const maxChars = maxCharsForTarget(target);
    const base = await readBlob(username);
    const current = target === 'user' ? base.user : base.memory;
    const rejectedContent = (Array.isArray(operations) ? operations : []).flatMap(op => [
        String((op as CuratedMemoryOp | null)?.content ?? ''),
        String((op as CuratedMemoryOp | null)?.old_text ?? ''),
    ]).join(' | ');

    const fail = (error: CuratedMemoryFailure, message: string): CuratedMemoryReceipt => ({
        ok: false,
        target,
        applied: 0,
        usageChars: current.length,
        maxChars,
        undoSnapshot: current,
        rejectedContent,
        error,
        message,
    });

    // The arguments come from a model, so the types alone prove nothing.
    if (target !== 'user' && target !== 'memory') {
        return fail('unknown_target', 'Unknown memory target — use "user" (USER.md) or "memory" (MEMORY.md).');
    }
    if (!Array.isArray(operations) || operations.length === 0) {
        return fail('invalid_op', 'operations must be a non-empty array of { action, old_text?, content? }.');
    }
    if (operations.length > MAX_OPS_PER_CALL) {
        return fail('invalid_op', `At most ${MAX_OPS_PER_CALL} operations per call — apply the rest in a follow-up call.`);
    }

    let text = current;
    for (const [index, op] of operations.entries()) {
        const result = applyOp(text, op, index, target, options.nowMs);
        if ('error' in result) return fail(result.error, result.message);
        text = result.text;
    }

    if (text.length > maxChars) {
        return {
            ...tooLong(
                target,
                current,
                text.length,
                `${targetLabel(target)} would reach ${text.length} / ${maxChars} chars. `
                + 'Refused — patch or remove stale entries first; nothing was written.',
            ),
            rejectedContent,
        };
    }

    if (text !== current) await saveText(username, base, target, text);
    return {
        ok: true,
        target,
        applied: operations.length,
        usageChars: text.length,
        maxChars,
        undoSnapshot: current,
        rejectedContent,
        message: text === current
            ? 'No change (the operations were no-ops on the current bytes).'
            : `Saved. ${targetLabel(target)} is now ${text.length} / ${maxChars} chars.`,
    };
};

/** Applies all the steps to one file, or none of them. */
export const applyCuratedMemoryOps = (
    target: CuratedMemoryTarget,
    operations: CuratedMemoryOp[],
    options: ApplyCuratedMemoryOptions = {},
): Promise<CuratedMemoryReceipt> =>
    withCuratedMemoryWriteLock(() => applyOpsUnlocked(target, operations, options));

/** Replaces the whole text of one file. */
export const setCuratedMemoryText = (
    target: CuratedMemoryTarget,
    text: string,
    username = getActiveUsername() || 'default',
): Promise<CuratedMemoryReceipt> => withCuratedMemoryWriteLock(async () => {
    const maxChars = maxCharsForTarget(target);
    const base = await readBlob(username);
    const current = target === 'user' ? base.user : base.memory;
    const next = tidy(typeof text === 'string' ? text : '');
    if (next.length > maxChars) {
        return tooLong(target, current, next.length,
            `${targetLabel(target)} would be ${next.length} / ${maxChars} chars — refused.`);
    }
    const changed = next !== current;
    if (changed) await saveText(username, base, target, next);
    return {
        ok: true,
        target,
        applied: changed ? 1 : 0,
        usageChars: next.length,
        maxChars,
        undoSnapshot: current,
        message: changed ? `Saved. ${targetLabel(target)} is now ${next.length} / ${maxChars} chars.` : 'No change.',
    };
});

/** Puts back the exact text from a receipt's `undoSnapshot`. */
export const undoMemorySnapshot = (
    target: CuratedMemoryTarget,
    undoSnapshot: string,
    username = getActiveUsername() || 'default',
): Promise<CuratedMemoryReceipt> => withCuratedMemoryWriteLock(async () => {
    const maxChars = maxCharsForTarget(target);
    const base = await readBlob(username);
    const current = target === 'user' ? base.user : base.memory;
    const snapshot = typeof undoSnapshot === 'string' ? undoSnapshot : '';
    if (snapshot.length > maxChars) {
        return tooLong(target, current, snapshot.length,
            'The undo snapshot itself exceeds the cap — refusing rather than truncating.');
    }
    await saveText(username, base, target, snapshot);
    return {
        ok: true,
        target,
        applied: 1,
        usageChars: snapshot.length,
        maxChars,
        undoSnapshot: current,
        message: `Restored ${targetLabel(target)} (${snapshot.length} / ${maxChars} chars).`,
    };
});

export interface CuratedMemoryPairWrite {
    target: CuratedMemoryTarget;
    text: string;
}

/** Replaces both files in one save. If either text is too long, neither file changes. */
export const setCuratedMemoryTexts = async (
    writes: CuratedMemoryPairWrite[],
    username = getActiveUsername() || 'default',
): Promise<CuratedMemoryReceipt[]> => withCuratedMemoryWriteLock(async () => {
    const base = await readBlob(username);
    const before: Record<CuratedMemoryTarget, string> = { user: base.user, memory: base.memory };
    const next: CuratedMemoryBlob = { ...base };
    const refused = new Map<CuratedMemoryPairWrite, number>();
    for (const write of writes) {
        const text = tidy(typeof write.text === 'string' ? write.text : '');
        if (text.length > maxCharsForTarget(write.target)) refused.set(write, text.length);
        else if (write.target === 'user') next.user = text;
        else next.memory = text;
    }
    if (refused.size > 0) {
        return writes.map(write => {
            const attempted = refused.get(write);
            return tooLong(write.target, before[write.target], attempted ?? 0, attempted === undefined
                ? 'The pair was refused because another target overflowed; nothing was written.'
                : `${targetLabel(write.target)} would be ${attempted} / ${maxCharsForTarget(write.target)} chars — the whole pair was refused.`);
        });
    }
    try {
        await writeBlob(username, next);
    } catch (e) {
        // The failed save may still have reached the disk, so try to put the old text back.
        await writeBlob(username, { ...base }).catch(() => {});
        return writes.map(write => ({
            ok: false,
            target: write.target,
            applied: 0,
            usageChars: before[write.target].length,
            maxChars: maxCharsForTarget(write.target),
            undoSnapshot: before[write.target],
            error: 'invalid_op' as const,
            message: `Pair write failed: ${e instanceof Error ? e.message : String(e)}. Prior bytes were restored.`,
        }));
    }
    return writes.map(write => {
        const current = before[write.target];
        const after = write.target === 'user' ? next.user : next.memory;
        return {
            ok: true,
            target: write.target,
            applied: after === current ? 0 : 1,
            usageChars: after.length,
            maxChars: maxCharsForTarget(write.target),
            undoSnapshot: current,
            message: after === current ? 'No change.' : `Saved. ${targetLabel(write.target)} is now ${after.length} chars.`,
        };
    });
});
