import type { MemoryFile, MemoryFolder } from '../../../types';
import { SUGGESTIONS_FILE_NAME } from '../../../services/learning/notebook/notebookMap';

/** The folder's files, without the suggestions file: that one has its own page. */
export const filesInFolder = (files: MemoryFile[], folderId: string): MemoryFile[] =>
    files.filter(f => f.folderId === folderId && f.name !== SUGGESTIONS_FILE_NAME);

/** When the newest file was written, or `null` when there is no file, so that the page doesn't show a made-up date. */
export const latestUpdate = (files: MemoryFile[]): number | null =>
    files.length === 0 ? null : Math.max(...files.map(f => f.updatedAt));

export const foldersInOrder = (folders: MemoryFolder[]): MemoryFolder[] => [...folders].sort((a, b) => a.order - b.order);

export const errorText = (e: unknown): string => (e instanceof Error ? e.message : 'Unknown error');
