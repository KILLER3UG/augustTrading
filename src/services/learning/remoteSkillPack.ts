/**
 * remoteSkillPack — import a whole skill pack from a stranger's server.
 *
 * Split out of SkillImportService so that file stays under its size ceiling;
 * the single library gate is still `importSkillFiles`.
 */
import { getSkill } from './skills/skillFiles';
import { deleteSkillFile } from './skills/writeSkill';
import { SKILL_SUPPORT_REF_MAX, SKILL_SUPPORT_ROLES } from '../../utils/skillFrontmatter';
import { fetchFollowingSafeRedirects } from '../../../shared/providerRequestPolicy.cjs';
import { validateRemoteSkillIndex, type RemoteSkillIndexEntry } from './skillUriCore';
import {
    fetchFailure,
    HEAD_TIMEOUT_MS,
    importSkillFiles,
    looksBinary,
    readTextCapped,
    SIBLING_MAX_CHARS,
    type SkillFileRead,
    type SkillImportResult,
} from './SkillImportService';

/** Pack limits. A pack is bounded as a whole as well as per file: the caps
 *  above bound one skill, and an index may name any number of them. */
export const PACK_MAX_SKILLS = 20;
export const PACK_MAX_FILES_PER_SKILL = SKILL_SUPPORT_REF_MAX + 1;
export const PACK_MAX_CHARS = 2_000_000;
/** The whole pack's deadline; each fetch also has its own HEAD_TIMEOUT_MS. */
const PACK_TIMEOUT_MS = 60_000;

/** One same-origin, capped, text-only GET. Throws the reason it refused. */
const fetchPackText = async (fetchImpl: typeof fetch, url: string, origin: string, deadline: AbortSignal): Promise<string> => {
    const res = await fetchFollowingSafeRedirects(
        (target: string, init: object) => fetchImpl(target, init),
        url,
        { method: 'GET', signal: AbortSignal.any([deadline, AbortSignal.timeout(HEAD_TIMEOUT_MS)]) },
        {
            // Runs on the first URL AND on every redirect hop, before the hop is
            // requested. The shared policy only refuses unsafe hosts; a public
            // cross-origin redirect would pass it.
            assertTarget: async (target: string) => {
                if (new URL(target).origin !== origin) throw new Error('redirected to another origin');
            },
        },
    );
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const { text, over } = await readTextCapped(res, SIBLING_MAX_CHARS);
    if (over) throw new Error(`over the ${SIBLING_MAX_CHARS / 1000}kB per-file cap`);
    if (looksBinary(text)) throw new Error('not text — only text is storable in the notebook');
    return text;
};

const packFailure = (err: unknown): string => fetchFailure(err, 'the fetch timed out');

/** A pack companion must land where the library keeps support files: under a
 *  role folder, and never a second SKILL.md (that would split off a skill of
 *  its own). Checked before any fetch, so a bad path costs no request. */
const packCompanionPathOk = (rel: string): boolean => {
    const segs = rel.split('/');
    return segs.length >= 2
        && (SKILL_SUPPORT_ROLES as readonly string[]).includes(segs[0])
        && segs[segs.length - 1].toLowerCase() !== 'skill.md';
};

/**
 * Pull a remote skill pack from an `index.json` endpoint using `validateRemoteSkillIndex`
 * (strict same-origin + traversal-safe relative paths + required `SKILL.md`) and import
 * every validated skill folder through the single `importSkillFiles` security gate.
 *
 * A skill arrives whole or not at all: one missing, oversized or redirected
 * companion skips that skill, because a procedure with a hole in it still reads
 * as a complete procedure. The other skills in the pack are unaffected.
 *
 * No UI or tool calls this yet; it is covered by tests/remoteSkillPack.
 */
