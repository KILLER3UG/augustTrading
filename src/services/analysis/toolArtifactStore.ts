/**
 * Keeps the full text of tool results that were shortened, so that the model can read the rest with
 * `read_tool_output`. In memory only: the results are market data, which is out of date within the hour.
 *
 * Each result belongs to a turn, which clears it at its end. Never clear everything when a turn starts, because another
 * turn may still be reading.
 */

import { clipReceipt, dataUnavailable } from '../../utils/harnessMarks';

const MAX_ARTIFACTS = 40;
/** Longer results are not kept. */
const MAX_ARTIFACT_CHARS = 400_000;
const ARTIFACT_TTL_MS = 30 * 60 * 1000;

interface ToolArtifact {
    id: string;
    tool: string;
    /** The turn that it belongs to. */
    owner: string;
    full: string;
    totalChars: number;
    /** How much of it the model saw at first. */
    keptChars: number;
    savedAt: number;
    reads: number;
}

const artifacts = new Map<string, ToolArtifact>();
let sequence = 0;

const idFor = (n: number): string => `ta-${n.toString(36).padStart(4, '0')}`;

/** The room that the id line at the end of a shortened result takes, with its line break. Every id has the same length. */
export const RECEIPT_CHARS = clipReceipt('ta-0000').length + 1;

/** Keeps a result and returns its id, or null when it is too long or came from `read_tool_output`. */
export const storeToolArtifact = (
    name: string,
    full: string,
    keptChars: number,
    now = Date.now(),
    owner = '',
): string | null => {
    if (isReadBackTool(name)) return null;
    if (!full || full.length > MAX_ARTIFACT_CHARS) return null;
    sweepExpired(now);
    while (artifacts.size >= MAX_ARTIFACTS) {
        const oldest = [...artifacts.entries()].sort((a, b) => a[1].savedAt - b[1].savedAt)[0];
        if (!oldest) break;
        artifacts.delete(oldest[0]);
    }
    sequence += 1;
    const id = idFor(sequence);
    artifacts.set(id, {
        id, tool: name, owner, full, totalChars: full.length, keptChars, savedAt: now, reads: 0,
    });
    return id;
};

/** Pages of a stored result must not be stored again, or each page would point to yet another id. */
export const isReadBackTool = (name: string): boolean => name === 'read_tool_output';

const sweepExpired = (now: number): void => {
    for (const [id, a] of artifacts) {
        if (now - a.savedAt > ARTIFACT_TTL_MS) artifacts.delete(id);
    }
};

interface ArtifactPage {
    ok: true;
    content: string;
    /** Where the next page starts, or null at the end. */
    nextOffset: number | null;
    artifact: ToolArtifact;
}

interface ArtifactMiss {
    ok: false;
    content: string;
}

/** Reads one page. With `owner`, only that turn's results can be read. An unknown id gets a text that says not to retry. */
export const readToolArtifact = (
    id: string,
    offset = 0,
    limit = 2000,
    now = Date.now(),
    owner?: string,
): ArtifactPage | ArtifactMiss => {
    sweepExpired(now);
    const artifact = artifacts.get((id || '').trim());
    if (!artifact || (owner !== undefined && artifact.owner !== owner)) {
        return {
            ok: false,
            content: dataUnavailable(
                'read_tool_output',
                `no stored tool result with id "${id}" in this run`,
                'It belongs to an earlier or expired run — it was never in this context. Do not retry this id; answer from the results you have',
            ),
        };
    }
    artifact.reads += 1;
    const from = Math.max(0, Math.floor(offset) || 0);
    const width = Math.min(Math.max(1, Math.floor(limit) || 2000), 8000);
    if (from >= artifact.full.length) {
        return {
            ok: true,
            content: `[end of "${artifact.id}" — ${artifact.totalChars} chars total, nothing past offset ${from}]`,
            nextOffset: null,
            artifact,
        };
    }
    const slice = artifact.full.slice(from, from + width);
    const end = from + slice.length;
    return {
        ok: true,
        content: slice,
        nextOffset: end < artifact.full.length ? end : null,
        artifact,
    };
};

/** Removes the results of one turn. Without `owner` it removes all of them, which is for tests. */
export const clearToolArtifacts = (owner?: string): void => {
    if (owner === undefined) {
        artifacts.clear();
        return;
    }
    for (const [id, a] of artifacts) {
        if (a.owner === owner) artifacts.delete(id);
    }
};
