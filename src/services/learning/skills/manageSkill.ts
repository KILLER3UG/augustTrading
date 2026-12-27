/**
 * The `skill_manage` tool, with which a model creates, edits, archives and brings back skills, and its undo.
 *
 * The text is saved by `writeSkillFile`, so all its checks count here too. This adds stricter ones for models: the skill must
 * have the four headings and may name only real tools. A skill that a model writes or edits starts on `probation`.
 */

import { getActiveUsername } from '../../../utils/activeUser';
import { updateMemoryFile } from '../notebook/notebookFiles';
import { resolveProvenance, type Provenance, type ProvenanceInput } from '../rejectedFingerprints';
import { getSkill, type SkillFile } from './skillFiles';
import { parseSkillMarkdown } from './skillMarkdown';
import { findUnknownToolReferences, missingPlaybookSections } from './skillPlaybook';
import {
    defaultMetaFor, readSkillMeta, saveSkillMeta, undoSkillMetaSnapshot, type SkillMeta, type SkillMetaMap, type SkillOrigin, type SkillStatus,
} from './skillStatus';
import { deleteSkillFile, writeSkillFile, type SkillWriteInput, type SkillWriteReview } from './writeSkill';

const ACTIONS = ['create', 'patch', 'archive', 'unarchive'] as const;
export type SkillManageAction = typeof ACTIONS[number];

interface SkillManageInput {
    action: SkillManageAction;
    slug?: string;
    name?: string;
    description?: string;
    /** The whole body, for `create`. */
    body?: string;
    /** The text to replace, for `patch`. It must be in the body exactly once. */
    old_text?: string;
    new_text?: string;
    /** The version the model read, for `patch`. */
    if_version?: string;
    created_by?: SkillOrigin;
    source_session_id?: string;
    /** Why the change is made, and by which model. */
    provenance?: ProvenanceInput;
}

/** What `undoSkillManageMutation` needs to take back one change. It is kept in the chat, as part of the tool's answer. */
export interface SkillManageUndoSnapshot {
    slug: string;
    action: SkillManageAction;
    /** The change made this skill, so the undo deletes it. */
    created: boolean;
    /** The old `SKILL.md`. Null when there was none. */
    priorFileContent: string | null;
    /** The old status rows of all skills. */
    priorMeta: SkillMetaMap;
}

interface SkillManageReceipt {
    ok: boolean;
    action: SkillManageAction;
    slug: string;
    /** The status rows of all skills before the change. */
    undoSnapshot?: SkillMetaMap;
    undoSkill?: SkillManageUndoSnapshot;
    /** The body before a `patch`. */
    priorBody?: string;
    /** The new text. After an undo it is remembered as rejected, so that August does not propose it again. */
    rejectedContent?: string;
    status?: SkillStatus;
    priorStatus?: SkillStatus;
    created?: boolean;
    provenance?: Provenance;
    error?: string;
    /** The skills to change instead. */
    duplicates?: Array<{ slug: string; reason: string }>;
}

/** The new text to save, or why there is none. */
type Draft = { priorBody?: string } & ({ write: SkillWriteInput } | { error: string });

const draftNew = (slug: string, input: SkillManageInput): Draft => {
    const body = (input.body ?? '').trim();
    if (!body) return { error: 'body is required to create a skill.' };
    const missing = missingPlaybookSections(body);
    if (missing.length > 0) {
        return { error: `A playbook needs these ## sections: ${missing.join(', ')}. Write the procedure, do not describe it.` };
    }
    return { write: { slug, name: input.name, description: input.description ?? '', body } };
};

const draftPatch = (slug: string, input: SkillManageInput, skill: SkillFile): Draft => {
    const priorBody = parseSkillMarkdown(skill.file.content)?.body ?? skill.file.content;
    const refuse = (error: string): Draft => ({ priorBody, error });
    const { old_text: oldText = '', new_text: newText = '', if_version: ifVersion } = input;
    if (!oldText.trim() || !newText.trim()) return refuse('patch needs old_text and new_text — prefer a targeted patch over a rewrite.');
    if (!ifVersion) return refuse('patch needs if_version — the version skill_view showed. Read the skill first.');
    const at = priorBody.indexOf(oldText);
    if (at < 0) return refuse('old_text was not found in the skill body. Read skill_view first and copy the text exactly.');
    if (priorBody.includes(oldText, at + 1)) {
        return refuse('old_text occurs more than once in the body — include more surrounding text so the patch is unambiguous.');
    }
    const body = priorBody.replace(oldText, newText);
    const missing = missingPlaybookSections(body);
    if (missing.length > 0) return refuse(`This patch would drop required ## sections: ${missing.join(', ')}.`);
    return {
        priorBody,
        write: { slug, name: input.name ?? skill.name, description: input.description ?? skill.description, body, ifVersion },
    };
};

/** A model's skill goes back to `probation` with every edit: the new text has not proven anything. The trader's own keep their status. */
const metaAfterWrite = (prior: SkillMeta | undefined, input: SkillManageInput, provenance: Provenance | undefined): SkillMeta => {
    const meta: SkillMeta = prior
        ? { ...prior, updatedAt: new Date().toISOString() }
        : defaultMetaFor(input.created_by ?? 'agent');
    if (!prior && input.source_session_id) meta.sourceSessionId = input.source_session_id;
    if (meta.createdBy === 'agent' || meta.createdBy === 'review') meta.status = 'probation';
    if (provenance) meta.provenance = provenance;
    return meta;
};

