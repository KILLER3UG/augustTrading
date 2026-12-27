/**
 * The only place that writes skills, for the model and for the trader's library.
 *
 * A write is refused when it copies another skill, when the writer has not read the newest version, or when the text holds
 * something dangerous. A skill goes into prompts as instructions, so a bad one would stay there.
 */

import type { MemoryFile } from '../../../types';
import { getActiveUsername } from '../../../utils/activeUser';
import { SKILL_SUPPORT_ROLES, scanSkillText } from '../../../utils/skillFrontmatter';
import { createMemoryFileUnlocked, deleteMemoryFileUnlocked, updateMemoryFileUnlocked } from '../notebook/notebookFiles';
import { findFolderByName, getMemoryFiles, slugifyName } from '../notebook/notebookState';
import { withNotebookWriteLock } from '../notebook/saveNotebook';
import { isSaved, saveExtraFileUnlocked } from './saveSkillPart';
import { nearDuplicates, type DuplicateMatch } from './skillDuplicates';
import {
    SKILL_DESCRIPTION_MAX, SKILL_FOLDER, SKILL_HEAD, getSkill, listSkillFiles, skillLibraryVersion, skillPathOf, type SkillFile,
} from './skillFiles';
import { buildSkillsIndexForPrompt, skillIndexRows, usableSkillRows } from './skillIndex';
import { composeSkillMarkdown, contentVersion, normalizeLineEndings, updateSkillMarkdown } from './skillMarkdown';

const MAX_SLUG_CHARS = 64;

export interface SkillWriteInput {
    /** An existing slug changes that skill, and a new one creates a skill. */
    slug?: string;
    /** The title. A new skill needs one. */
    name?: string;
    description: string;
    body: string;
    /** The version the writer read. An existing skill needs it. */
    ifVersion?: string;
    /** Skills that this one replaces. Their extra files move here, and they are deleted after this one is saved. */
    supersedes?: string[];
    /** Extra files to add, with paths inside the skill, such as `references/table.md`. */
    files?: Array<{ path: string; content: string }>;
}

/** What a model has read before it writes: the library version, and the version of each skill it opened. */
export interface SkillWriteReview {
    indexVersion?: string;
    opened: ReadonlyMap<string, string>;
}

interface SkillWriteFailure {
    ok: false;
    reason: 'not-found' | 'exists' | 'duplicate' | 'conflict' | 'invalid' | 'no-folder' | 'write-failed';
    message: string;
    /** The skills to change instead. */
    matches?: DuplicateMatch[];
    /** The newest text, when the writer read an old one. */
    current?: { version: string; content: string };
    /** What was already saved before a write failed. */
    writtenPaths?: string[];
}

type SkillWriteResult =
    | { ok: true; slug: string; created: boolean; version: string; merged: string[]; mergeFailures: string[]; files: string[] }
    | SkillWriteFailure;

/** Stops a write before anything is saved. `writeSkillFile` turns it into its answer. */
class SkillRefused extends Error {
    constructor(readonly failure: SkillWriteFailure) {
        super(failure.message);
    }
}

const refuse = (reason: SkillWriteFailure['reason'], message: string, more: Partial<SkillWriteFailure> = {}): never => {
    throw new SkillRefused({ ok: false, reason, message, ...more });
};
const invalid = (message: string): never => refuse('invalid', message);
const errorText = (e: unknown): string => e instanceof Error ? e.message : String(e);

/** The text for a model whose write was refused. It holds what the next try needs: all skills, or the newest text. */
export const skillWriteRejection = ({ reason, message, current }: SkillWriteFailure): string => {
    const answer = `skill_write rejected: ${message}`;
    if (reason === 'duplicate') {
        return `${answer}\n\nExisting library:\n${buildSkillsIndexForPrompt(usableSkillRows(skillIndexRows()))}`;
    }
    return current ? `${answer}\n\nCurrent content (version ${current.version}):\n${current.content}` : answer;
};

