import { useCallback, useEffect, useState } from 'react';
import { memoryExportFilename, memoryExportMarkdown } from '../../../services/learning/memoryExport';
import type { ProfileMemoryEntry } from '../../../services/learning/facts/fact';
import { flushProfileMemoryWrites } from '../../../services/learning/facts/factStore';
import { listDeletedProfileMemories, listProfileMemories } from '../../../services/learning/facts/readFacts';
import { forgetProfileMemory, restoreProfileMemory } from '../../../services/learning/facts/writeFacts';

const updatedAtOf = (entry: ProfileMemoryEntry): number => Date.parse(entry.updatedAt) || 0;

/**
 * The saved facts, newest first, and what the page can do with them. `note` says what the last action really did.
 * An action waits until the change is on disk, so that the page never shows a result that was not saved.
 */
export function useProfileMemories() {
    const [entries, setEntries] = useState<ProfileMemoryEntry[]>([]);
    const [deleted, setDeleted] = useState<ProfileMemoryEntry[]>([]);
    const [note, setNote] = useState('');

    const refresh = useCallback((): void => {
        setEntries([...listProfileMemories()].sort((a, b) => updatedAtOf(b) - updatedAtOf(a)));
        setDeleted(listDeletedProfileMemories());
    }, []);

    useEffect(() => {
        refresh();
        window.addEventListener('august-profile-memory', refresh);
        return () => window.removeEventListener('august-profile-memory', refresh);
    }, [refresh]);

    const restore = async (slug: string): Promise<void> => {
        const ok = restoreProfileMemory(slug);
        const landed = await flushProfileMemoryWrites();
        setNote(ok && landed.ok
            ? `Restored "${slug}".`
            : `"${slug}" could not be restored.${landed.error ? ` (${landed.error})` : ''}`);
        refresh();
    };

    /** `onGone` closes the page of the fact, before the list is read again. Forgetting one fact can take others with it, and the note names them. */
    const forget = async (slug: string, onGone: () => void): Promise<void> => {
        const r = forgetProfileMemory(slug);
        const landed = await flushProfileMemoryWrites();
        if (r.gone && !landed.ok) {
            setNote(`"${slug}" could not be removed from storage${landed.error ? ` (${landed.error})` : ''}. It is still on disk.`);
            refresh();
            return;
        }
        const extra = r.removed.length - 1;
        setNote(!r.gone
            ? `"${slug}" was already gone.`
            : extra > 0 || r.carried.length > 0
                ? `Forgot "${slug}"${extra > 0 ? ` and ${extra} other line${extra === 1 ? '' : 's'} derived solely from it (${r.removed.slice(1).join(', ')})` : ''}.`
                    + (r.carried.length > 0 ? ` It also carried the merged record of ${r.carried.join(', ')}.` : '')
                : `Forgot "${slug}".`);
        onGone();
        refresh();
    };

    const exportAll = async (): Promise<void> => {
        const result = await (await import('../../../services/infrastructure/ExportService')).exportTextAsFile(memoryExportMarkdown(entries), memoryExportFilename());
        setNote(result.success
            ? `Exported ${entries.length} ${entries.length === 1 ? 'memory' : 'memories'} as Markdown.`
            : result.error ?? 'The export failed.');
    };

    return { entries, deleted, note, refresh, restore, forget, exportAll };
}
