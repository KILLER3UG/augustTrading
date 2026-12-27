/**
 * Prompts the trader or the desk has changed. constants/promptRegistry.ts lists all prompts; `getPrompt(id, fallback)`
 * returns the changed text or the original. Stored per trader, with a copy in memory, because prompts are built without
 * waiting.
 */

import { getPreferenceObject, setPreferenceObject, removePreference } from './PreferencesService';
import { getActiveUsername } from '../../utils/activeUser';
import { isRegisteredPromptId } from '../../constants/promptIds';

const OVERRIDES_KEY_PREFIX = 'prompt_overrides_v1_';
const isActivePromptUser = (u: string): boolean => u.toLowerCase() === (getActiveUsername() || 'default').toLowerCase();

/** Synchronous override cache — populated by initOverrides/save/reset. */
let overridesCache: Record<string, string> = {};

/**
 * Load the active user's overrides into the sync cache.
 * Call on app boot and on every user switch.
 */
export const initPromptOverrides = async (username: string): Promise<void> => {
    try {
        const stored = await getPreferenceObject<Record<string, string>>(`${OVERRIDES_KEY_PREFIX}${username}`);
        overridesCache = stored && typeof stored === 'object' ? stored : {};
    } catch (e) {
        console.warn('[PromptOverride] Failed to load overrides:', e);
        overridesCache = {};
    }
};

/** The text to use now: the changed one or the original. The dock's tool turns don't use changed prompts. */
export const getPrompt = (id: string, fallback: string): string => {
    const override = overridesCache[id];
    return typeof override === 'string' && override.trim() ? override : fallback;
};

/**
 * A mark for the prompts a run used: `defaults`, or `edited-<hash>` for exactly this set of changes. Only runs that
 * really use changed prompts carry it. A change to an original prompt shows in the app's version instead. It reads only
 * the changes, because loading the list of all prompts would make the start larger.
 */
export const promptCorpusVersion = (): string => {
    // Only prompts that still exist, or the mark would name something no model has seen.
    const ids = Object.keys(overridesCache)
        .filter(id => (overridesCache[id] || '').trim() && isRegisteredPromptId(id))
        .sort();
    if (ids.length === 0) return 'defaults';
    let h = 0x811c9dc5;
    for (const id of ids) {
        const text = `${id}\u0000${overridesCache[id]}`;
        for (let i = 0; i < text.length; i++) {
            h ^= text.charCodeAt(i);
            h = Math.imul(h, 0x01000193);
        }
    }
    return `edited-${(h >>> 0).toString(36)}`;
};

/** Current override map (for the Settings UI). */
export const getPromptOverrides = (): Record<string, string> => ({ ...overridesCache });

/** Saves a changed prompt; the next call uses it. Empty text brings back the original. */
export const savePromptOverride = async (id: string, text: string, username: string): Promise<void> => {
    const trimmed = text.trim();
    if (!trimmed) {
        delete overridesCache[id];
    } else {
        overridesCache[id] = text;
    }
    try {
        const key = `${OVERRIDES_KEY_PREFIX}${username}`;
        if (Object.keys(overridesCache).length === 0) {
            await removePreference(key);
        } else {
            await setPreferenceObject(key, overridesCache);
        }
    } catch (e) {
        console.warn('[PromptOverride] Failed to persist overrides:', e);
    }
};

const ALLOWED_PLACEHOLDERS = new Set([
    'NAME', 'ROUND', 'COIN', 'COINNAME', 'DIRECTION', 'TIMEFRAME',
    'ANALYSTS', 'DIALOGUE_INSTRUCTIONS', 'CONTEXT', 'QUESTION', 'OTHERS',
]);

/** Advisory checks for user-edited prompts. Does not block save. */
export const validatePromptOverride = (text: string): string[] => {
    const warnings: string[] = [];
    if (/JSON_PLAN/i.test(text)) {
        warnings.push('Contains leftover JSON_PLAN tags — the harness now uses a labeled markdown plan.');
    }
    if (/\bI am an AI\b/i.test(text)) {
        warnings.push('Contains “I am an AI” hedging — that fights the analyst persona.');
    }
    const leftovers = [...text.matchAll(/\{\{([A-Z0-9_]+)\}\}/g)]
        .map(m => m[1])
        .filter(name => !ALLOWED_PLACEHOLDERS.has(name));
    if (leftovers.length > 0) {
        warnings.push(`Unknown placeholders: ${[...new Set(leftovers)].map(n => `{{${n}}}`).join(', ')}`);
    }
    return warnings;
};

/** Remove a single override (back to the built-in default). */
export const resetPromptOverride = async (id: string, username: string): Promise<void> => {
    delete overridesCache[id];
    try {
        await setPreferenceObject(`${OVERRIDES_KEY_PREFIX}${username}`, overridesCache);
    } catch (e) {
        console.warn('[PromptOverride] Failed to persist overrides:', e);
    }
};

/** Remove every override for the user. */
export const resetAllPromptOverrides = async (username: string): Promise<void> => {
    overridesCache = {};
    try {
        await removePreference(`${OVERRIDES_KEY_PREFIX}${username}`);
    } catch (e) {
        console.warn('[PromptOverride] Failed to clear overrides:', e);
    }
};

/** Safe cross-profile reader: never clobbers the active user's sync cache. */
export const readPromptOverridesForUser = async (username: string): Promise<Record<string, string>> => {
    if (isActivePromptUser(username)) return { ...overridesCache };
    const stored = await getPreferenceObject<Record<string, string>>(`${OVERRIDES_KEY_PREFIX}${username}`);
    return stored && typeof stored === 'object' ? { ...stored } : {};
};

/** Safe cross-profile writer: updates sync cache ONLY when targeting the active user. */
export const savePromptOverrideForUser = async (id: string, text: string, username: string): Promise<void> => {
    if (isActivePromptUser(username)) { await savePromptOverride(id, text, username); return; }
    const current = await readPromptOverridesForUser(username);
    if (!text.trim()) delete current[id]; else current[id] = text;
    const key = `${OVERRIDES_KEY_PREFIX}${username}`;
    if (Object.keys(current).length === 0) await removePreference(key);
    else await setPreferenceObject(key, current);
};

export const resetPromptOverrideForUser = async (id: string, username: string): Promise<void> => {
    if (isActivePromptUser(username)) { await resetPromptOverride(id, username); return; }
    const current = await readPromptOverridesForUser(username);
    delete current[id];
    const key = `${OVERRIDES_KEY_PREFIX}${username}`;
    if (Object.keys(current).length === 0) await removePreference(key);
    else await setPreferenceObject(key, current);
};

export const resetAllPromptOverridesForUser = async (username: string): Promise<void> => {
    if (isActivePromptUser(username)) { await resetAllPromptOverrides(username); return; }
    await removePreference(`${OVERRIDES_KEY_PREFIX}${username}`);
};
