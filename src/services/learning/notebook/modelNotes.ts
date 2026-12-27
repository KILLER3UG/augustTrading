/**
 * Notes that a model writes into the notebook, and the search over them.
 *
 * A model adds text or a new file. It never replaces what is there, and it cannot write into files that August rebuilds
 * itself, because the next rebuild would remove the note.
 */

import type { MemoryFile, MemoryFolder } from '../../../types';
import { isHiddenNote } from '../hiddenNote';
import { createMemoryFileUnlocked, createMemoryFolderUnlocked, deleteMemoryFileUnlocked, updateFileContentUnlocked } from './notebookFiles';
import { listedFiles } from './notebookMap';
import { notebookPressureAllows, notebookSizeNote } from './notebookSize';
import { findFileInFolder, findFolderByName, getMemoryFiles, slugifyName } from './notebookState';
import { withNotebookWriteLock } from './saveNotebook';

/** Older sections of a file drop out. */
const MAX_SECTIONS = 30;
/** Older files of August drop out. The trader's own files never do. */
const MAX_FILES_PER_FOLDER = 40;
const SECTION_BREAK = '\n\n---\n\n';

const REBUILT_FILES: ReadonlySet<string> = new Set([
    'profile/memory.md',
    'profile/pattern-memory.md',
    'profile/suggestions.md',
    'profile/memory-history.md',
    'rules/recurring-mistakes.md',
]);
/** Only August's own code writes here. */
const CLOSED_FOLDERS: ReadonlySet<string> = new Set(['trader-diary', 'distilled', 'market-schema']);

export interface ModelNote {
    /** `skip` is handled by the caller. Missing means `create`. */
    decision?: 'skip' | 'append' | 'create';
    folder: string;
    fileName: string;
    content: string;
}

/** Whether August rebuilds this file itself, so that a change by a model would be lost. */
export const isHarnessRegeneratedTarget = ({ folderId, name }: Pick<MemoryFile, 'folderId' | 'name'>): boolean => {
    const folder = getMemoryFiles().folders.find(f => f.id === folderId);
    return !!folder && (folder.name === 'market-schema' || REBUILT_FILES.has(`${folder.name}/${name}`));
};

const stemOf = (file: MemoryFile): string => file.name.replace(/\.md$/i, '');

/** The file with this name, or one with a similar name. Never a private or deleted note, where nobody would see the text. */
const findNote = (folder: MemoryFolder, name: string): MemoryFile | undefined => {
    const files = getMemoryFiles().files.filter(f => f.folderId === folder.id && !isHiddenNote(f.content));
    return files.find(f => stemOf(f) === name)
        ?? files.find(f => stemOf(f).includes(name) || name.includes(stemOf(f)));
};

const addSection = (folder: MemoryFolder, file: MemoryFile, content: string, username: string): Promise<MemoryFile> => {
    if (isHarnessRegeneratedTarget(file)) {
        throw new Error(`Cannot append to a harness-managed file — ${folder.name}/${file.name} is rewritten by the harness. Use the amend_memory proposal flow instead.`);
    }
    const [top, ...sections] = file.content.split(SECTION_BREAK);
    const kept = [...sections, content].slice(-MAX_SECTIONS);
    return updateFileContentUnlocked(file, `${[top, ...kept].join(SECTION_BREAK)}\n`, username);
};

/** Removes the oldest files of August when a folder has too many. */
const removeOldNotes = async (folderId: string, newId: string, username: string): Promise<void> => {
    const old = getMemoryFiles().files
        .filter(f => f.folderId === folderId && f.autoManaged && f.id !== newId)
        .sort((a, b) => a.updatedAt - b.updatedAt);
    try {
        for (const file of old.slice(0, Math.max(0, old.length - MAX_FILES_PER_FOLDER + 1))) {
            await deleteMemoryFileUnlocked(file.id, username);
        }
    } catch (e) {
        console.warn('[MemoryFiles] prune after create failed:', e instanceof Error ? e.message : e);
    }
};

