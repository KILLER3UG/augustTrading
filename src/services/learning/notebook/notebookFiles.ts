/** Adds, changes and deletes files and folders in the notebook. Each function saves, and undoes its change when that fails. */

import type { MemoryFile, MemoryFolder } from '../../../types';
import { notebookPressureAllows, notebookSizeNote } from './notebookSize';
import { enabledFiles, findFileInFolder, getMemoryFiles, slugifyName, uid } from './notebookState';
import { saveNotebook, withNotebookRollback, withNotebookWriteLock } from './saveNotebook';

export const getMemoryFilesStats = (): { enabledCount: number; charCount: number } => {
    const files = enabledFiles();
    return { enabledCount: files.length, charCount: files.reduce((sum, f) => sum + f.content.length, 0) };
};

/** Returns the folder with this name, and creates it first when needed. */
export const createMemoryFolderUnlocked = (name: string, username: string): Promise<MemoryFolder> => withNotebookRollback(async () => {
    const { folders } = getMemoryFiles();
    const cleanName = slugifyName(name);
    if (!cleanName) throw new Error('Folder name is required');
    const existing = folders.find(f => f.name === cleanName);
    if (existing) return existing;
    const folder: MemoryFolder = { id: uid(), name: cleanName, order: folders.length };
    folders.push(folder);
    await saveNotebook(username);
    return folder;
});

export const createMemoryFolder = (name: string, username: string): Promise<MemoryFolder> =>
    withNotebookWriteLock(() => createMemoryFolderUnlocked(name, username));

const moveMemoryFolderUnlocked = (id: string, toIndex: number, username: string): Promise<void> => withNotebookRollback(async () => {
    const { folders } = getMemoryFiles();
    const from = folders.findIndex(f => f.id === id);
    const to = Math.max(0, Math.min(toIndex, folders.length - 1));
    if (from < 0 || from === to) return;
    folders.splice(to, 0, ...folders.splice(from, 1));
    folders.forEach((f, i) => { f.order = i; });
    await saveNotebook(username);
});

/** Moves a folder in the list. Prompts name the folders in the same order. */
export const moveMemoryFolder = (id: string, toIndex: number, username: string): Promise<void> =>
    withNotebookWriteLock(() => moveMemoryFolderUnlocked(id, toIndex, username));

/** A large notebook takes no new skills. Other files may still be added, and existing skills may still be changed. */
const refuseSkillWhenFull = (folderId: string): void => {
    const isSkill = getMemoryFiles().folders.find(f => f.id === folderId)?.name === 'skills';
    if (!isSkill || notebookPressureAllows('newFiles')) return;
    throw new Error(
        `Cannot add a new skill — the notebook is at its size budget${notebookSizeNote()}.`
        + ' Existing skills can still be updated. Merge or delete redundant skills to free space.',
    );
};

/**
 * Creates a file. `autoManaged` marks one that August wrote, not the trader. `path` is the place inside the folder, for a
 * skill that has several files (`<skill>/SKILL.md`).
 */
export const createMemoryFileUnlocked = async (
    folderId: string,
    name: string,
    content: string,
    username: string,
    autoManaged = false,
    path?: string,
): Promise<MemoryFile> => {
    const trimmed = name.trim();
    const fileName = /\.(md|json)$/i.test(trimmed) ? trimmed : `${trimmed}.md`;
    if (fileName === '.md') throw new Error('File name is required');
    if (findFileInFolder(folderId, fileName)) throw new Error(`"${fileName}" already exists in this folder`);
    refuseSkillWhenFull(folderId);
    const now = Date.now();
    const file: MemoryFile = {
        id: uid(), folderId, name: fileName, ...(path ? { path } : {}), content, enabled: true, autoManaged, createdAt: now, updatedAt: now,
    };
    return withNotebookRollback(async () => {
        const notebook = getMemoryFiles();
        notebook.files = [...notebook.files, file];
        await saveNotebook(username);
        return file;
    });
};

export const createMemoryFile = (
    folderId: string,
    name: string,
    content: string,
    username: string,
    autoManaged = false,
): Promise<MemoryFile> =>
    withNotebookWriteLock(() => createMemoryFileUnlocked(folderId, name, content, username, autoManaged));

/** Changes some fields of a file. A change to the same values is not saved, because each save writes a lot. */
export const updateMemoryFileUnlocked = (id: string, patch: Partial<MemoryFile>, username: string): Promise<void> => withNotebookRollback(async () => {
    const { files } = getMemoryFiles();
    const index = files.findIndex(f => f.id === id);
    if (index < 0) return;
    const isSame = (Object.keys(patch) as (keyof MemoryFile)[]).every(key => files[index][key] === patch[key]);
    if (isSame) return;
    files[index] = { ...files[index], ...patch, updatedAt: Date.now() };
    await saveNotebook(username);
});

export const updateMemoryFile = (id: string, patch: Partial<MemoryFile>, username: string): Promise<void> =>
    withNotebookWriteLock(() => updateMemoryFileUnlocked(id, patch, username));

/** Changes the text of a file and returns the file as it is now. */
export const updateFileContentUnlocked = async (file: MemoryFile, content: string, username: string): Promise<MemoryFile> => {
    await updateMemoryFileUnlocked(file.id, { content }, username);
    return getMemoryFiles().files.find(f => f.id === file.id) ?? file;
};

/** Writes a file that August keeps up to date itself, and creates it first when needed. */
export const upsertHarnessFileUnlocked = async (
    folder: MemoryFolder,
    fileName: string,
    content: string,
    username: string,
): Promise<MemoryFile> => {
    const existing = findFileInFolder(folder.id, fileName);
    return existing
        ? updateFileContentUnlocked(existing, content, username)
        : createMemoryFileUnlocked(folder.id, fileName, content, username, true);
};

export const deleteMemoryFileUnlocked = (id: string, username: string): Promise<void> => withNotebookRollback(async () => {
    const notebook = getMemoryFiles();
    notebook.files = notebook.files.filter(f => f.id !== id);
    await saveNotebook(username);
});

export const deleteMemoryFile = (id: string, username: string): Promise<void> =>
    withNotebookWriteLock(() => deleteMemoryFileUnlocked(id, username));
