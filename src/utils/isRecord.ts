/**
 * The narrowing step for untyped JSON (model output, stored rows, wire bodies):
 * `unknown` in, a record whose fields are still `unknown` out, so every field
 * read stays checked. Arrays are not records here.
 */
export type UnknownRecord = Record<string, unknown>;

export const isRecord = (value: unknown): value is UnknownRecord =>
    typeof value === 'object' && value !== null && !Array.isArray(value);
