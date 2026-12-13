/**
 * jsonStore — the one JSON layer over `storeBackend`.
 *
 * Every store that persists JSON through `storeBackend` used to repeat the
 * same three steps: read, `JSON.parse` in a try/catch, validate; then
 * `JSON.stringify` and write. The copies drifted (one store served `[]` on a
 * parse error while another failed closed), so this module owns that path once.
 *
 * A key carries its value type (`JsonStoreKey<T>`), so a reader and a writer
 * for the same store cannot disagree about `T`. Bounds are optional and apply
 * on WRITE: a count bound keeps the newest items of an array, a byte bound
 * refuses a payload over the limit. A store that already trims with its own
 * policy (a pin set, a status-aware prune) keeps that policy and passes no
 * bound here.
 */

import { readStore, removeStore, writeStore } from './storeBackend';

/**
 * A store key tagged with the shape stored under it. A plain string is still
 * assignable (the tag is optional), so a dynamic key needs no ceremony.
 */
export type JsonStoreKey<T> = string & { readonly __jsonStoreValue?: T };

export const jsonStoreKey = <T>(key: string): JsonStoreKey<T> => key as JsonStoreKey<T>;

export interface JsonBounds {
    /** Keep at most this many array items. The newest are LAST, as everywhere
     *  else in the store layer, so the oldest are the ones dropped. */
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

/** Write bytes the caller already serialized (a retry payload, a migrated
 *  copy). The one write-error path still applies. */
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
