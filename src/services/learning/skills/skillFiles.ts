/**
 * Finds the skills in the notebook. A skill is a folder: `<slug>/SKILL.md` with the procedure, and optional extra files in
 * `references`, `templates`, `scripts` and `assets`. Scripts are only text and never run.
 *
 * The notebook has no real folders inside `skills`. `MemoryFile.path` holds the place in the folder, and `name` is a unique
 * name for storage. Files from an old version have no `path`, and their name says it: `<slug>__references__table.md`.
 */

import type { MemoryFile } from '../../../types';
import { findFolderByName, getMemoryFiles } from '../notebook/notebookState';
import { contentVersion, parseSkillMarkdown } from './skillMarkdown';

export const SKILL_FOLDER = 'skills';
export const SKILL_HEAD = 'SKILL.md';
export const SKILL_DESCRIPTION_MAX = 1024;

export interface SkillFile {
    /** The `SKILL.md`. */
    file: MemoryFile;
    slug: string;
    name: string;
    /** When to use the skill. */
    description: string;
    body: string;
    version: string;
    /** The extra files. */
    bundled: MemoryFile[];
}

const slugOfPath = (path: string): string => path.split('/')[0] ?? '';

/** An extra file from an old version. */
export const isBundledName = (file: MemoryFile): boolean => !file.path && file.name.includes('__');

/** The skill a file belongs to. */
export const skillSlugOf = (file: MemoryFile): string | null => {
    if (file.path) return slugOfPath(file.path) || null;
    if (!/\.md$/i.test(file.name) && !file.name.includes('__')) return null;
    return file.name.replace(/\.md$/i, '').split('__')[0] || null;
};

/** Whether this is the `SKILL.md` of a skill, not one of its extra files. */
export const isSkillFile = (file: MemoryFile): boolean => {
    const folder = findFolderByName(SKILL_FOLDER);
    if (!folder || file.folderId !== folder.id) return false;
    if (file.path) return file.path.toLowerCase() === `${slugOfPath(file.path)}/${SKILL_HEAD}`.toLowerCase();
    return /\.md$/i.test(file.name) && !isBundledName(file);
};

/** The place of a file, such as `<slug>/references/table.csv`. */
export const skillPathOf = (file: MemoryFile): string | null => {
    if (file.path) return file.path;
    const slug = skillSlugOf(file);
    if (!slug) return null;
    if (!isBundledName(file)) return `${slug}/${SKILL_HEAD}`;
    const [, role, ...names] = file.name.split('__');
    if (!role || names.length === 0) return `${slug}/${file.name}`;
    // Old storage names got an extra `.md`: `table.csv.md`.
    const path = names.join('/');
    return `${slug}/${role}/${/\.[^./]+\.md$/i.test(path) ? path.replace(/\.md$/i, '') : path}`;
};

const toSkillFile = (head: MemoryFile, all: readonly MemoryFile[]): SkillFile => {
    const slug = skillSlugOf(head) ?? head.name.replace(/\.md$/i, '');
    const parsed = parseSkillMarkdown(head.content);
    return {
        file: head,
        slug,
        name: parsed?.name || slug,
        description: parsed?.description || '',
        body: parsed?.body || '',
        version: contentVersion(head.content),
        bundled: all.filter(f => f.id !== head.id && skillSlugOf(f) === slug && (isBundledName(f) || !!f.path?.includes('/'))),
    };
};

/** Every skill, the last changed one first. */
export const listSkillFiles = (): SkillFile[] => {
    const folder = findFolderByName(SKILL_FOLDER);
    if (!folder) return [];
    const all = getMemoryFiles().files.filter(f => f.folderId === folder.id);
    return all
        .filter(isSkillFile)
        .map(head => toSkillFile(head, all))
        .sort((a, b) => b.file.updatedAt - a.file.updatedAt);
};

export const getSkill = (slugOrName: string): SkillFile | null => {
    const wanted = (slugOrName || '').trim().toLowerCase();
    if (!wanted) return null;
    return listSkillFiles().find(({ slug, name, file }) =>
        [slug, name, file.name.replace(/\.md$/i, '')].some(text => text.toLowerCase() === wanted)) ?? null;
};

/** Changes whenever any skill or extra file changes. */
export const skillLibraryVersion = (skills: readonly SkillFile[] = listSkillFiles()): string => contentVersion(
    JSON.stringify(skills.map(s => [s.slug, s.version, s.bundled.map(f => [skillPathOf(f), contentVersion(f.content)])])
        .sort((a, b) => String(a[0]).localeCompare(String(b[0])))),
);
