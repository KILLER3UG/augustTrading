/**
 * The trader's notebook in memory: folders and markdown files with notes, rules, skills, the trade diary and facts.
 *
 * It is loaded once per user, so a prompt can be built without waiting for storage. Only `loadNotebook` puts a new notebook
 * here. Everything else changes the loaded one, inside the write lock of `saveNotebook`.
 */

import type { MemoryFile, MemoryFolder } from '../../../types';

export interface NotebookShard {
    key: string;
    checksum: string;
    bytes: number;
    fileIds: string[];
}

export interface MemoryFilesStore {
    version: 1 | 2;
    folders: MemoryFolder[];
    files: MemoryFile[];
    /** Where the files of the large folders are saved, by folder id. Only in version 2. */
    shards?: Record<string, NotebookShard>;
    /** Missing in old notebooks. */
    checksum?: string;
    savedAt?: string;
}

/** The main storage key. It holds the folders, the small files and the list of shards. */
export const notebookKey = (username: string): string => `memory_files_v1_${username}`;

let notebook: MemoryFilesStore = { version: 1, folders: [], files: [] };
let owner: string | null = null;

/** The loaded notebook itself, not a copy. */
export const getMemoryFiles = (): MemoryFilesStore => notebook;

/** The user the loaded notebook belongs to. */
export const getMemoryFilesOwner = (): string | null => owner;

/** Swaps the notebook and its owner together. Apart, one user's notes could be saved under another user's name. */
export const adoptNotebook = (store: MemoryFilesStore, username: string): void => {
    notebook = store;
    owner = username;
};

/** A new id that sorts by time. */
export const uid = (): string => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

/** Makes a name safe for a file: lowercase, with dashes for spaces and no symbols. */
export const slugifyName = (name: string): string =>
    name.trim()
        .replace(/[^A-Za-z0-9 _-]/g, '')
        .toLowerCase()
        .replace(/\s+/g, '-')
        .replace(/-+/g, '-')
        .replace(/^-+|-+$/g, '');

/** A short fingerprint (FNV-1a) of the content, to notice damaged data. */
export const notebookChecksum = ({ folders, files }: Pick<MemoryFilesStore, 'folders' | 'files'>): string => {
    let hash = 2166136261;
    const text = JSON.stringify({ folders, files });
    for (let i = 0; i < text.length; i += 1) {
        hash ^= text.charCodeAt(i);
        hash = Math.imul(hash, 16777619);
    }
    return (hash >>> 0).toString(16).padStart(8, '0');
};

export const findFolderByName = (name: string): MemoryFolder | undefined => notebook.folders.find(f => f.name === name);

export const findFileInFolder = (folderId: string, fileName: string): MemoryFile | undefined =>
    notebook.files.find(f => f.folderId === folderId && f.name === fileName);

/** Files that count as notes: switched on and not empty. */
export const enabledFiles = (): MemoryFile[] => notebook.files.filter(f => f.enabled && f.content.trim());