interface CheckedInput {
    slug: string;
    name: string;
    description: string;
    body: string;
    supersedes: string[];
}

const checkInput = (input: SkillWriteInput): CheckedInput => {
    const slug = slugifyName(input.slug || input.name || (input.description || '').slice(0, 60));
    if (!/^[a-z0-9][a-z0-9-]*$/.test(slug) || slug.length > MAX_SLUG_CHARS) {
        invalid(`A skill slug must be lowercase letters, digits and hyphens, up to ${MAX_SLUG_CHARS} characters.`);
    }
    const description = (input.description || '').trim();
    if (!description) invalid('A skill needs a description: what it does and when to use it.');
    if (description.length > SKILL_DESCRIPTION_MAX) invalid(`The description is over ${SKILL_DESCRIPTION_MAX} characters.`);
    const body = normalizeLineEndings(input.body || '').trim();
    if (!body) invalid('A skill needs a procedure body.');
    const supersedes = [...new Set((input.supersedes ?? []).map(slugifyName))];
    if (supersedes.includes('')) invalid('Every supersedes entry must name a skill slug.');
    if (supersedes.includes(slug)) invalid('A skill cannot supersede itself.');
    return { slug, name: (input.name || '').trim(), description, body, supersedes };
};

/** The skill to change, or undefined for a new one. The writer must have read its newest version. */
const findTarget = (library: SkillFile[], slug: string, ifVersion?: string, review?: SkillWriteReview): SkillFile | undefined => {
    const existing = library.find(s => s.slug === slug);
    if (!existing) {
        if (ifVersion !== undefined) refuse('not-found', `No skill "${slug}" exists to update. Read skill_index again.`);
        return undefined;
    }
    if (review && review.opened.get(slug) !== existing.version) {
        invalid(`Read skill_view for "${slug}" first; its current version has not been opened.`);
    }
    if (existing.version !== ifVersion) {
        refuse(
            'conflict',
            'An existing skill requires a matching ifVersion. Read skill_view first, merge your edit into the current bytes and retry with that version.',
            { current: { version: existing.version, content: existing.file.content } },
        );
    }
    return existing;
};

const findAbsorbed = (library: SkillFile[], slugs: string[], review?: SkillWriteReview): SkillFile[] => slugs.map(slug => {
    const skill = library.find(s => s.slug === slug) ?? refuse('not-found', `Cannot merge: skill "${slug}" was not found.`);
    if (review && review.opened.get(slug) !== skill.version) {
        invalid(`Read skill_view for "${slug}" first; its current version has not been opened.`);
    }
    return skill;
});

/** Also for a change, or a skill could be rewritten into a copy of another one. */
const refuseCopy = (text: { slug: string; name: string; description: string; body: string }, others: SkillFile[], isChange: boolean): void => {
    const matches = nearDuplicates(text, others);
    if (matches.length === 0) return;
    const slugs = matches.map(m => m.slug).join(', ');
    refuse('duplicate', isChange
        ? `Refused: this edit turns "${text.slug}" into a second copy of ${slugs} (${matches[0].reason}). Update that skill instead, or name it in supersedes and fold the two into one.`
        : `Refused: this looks like an existing skill (${slugs}). Update one of them, or pass supersedes to merge them into this write.`,
    { matches });
};

/** The same check as for an imported skill. */
const refuseDangerous = (what: string, text: string): void => {
    const findings = scanSkillText(text).map(f => `${what}: ${f.what}`);
    if (findings.length > 0) {
        invalid(`Refused by the skill scan: ${findings.join('; ')}. Rewrite it without that content and try again.`);
    }
};

const isHead = (place: string): boolean => place.toLowerCase() === SKILL_HEAD.toLowerCase();
const leavesFolder = (parts: readonly string[]): boolean => parts.some(p => !p || p === '.' || p === '..');

