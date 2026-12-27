/**
 * Strategies from the trader's own PDF books (Settings > Strategies). The text is read, a model summarizes it, and the
 * summaries are stored per profile. A copy is kept in memory, because prompts need them without waiting.
 */

import { getPreferenceObject, setPreferenceObject, removePreference } from './PreferencesService';
import { getActiveUsername } from '../../utils/activeUser';

const STRATEGY_KEY_PREFIX = 'strategy_docs_v1_';
const isActiveStrategyUser = (u: string): boolean => u.toLowerCase() === (getActiveUsername() || 'default').toLowerCase();

export interface StrategyDoc {
    /** Stable id (used as the React key and for updates/deletes). */
    id: string;
    /** Original PDF file name. */
    sourceName: string;
    pageCount: number;
    charCount: number;
    createdAt: number;
    updatedAt: number;
    /** The AI-summarized strategy list (user-editable in Settings). */
    summary: string;
    /** The text of the book, for "Re-summarize". Missing in older entries. */
    sourceText?: string;
    /** Whether this doc's strategies are injected into analysis prompts. */
    enabled: boolean;
}

interface StrategyStore {
    version: 1;
    docs: StrategyDoc[];
}

/** Synchronous cache — populated by initStrategyDocs/save/delete. */
let strategyCache: StrategyStore = { version: 1, docs: [] };

/**
 * Load the active user's strategy docs into the sync cache.
 * Call on app boot and on every user switch.
 */
export const initStrategyDocs = async (username: string): Promise<void> => {
    try {
        const stored = await getPreferenceObject<StrategyStore>(`${STRATEGY_KEY_PREFIX}${username}`);
        strategyCache = stored && Array.isArray(stored.docs) ? stored : { version: 1, docs: [] };
    } catch (e) {
        console.warn('[Strategy] Failed to load strategy docs:', e);
        strategyCache = { version: 1, docs: [] };
    }
};

/** Current docs (for the Settings UI and analysis injection). */
export const getStrategyDocs = (): StrategyDoc[] => strategyCache.docs;

/**
 * Stores the list. Throws when that fails, so that the page can say so; otherwise the entry would be gone after a
 * reload.
 */
const persist = async (username: string): Promise<void> => {
    if (strategyCache.docs.length === 0) {
        await removePreference(`${STRATEGY_KEY_PREFIX}${username}`);
    } else {
        await setPreferenceObject(`${STRATEGY_KEY_PREFIX}${username}`, strategyCache);
    }
};

/** Add a new doc or replace an existing one (matched by id). */
export const saveStrategyDoc = async (doc: StrategyDoc, username: string): Promise<void> => {
    const existing = strategyCache.docs.findIndex(d => d.id === doc.id);
    if (existing >= 0) {
        strategyCache.docs[existing] = { ...doc, updatedAt: Date.now() };
    } else {
        strategyCache.docs.push({ ...doc, createdAt: Date.now(), updatedAt: Date.now() });
    }
    await persist(username);
};

/** Patch fields of an existing doc (summary edits, enable toggle). */
export const updateStrategyDoc = async (id: string, patch: Partial<StrategyDoc>, username: string): Promise<void> => {
    const existing = strategyCache.docs.findIndex(d => d.id === id);
    if (existing < 0) return;
    strategyCache.docs[existing] = { ...strategyCache.docs[existing], ...patch, updatedAt: Date.now() };
    await persist(username);
};

export const deleteStrategyDoc = async (id: string, username: string): Promise<void> => {
    strategyCache.docs = strategyCache.docs.filter(d => d.id !== id);
    await persist(username);
};

/** The summaries of all books that are on, for the prompt. '' when there are none. */
export const getEnabledStrategiesText = (): string => {
    const enabled = strategyCache.docs.filter(d => d.enabled && d.summary.trim());
    if (enabled.length === 0) return '';
    return enabled
        .map(d => `**${d.sourceName}:**\n${d.summary.trim()}`)
        .join('\n\n---\n\n');
};

/** Safe cross-profile strategy readers/writers: never clobber the active user's sync cache. */
export const readStrategyDocsForUser = async (username: string): Promise<StrategyDoc[]> => {
    if (isActiveStrategyUser(username)) return [...strategyCache.docs];
    const stored = await getPreferenceObject<StrategyStore>(`${STRATEGY_KEY_PREFIX}${username}`);
    return stored && Array.isArray(stored.docs) ? [...stored.docs] : [];
};

const persistDocsForUser = async (docs: StrategyDoc[], username: string): Promise<void> => {
    if (docs.length === 0) await removePreference(`${STRATEGY_KEY_PREFIX}${username}`);
    else await setPreferenceObject(`${STRATEGY_KEY_PREFIX}${username}`, { version: 1, docs });
};

export const saveStrategyDocForUser = async (doc: StrategyDoc, username: string): Promise<StrategyDoc[]> => {
    if (isActiveStrategyUser(username)) { await saveStrategyDoc(doc, username); return [...strategyCache.docs]; }
    const docs = await readStrategyDocsForUser(username);
    const idx = docs.findIndex(d => d.id === doc.id);
    if (idx >= 0) docs[idx] = { ...doc, updatedAt: Date.now() };
    else docs.push({ ...doc, createdAt: Date.now(), updatedAt: Date.now() });
    await persistDocsForUser(docs, username);
    return docs;
};

export const updateStrategyDocForUser = async (id: string, patch: Partial<StrategyDoc>, username: string): Promise<boolean> => {
    if (isActiveStrategyUser(username)) {
        if (!strategyCache.docs.some(d => d.id === id)) return false;
        await updateStrategyDoc(id, patch, username);
        return true;
    }
    const docs = await readStrategyDocsForUser(username);
    const idx = docs.findIndex(d => d.id === id);
    if (idx < 0) return false;
    docs[idx] = { ...docs[idx], ...patch, updatedAt: Date.now() };
    await persistDocsForUser(docs, username);
    return true;
};

export const deleteStrategyDocForUser = async (id: string, username: string): Promise<boolean> => {
    if (isActiveStrategyUser(username)) {
        if (!strategyCache.docs.some(d => d.id === id)) return false;
        await deleteStrategyDoc(id, username);
        return true;
    }
    const docs = await readStrategyDocsForUser(username);
    const next = docs.filter(d => d.id !== id);
    if (next.length === docs.length) return false;
    await persistDocsForUser(next, username);
    return true;
};
