/**
 * Changes a note the way the trader asks in plain words. The model rewrites the note, and the result waits as a correction
 * until the trader approves it.
 */

import { getQuickResponse } from '../providers/GenericAnalysisService';
import type { ProviderConfig } from '../../types/provider';
import type { MemoryFile } from '../../types';
import { getMemoryFiles } from './notebook/notebookState';
import { proposeAmendment, type MemoryAmendment } from './memoryAmendments';

const EDIT_SYSTEM = `You edit the trader's notebook entry. You are given the CURRENT FILE and an instruction from the trader in plain words.

Return the COMPLETE rewritten file, changed ONLY as the instruction asks. Keep the file's structure, headings and writing style. Add nothing the instruction did not ask for — no preamble, no commentary, no summary of what you did.

Reply with the file content only, inside one fenced block:
\`\`\`markdown
<the rewritten file>
\`\`\``;

/** Without a fenced block, the whole reply is taken as the file. */
const extractProposedContent = (reply: string): string => {
    const fenced = /```(?:markdown|md)?\s*\n([\s\S]*?)```/i.exec(reply);
    if (fenced) return fenced[1].trim();
    return (reply ?? '').trim();
};

interface TopicEditOutcome {
    ok: boolean;
    amendment?: MemoryAmendment;
    /** Shown to the trader as it is. */
    reason?: string;
}

export const proposeTopicEdit = async (
    file: MemoryFile,
    instruction: string,
    config: ProviderConfig | null | undefined,
): Promise<TopicEditOutcome> => {
    const ask = (instruction ?? '').trim();
    if (!ask) return { ok: false, reason: 'Write what should change first.' };
    if (file.autoManaged) {
        return {
            ok: false,
            reason: 'This entry is maintained by the harness (diary, profile or rules) and cannot be queued for an edit.',
        };
    }
    if (!config?.apiKey) {
        return { ok: false, reason: 'No memory model is configured — pick one in Settings → AI setup to propose an edit.' };
    }

    let reply: string;
    try {
        reply = await getQuickResponse(
            config,
            `CURRENT FILE (${file.name}):\n\n${file.content}\n\nTRADER'S INSTRUCTION:\n${ask}`,
            [],
            EDIT_SYSTEM,
        );
    } catch (err) {
        return { ok: false, reason: `The memory model could not be reached: ${err instanceof Error ? err.message : String(err)}` };
    }

    const proposed = extractProposedContent(reply);
    if (!proposed) return { ok: false, reason: 'The memory model returned nothing — nothing was queued.' };
    if (proposed === file.content.trim()) {
        return { ok: false, reason: 'No change needed — the entry already reads that way.' };
    }

    try {
        const amendment = proposeAmendment(
            file.id,
            'edit',
            proposed,
            `trader asked: ${ask}`,
            'trader:direct',
            id => {
                const current = getMemoryFiles().files.find(f => f.id === id) ?? null;
                return current;
            },
        );
        return { ok: true, amendment };
    } catch (err) {
        // The queue's own validation refused it (identical content, oversized,
        // missing target). Its message is written for a human to read.
        return { ok: false, reason: err instanceof Error ? err.message : String(err) };
    }
};