/** The extra files that move over from the replaced skills. Two different files at the same place cannot be merged. */
const filesToMove = (slug: string, existing: SkillFile | undefined, absorbed: SkillFile[]): Map<string, MemoryFile> => {
    const all = new Map<string, MemoryFile>();
    const moving = new Map<string, MemoryFile>();
    for (const skill of existing ? [existing, ...absorbed] : absorbed) {
        for (const file of skill.bundled) {
            const path = skillPathOf(file) ?? '';
            const place = path.slice(skill.slug.length + 1);
            if (!path.startsWith(`${skill.slug}/`) || place.includes('\\') || leavesFolder(place.split('/'))) {
                invalid(`Cannot merge: "${file.name}" has an invalid bundled path.`);
            }
            const other = all.get(place);
            if (isHead(place) || (other && other.content !== file.content)) {
                refuse('conflict', `Cannot merge: bundled path "${place}" has conflicting bytes (${other ? skillPathOf(other) : `${slug}/${SKILL_HEAD}`} and ${path}). Resolve the conflict first; nothing was changed.`);
            }
            if (other) continue;
            all.set(place, file);
            if (skill !== existing) moving.set(place, file);
        }
    }
    return moving;
};

interface ExtraFile {
    place: string;
    content: string;
}

/** The new extra files, after checking where they go and what is in them. */
const checkNewFiles = (files: SkillWriteInput['files'] = []): ExtraFile[] => {
    const checked: ExtraFile[] = [];
    for (const file of files) {
        const place = (file?.path ?? '').replace(/\\/g, '/');
        const parts = place.split('/');
        if (leavesFolder(parts)) invalid(`Support path "${file?.path ?? ''}" must be relative to the skill folder, with no traversal.`);
        if (!(SKILL_SUPPORT_ROLES as readonly string[]).includes(parts[0]) || parts.length < 2) {
            invalid(`Support path "${place}" must sit under one of ${SKILL_SUPPORT_ROLES.join(', ')}.`);
        }
        if (isHead(parts[parts.length - 1])) invalid('SKILL.md is the head — write it with `body`, not as a support file.');
        if (!(file.content ?? '').trim()) invalid(`Support file "${place}" has no content.`);
        if (checked.some(f => f.place.toLowerCase() === place.toLowerCase())) {
            invalid(`Support path "${place}" appears twice in one write.`);
        }
        checked.push({ place, content: normalizeLineEndings(file.content) });
    }
    for (const { place, content } of checked) refuseDangerous(place, content);
    return checked;
};

/** Saves the `SKILL.md`. Returns whether anything changed. */
const saveHead = async (folderId: string, slug: string, existing: SkillFile | undefined, content: string, user: string): Promise<boolean> => {
    const path = `${slug}/${SKILL_HEAD}`;
    const isChanged = existing?.file.content !== content || existing.file.path !== path;
    if (existing && isChanged) await updateMemoryFileUnlocked(existing.file.id, { content, path }, user);
    const head = existing?.file ?? await createMemoryFileUnlocked(folderId, `${slug}.md`, content, user, false, path);
    if (!isSaved(head, content, path)) throw new Error('The head write could not be verified in the notebook.');
    return isChanged;
};

/** Deletes the replaced skills. Stops at the first error, so that at most one of them is left half deleted. */
const removeAbsorbed = async (slug: string, absorbed: SkillFile[], user: string): Promise<{ merged: string[]; mergeFailures: string[] }> => {
    const merged: string[] = [];
    for (const [index, skill] of absorbed.entries()) {
        const files = [...skill.bundled, skill.file];
        let removed = 0;
        try {
            for (const file of files) {
                await deleteMemoryFileUnlocked(file.id, user);
                if (getMemoryFiles().files.some(f => f.id === file.id)) throw new Error(`"${skillPathOf(file)}" was not removed`);
                removed += 1;
            }
            merged.push(skill.slug);
        } catch (e) {
            return {
                merged,
                mergeFailures: [
                    `${skill.slug}: cleanup failed after removing ${removed}/${files.length} source files: ${errorText(e)}. All bundled files are saved under "${slug}"; remaining source files were retained.`,
                    ...absorbed.slice(index + 1).map(s => `${s.slug}: retained because source cleanup stopped after a failure.`),
                ],
            };
        }
    }
    return { merged, mergeFailures: [] };
};

