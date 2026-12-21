/**
 * The narrowing step for untyped JSON (model output, stored rows, wire bodies):
 * `unknown` in, a record whose fields are still `unknown` out, so every field
 * read stays checked. Arrays are not records here.
 */
export type UnknownRecord = Record<string, unknown>;

export const isRecord = (value: unknown): value is UnknownRecord =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

/** `value` when it is one of `allowed`, else undefined: an enum read from untyped JSON. */
export const oneOf = <T extends string>(allowed: readonly T[], value: unknown): T | undefined =>
    (allowed as readonly unknown[]).includes(value) ? (value as T) : undefined;
