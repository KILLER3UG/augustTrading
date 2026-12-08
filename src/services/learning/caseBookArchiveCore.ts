/**
 * caseBookArchiveCore — the pure half of the durable case-book archive.
 *
 * WHY. `caseBook.readAllCases` folds three live stores, and the signal ledger
 * that carries most of the history is capped at 150 signals / 200 KiB for the
 * DISPLAY feed. Every downstream learner (the recall hold, the shadow-rule
 * test, the review) reads that fold, so as old signals roll off the display
 * ledger, the evidence they teach from silently shrinks. This module owns the
 * append-only archive that keeps the graded history: merge, dedup, bound.
 *
 * PURITY. No DOM, no storage, no network, no clock: the store
 * (`caseBookArchiveStore`) owns persistence and this file owns the arithmetic,
 * so the merge is unit-testable in Node and the boundary gate can prove it.
 *
 * APPEND-ONLY, WITH ONE TIE-BREAK. A case id is archived once. If the same id
 * is offered again the more complete record wins (a resolved case over an
 * ungraded one); on equal completeness the later `at` wins, then the canonical
 * JSON, so the merge is commutative and deterministic no matter what order two
 * sources are read in.
 */
import type { TradeCase } from './caseBook';

export const CASE_ARCHIVE_VERSION = 1;
/** Namespace of the archive records inside a backup. The archive itself is a
 *  side IndexedDB store, so this prefix never appears in localStorage. */
export const CASE_ARCHIVE_KEY_PREFIX = 'case_book_archive_v1';
/** A corruption guard, NOT a product cap: the display ledger's 150 rows must
 *  never bound the learned history, but a runaway store must not grow without
 *  limit. Ten thousand graded cases is years of a single trader's calls. */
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

/** Shape check for a stored case. Deliberately structural and permissive: the
 *  archive is written by this app, so this is a corruption guard, not a
 *  validator of what a case means. */
export const isArchivedCase = (value: unknown): value is TradeCase => {
    if (!isObject(value)) return false;
    if (typeof value.id !== 'string' || !value.id) return false;
    if (value.kind !== 'signal' && value.kind !== 'decline' && value.kind !== 'candidate') return false;
    if (typeof value.coin !== 'string' || !value.coin) return false;
    if (value.dir !== 'long' && value.dir !== 'short') return false;
    if (typeof value.at !== 'number' || !Number.isFinite(value.at)) return false;
    if (!isObject(value.situation)) return false;
    // A NaN/Infinity grade is not a grade: it would enter the expectancy math
    // as a number and poison every mean it touches.
    if (value.r !== null && (typeof value.r !== 'number' || !Number.isFinite(value.r))) return false;
    if (value.movePct !== null && (typeof value.movePct !== 'number' || !Number.isFinite(value.movePct))) return false;
    if (value.worked !== null && typeof value.worked !== 'boolean') return false;
    return typeof value.note === 'string';
};

/** How resolved a case is: a graded outcome outranks a bare record. Used only
 *  to pick between two copies of the SAME id. */
const gradedFields = (c: TradeCase): number =>
    (c.worked === null ? 0 : 1)
    + (typeof c.r === 'number' ? 1 : 0)
    + (typeof c.movePct === 'number' ? 1 : 0);

/** The deterministic total order between two copies of one id. */
const betterCase = (a: TradeCase, b: TradeCase): TradeCase => {
    const ga = gradedFields(a);
    const gb = gradedFields(b);
    if (ga !== gb) return ga > gb ? a : b;
    if (a.at !== b.at) return a.at > b.at ? a : b;
    return JSON.stringify(a) >= JSON.stringify(b) ? a : b;
};

/**
 * Merge an existing archive with incoming cases. Never drops an id that is
 * already archived unless the same id arrives with a more complete record;
 * dedups; sorts chronologically (oldest first); and applies the corruption
 * high-water bound to the OLDEST cases only.
 */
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

/** Read an envelope from anything a store or a backup may hand back: the
 *  envelope itself, a bare case list, or garbage. Invalid rows are dropped and
 *  the result is deduped and sorted, so a corrupt row costs one case, never
 *  the archive. */
export const parseCaseArchive = (raw: unknown): CaseArchiveEnvelope => {
    const list: unknown = Array.isArray(raw)
        ? raw
        : isObject(raw) && Array.isArray(raw.cases)
            ? raw.cases
            : [];
    return { v: CASE_ARCHIVE_VERSION, cases: mergeCaseArchive([], list as TradeCase[]) };
};

/** The canonical identity of one case, for an equality test between two
 *  already-sorted archives. */
const caseIdentity = (c: TradeCase): string => JSON.stringify([
    c.id, c.kind, c.coin, c.dir, c.at, c.situation, c.r, c.movePct, c.worked, c.note,
]);

/**
 * Did a merge change anything? Length alone is not the answer: an incoming
 * record can UPGRADE an archived id (a resolution where there was none, a
 * finite R where there was null) without adding a row, and at the 10,000-case
 * bound a new case can arrive while an old one drops. Callers persist on a
 * true, not on "grew".
 */
export const caseArchiveDiffers = (
    before: readonly TradeCase[],
    after: readonly TradeCase[],
): boolean =>
    before.length !== after.length
    || before.some((c, i) => caseIdentity(c) !== caseIdentity(after[i]));