const createNote = async (folder: MemoryFolder, fileName: string, content: string, username: string): Promise<MemoryFile> => {
    if (!notebookPressureAllows('newFiles')) {
        throw new Error(
            `Cannot create a new notebook file — the notebook is at its size budget${notebookSizeNote()}`
            + '. Append to an existing note, or prune one, first.',
        );
    }
    const created = await createMemoryFileUnlocked(folder.id, fileName, content, username, true);
    // Only after the new note is saved. Otherwise a failed save would lose an old note for nothing.
    await removeOldNotes(folder.id, created.id, username);
    return created;
};

/** `name.md`, or `name-2.md` and so on when it is taken. */
const freeFileName = (folder: MemoryFolder, name: string): string => {
    let fileName = `${name}.md`;
    for (let i = 2; findFileInFolder(folder.id, fileName); i += 1) fileName = `${name}-${i}.md`;
    return fileName;
};

const writeModelNoteUnlocked = async (note: ModelNote, username: string): Promise<MemoryFile> => {
    const folderName = slugifyName(note.folder) || 'lessons';
    if (folderName === 'skills') throw new Error('Use skill_index and skill_write to write skills.');
    const name = slugifyName(note.fileName.replace(/\.md$/i, '')) || 'note';
    const content = (note.content ?? '').trim();
    if (!content) throw new Error('Note content is empty');
    if (!notebookPressureAllows('all')) {
        throw new Error(`Cannot write a notebook note — the notebook is at its hard size budget${notebookSizeNote()}`);
    }
    const folder = findFolderByName(folderName) ?? await createMemoryFolderUnlocked(folderName, username);
    if (CLOSED_FOLDERS.has(folder.name)) {
        throw new Error(`Cannot write model notes into the harness-owned '${folder.name}' folder — pick lessons/ or another note folder.`);
    }
    if (note.decision !== 'append') return createNote(folder, freeFileName(folder, name), content, username);
    const file = findNote(folder, name);
    return file ? addSection(folder, file, content, username) : createNote(folder, `${name}.md`, content, username);
};

/** `append` adds a section to a file with the same or a similar name. Otherwise a new file is made, and its folder when needed. */
export const writeModelNote = (note: ModelNote, username: string): Promise<MemoryFile> =>
    withNotebookWriteLock(() => writeModelNoteUnlocked(note, username));

/** Folders with their own way into a prompt, or without anything for the model. */
const UNSEARCHED_FOLDERS = new Set(['skills', 'distilled', 'lens', 'bots', 'archive']);
const MAX_EXCERPT_CHARS = 240;

interface NotebookNoteHit {
    path: string;
    excerpt: string;
}

const searchFile = (file: MemoryFile, path: string, words: readonly string[]): NotebookNoteHit & { score: number } => {
    const name = file.name.toLowerCase();
    const body = file.content.toLowerCase();
    const score = words.reduce((sum, word) => sum + (name.includes(word) ? 3 : 0) + Math.min(body.split(word).length - 1, 4), 0);
    const lines = file.content.split('\n').map(l => l.trim()).filter(Boolean);
    const line = lines.find(l => words.some(word => l.toLowerCase().includes(word))) ?? lines[0] ?? '';
    const excerpt = line.length > MAX_EXCERPT_CHARS ? `${line.slice(0, MAX_EXCERPT_CHARS).trimEnd()}…` : line;
    return { path, excerpt, score };
};

/** Finds notes about a topic for the `recall` tool. A word in the file name counts more than one in the text. */
export const searchNotebookNotes = (topic: string, limit = 3): NotebookNoteHit[] => {
    const words = [...new Set(topic.toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length > 2))];
    if (words.length === 0) return [];
    const folderNames = new Map(getMemoryFiles().folders.map(f => [f.id, f.name]));
    return listedFiles()
        .flatMap(file => {
            const folderName = folderNames.get(file.folderId);
            const path = `${folderName}/${file.name}`;
            if (!folderName || UNSEARCHED_FOLDERS.has(folderName) || REBUILT_FILES.has(path)) return [];
            return [searchFile(file, path, words)];
        })
        .filter(hit => hit.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, limit)
        .map(({ path, excerpt }) => ({ path, excerpt }));
};
