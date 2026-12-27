/** Adds, edits and deletes memories that aren't in the open notebook. */
import { getHarnessSettings } from '../../../utils/harnessSettings';
import { explicitlyRequestedDelete, filterMemoryWrite } from '../../../utils/memoryWriteFilters';
import { contentWords, jaccard } from '../../../utils/textOverlap';
import { slugify, type ProfileMemoryEntry, type ProfileMemoryKind } from '../facts/fact';
import { MEMORY_DUPLICATE_SCORE_MIN } from '../facts/searchFacts';
import { GLOBAL_MEMORY_KEY, profileExtKey, readMemoryList, withMemoryListLock, writeMemoryList } from './memoryLists';
import { readGlobalMemories, readProfileMemoriesAny } from './readMemories';

interface Target {
    scope: 'profile' | 'global';
    profile: string;
}

interface Labels {
    title?: string;
    aliases?: string[];
    section?: string;
}

interface NewMemory extends Labels {
    /** Without it, the slug comes from the title or the description. */
    slug?: string;
    kind: ProfileMemoryKind;
    description: string;
    body: string;
    subject?: ProfileMemoryEntry['subject'];
    /** The version that the writer read. When the memory changed since then, nothing is saved. */
    ifVersion?: number;
    sourceSession?: string;
    sourceTurnId?: string;
}

interface MemoryEdit extends Labels {
    slug: string;
    mode: 'replace' | 'append' | 'patch';
    ifVersion: number;
    body?: string;
    /** For `patch`. It must be in the body exactly once, or the wrong place could change. */
    oldStr?: string;
    newStr?: string;
    description?: string;
}

type Refusal = { ok: false; error: string };
type Saved = { ok: true; entry: ProfileMemoryEntry };

const MAX_DESCRIPTION_CHARS = 160;
const MAX_TITLE_CHARS = 60;
const MAX_ALIASES = 8;

const refuse = (error: string): Refusal => ({ ok: false, error });
const versionOf = (entry: ProfileMemoryEntry): number => entry.version ?? 1;

/** What a change can see, and how it saves. Profile memories may still be in the notebook, so a change to one goes in the
 *  list beside it. */
const openStore = async ({ scope, profile }: Target) => {
    const key = scope === 'global' ? GLOBAL_MEMORY_KEY : profileExtKey(profile);
    const visible = scope === 'global' ? await readGlobalMemories() : await readProfileMemoriesAny(profile);
    const save = async (entry: ProfileMemoryEntry, isNew = false): Promise<Saved | Refusal> => {
        const list = await readMemoryList(key);
        const at = isNew ? -1 : list.findIndex(e => e.slug === entry.slug);
        const changed = at < 0 ? [...list, entry] : list.map((e, i) => i === at ? entry : e);
        return await writeMemoryList(key, changed) ? { ok: true, entry } : refuse('storage write failed');
    };
    return { visible, save };
};

const checkText = (description: string, body: string): Refusal | { ok: true; sensitive: boolean } => {
    const { refused, sensitive } = filterMemoryWrite(`${description}\n${body}`);
    if (refused) return refuse(refused);
    if (sensitive && getHarnessSettings().sensitiveMemoryEnabled !== true) {
        return refuse('sensitive-category fact and sensitive-memory setting is off');
    }
    return { ok: true, sensitive };
};

/** Only the ones given, so the others keep their value. */
const labelsOf = ({ title, aliases, section }: Labels): Labels => ({
    ...(title ? { title: title.slice(0, MAX_TITLE_CHARS) } : {}),
    ...(aliases ? { aliases: aliases.slice(0, MAX_ALIASES) } : {}),
    ...(section ? { section } : {}),
});

const nextVersion = (
    current: ProfileMemoryEntry, change: Labels & { description: string; body: string }, sensitive: boolean,
): ProfileMemoryEntry => ({
    ...current,
    ...labelsOf(change),
    description: change.description.slice(0, MAX_DESCRIPTION_CHARS),
    body: change.body,
    ...(sensitive ? { sensitive: true } : {}),
    updatedAt: new Date().toISOString(),
    version: versionOf(current) + 1,
    previous: { body: current.body, description: current.description, updatedAt: current.updatedAt },
});

const textOf = ({ title = '', description, body }: Pick<ProfileMemoryEntry, 'title' | 'description' | 'body'>): Set<string> =>
    contentWords(`${title} ${description} ${body}`);