const writeSkillUnlocked = async (input: SkillWriteInput, checked: CheckedInput, user: string, review?: SkillWriteReview): Promise<SkillWriteResult> => {
    const { slug, description, body, supersedes } = checked;
    const folder = findFolderByName(SKILL_FOLDER) ?? refuse('no-folder', 'This notebook has no skills folder.');
    const library = listSkillFiles();
    if (review && review.indexVersion !== skillLibraryVersion(library)) {
        invalid('The skills library changed or was not reviewed. Read skill_index again before writing.');
    }
    const existing = findTarget(library, slug, input.ifVersion, review);
    const absorbed = findAbsorbed(library, supersedes, review);
    const name = checked.name || existing?.name || slug;
    refuseCopy({ slug, name, description, body }, library.filter(s => s.slug !== slug && !supersedes.includes(s.slug)), !!existing);
    const content = existing
        ? updateSkillMarkdown(existing.file.content, name, description, body)
        : composeSkillMarkdown(name, description, body);
    refuseDangerous('the skill body', content);
    const moving = [...filesToMove(slug, existing, absorbed)].map(([place, file]) => ({ place, content: file.content, kind: 'bundled' }));
    const added = checkNewFiles(input.files).map(file => ({ ...file, kind: 'support-file' }));

    const written: string[] = [];
    let place = SKILL_HEAD;
    try {
        if (await saveHead(folder.id, slug, existing, content, user)) written.push(`${slug}/${SKILL_HEAD}`);
        for (const file of [...added, ...moving]) {
            place = file.place;
            if (!await saveExtraFileUnlocked(folder.id, slug, place, file.content, user)) {
                throw new Error(`The ${file.kind} write could not be verified in the notebook.`);
            }
            written.push(`${slug}/${place}`);
        }
    } catch (e) {
        return {
            ok: false,
            reason: 'write-failed',
            message: `Could not persist "${slug}/${place}": ${errorText(e)}. ${written.length} survivor file writes completed; all superseded source skills were retained. Read skill_index and skill_view again before retrying.`,
            writtenPaths: written,
        };
    }
    return {
        ok: true,
        slug,
        created: !existing,
        version: contentVersion(content),
        ...await removeAbsorbed(slug, absorbed, user),
        files: written.filter(p => p !== `${slug}/${SKILL_HEAD}`),
    };
};

/** Creates or changes a skill. `review` is what a model has read. The trader's own library does not pass it. */
export const writeSkillFile = async (input: SkillWriteInput, username?: string, review?: SkillWriteReview): Promise<SkillWriteResult> => {
    try {
        const checked = checkInput(input);
        const user = username || getActiveUsername() || 'default';
        return await withNotebookWriteLock(() => writeSkillUnlocked(input, checked, user, review));
    } catch (e) {
        if (e instanceof SkillRefused) return e.failure;
        throw e;
    }
};

/** Deletes a skill with its extra files. Returns the paths that are gone. */
export const deleteSkillFile = async (slugOrName: string, username?: string): Promise<{ removed: string[]; error?: string }> => {
    const user = username || getActiveUsername() || 'default';
    const skill = getSkill(slugOrName);
    if (!skill) return { removed: [], error: `No skill "${slugOrName}".` };
    return withNotebookWriteLock(async () => {
        const removed: string[] = [];
        try {
            for (const file of [skill.file, ...skill.bundled]) {
                await deleteMemoryFileUnlocked(file.id, user);
                removed.push(skillPathOf(file) ?? file.name);
            }
            return { removed };
        } catch (e) {
            return { removed, error: errorText(e) };
        }
    });
};
