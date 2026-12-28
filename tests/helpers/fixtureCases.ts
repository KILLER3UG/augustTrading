/** What the tests that compare August with saved results share: rustParity.test.ts and pinnedResults.test.ts. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface FixtureCase {
    name: string;
    input?: unknown;
    expected: unknown;
}

/** A reader for the fixtures in `dir`. Each file is read once. */
export const fixtureReader = (dir: string): ((file: string) => FixtureCase[]) => {
    const cache = new Map<string, FixtureCase[]>();
    return file => {
        const known = cache.get(file);
        if (known) return known;
        const { cases } = JSON.parse(readFileSync(join(dir, file), 'utf8')) as { cases: FixtureCase[] };
        cache.set(file, cases);
        return cases;
    };
};

/** Run one case; a failure is prefixed with the fixture case it came from. */
export const replayCase = (label: string, fn: () => void): void => {
    try {
        fn();
    } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        throw new Error(`${label}: ${message}`, { cause: err });
    }
};

type NumberMode = 'exact' | 'close' | 'nearly';

const numbersMatch = (got: number, want: number, mode: NumberMode): boolean => {
    if (Number.isNaN(got) || Number.isNaN(want)) return Number.isNaN(got) && Number.isNaN(want);
    if (mode === 'close') return Math.abs(got - want) <= 1e-9 * Math.max(Math.abs(want), 1);
    if (mode === 'nearly') return got === want || Math.abs(got - want) <= 1e-12 * Math.max(Math.abs(got), Math.abs(want), 1);
    return got === want;
};

export const show = (v: unknown): string => {
    if (typeof v === 'number' && Number.isNaN(v)) return 'NaN';
    if (v === undefined) return 'undefined';
    try {
        return JSON.stringify(v) ?? String(v);
    } catch {
        return String(v);
    }
};

/**
 * Compare deeply. Every expected key is checked, and with `exactKeys` there may be no others. An expected null accepts
 * null, undefined and NaN, which JSON all writes as "no value".
 */
export const compare = (got: unknown, want: unknown, path: string, mode: NumberMode = 'exact', exactKeys = true): void => {
    if (want === null) {
        assert.ok(got === null || got === undefined, `${path}: expected null, got ${show(got)}`);
        return;
    }
    if (want === undefined) {
        // An absent field in the fixture is an optional one that is not set.
        assert.ok(got === undefined || got === null, `${path}: expected no value, got ${show(got)}`);
        return;
    }
    if (typeof want === 'number') {
        assert.equal(typeof got, 'number', `${path}: expected a number, got ${show(got)}`);
        assert.ok(numbersMatch(got as number, want, mode), `${path}: ${show(got)} != ${show(want)}`);
        return;
    }
    if (typeof want === 'string' || typeof want === 'boolean') {
        assert.equal(got, want, path);
        return;
    }
    if (Array.isArray(want)) {
        assert.ok(Array.isArray(got), `${path}: expected an array, got ${show(got)}`);
        assert.equal(got.length, want.length, `${path}: array length`);
        want.forEach((w, i) => compare(got[i], w, `${path}[${i}]`, mode, exactKeys));
        return;
    }
    assert.ok(want !== null && typeof want === 'object', `${path}: unsupported expected ${show(want)}`);
    assert.ok(got !== null && typeof got === 'object' && !Array.isArray(got), `${path}: expected an object, got ${show(got)}`);
    const g = got as Record<string, unknown>;
    const w = want as Record<string, unknown>;
    if (exactKeys) {
        const gotKeys = Object.keys(g).filter(k => g[k] !== undefined).sort();
        const wantKeys = Object.keys(w).sort();
        assert.deepEqual(gotKeys, wantKeys, `${path}: object keys`);
    }
    for (const key of Object.keys(w)) compare(g[key], w[key], `${path}.${key}`, mode, exactKeys);
};

// The fixtures are untyped JSON.
export type Json = Record<string, unknown>;
export const asObj = (v: unknown): Json => v as Json;
export const asArr = (v: unknown): unknown[] => v as unknown[];
export const asNum = (v: unknown): number => v as number;
export const asStr = (v: unknown): string => v as string;

export interface Bar {
    time: number;
    open: number;
    high: number;
    low: number;
    close: number;
    volume: number;
}

export const kline = (time: number, open: number, high: number, low: number, close: number, volume = 10): Bar =>
    ({ time, open, high, low, close, volume });
