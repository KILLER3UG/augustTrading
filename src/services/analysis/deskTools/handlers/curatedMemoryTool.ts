import { getHarnessSettings } from '../../../../utils/harnessSettings';
import { filterMemoryWrite } from '../../../../utils/memoryWriteFilters';
import { applyCuratedMemoryOps, type CuratedMemoryOp } from '../../../learning/curatedMemory/editCuratedMemory';
import { asString } from '../internal';
import { rejectedResult } from '../toolResults';
import type { DeskToolHandler } from '../types';

const isAction = (action: string): action is CuratedMemoryOp['action'] => ['add', 'patch', 'remove'].includes(action);

/** An unknown action is refused. Read as "add", a typo such as "removee" would add an entry instead of deleting one. */
const readOperations = (raw: unknown[]): { ok: true; operations: CuratedMemoryOp[] } | { ok: false; error: string } => {
    const operations: CuratedMemoryOp[] = [];
    for (const [index, item] of raw.entries()) {
        const { action: rawAction, old_text, content } = (item ?? {}) as Record<string, unknown>;
        const action = asString(rawAction).toLowerCase();
        if (!isAction(action)) return { ok: false, error: `operations[${index}].action "${action}" is not add | patch | remove.` };
        operations.push({
            action,
            ...(typeof old_text === 'string' ? { old_text } : {}),
            ...(typeof content === 'string' ? { content } : {}),
        });
    }
    return { ok: true, operations };
};

/** Why an operation may not be saved: it holds a secret, or something private that the trader's settings keep out. */
const privacyProblem = (operations: CuratedMemoryOp[]): string | undefined => {
    const sensitiveAllowed = getHarnessSettings().sensitiveMemoryEnabled === true;
    for (const [index, { old_text = '', content = '' }] of operations.entries()) {
        const { refused, sensitive } = filterMemoryWrite(`${old_text}\n${content}`);
        if (refused) return `operations[${index}].content ${refused}`;
        if (sensitive && !sensitiveAllowed) {
            return `operations[${index}] is a sensitive-category entry (health/finances/identity) and the sensitive-memory setting is off`;
        }
    }
    return undefined;
};

/** Edits USER.md or MEMORY.md, the two short files that every prompt carries. Either all operations are saved or none. */
export const editCuratedMemoryFile: DeskToolHandler = async (call) => {
    const target = asString(call.arguments.target).toLowerCase();
    if (target !== 'user' && target !== 'memory') {
        return rejectedResult(call, 'memory rejected: target must be "user" (USER.md) or "memory" (MEMORY.md).');
    }
    const raw = call.arguments.operations;
    if (!Array.isArray(raw) || raw.length === 0) {
        return rejectedResult(call, 'memory rejected: operations must be a non-empty array of { action, old_text?, content? }.');
    }
    const read = readOperations(raw);
    if (!read.ok) return rejectedResult(call, `memory rejected: ${read.error}`);
    const problem = privacyProblem(read.operations);
    if (problem) return rejectedResult(call, `memory rejected: ${problem}`);

    const receipt = await applyCuratedMemoryOps(target, read.operations);
    return { toolCallId: call.id, name: call.name, ok: receipt.ok, content: JSON.stringify(receipt) };
};
