/**
 * The rules for keeping graded calls forever.
 *
 * The signal list keeps only its newest 150 rows. This archive keeps every graded call, so August does not forget
 * what it learned from the older ones.
 */
import type { TradeCase } from './tradeCase';

export const CASE_ARCHIVE_VERSION = 1;
/** The archive's name inside a backup. It is not in localStorage. */
export const CASE_ARCHIVE_KEY_PREFIX = 'case_book_archive_v1';
/** Years of calls. It only stops a broken store from growing forever. */
export const CASE_ARCHIVE_MAX_CASES = 10_000;

export interface CaseArchiveEnvelope {
    v: typeof CASE_ARCHIVE_VERSION;
    cases: TradeCase[];
}

export const caseArchiveKey = (user: string): string => `${CASE_ARCHIVE_KEY_PREFIX}:${user}`;

export const userFromCaseArchiveKey = (key: string): string | null => {
    if (!key.startsWith(`${CASE_ARCHIVE_KEY_PREFIX}:`)) return null;
    const user = key.slice(CASE_ARCHIVE_KEY_PREFIX.length + 1);
    return user.trim() ? user : null;
};

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** Catches damaged rows. It does not judge what a call means. */
export const isArchivedCase = (value: unknown): value is TradeCase => {
    if (!isObject(value)) return false;
    if (typeof value.id !== 'string' || !value.id) return false;
    if (value.kind !== 'signal' && value.kind !== 'decline' && value.kind !== 'candidate') return false;
    if (typeof value.coin !== 'string' || !value.coin) return false;
    if (value.dir !== 'long' && value.dir !== 'short') return false;
    if (typeof value.at !== 'number' || !Number.isFinite(value.at)) return false;
    if (!isObject(value.situation)) return false;
    // One NaN would spoil every average it is part of.
    if (value.r !== null && (typeof value.r !== 'number' || !Number.isFinite(value.r))) return false;
    if (value.movePct !== null && (typeof value.movePct !== 'number' || !Number.isFinite(value.movePct))) return false;
    if (value.worked !== null && typeof value.worked !== 'boolean') return false;
    return typeof value.note === 'string';
};

/** How much of the grade is filled in. */
const gradedFields = (c: TradeCase): number =>
    (c.worked === null ? 0 : 1)
    + (typeof c.r === 'number' ? 1 : 0)
    + (typeof c.movePct === 'number' ? 1 : 0);

/** The fuller copy wins, then the later one. The last rule only makes the pick the same in either order. */
const betterCase = (a: TradeCase, b: TradeCase): TradeCase => {
    const ga = gradedFields(a);
    const gb = gradedFields(b);
    if (ga !== gb) return ga > gb ? a : b;
    if (a.at !== b.at) return a.at > b.at ? a : b;
    return JSON.stringify(a) >= JSON.stringify(b) ? a : b;
};

/** One row per call, oldest first. Past the limit, the oldest drop out. */
export const mergeCaseArchive = (
    existing: readonly TradeCase[],
    incoming: readonly TradeCase[],
): TradeCase[] => {
    const byId = new Map<string, TradeCase>();
    for (const c of [...existing, ...incoming]) {
        if (!isArchivedCase(c)) continue;
        const prev = byId.get(c.id);
        byId.set(c.id, prev ? betterCase(prev, c) : c);
    }
    const merged = [...byId.values()].sort(
        (a, b) => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
    return merged.length > CASE_ARCHIVE_MAX_CASES
        ? merged.slice(merged.length - CASE_ARCHIVE_MAX_CASES)
        : merged;
};

/** Null when this is not an archive at all. A damaged row costs that one call, not the archive. */
export const readCaseEnvelope = (raw: unknown): CaseArchiveEnvelope | null => {
    const list: unknown = isObject(raw) ? raw.cases : raw;
    if (!Array.isArray(list)) return null;
    return { v: CASE_ARCHIVE_VERSION, cases: mergeCaseArchive([], list as TradeCase[]) };
};

/** Like `readCaseEnvelope`, but anything that is not an archive counts as an empty one. */
export const parseCaseArchive = (raw: unknown): CaseArchiveEnvelope =>
    readCaseEnvelope(raw) ?? { v: CASE_ARCHIVE_VERSION, cases: [] };

const caseIdentity = (c: TradeCase): string => JSON.stringify([
    c.id, c.kind, c.coin, c.dir, c.at, c.situation, c.r, c.movePct, c.worked, c.note,
]);

/** Compares content, not length: a call can gain a result without a row being added. */
export const caseArchiveDiffers = (
    before: readonly TradeCase[],
    after: readonly TradeCase[],
): boolean =>
    before.length !== after.length
    || before.some((c, i) => caseIdentity(c) !== caseIdentity(after[i]));
