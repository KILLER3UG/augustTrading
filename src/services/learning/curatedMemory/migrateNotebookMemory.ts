/** Copies the memory text older versions kept in the notebook, once per user. The original files are not touched. */

import { getPreference, setPreference } from '../../infrastructure/PreferencesService';
import { getActiveUsername } from '../../../utils/activeUser';
import { upsertHarnessFileUnlocked } from '../notebook/notebookFiles';
import { findFolderByName, getMemoryFiles } from '../notebook/notebookState';
import { withNotebookWriteLock } from '../notebook/saveNotebook';
import { isoDayStamp } from './curatedFiles';
import { applyCuratedMemoryOps } from './editCuratedMemory';

export interface CuratedMemoryMigrationResult {
    /** False when there was nothing to copy, or it was done before. */
    migrated: boolean;
    archivedTo: 'notebook' | 'none';
    archivedChars: number;
    detail: string;
}

const nothingMoved = (detail: string): CuratedMemoryMigrationResult =>
    ({ migrated: false, archivedTo: 'none', archivedChars: 0, detail });

/**
 * Copies `profile/memory.md` and `rules/risk-rules.md` into `profile/curated-memory-archive.md`, and adds a line to
 * MEMORY.md that says where the copy is. If the copy could not be written, the next start tries again.
 */
export const migrateLegacyNotebookToCuratedMemory = async (
    username = getActiveUsername() || 'default',
): Promise<CuratedMemoryMigrationResult> => {
    const doneKey = `curated_memory_migrated_v1_${username}`;
    if (await getPreference(doneKey)) return nothingMoved('Migration already ran for this profile.');
    const day = isoDayStamp();

    // The lock covers the read too: another user's notebook must not load between the read and the write.
    const { oldFiles, archive } = await withNotebookWriteLock(async () => {
        const { files, folders } = getMemoryFiles();
        const folderNameOf = (folderId: string): string => folders.find(f => f.id === folderId)?.name ?? '';
        const contentOf = (folder: string, name: string): string =>
            files.find(f => folderNameOf(f.folderId) === folder && f.name === name)?.content ?? '';
        const found = [
            { from: 'profile/memory.md', text: contentOf('profile', 'memory.md') },
            { from: 'rules/risk-rules.md', text: contentOf('rules', 'risk-rules.md') },
        ].filter(c => c.text.trim().length > 0);
        const profileFolder = found.length > 0 ? findFolderByName('profile') : null;
        if (!profileFolder) return { oldFiles: found, archive: '' };
        const body = [
            `# Curated-memory archive (migrated ${day})`,
            '',
            'Preserved copy of the notebook prose that predated the bounded USER.md / MEMORY.md stores. The original files stay in place; nothing was deleted.',
            '',
            ...found.flatMap(c => [`## From ${c.from}`, '', c.text.trim(), '']),
        ].join('\n');
        await upsertHarnessFileUnlocked(profileFolder, 'curated-memory-archive.md', body, username);
        return { oldFiles: found, archive: body };
    });

    if (oldFiles.length === 0) {
        await setPreference(doneKey, new Date().toISOString());
        return nothingMoved('No legacy notebook prose to archive.');
    }
    if (!archive) return nothingMoved('No profile folder to archive into — will retry on the next load.');

    const pointer = `Legacy notebook prose (profile/memory.md, rules/risk-rules.md) was archived to profile/curated-memory-archive.md on ${day}. The originals remain in the notebook.`;
    const receipt = await applyCuratedMemoryOps('memory', [{ action: 'add', content: pointer }], { username });
    await setPreference(doneKey, new Date().toISOString());
    return {
        migrated: true,
        archivedTo: 'notebook',
        archivedChars: archive.length,
        detail: receipt.ok
            ? `Archived ${oldFiles.length} legacy file(s) (${archive.length} chars) and seeded MEMORY.md with a pointer.`
            : `Archived ${oldFiles.length} legacy file(s); MEMORY.md pointer skipped (${receipt.error}).`,
    };
};
