/**
 * Notes every setup the model decided not to trade (`decline_trade`), with the reason and the levels, so that it can be
 * checked later whether winners are skipped. It isn't a trade in the journal, but backups include it.
 */

import { getActiveUsername } from '../../utils/activeUser';

/**
 * What the skipped trade would have done. `bracket`: with its entry, stop and target, in R after costs. `move`: without
 * those, the move in percent. `skip_cost` means it would have won.
 */
export interface DeclineGrade {
    at: number;
    kind: 'bracket' | 'move';
    verdict: 'skip_right' | 'skip_cost' | 'ungradable';
    outcome?: 'would_win' | 'would_lose' | 'would_expire' | 'never_triggered';
    r?: number;
    movePct?: number;
    reason?: string;
}

export interface DeclineRecord {
    id: string;
    symbol: string;
    direction: 'Long' | 'Short' | 'Neutral';
    reason: string;
    entry?: number;
    stopLoss?: number;
    takeProfits?: number[];
    invalidation?: string;
    /** Cached market regime when the setup was declined (optional, backwards-compatible). */
    regime?: string;
    /** UTC session bucket when the setup was declined (optional, backwards-compatible). */
    session?: string;
    /** The skill/playbook the turn had open when it declined — the situation
     *  key recall matches on. */
    skillSlug?: string;
    /** Worked out by learning/declineGrading later, never by the model. */
    grade?: DeclineGrade;
    /** Who declined: a live desk turn or a scheduled run. */
    /** `automation` only on older rows. */
    source: 'desk' | 'automation';
    createdAt: string;
}

const KEY_PREFIX = 'trade_declines_v1_';
/** Bounded like every other ledger; 365 days of declines is far below this. */
export const MAX_DECLINES = 500;

const keyFor = (username?: string): string =>
    `${KEY_PREFIX}${(username || 'default').trim() || 'default'}`;

/** What was read. `rows` is empty both when nothing was skipped and when reading failed; `error` tells them apart. */
export interface DeclineReadResult {
    rows: DeclineRecord[];
    error: string | null;
}

/**
 * Reads the list. Empty only when nothing was ever noted. Anything stored that can't be read is an error. If some rows
 * are good, those are returned.
 */
export const tryListDeclines = (username?: string): DeclineReadResult => {
    if (typeof localStorage === 'undefined') {
        return { rows: [], error: 'localStorage is unavailable in this environment' };
    }
    let raw: string | null;
    try {
        raw = localStorage.getItem(keyFor(username ?? getActiveUsername()));
    } catch {
        return { rows: [], error: 'the decline history could not be read from localStorage' };
    }
    // No key is the honest empty state: no decline was ever recorded.
    if (!raw) return { rows: [], error: null };
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        return { rows: [], error: 'the decline history is corrupted (not valid JSON)' };
    }
    if (!Array.isArray(parsed)) {
        return { rows: [], error: 'the decline history is corrupted (not a list of declines)' };
    }
    const rows = parsed.filter((r): r is DeclineRecord =>
        !!r && typeof r === 'object'
        && typeof (r as DeclineRecord).id === 'string'
        && typeof (r as DeclineRecord).reason === 'string');
    // Something is stored, but none of it can be used.
    if (rows.length === 0 && parsed.length > 0) {
        return { rows: [], error: 'the decline history is corrupted (no readable declines)' };
    }
    return { rows, error: null };
};

/** The same without the error, for callers that can't do anything about it. */
export const listDeclines = (username?: string): DeclineRecord[] =>
    tryListDeclines(username).rows;

const num = (v: unknown): number | undefined => {
    const n = typeof v === 'number' ? v : Number(v);
    return Number.isFinite(n) && n > 0 ? n : undefined;
};

/** Notes one skipped setup. Null without a coin. */
export const recordDecline = (
    input: {
        symbol?: unknown;
        direction?: unknown;
        reason?: unknown;
        entry?: unknown;
        stopLoss?: unknown;
        takeProfits?: unknown;
        invalidation?: unknown;
        regime?: unknown;
        session?: unknown;
        skillSlug?: unknown;
        source?: 'desk' | 'automation';
    },
    username?: string,
): DeclineRecord | null => {
    const symbol = String(input.symbol ?? '').trim().toUpperCase();
    const reason = String(input.reason ?? '').trim();
    if (!symbol || !reason) return null;
    const direction = input.direction === 'Long' || input.direction === 'Short' || input.direction === 'Neutral'
        ? input.direction
        : 'Neutral';
    const takeProfits = Array.isArray(input.takeProfits)
        ? input.takeProfits.map(num).filter((n): n is number => n !== undefined).slice(0, 5)
        : [];
    const regime = typeof input.regime === 'string' && input.regime.trim() ? input.regime.trim().slice(0, 80) : undefined;
    const session = typeof input.session === 'string' && input.session.trim() ? input.session.trim().slice(0, 40) : undefined;
    const record: DeclineRecord = {
        id: `decline-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        symbol,
        direction,
        reason: reason.slice(0, 600),
        ...(num(input.entry) !== undefined ? { entry: num(input.entry) } : {}),
        ...(num(input.stopLoss) !== undefined ? { stopLoss: num(input.stopLoss) } : {}),
        ...(takeProfits.length > 0 ? { takeProfits } : {}),
        ...(typeof input.invalidation === 'string' && input.invalidation.trim()
            ? { invalidation: input.invalidation.trim().slice(0, 300) }
            : {}),
        ...(regime ? { regime } : {}),
        ...(session ? { session } : {}),
        ...(typeof input.skillSlug === 'string' && input.skillSlug.trim() ? { skillSlug: input.skillSlug.trim().slice(0, 80) } : {}),
        source: input.source ?? 'desk',
        createdAt: new Date().toISOString(),
    };
    if (typeof localStorage === 'undefined') return null;
    try {
        const key = keyFor(username ?? getActiveUsername());
        const next = [record, ...listDeclines(username)].slice(0, MAX_DECLINES);
        localStorage.setItem(key, JSON.stringify(next));
    } catch {
        // Quota / private mode: do not claim a write that did not happen.
        return null;
    }
    return record;
};

/** Adds the results by id; nothing else changes. False when it couldn't be stored. */
export const writeDeclineGrades = (grades: ReadonlyMap<string, DeclineGrade>, username?: string): boolean => {
    if (grades.size === 0) return true;
    if (typeof localStorage === 'undefined') return false;
    const read = tryListDeclines(username);
    if (read.error) return false;
    try {
        const next = read.rows.map(r => (grades.has(r.id) ? { ...r, grade: grades.get(r.id) } : r));
        localStorage.setItem(keyFor(username ?? getActiveUsername()), JSON.stringify(next));
        return true;
    } catch {
        return false;
    }
};
