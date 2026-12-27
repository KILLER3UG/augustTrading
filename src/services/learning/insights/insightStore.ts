/**
 * Insights: short lessons from past trades, each a file in the notebook's `distilled` folder.
 * A copy is kept in memory, so that a saved insight can be read back at once, before its file is written.
 */

import type { AttributedInsight } from '../../../types';
import { getActiveUsername } from '../../../utils/activeUser';
import {
    createMemoryFileUnlocked,
    createMemoryFolderUnlocked,
    deleteMemoryFileUnlocked,
    updateMemoryFileUnlocked,
} from '../notebook/notebookFiles';
import { getMemoryFiles } from '../notebook/notebookState';
import { subscribeMemoryFilesChanged, withNotebookWriteLock } from '../notebook/saveNotebook';
import { fingerprintOf, insightFileName, parseInsight, serializeInsight } from './insightFile';

const FOLDER = 'distilled';
const MAX_INSIGHTS = 200;

let cache: AttributedInsight[] | null = null;
/** Saved, but the file may not be written yet. Added to what the notebook holds when the cache is built again. */
const unwritten = new Map<string, AttributedInsight>();
/** Nobody waits for a file to be written, so failures are counted here for `flushInsightWrites`. */
let failures = 0;
let lastError = '';

export const forgetInsightCache = (): void => { cache = null; };

let isWatching = false;
/** Started on first use, not on import: this file can load before the notebook has. */
const watchNotebook = (): void => {
    if (isWatching) return;
    isWatching = true;
    try {
        subscribeMemoryFilesChanged(forgetInsightCache);
    } catch (e) {
        console.warn('[insights] Could not subscribe to notebook changes:', e);
    }
};

const insightFiles = () => {
    const { files, folders } = getMemoryFiles();
    const folder = folders.find(f => f.name === FOLDER);
    return folder ? files.filter(f => f.folderId === folder.id) : [];
};

/** All insights of the active user, oldest first. */
export const loadInsights = (): AttributedInsight[] => {
    if (cache) return cache;
    watchNotebook();
    const written = insightFiles().map(parseInsight).filter(insight => insight !== null);
    cache = [...written, ...[...unwritten.values()].filter(u => !written.some(w => w.id === u.id))];
    return cache;
};

/** Deletes the worst insights over the limit, and of equal ones the oldest. */
const deleteOverLimit = async (username: string): Promise<void> => {
    const ranked = insightFiles()
        .map(file => ({ id: file.id, insight: parseInsight(file) }))
        .sort((a, b) => (a.insight?.qualityScore ?? 50) - (b.insight?.qualityScore ?? 50)
            || (a.insight?.createdAt ?? '').localeCompare(b.insight?.createdAt ?? ''));
    for (const { id } of ranked.slice(0, Math.max(0, ranked.length - MAX_INSIGHTS))) {
        await deleteMemoryFileUnlocked(id, username);
    }
};

const writeFile = async (insight: AttributedInsight, username: string): Promise<void> => {
    const folder = getMemoryFiles().folders.find(f => f.name === FOLDER) ?? await createMemoryFolderUnlocked(FOLDER, username);
    const name = insightFileName(insight);
    const content = serializeInsight(insight);
    const files = insightFiles();
    const file = files.find(f => parseInsight(f)?.id === insight.id) ?? files.find(f => f.name === name);
    if (file) await updateMemoryFileUnlocked(file.id, { content }, username);
    else await createMemoryFileUnlocked(folder.id, name, content, username, true);
    await deleteOverLimit(username);
};

/** The insight that is already saved, with the new wording and the counts of both. */
const merge = (saved: AttributedInsight, incoming: AttributedInsight): AttributedInsight => ({
    ...saved,
    insight: incoming.insight,
    qualityScore: Math.max(saved.qualityScore, incoming.qualityScore),
    timesUsed: saved.timesUsed + incoming.timesUsed,
    timesHelpful: saved.timesHelpful + incoming.timesHelpful,
    timesNotHelpful: (saved.timesNotHelpful ?? 0) + (incoming.timesNotHelpful ?? 0),
    wasValidated: saved.wasValidated || incoming.wasValidated,
});

/**
 * Saves an insight over the one with the same id. When another one already says the same, that one is updated instead.
 * The file is written later: `flushInsightWrites` says whether that worked.
 */
export const saveInsight = (incoming: AttributedInsight): void => {
    watchNotebook();
    const username = getActiveUsername();
    const fingerprint = fingerprintOf(incoming.insight);
    const insights = loadInsights();
    const same = insights.find(i => fingerprintOf(i.insight) === fingerprint);
    const isMerge = same !== undefined && same.id !== incoming.id;
    const insight = isMerge ? merge(same, incoming) : incoming;

    const index = insights.findIndex(i => i.id === insight.id);
    if (index >= 0) insights[index] = insight;
    else insights.push(insight);
    unwritten.set(insight.id, insight);
    if (isMerge) {
        const replaced = insights.findIndex(i => i.id === incoming.id);
        if (replaced >= 0) insights.splice(replaced, 1);
        unwritten.delete(incoming.id);
    }

    void withNotebookWriteLock(async () => {
        try {
            await writeFile(insight, username);
        } finally {
            unwritten.delete(insight.id);
            forgetInsightCache();
        }
    }).catch((e: unknown) => {
        failures += 1;
        lastError = e instanceof Error ? e.message : String(e);
        console.error('[insights] notebook write FAILED — the insight is NOT on disk:', e);
    });
};

/** Waits for all queued writes. `ok: false` means that one of them failed while waiting. */
export const flushInsightWrites = async (): Promise<{ ok: boolean; error?: string }> => {
    const before = failures;
    await withNotebookWriteLock(async () => {});
    return failures === before ? { ok: true } : { ok: false, error: lastError };
};

/** Call when a user signs in or out, so that one user never sees the insights of another. */
export const setInsightsUser = (username: string | null): void => {
    forgetInsightCache();
    if (username) localStorage.setItem('last_active_user', username);
};
