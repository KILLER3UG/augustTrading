/**
 * proposalStoreFactory — the ONE in-memory lifecycle behind the five decision
 * stores that never persist: one pending proposal per key, a decision keyed by
 * whichever id that store uses, and an optional 60-second revert window.
 *
 * The stores keep their exported names, types and return values; this module
 * only removes the copied `pending` / `decided` / `revertWindows` machinery.
 * No storage, no React, no DOM — a page reload is still a clean slate.
 */

export interface PendingDecisionStore<K, P, S extends string> {
    /** Put a proposal in its slot. A new proposal for the same key supersedes
     *  the old one in place; the oldest slot is dropped at the cap. */
    stage(key: K, proposal: P): void;
    pending(key: K): P | undefined;
    open(): P[];
    has(key: K): boolean;
    /** The decision recorded for this id, or undefined while it is open. */
    state(id: string): S | undefined;
    decide(id: string, state: S): void;
    /** Remove the pending proposal and return it (confirm/dismiss). */
    take(key: K): P | undefined;
    /** Hydration: seed a pending card back, or the decision that already landed. */
    seedPending(key: K, proposal: P): void;
    seedDecided(id: string, state: S): void;
    /** A failed write puts the proposal back and clears the decision. */
    restore(key: K, proposal: P, decidedId: string): void;
    clear(): void;
}

export const createPendingDecisionStore = <K, P, S extends string>(
    cap: number,
): PendingDecisionStore<K, P, S> => {
    const pending = new Map<K, P>();
    const decided = new Map<string, S>();
    return {
        stage(key, proposal) {
            pending.set(key, proposal);
            while (pending.size > cap) {
                const oldest = pending.keys().next().value;
                if (oldest === undefined) break;
                pending.delete(oldest);
            }
        },
        pending: key => pending.get(key),
        open: () => [...pending.values()],
        has: key => pending.has(key),
        state: id => decided.get(id),
        decide: (id, state) => { decided.set(id, state); },
        take(key) {
            const proposal = pending.get(key);
            if (!proposal) return undefined;
            pending.delete(key);
            return proposal;
        },
        seedPending: (key, proposal) => { pending.set(key, proposal); },
        seedDecided: (id, state) => { decided.set(id, state); },
        restore(key, proposal, decidedId) {
            pending.set(key, proposal);
            decided.delete(decidedId);
        },
        clear() {
            pending.clear();
            decided.clear();
        },
    };
};

interface StoredRevert<T> {
    payload: T;
    deadline: number;
}

export interface RevertWindowStore<T extends object> {
    open(id: string, payload: T, ttlMs: number, nowMs?: number): void;
    /** The payload plus time left; an expired window is deleted and reads undefined. */
    read(id: string, nowMs?: number): (T & { msLeft: number }) | undefined;
    clear(id: string): void;
    /** The newest live window, for a UI that offers one Undo. */
    latest(nowMs?: number): ({ id: string; msLeft: number } & T) | undefined;
    clearAll(): void;
}

export const createRevertWindowStore = <T extends object>(): RevertWindowStore<T> => {
    const windows = new Map<string, StoredRevert<T>>();
    return {
        open(id, payload, ttlMs, nowMs = Date.now()) {
            windows.set(id, { payload, deadline: nowMs + ttlMs });
        },
        read(id, nowMs = Date.now()) {
            const w = windows.get(id);
            if (!w) return undefined;
            const msLeft = w.deadline - nowMs;
            if (msLeft <= 0) {
                windows.delete(id);
                return undefined;
            }
            return { ...w.payload, msLeft };
        },
        clear: id => { windows.delete(id); },
        latest(nowMs = Date.now()) {
            let best: ({ id: string; msLeft: number } & T) | undefined;
            for (const [id, w] of windows) {
                const msLeft = w.deadline - nowMs;
                if (msLeft <= 0) { windows.delete(id); continue; }
                if (!best || msLeft > best.msLeft) best = { id, ...w.payload, msLeft };
            }
            return best;
        },
        clearAll: () => { windows.clear(); },
    };
};
