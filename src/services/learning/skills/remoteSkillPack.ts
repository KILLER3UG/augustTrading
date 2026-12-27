/**
 * Adds a pack of skills from a server that lists them in an `index.json`. The app has no button for it yet.
 *
 * All files must come from that one server. A skill is added with all of its files or not at all, because nobody would notice
 * that a part of its procedure is missing. The other skills of the pack are still added.
 */

import { fetchFollowingSafeRedirects } from '../../../../shared/providerRequestPolicy.cjs';
import { SKILL_SUPPORT_REF_MAX, SKILL_SUPPORT_ROLES } from '../../../utils/skillFrontmatter';
import { EXTRA_FILE_MAX_CHARS, HEAD_TIMEOUT_MS, fetchFailure, readTextCapped } from './downloadSkill';
import { importSkillFiles, looksBinary, type ReadableSkillFile, type SkillImportResult } from './importSkillFiles';
import { getSkill } from './skillFiles';
import { validateRemoteSkillIndex, type RemoteSkillIndexEntry, type RemoteSkillPlan } from './skillUri';
import { deleteSkillFile } from './writeSkill';

export const PACK_MAX_SKILLS = 20;
export const PACK_MAX_FILES_PER_SKILL = SKILL_SUPPORT_REF_MAX + 1;
export const PACK_MAX_CHARS = 2_000_000;
/** For the whole pack. Each file also has its own limit. */
const PACK_TIMEOUT_MS = 60_000;

type LoadText = (url: string) => Promise<string>;

const failureText = (e: unknown): string => fetchFailure(e, 'the fetch timed out');

const textLoader = (fetchImpl: typeof fetch, origin: string): LoadText => {
    const deadline = AbortSignal.timeout(PACK_TIMEOUT_MS);
    return async url => {
        const res = await fetchFollowingSafeRedirects(
            (target: string, init: object) => fetchImpl(target, init),
            url,
            { method: 'GET', signal: AbortSignal.any([deadline, AbortSignal.timeout(HEAD_TIMEOUT_MS)]) },
            {
                // Also called for each redirect. The shared check allows any public server.
                assertTarget: async (target: string) => {
                    if (new URL(target).origin !== origin) throw new Error('redirected to another origin');
                },
            },
        );
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const { text, over } = await readTextCapped(res, EXTRA_FILE_MAX_CHARS);
        if (over) throw new Error(`over the ${EXTRA_FILE_MAX_CHARS / 1000}kB per-file cap`);
        if (looksBinary(text)) throw new Error('not text — only text is storable in the notebook');
        return text;
    };
};

/** The rows of the list that have the right shape. */
const readIndex = async (url: string, loadText: LoadText): Promise<RemoteSkillIndexEntry[]> => {
    const index = JSON.parse(await loadText(url)) as { skills?: unknown } | null;
    return (Array.isArray(index?.skills) ? index.skills : []).filter((row): row is RemoteSkillIndexEntry =>
        !!row && typeof row === 'object' && typeof row.name === 'string'
        && Array.isArray(row.files) && row.files.every((f: unknown) => typeof f === 'string'));
};

/** A second `SKILL.md` would become a skill of its own. */
const isExtraFilePlace = (path: string): boolean => {
    const parts = path.split('/');
    return parts.length >= 2
        && (SKILL_SUPPORT_ROLES as readonly string[]).includes(parts[0])
        && parts[parts.length - 1].toLowerCase() !== 'skill.md';
};

/** Why a skill is not even loaded, if so. */
const planProblem = ({ files }: RemoteSkillPlan): string | null => {
    if (files.length > PACK_MAX_FILES_PER_SKILL) return `skill skipped: ${files.length} files is over the ${PACK_MAX_FILES_PER_SKILL}-file cap`;
    const misplaced = files.find(f => f.relativePath !== 'SKILL.md' && !isExtraFilePlace(f.relativePath));
    return misplaced
        ? `skill skipped: ${misplaced.relativePath} is not a companion file; companions sit under ${SKILL_SUPPORT_ROLES.join('/, ')}/`
        : null;
};

