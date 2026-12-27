import type { MemoryFile } from '../../../types';
import { getMemoryFiles } from '../notebook/notebookState';
import { createMemoryFileUnlocked } from '../notebook/notebookFiles';

const isTaken = (folderId: string, name: string): boolean =>
    getMemoryFiles().files.some(f => f.folderId === folderId && f.name.toLowerCase() === name.toLowerCase());

/** A free storage name for an extra file, such as `<slug>__references__table.csv.md`. */
const storageName = (folderId: string, slug: string, place: string): string => {
    const base = `${slug}__${place.split('/').map(part => part.replace(/[^A-Za-z0-9._-]/g, '')).join('__')}`;
    const extension = base.match(/\.(md|json)$/i)?.[0] ?? '';
    const stem = base.slice(0, base.length - extension.length);
    const end = extension || '.md';
    let name = `${stem}${end}`;
    for (let i = 2; isTaken(folderId, name); i += 1) name = `${stem}-${i}${end}`;
    return name;
};

/** Whether the notebook really holds this text at this place. */
export const isSaved = (file: MemoryFile, content: string, path: string): boolean => {
    const saved = getMemoryFiles().files.find(f => f.id === file.id);
    return saved?.content === content && saved.path === path;
};

/** Adds an extra file to a skill. `place` is its path inside the skill. Returns false when it was not really saved. */
export const saveExtraFileUnlocked = async (
    folderId: string, slug: string, place: string, content: string, username: string,
): Promise<boolean> => {
    const path = `${slug}/${place}`;
    const file = await createMemoryFileUnlocked(folderId, storageName(folderId, slug, place), content, username, false, path);
    return isSaved(file, content, path);
};
