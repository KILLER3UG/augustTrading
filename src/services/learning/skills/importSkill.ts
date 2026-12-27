/** Adds a skill from a file or a web address. Its text is stored as the author wrote it. The caller has already scanned it. */

import { getActiveUsername } from '../../../utils/activeUser';
import { SKILL_SUPPORT_ROLES } from '../../../utils/skillFrontmatter';
import { createMemoryFileUnlocked } from '../notebook/notebookFiles';
import { findFolderByName, getMemoryFiles, slugifyName } from '../notebook/notebookState';
import { withNotebookWriteLock } from '../notebook/saveNotebook';
import { isSaved, saveExtraFileUnlocked } from './saveSkillPart';
import { nearDuplicates, type DuplicateMatch } from './skillDuplicates';
import { SKILL_DESCRIPTION_MAX, SKILL_FOLDER, SKILL_HEAD, listSkillFiles, skillSlugOf } from './skillFiles';
import { normalizeLineEndings, parseSkillMarkdown } from './skillMarkdown';

interface SkillImportInput {
    /** The title when the file has none. */
    name: string;
    slug?: string;
    /** The text of `SKILL.md`. */
    content: string;
    /** Extra files, with paths inside the skill. */
    support?: Array<{ path: string; content: string }>;
}

type SkillImportOutcome =
    | {
        ok: true;
        slug: string;
        /** How many extra files were added. */
        support: number;
        /** Paths inside the skill, with `SKILL.md`. */
        importedPaths: string[];
        failures: string[];
    }
    | { ok: false; reason: string; matches?: DuplicateMatch[] };

const errorText = (e: unknown): string => e instanceof Error ? e.message : String(e);

/** The wanted slug, with a number when it is taken. */
const freeSlug = (folderId: string, wanted: string): string => {
    const files = getMemoryFiles().files.filter(f => f.folderId === folderId);
    const slugs = new Set(files.map(skillSlugOf));
    const names = new Set(files.map(f => f.name.toLowerCase()));
    let slug = wanted;
    for (let i = 2; slugs.has(slug) || names.has(`${slug}.md`); i += 1) slug = `${wanted}-${i}`;
    return slug;
};

const isAllowedPlace = (place: string): boolean => {
    const parts = place.split('/');
    return parts.length >= 2
        && (SKILL_SUPPORT_ROLES as readonly string[]).includes(parts[0])
        && parts.every(part => part !== '' && part !== '.' && part !== '..')
        && !place.includes(':')
        && Array.from(place).every(char => char.charCodeAt(0) >= 32);
};

/** Adds the extra files. One that cannot be added is reported, and the others still are. */
const importExtraFiles = async (folderId: string, slug: string, files: SkillImportInput['support'], user: string) => {
    const importedPaths = [SKILL_HEAD];
    const failures: string[] = [];
    for (const { path, content } of files ?? []) {
        const place = path.replace(/\\/g, '/');
        if (!isAllowedPlace(place)) {
            failures.push(`${path}: invalid support path; use a relative path under ${SKILL_SUPPORT_ROLES.join(', ')}.`);
        } else if (importedPaths.includes(place)) {
            failures.push(`${path}: duplicate support path; the earlier imported file was retained.`);
        } else {
            try {
                const isDone = await saveExtraFileUnlocked(folderId, slug, place, normalizeLineEndings(content), user);
                if (isDone) importedPaths.push(place);
                else failures.push(`${path}: the support write could not be verified in the notebook.`);
            } catch (e) {
                failures.push(`${path}: ${errorText(e)}`);
            }
        }
    }
    return { importedPaths, failures };
};

export const importSkillToLibrary = async (input: SkillImportInput, username?: string): Promise<SkillImportOutcome> => {
    const user = username || getActiveUsername() || 'default';
    const parsed = parseSkillMarkdown(input.content);
    if (!parsed?.body) return { ok: false, reason: 'Not a skill file - the body is empty.' };
    const { body } = parsed;
    const name = (parsed.name || input.name || '').trim() || 'skill';
    const description = (parsed.description || '').trim();
    if (!description) return { ok: false, reason: 'No description - a skill needs the line that says when to use it.' };
    if (description.length > SKILL_DESCRIPTION_MAX) {
        return { ok: false, reason: `Description is over ${SKILL_DESCRIPTION_MAX} characters — the index line every seat reads is capped.` };
    }
    return withNotebookWriteLock(async (): Promise<SkillImportOutcome> => {
        const folder = findFolderByName(SKILL_FOLDER);
        if (!folder) return { ok: false, reason: 'This notebook has no skills folder.' };
        const matches = nearDuplicates({ name, description, body }, listSkillFiles());
        if (matches.length > 0) {
            return {
                ok: false,
                reason: `Already in the library (${matches.map(m => m.slug).join(', ')}). Update that skill instead of importing a second copy.`,
                matches,
            };
        }
        const slug = freeSlug(folder.id, slugifyName(input.slug || name) || 'skill');
        const path = `${slug}/${SKILL_HEAD}`;
        const content = normalizeLineEndings(input.content);
        try {
            const head = await createMemoryFileUnlocked(folder.id, `${slug}.md`, content, user, false, path);
            if (!isSaved(head, content, path)) {
                return { ok: false, reason: `The head write for "${slug}" could not be verified in the notebook; no support files were imported.` };
            }
        } catch (e) {
            return { ok: false, reason: `Could not import "${path}": ${errorText(e)}. No support files were imported.` };
        }
        const { importedPaths, failures } = await importExtraFiles(folder.id, slug, input.support, user);
        return { ok: true, slug, support: importedPaths.length - 1, importedPaths, failures };
    });
};