/** Saves a new memory, or changes the one with the same slug. */
export const addScopedMemory = async (
    target: Target, input: NewMemory,
): Promise<(Saved & { created: boolean }) | (Refusal & { conflict?: ProfileMemoryEntry })> => {
    const { kind, description, body, subject, ifVersion, sourceSession, sourceTurnId } = input;
    const checked = checkText(description, body);
    if (!checked.ok) return checked;
    const slug = slugify(input.slug || input.title || description);
    if (!slug) return refuse('could not derive a valid slug');

    return withMemoryListLock(async () => {
        const { visible, save } = await openStore(target);
        const current = visible.find(e => e.slug === slug);
        if (current) {
            if (typeof ifVersion === 'number' && versionOf(current) !== ifVersion) {
                return { ...refuse('version conflict'), conflict: current };
            }
            const next = { ...nextVersion(current, input, checked.sensitive), kind, ...(subject ? { subject } : {}) };
            const saved = await save(next);
            return saved.ok ? { ...saved, created: false } : saved;
        }

        const words = textOf(input);
        for (const other of visible) {
            const score = jaccard(words, textOf(other));
            if (score >= MEMORY_DUPLICATE_SCORE_MIN) {
                return refuse(`"${other.slug}" already covers this (similarity ${score.toFixed(2)}). Use memory_update on "${other.slug}".`);
            }
        }
        const now = new Date().toISOString();
        const entry: ProfileMemoryEntry = {
            slug,
            description: description.slice(0, MAX_DESCRIPTION_CHARS),
            kind,
            body,
            source: 'model',
            author: 'model',
            tag: 'stated',
            createdAt: now,
            updatedAt: now,
            validFrom: now,
            version: 1,
            ...labelsOf(input),
            ...(checked.sensitive ? { sensitive: true } : {}),
            ...(subject ? { subject } : {}),
            ...(sourceSession ? { sourceSession } : {}),
            ...(sourceTurnId ? { sourceTurnId } : {}),
        };
        const saved = await save(entry, true);
        return saved.ok ? { ...saved, created: true } : saved;
    });
};

/** The body after an edit, or why it cannot be made. */
const editBody = (current: ProfileMemoryEntry, { mode, body, oldStr, newStr }: MemoryEdit):
    { ok: true; body: string } | (Refusal & { current?: ProfileMemoryEntry }) => {
    if (mode !== 'patch') {
        if (!body) return refuse(`body is required for ${mode} mode`);
        return { ok: true, body: mode === 'append' ? `${current.body}\n\n${body}` : body };
    }
    if (!oldStr || newStr === undefined) return refuse('old_str and new_str are required for patch mode');
    const at = current.body.indexOf(oldStr);
    if (at < 0 || current.body.includes(oldStr, at + 1)) {
        return { ...refuse('old_str must occur exactly once in body'), current };
    }
    return { ok: true, body: current.body.slice(0, at) + newStr + current.body.slice(at + oldStr.length) };
};

/** On some refusals `current` is the saved memory, so that the writer can try again. */
export const updateScopedMemory = async (
    target: Target, input: MemoryEdit,
): Promise<(Saved & { mode: string }) | (Refusal & { current?: ProfileMemoryEntry })> => withMemoryListLock(async () => {
    const { visible, save } = await openStore(target);
    const current = visible.find(e => e.slug === input.slug);
    if (!current) return refuse(`no memory with slug "${input.slug}"`);
    if (versionOf(current) !== input.ifVersion) return { ...refuse('version conflict'), current };
    const edited = editBody(current, input);
    if (!edited.ok) return edited;
    const description = input.description ?? current.description;
    const checked = checkText(description, edited.body);
    if (!checked.ok) return checked;
    const saved = await save(nextVersion(current, { ...input, description, body: edited.body }, checked.sensitive));
    return saved.ok ? { ...saved, mode: input.mode } : saved;
});

/** A memory that the trader wrote is only deleted when they asked for it in `lastUserMessage`. */
export const deleteScopedMemory = async (
    target: Target, slug: string, { lastUserMessage }: { lastUserMessage?: string } = {},
): Promise<{ ok: true; slug: string } | Refusal> => withMemoryListLock(async () => {
    const { visible, save } = await openStore(target);
    const current = visible.find(e => e.slug === slug);
    if (!current) return refuse(`no memory with slug "${slug}"`);
    const byModel = current.source === 'model' || current.source === 'auto' || current.author === 'model';
    if (!byModel && !explicitlyRequestedDelete(lastUserMessage, slug, current.description)) {
        return refuse(`trader-authored memory "${slug}" requires an explicit delete request in this turn`);
    }
    const now = new Date().toISOString();
    const saved = await save({ ...current, deletedAt: now, deletedBy: 'model', updatedAt: now });
    return saved.ok ? { ok: true, slug } : saved;
});