/** Loads all files of a skill. Throws on the first one that fails, or when they are over `room` characters. */
const loadSkill = async ({ name, files }: RemoteSkillPlan, loadText: LoadText, room: number): Promise<ReadableSkillFile[]> => {
    const loaded: ReadableSkillFile[] = [];
    let left = room;
    for (const { relativePath, url } of files) {
        const content = await loadText(url).catch(e => { throw new Error(`${relativePath}: ${failureText(e)}`); });
        left -= content.length;
        if (left < 0) throw new Error(`${relativePath}: the pack reached its ${PACK_MAX_CHARS / 1000}kB cap`);
        loaded.push({ name: relativePath.split('/').pop() ?? relativePath, relPath: `${name}/${relativePath}`, content });
    }
    return loaded;
};

/** Adds one skill, and takes it out again when only a part of it could be saved. */
const addSkill = async (name: string, files: ReadableSkillFile[]): Promise<SkillImportResult> => {
    const { imported, skipped, failed } = await importSkillFiles(files);
    if (imported.length === 0 || failed.length === 0) {
        return { imported, skipped, failed: failed.map(f => ({ name, reason: f.reason })) };
    }
    const slug = imported[0].split('/')[0];
    // `getSkill` also finds a skill by its title, and that one must not be deleted.
    const undo = getSkill(slug)?.slug === slug
        ? await deleteSkillFile(slug)
        : { error: 'another skill answers to that name' };
    const reasons = failed.map(f => f.reason).join('; ');
    const reason = undo.error
        ? `skill half-imported as "${slug}" and could not be removed (${undo.error}): ${reasons}`
        : `skill rolled back: ${reasons}`;
    return { imported: [], skipped, failed: [{ name, reason }] };
};

export const importRemoteSkillPack = async (baseUrl: string, fetchImpl: typeof fetch = fetch): Promise<SkillImportResult> => {
    const result: SkillImportResult = { imported: [], skipped: [], failed: [] };
    const fail = (name: string, reason: string): void => { result.failed.push({ name, reason }); };
    const base = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
    const indexUrl = `${base}index.json`;
    if (!/^https:\/\//i.test(base)) {
        fail(indexUrl, 'only https:// URLs are fetched');
        return result;
    }
    let loadText: LoadText;
    let entries: RemoteSkillIndexEntry[];
    try {
        loadText = textLoader(fetchImpl, new URL(base).origin);
        entries = await readIndex(indexUrl, loadText);
    } catch (e) {
        fail(indexUrl, failureText(e));
        return result;
    }
    const plans = validateRemoteSkillIndex(base, entries);
    if (plans.length === 0) fail(indexUrl, 'No valid same-origin skills in index.json');
    if (plans.length > PACK_MAX_SKILLS) {
        fail(indexUrl, `the pack names ${plans.length} skills and only the first ${PACK_MAX_SKILLS} are fetched`);
    }

    const loaded = new Map<string, ReadableSkillFile[]>();
    const seen = new Set<string>();
    let room = PACK_MAX_CHARS;
    for (const plan of plans.slice(0, PACK_MAX_SKILLS)) {
        const key = plan.name.toLowerCase();
        const problem = seen.has(key) ? 'the pack names this skill twice; the first one is used' : planProblem(plan);
        seen.add(key);
        if (problem) {
            fail(plan.name, problem);
            continue;
        }
        try {
            const files = await loadSkill(plan, loadText, room);
            room -= files.reduce((sum, f) => sum + f.content.length, 0);
            loaded.set(plan.name, files);
        } catch (e) {
            fail(plan.name, `skill skipped: ${e instanceof Error ? e.message : String(e)}`);
        }
    }
    for (const [name, files] of loaded) {
        const added = await addSkill(name, files);
        result.imported.push(...added.imported);
        result.skipped.push(...added.skipped);
        result.failed.push(...added.failed);
    }
    return result;
};
