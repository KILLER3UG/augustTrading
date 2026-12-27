/** The weekly upkeep of the notebook and of what August remembers. A failed step is logged, and the app goes on. */
import { getPreferenceObject, setPreferenceObject } from '../infrastructure/PreferencesService';
import { loadProviderConfigs } from '../infrastructure/ProviderConfigService';
import { pickActiveModelConfig } from '../infrastructure/ActiveModelConfig';
import { getFirstReadyProvider } from '../../utils/providerUtils';
import { runNotebookReview } from './MemoryReviewService';
import { purgeDeletedProfileMemories } from './facts/writeFacts';
import { notebookWantsCleanup } from './notebook/notebookSize';
import { cleanupIsDue } from '../../utils/memoryBudget';

const KEY_PREFIX = 'memory_hygiene_v1_';
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const LOG_CAP = 20;

interface HygieneLine {
    atMs: number;
    text: string;
}

export interface HygieneResult {
    atMs: number;
    reviewWritten: boolean;
    lines: string[];
}

const keyFor = (username: string): string =>
    `${KEY_PREFIX}${(username || 'default').trim() || 'default'}`;

/** Also due early when the notebook is running out of room. */
const isHygieneDue = async (username: string, now = Date.now()): Promise<boolean> => {
    try {
        const prev = await getPreferenceObject<{ lines?: HygieneLine[] }>(keyFor(username));
        const last = prev?.lines?.[0]?.atMs;
        if (typeof last !== 'number' || !Number.isFinite(last)) return true;
        if (notebookWantsCleanup() && cleanupIsDue(last, now)) return true;
        return now - last >= WEEK_MS;
    } catch {
        return true;
    }
};

const loadHygieneLog = async (username: string): Promise<HygieneLine[]> => {
    try {
        const prev = await getPreferenceObject<{ lines?: HygieneLine[] }>(keyFor(username));
        return Array.isArray(prev?.lines) ? prev!.lines!.slice(0, LOG_CAP) : [];
    } catch {
        return [];
    }
};

const appendLog = async (username: string, atMs: number, lines: string[]): Promise<void> => {
    try {
        const prev = await loadHygieneLog(username);
        const next = [...lines.map(text => ({ atMs, text })), ...prev].slice(0, LOG_CAP);
        await setPreferenceObject(keyFor(username), { lines: next });
    } catch { /* the upkeep itself was done */ }
};

/** Names the facts that also stand in USER.md or MEMORY.md. Which copy to keep is the trader's choice. */
const reportOverlap = async (username: string, lines: string[]): Promise<void> => {
    try {
        const [{ listProfileMemories }, { getCuratedMemoryText }, crossCheck] = await Promise.all([
            import('./facts/readFacts'),
            import('./curatedMemory/curatedStore'),
            import('./memoryCrossCheckCore'),
        ]);
        const curated = [
            await getCuratedMemoryText('user', username),
            await getCuratedMemoryText('memory', username),
        ].join('\n');
        const duplicates = crossCheck.findCrossStoreMemoryDuplicates(listProfileMemories(username), curated);
        if (duplicates.length > 0) {
            lines.push(`Cross-store overlap: ${duplicates.length} fact(s) also appear in USER.md/MEMORY.md — review before editing; nothing was deleted.`);
            lines.push(...crossCheck.formatCrossStoreDuplicatesForReport(duplicates));
        }
    } catch (e) {
        lines.push(`Cross-store overlap check skipped: ${e instanceof Error ? e.message : String(e)}.`);
    }
};

/** Removes for good what the trader deleted more than 30 days ago. Until then it can be restored. */
const purgeForgotten = (username: string, lines: string[]): void => {
    try {
        const purged = purgeDeletedProfileMemories(username);
        lines.push(purged > 0
            ? `Purged ${purged} soft-deleted memor${purged === 1 ? 'y' : 'ies'} past the 30-day undo window.`
            : 'No soft-deleted memories past the undo window.');
    } catch (e) {
        lines.push(`Tombstone purge skipped: ${e instanceof Error ? e.message : String(e)}.`);
    }
};

const runMemoryHygiene = async (
    username: string,
): Promise<HygieneResult> => {
    const now = Date.now();
    const lines: string[] = [];
    const result: HygieneResult = {
        atMs: now, reviewWritten: false, lines,
    };
    try {
        const configs = await loadProviderConfigs();
        const provider = (await pickActiveModelConfig()) ?? getFirstReadyProvider(configs);
        if (provider) {
            result.reviewWritten = await runNotebookReview(username, provider);
            lines.push(result.reviewWritten
                ? 'Ran the notebook review — suggestions written.'
                : 'Notebook review had nothing to say (empty or unchanged notebook).');
        } else {
            lines.push('Skipped the notebook review — no ready provider.');
        }

        await reportOverlap(username, lines);
        if (notebookWantsCleanup()) {
            lines.push('Notebook is over its size budget — new files are refused until space is freed in Settings → Memory.');
        }

        purgeForgotten(username, lines);
        await appendLog(username, now, lines);
        return result;
    } catch (e) {
        lines.push(`Notebook pass aborted: ${e instanceof Error ? e.message : String(e)}.`);
        await appendLog(username, now, lines);
        return result;
    }
};

export const runMemoryHygieneIfDue = async (
    username: string,
): Promise<HygieneResult | null> => {
    try {
        if (!(await isHygieneDue(username))) return null;
        return await runMemoryHygiene(username);
    } catch {
        return null;
    }
};