/** Runs one action. `review` is what the model has read, and `knownTools` are the names of all real tools. */
export const skillManage = async (
    input: SkillManageInput,
    knownTools: ReadonlySet<string>,
    username = getActiveUsername() || 'default',
    review?: SkillWriteReview,
): Promise<SkillManageReceipt> => {
    const action = input?.action;
    if (!ACTIONS.includes(action)) {
        return { ok: false, action: 'create', slug: '', error: 'action must be create | patch | archive | unarchive.' };
    }
    const slug = (input.slug || '').trim().toLowerCase();
    if (!slug) return { ok: false, action, slug: '', error: 'slug is required.' };
    const skill = getSkill(slug);
    const metaMap = await readSkillMeta(username);
    const prior = metaMap[slug];
    const provenance = resolveProvenance(input.provenance);
    const base = { action, slug, undoSnapshot: metaMap };
    const undoSkill: SkillManageUndoSnapshot = {
        slug,
        action,
        created: action === 'create',
        priorFileContent: skill?.file.content ?? null,
        priorMeta: metaMap,
    };
    const refuse = (error: string, more: Partial<SkillManageReceipt> = {}): SkillManageReceipt => ({ ok: false, ...base, ...more, error });

    if (action === 'archive' || action === 'unarchive') {
        if (!skill) return refuse(`No skill "${slug}" to ${action}.`);
        const meta = prior ?? defaultMetaFor('user');
        const priorStatus = meta.status;
        const unchanged = { priorStatus, status: priorStatus };
        if (action === 'archive' && priorStatus === 'archived') return refuse(`"${slug}" is already archived.`, unchanged);
        if (action === 'unarchive' && priorStatus !== 'archived') {
            return refuse(`"${slug}" is not archived (status: ${priorStatus}).`, unchanged);
        }
        // Never straight back to `verified`: being archived for a while proves nothing.
        const status = action === 'archive' ? 'archived' : 'probation';
        const next = { ...meta, status, updatedAt: new Date().toISOString(), ...(provenance ? { provenance } : {}) } satisfies SkillMeta;
        await saveSkillMeta(username, { ...metaMap, [slug]: next });
        return { ok: true, ...base, undoSkill, rejectedContent: '', priorStatus, status, created: false, provenance };
    }

    if (action === 'create' && skill) return refuse(`Skill "${slug}" already exists — use action "patch".`);
    if (action === 'patch' && !skill) return refuse(`No skill "${slug}" to patch — use action "create".`);
    const draft = skill ? draftPatch(slug, input, skill) : draftNew(slug, input);
    const { priorBody } = draft;
    if ('error' in draft) return refuse(draft.error, { priorBody });
    const { description, body } = draft.write;
    const unknownTools = findUnknownToolReferences(`${description}\n${body}`, knownTools);
    if (unknownTools.length > 0) {
        return refuse(
            `Refused: the body names desk tools that do not exist (${unknownTools.map(t => `\`${t}\``).join(', ')}). `
            + 'A skill may only reference tools from the desk catalogue — fix the names or describe the step without naming a tool.',
            { priorBody },
        );
    }
    const written = await writeSkillFile(draft.write, username, review);
    if (!written.ok) {
        return refuse(`skill_write refused: ${written.message}`, {
            priorBody,
            duplicates: written.matches?.map(m => ({ slug: m.slug, reason: m.reason })),
        });
    }
    const meta = metaAfterWrite(prior, input, provenance);
    await saveSkillMeta(username, { ...metaMap, [slug]: meta });
    return {
        ok: true, ...base, undoSkill, priorBody,
        rejectedContent: `${body} | ${description}`,
        created: action === 'create', status: meta.status, priorStatus: prior?.status, provenance,
    };
};

interface SkillUndoResult {
    ok: boolean;
    /** The old text is back. */
    restoredFile: boolean;
    /** The new skill was deleted. */
    removedCreated: boolean;
    /** The old status rows are back. */
    restoredMeta: boolean;
    error?: string;
}

/** Takes back one change: first the text, then the status. When the text fails, the status stays as it is. */
export const undoSkillManageMutation = async (
    snapshot: SkillManageUndoSnapshot, username = getActiveUsername() || 'default',
): Promise<SkillUndoResult> => {
    const result: SkillUndoResult = { ok: false, restoredFile: false, removedCreated: false, restoredMeta: false };
    if (!snapshot || typeof snapshot !== 'object' || typeof snapshot.slug !== 'string' || !snapshot.slug) {
        return { ...result, error: 'No skill undo snapshot.' };
    }
    try {
        const current = getSkill(snapshot.slug);
        if (snapshot.created) {
            if (current) {
                const { removed, error } = await deleteSkillFile(snapshot.slug, username);
                if (error) return { ...result, error };
                result.removedCreated = removed.length > 0;
            }
        } else if (snapshot.priorFileContent !== null && current) {
            if (current.file.content !== snapshot.priorFileContent) {
                await updateMemoryFile(current.file.id, { content: snapshot.priorFileContent }, username);
            }
            result.restoredFile = true;
        }
        result.restoredMeta = await undoSkillMetaSnapshot(snapshot.priorMeta, username);
        return { ...result, ok: true };
    } catch (e) {
        return { ...result, error: e instanceof Error ? e.message : String(e) };
    }
};
