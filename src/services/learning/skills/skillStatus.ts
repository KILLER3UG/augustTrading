/**
 * What August keeps about each skill beside its text: who made it, how far it is trusted, and when it was last used.
 *
 * It is stored apart from the `SKILL.md`, which holds only the author's text. Read a skill's status through `skillStatusRows`,
 * because a skill without a stored row has one too.
 */

import { getActiveUsername } from '../../../utils/activeUser';
import { getPreference, setPreference } from '../../infrastructure/PreferencesService';
import type { Provenance } from '../rejectedFingerprints';
import { isBundledName, listSkillFiles } from './skillFiles';
import { skillIndexRows, type SkillIndexRow } from './skillIndex';

/** `probation` is not proven yet, and `stale` was not used for a while. An `archived` skill is not offered to models. */
export type SkillStatus = 'probation' | 'verified' | 'stale' | 'archived';
/** `review` is August's own look back after a chat turn. */
export type SkillOrigin = 'bundled' | 'user' | 'agent' | 'review';

export interface SkillMeta {
    createdBy: SkillOrigin;
    status: SkillStatus;
    /** A pinned skill never becomes stale or archived by itself. */
    pinned?: boolean;
    lastUsedAt?: string;
    sourceSessionId?: string;
    createdAt: string;
    updatedAt: string;
    /** Why the last change was made, and by which model. */
    provenance?: Provenance;
}

/** By slug. */
export type SkillMetaMap = Record<string, SkillMeta>;

const activeUser = (): string => getActiveUsername() || 'default';
const metaKey = (username: string): string => `skill_meta_v1_${username}`;

/** The last loaded map. Prompts are built without waiting for storage, so they read this. */
let cache: { owner: string; map: SkillMetaMap } | null = null;

/** Damaged data that is not copied yet, by key. Until it is, nothing may be saved over it. */
const uncopied = new Map<string, string>();

const keepDamagedCopy = (key: string, raw: string): Promise<unknown> => setPreference(`${key}__corrupt_${Date.now()}`, raw);

const parseMap = (raw: string): SkillMetaMap | null => {
    try {
        const value: unknown = JSON.parse(raw);
        return value && typeof value === 'object' ? value as SkillMetaMap : null;
    } catch {
        return null;
    }
};

export const readSkillMeta = async (username: string): Promise<SkillMetaMap> => {
    const key = metaKey(username);
    let raw: string | null;
    try {
        raw = await getPreference(key);
    } catch {
        return {};
    }
    const map = raw ? parseMap(raw) : {};
    if (raw && !map) {
        try {
            await keepDamagedCopy(key, raw);
            console.warn(`[skillStatus] the stored skill metadata for "${username}" is unreadable; preserved a sidecar copy`);
        } catch (e) {
            uncopied.set(key, raw);
            console.error(`[skillStatus] the stored skill metadata for "${username}" is unreadable and could not be preserved; its next save will be refused:`, e);
        }
    }
    cache = { owner: username, map: map ?? {} };
    return cache.map;
};

/** Saves the whole map. Throws when damaged data could still not be copied, so that it is not lost. */
export const saveSkillMeta = async (username: string, map: SkillMetaMap): Promise<void> => {
    const key = metaKey(username);
    const damaged = uncopied.get(key);
    if (damaged !== undefined) {
        await keepDamagedCopy(key, damaged);
        uncopied.delete(key);
    }
    await setPreference(key, JSON.stringify(map));
    cache = { owner: username, map };
};

/** Loads the map, so that prompts can read it. Runs when a user is loaded. */
export const primeSkillMetaCache = async (username = activeUser()): Promise<void> => {
    await readSkillMeta(username);
};

export const getCachedSkillMetaMap = (username = activeUser()): SkillMetaMap =>
    cache?.owner === username ? cache.map : {};

export const getSkillMeta = async (slug: string, username = activeUser()): Promise<SkillMeta | null> =>
    (await readSkillMeta(username))[slug] ?? null;

/** The row for a skill that has none. Skills that ship with August are trusted from the start. */
export const defaultMetaFor = (origin: SkillOrigin, nowMs = Date.now()): SkillMeta => {
    const now = new Date(nowMs).toISOString();
    return { createdBy: origin, status: origin === 'bundled' ? 'verified' : 'probation', createdAt: now, updatedAt: now };
};

/** Notes that a skill was opened. A skill without a row is left alone. */
export const touchSkillUsage = async (slug: string, nowMs = Date.now(), username = activeUser()): Promise<void> => {
    const map = await readSkillMeta(username);
    const meta = map[slug];
    const now = new Date(nowMs).toISOString();
    if (!meta || meta.lastUsedAt === now) return;
    await saveSkillMeta(username, { ...map, [slug]: { ...meta, lastUsedAt: now, updatedAt: now } });
};

/** Puts back an earlier map, for all skills at once. */
export const undoSkillMetaSnapshot = async (snapshot: SkillMetaMap, username = activeUser()): Promise<boolean> => {
    if (!snapshot || typeof snapshot !== 'object') return false;
    await saveSkillMeta(username, structuredClone(snapshot));
    return true;
};

export interface SkillStatusRow {
    slug: string;
    status: SkillStatus;
    createdBy: SkillOrigin;
    pinned: boolean;
}

/** The status of every skill, by slug. */
export const cachedSkillStatusRows = (): Record<string, SkillStatusRow> => {
    const map = getCachedSkillMetaMap();
    return Object.fromEntries(listSkillFiles().map(({ slug, file }) => {
        const { status, createdBy, pinned } = { ...defaultMetaFor(isBundledName(file) ? 'bundled' : 'user'), ...map[slug] };
        return [slug, { slug, status, createdBy, pinned: pinned === true }];
    }));
};

export const filterArchivedSkillRows = <T extends { slug: string }>(rows: T[], statuses: Record<string, SkillStatusRow>): T[] =>
    rows.filter(r => statuses[r.slug]?.status !== 'archived');

/** The skills for a prompt, each with its status in front, so that the model sees how far to trust it. */
export const promptSkillRows = (): SkillIndexRow[] => {
    const statuses = cachedSkillStatusRows();
    return filterArchivedSkillRows(skillIndexRows(), statuses).map(row => {
        const status = statuses[row.slug];
        if (!status) return row;
        const label = `${status.status}${status.pinned ? ' · pinned' : ''}`;
        return { ...row, description: `[${label}] ${(row.description || row.name || '').trim()}` };
    });
};
