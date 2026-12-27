/**
 * Reads and writes JSON in `storeBackend`, with a check of what was read. `JsonStoreKey<T>` ties a key to its type.
 * When writing, a limit on the number of items (the newest stay) or on the size can be set. Stores with rules of their
 * own pass none.
 */

import { readStore, removeStore, writeStore } from './storeBackend';

/** A key with the type of its value. A plain string works too. */
export type JsonStoreKey<T> = string & { readonly __jsonStoreValue?: T };

export const jsonStoreKey = <T>(key: string): JsonStoreKey<T> => key as JsonStoreKey<T>;

export interface JsonBounds {
    /** The newest are at the end, so the oldest are dropped. */
    maxItems?: number;
    /** Refuse a serialized payload longer than this many characters. */
    maxChars?: number;
}

export type JsonRead<T> =
    | { ok: true; value: T }
    | { ok: false; error: string };

export type JsonWrite =
    | { ok: true }
    | { ok: false; error: string };

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Parse one stored string. The ONE `JSON.parse` error path. */
export const parseJsonValue = (raw: string, label: string): { ok: true; value: unknown } | { ok: false; error: string } => {
    try {
        return { ok: true, value: JSON.parse(raw) };
    } catch (e) {
        return { ok: false, error: `stored ${label} is not JSON: ${errorText(e)}` };
    }
};

/** Parse + validate one stored string. `parse` returns null for a value this
 *  build does not accept. */
export const parseJson = <T>(
    raw: string,
    parse: (value: unknown) => T | null,
    label: string,
): JsonRead<T> => {
    const parsed = parseJsonValue(raw, label);
    if (!parsed.ok) return parsed;
    const value = parse(parsed.value);
    if (value === null) return { ok: false, error: `stored ${label} is not valid` };
    return { ok: true, value };
};

/** Read one key as JSON. A key that was never written reads as `empty()`. */
export const readJson = async <T>(
    key: JsonStoreKey<T>,
    parse: (value: unknown) => T | null,
    empty: () => T,
    label: string = key,
): Promise<JsonRead<T>> => {
    const res = await readStore(key);
    if (!res.ok) return { ok: false, error: res.error };
    if (res.value === null) return { ok: true, value: empty() };
    return parseJson(res.value, parse, label);
};

/** Read one key's raw bytes. For a store whose sync readers parse a primed
 *  copy, or whose bytes must be migrated as-is. */
export const readJsonRaw = async <T = unknown>(
    key: JsonStoreKey<T>,
): Promise<{ ok: true; value: string | null } | { ok: false; error: string }> => readStore(key);

/** Writes text that is already JSON. */
export const writeJsonRaw = async (key: JsonStoreKey<unknown>, raw: string): Promise<JsonWrite> => {
    const res = await writeStore(key, raw);
    return res.ok ? { ok: true } : { ok: false, error: res.error ?? 'store write failed' };
};

/** Serialize + write one value, applying the optional bounds first. */
export const writeJson = async <T>(key: JsonStoreKey<T>, value: T, bounds: JsonBounds = {}): Promise<JsonWrite> => {
    const bounded = bounds.maxItems !== undefined && Array.isArray(value)
        ? value.slice(Math.max(0, value.length - Math.max(0, bounds.maxItems))) as unknown as T
        : value;
    let raw: string;
    try {
        raw = JSON.stringify(bounded);
    } catch (e) {
        return { ok: false, error: `stored ${key} could not be serialized: ${errorText(e)}` };
    }
    if (typeof raw !== 'string') return { ok: false, error: `stored ${key} is not serializable` };
    if (bounds.maxChars !== undefined && raw.length > bounds.maxChars) {
        return { ok: false, error: `stored ${key} is ${raw.length} chars, over the ${bounds.maxChars}-char bound` };
    }
    return writeJsonRaw(key, raw);
};

export const removeJson = async (key: JsonStoreKey<unknown>): Promise<void> => {
    await removeStore(key);
};
