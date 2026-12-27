/**
 * Saves the signals and how they ended, in localStorage under `signal_ledger_v1:<user>`. `ExportService` lists this name so
 * that backups include it.
 *
 * Events are only added, never changed, and a second result for the same signal is refused. A result can't be improved
 * later. When the list is full, the oldest signals are dropped with all of their events.
 */

import type {
    SignalEvent, SignalRefusalRecord, SignalRefusalResolution, SignalRow, SignalResolution,
} from '../../types/signal';
import { getActiveUsername } from '../../utils/activeUser';
import { SIGNAL_BAR_MS } from './signalResolver';

export const SIGNAL_LEDGER_KEY = 'signal_ledger_v1';
export const MAX_SIGNALS = 150;
export const MAX_REFUSALS = 100;
export const LEDGER_BYTE_CAP = 200 * 1024;

export const signalLedgerKey = (user: string = getActiveUsername()): string =>
    `${SIGNAL_LEDGER_KEY}:${user}`;

const isEvent = (value: unknown): value is SignalEvent => {
    if (!value || typeof value !== 'object') return false;
    const e = value as Partial<SignalEvent>;
    if (e.v !== 1
        || typeof e.id !== 'string' || e.id.length === 0
        || typeof e.at !== 'number') return false;
    switch (e.type) {
        case 'emit': return !!e.signal;
        case 'resolve': return !!e.resolution;
        case 'gate': return !!e.gate;
        case 'ground': return !!e.grounding;
        case 'refuse': return !!e.refusal;
        case 'refuse_resolve': return !!e.refusalResolution;
        default: return false;
    }
};

export const readSignalEvents = (user: string = getActiveUsername()): SignalEvent[] => {
    try {
        const raw = localStorage.getItem(signalLedgerKey(user));
        if (!raw) return [];
        const parsed: unknown = JSON.parse(raw);
        if (!Array.isArray(parsed)) return [];
        return parsed.filter(isEvent);
    } catch {
        // The saved text cannot be read. It stays as it is until the next signal is saved.
        return [];
    }
};

/**
 * Drops the oldest signals and refusals until the list fits. Each kind has its own limit, so that many refusals cannot push
 * out a real signal. Only the size limit looks at both kinds together.
 */
export const pruneLedgerEvents = (events: readonly SignalEvent[], byteCap: number = LEDGER_BYTE_CAP): SignalEvent[] => {
    let kept = [...events];
    const idsInOrder = (): string[] => {
        const seen = new Map<string, number>();
        for (const e of kept) {
            if (!seen.has(e.id)) {
                seen.set(e.id, e.type === 'emit' && e.signal
                    ? e.signal.emittedAt
                    : e.type === 'refuse' && e.refusal ? e.refusal.emittedAt : e.at);
            }
        }
        return [...seen.entries()].sort((a, b) => a[1] - b[1]).map(([id]) => id);
    };
    const counts = (): { signals: number; refusals: number; bytes: number } => {
        let signals = 0;
        let refusals = 0;
        for (const e of kept) {
            if (e.type === 'emit') signals += 1;
            else if (e.type === 'refuse') refusals += 1;
        }
        return { signals, refusals, bytes: JSON.stringify(kept).length };
    };
    while (kept.length > 0) {
        const { signals, refusals, bytes } = counts();
        if (signals <= MAX_SIGNALS && refusals <= MAX_REFUSALS && bytes <= byteCap) break;
        const ids = idsInOrder();
        const isRefusalId = (id: string): boolean => kept.some(e => e.id === id && e.type === 'refuse');
        // First the kind that is over its own limit, otherwise the oldest of all.
        const target = ids.find(id => (isRefusalId(id) ? refusals > MAX_REFUSALS : signals > MAX_SIGNALS)) ?? ids[0];
        kept = kept.filter(e => e.id !== target);
    }
    return kept;
};

export interface LedgerWrite {
    ok: boolean;
    error?: string;
    events?: SignalEvent[];
}

