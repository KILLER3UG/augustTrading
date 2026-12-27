import { rejectedResult } from '../toolResults';
import type { DeskToolHandler, DeskToolHandlers } from '../types';
import { editCuratedMemoryFile } from './curatedMemoryTool';
import { findReadTarget, findWriteTarget } from './memoryTargets';
import { editNotebookFact, forgetNotebookFact, readNotebook, rememberInNotebook } from './notebookFacts';
import { rejectOnThrow } from './rejectOnThrow';
import { editStoredFact, forgetStoredFact, readStore, rememberInStore } from './sharedFacts';

/** What the assistant keeps about the trader. Each tool works on the active profile, another profile, or the shared memory. */

const read: DeskToolHandler = async (call, context, fallback) => {
    const target = await findReadTarget(call, context);
    if (!target.ok) return rejectedResult(call, `${call.name} rejected: ${target.error}`);
    return target.store ? readStore(call, context, target.store) : readNotebook(call, context, fallback);
};

const write = (inNotebook: DeskToolHandler, inStore: typeof rememberInStore): DeskToolHandler =>
    async (call, context, fallback) => {
        const target = await findWriteTarget(call, context);
        if (!target.ok) return rejectedResult(call, `${call.name} rejected: ${target.error}`);
        return target.store ? inStore(call, context, target.store) : inNotebook(call, context, fallback);
    };

const remember = write(rejectOnThrow(rememberInNotebook), rememberInStore);
const forget = write(forgetNotebookFact, forgetStoredFact);

/** Some tools have two names, because models use both. */
export const memoryTools: DeskToolHandlers = {
    remember,
    memory_add: remember,
    read_memory: read,
    memory_read: read,
    memory_update: write(editNotebookFact, editStoredFact),
    forget,
    memory_delete: forget,
    memory: editCuratedMemoryFile,
};