export const importRemoteSkillPack = async (
    baseUrl: string,
    fetchImpl: typeof fetch = fetch,
): Promise<SkillImportResult> => {
    const result: SkillImportResult = { imported: [], skipped: [], failed: [] };
    const normalizedBase = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
    const indexUrl = `${normalizedBase}index.json`;
    if (!/^https:\/\//i.test(normalizedBase)) {
        result.failed.push({ name: indexUrl, reason: 'only https:// URLs are fetched' });
        return result;
    }
    const deadline = AbortSignal.timeout(PACK_TIMEOUT_MS);
    let origin: string;
    let entries: RemoteSkillIndexEntry[];
    try {
        origin = new URL(normalizedBase).origin;
        const parsed = JSON.parse(await fetchPackText(fetchImpl, indexUrl, origin, deadline)) as { skills?: unknown } | null;
        // The index is a stranger's JSON: a row of the wrong shape is dropped
        // here so the validator only ever sees what its type promises.
        entries = (Array.isArray(parsed?.skills) ? parsed.skills : []).filter((e): e is RemoteSkillIndexEntry =>
            !!e && typeof e === 'object' && typeof e.name === 'string'
            && Array.isArray(e.files) && e.files.every((f: unknown) => typeof f === 'string'));
    } catch (err) {
        result.failed.push({ name: indexUrl, reason: packFailure(err) });
        return result;
    }

    const plans = validateRemoteSkillIndex(normalizedBase, entries);
    if (plans.length === 0) {
        result.failed.push({ name: indexUrl, reason: 'No valid same-origin skills in index.json' });
        return result;
    }
    if (plans.length > PACK_MAX_SKILLS) {
        result.failed.push({ name: indexUrl, reason: `the pack names ${plans.length} skills and only the first ${PACK_MAX_SKILLS} are fetched` });
    }

    const fetched: Array<{ name: string; files: Array<SkillFileRead & { content: string }> }> = [];
    const seen = new Set<string>();
    let room = PACK_MAX_CHARS;
    for (const plan of plans.slice(0, PACK_MAX_SKILLS)) {
        const slug = plan.name.toLowerCase();
        if (seen.has(slug)) {
            result.failed.push({ name: plan.name, reason: 'the pack names this skill twice; the first one is used' });
            continue;
        }
        seen.add(slug);
        if (plan.files.length > PACK_MAX_FILES_PER_SKILL) {
            result.failed.push({ name: plan.name, reason: `skill skipped: ${plan.files.length} files is over the ${PACK_MAX_FILES_PER_SKILL}-file cap` });
            continue;
        }
        const misplaced = plan.files.find(f => f.relativePath !== 'SKILL.md' && !packCompanionPathOk(f.relativePath));
        if (misplaced) {
            result.failed.push({
                name: plan.name,
                reason: `skill skipped: ${misplaced.relativePath} is not a companion file; companions sit under ${SKILL_SUPPORT_ROLES.join('/, ')}/`,
            });
            continue;
        }
        const files: Array<SkillFileRead & { content: string }> = [];
        let left = room;
        try {
            for (const f of plan.files) {
                const text = await fetchPackText(fetchImpl, f.url, origin, deadline).catch(err => {
                    throw new Error(`${f.relativePath}: ${packFailure(err)}`);
                });
                left -= text.length;
                if (left < 0) throw new Error(`${f.relativePath}: the pack reached its ${PACK_MAX_CHARS / 1000}kB cap`);
                files.push({
                    name: f.relativePath.split('/').pop() ?? f.relativePath,
                    relPath: `${plan.name}/${f.relativePath}`,
                    content: text,
                });
            }
        } catch (err) {
            result.failed.push({ name: plan.name, reason: `skill skipped: ${err instanceof Error ? err.message : String(err)}` });
            continue;
        }
        room = left;
        fetched.push({ name: plan.name, files });
    }

    // One skill at a time, so a companion that fails AFTER its head was
    // written takes the whole skill back out of the library.
    for (const { name, files } of fetched) {
        const imported = await importSkillFiles(files);
        result.skipped.push(...imported.skipped);
        if (imported.imported.length > 0 && imported.failed.length > 0) {
            const slug = imported.imported[0].split('/')[0];
            // getSkill also matches a name: delete only the exact slug just written.
            const undo = getSkill(slug)?.slug === slug
                ? await deleteSkillFile(slug)
                : { removed: [], error: 'another skill answers to that name' };
            const reasons = imported.failed.map(f => f.reason).join('; ');
            result.failed.push({
                name,
                reason: undo.error
                    ? `skill half-imported as "${slug}" and could not be removed (${undo.error}): ${reasons}`
                    : `skill rolled back: ${reasons}`,
            });
            continue;
        }
        result.imported.push(...imported.imported);
        result.failed.push(...imported.failed.map(f => ({ name, reason: f.reason })));
    }
    return result;
};