/** Adds one event. Refuses a second signal, result or check of the same kind for the same id. */
export const appendSignalEvent = (event: SignalEvent, user: string = getActiveUsername()): LedgerWrite => {
    const events = readSignalEvents(user);
    const mine = events.filter(e => e.id === event.id);
    if (event.type === 'emit' && mine.some(e => e.type === 'emit')) {
        return { ok: false, error: 'a signal with this id already exists' };
    }
    if (event.type === 'resolve' && mine.some(e => e.type === 'resolve')) {
        return { ok: false, error: 'this signal is already resolved' };
    }
    if ((event.type === 'gate' || event.type === 'ground') && mine.some(e => e.type === event.type)) {
        return { ok: false, error: `this signal already has a ${event.type} event` };
    }
    if (event.type === 'refuse' && mine.some(e => e.type === 'refuse')) {
        return { ok: false, error: 'a refusal with this id already exists' };
    }
    if (event.type === 'refuse_resolve' && mine.some(e => e.type === 'refuse_resolve')) {
        return { ok: false, error: 'this refusal is already resolved' };
    }
    const next = pruneLedgerEvents([...events, event]);
    try {
        localStorage.setItem(signalLedgerKey(user), JSON.stringify(next));
        // Read it back, because a failed write does not always throw.
        const back = localStorage.getItem(signalLedgerKey(user));
        if (back !== JSON.stringify(next)) {
            return { ok: false, error: 'the ledger write could not be read back' };
        }
        return { ok: true, events: next };
    } catch (e) {
        return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
};

export const foldSignals = (events: readonly SignalEvent[]): SignalRow[] => {
    const byId = new Map<string, SignalRow>();
    for (const event of events) {
        if (event.type !== 'emit') continue;
        byId.set(event.id, { signal: event.signal, status: 'open' });
    }
    for (const event of events) {
        const row = byId.get(event.id);
        if (!row) continue;
        if (event.type === 'gate') row.gate = event.gate;
        else if (event.type === 'ground') row.grounding = event.grounding;
        else if (event.type === 'resolve') {
            row.resolution = event.resolution;
            row.status = event.resolution.status;
        }
    }
    return [...byId.values()].sort((a, b) => b.signal.emittedAt - a.signal.emittedAt);
};

/** A refused call. It is kept apart from the signals, so that it never counts as one. */
export interface SignalRefusalRow {
    refusal: SignalRefusalRecord;
    resolution?: SignalRefusalResolution;
    /** `open` until it is graded, then the result. */
    status: 'open' | SignalRefusalResolution['outcome'];
}

export const foldRefusals = (events: readonly SignalEvent[]): SignalRefusalRow[] => {
    const byId = new Map<string, SignalRefusalRow>();
    for (const event of events) {
        if (event.type !== 'refuse' || !event.refusal) continue;
        byId.set(event.id, { refusal: event.refusal, status: 'open' });
    }
    for (const event of events) {
        const row = byId.get(event.id);
        if (!row) continue;
        if (event.type === 'refuse_resolve' && event.refusalResolution) {
            row.resolution = event.refusalResolution;
            row.status = event.refusalResolution.outcome;
        }
    }
    return [...byId.values()]
        .filter((r): r is SignalRefusalRow & { refusal: SignalRefusalRecord } => !!r.refusal)
        .sort((a, b) => b.refusal.emittedAt - a.refusal.emittedAt);
};

/** When the trade ended. `resolution.at` is when August graded it, which can be days later. */
export const signalEndedAt = (row: {
    signal?: { expiresAt?: number };
    resolution?: { at: number; exitAt?: number };
}): number => {
    if (!row.resolution) return NaN;
    const { at, exitAt } = row.resolution;
    return Math.min(at, exitAt !== undefined ? exitAt + SIGNAL_BAR_MS : row.signal?.expiresAt ?? at);
};

export const readSignals = (user: string = getActiveUsername()): SignalRow[] =>
    foldSignals(readSignalEvents(user));

export const recordSignalResolution = (
    signalId: string,
    resolution: SignalResolution,
    user: string = getActiveUsername(),
): LedgerWrite => appendSignalEvent(
    { v: 1, type: 'resolve', at: resolution.at, id: signalId, resolution },
    user,
);

/** Only for tests: deletes the list of one user. */
export const __clearSignalLedgerForTests = (user: string = getActiveUsername()): void => {
    try { localStorage.removeItem(signalLedgerKey(user)); } catch { /* no storage */ }
};
