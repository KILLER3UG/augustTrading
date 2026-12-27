/**
 * proposalStoreFactory — the ONE in-memory lifecycle behind the five decision
 * stores that never persist: one pending proposal per key, a decision keyed by
 * whichever id that store uses, and an optional 60-second revert window.
 *
 * The stores keep their exported names, types and return values; this module
 * only removes the copied `pending` / `decided` / `revertWindows` machinery.
 * No storage, no React, no DOM — a page reload is still a clean slate.
 *
 * `createProposalLifecycle` is the same lifecycle one level up: the
 * confirm / dismiss / hydration-seed / test-clear quartet every proposal
 * module used to copy, parameterized over the proposal payload. A module keeps
 * its validation, its classifier and its model-facing notes; the state machine
 * lives here.
 */

interface PendingDecisionStore<K, P, S extends string> {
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

interface RevertWindowStore<T extends object> {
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

/** What the trader did with a proposal card. */
type ProposalDecision = 'confirmed' | 'dismissed';

/**
 * The proposal state machine shared by the decision stores: one proposal per
 * key, the decision keyed by the proposal's own id, the expected-id check on
 * confirm/dismiss, hydration seeding, and the revert window. `keyOf` is the
 * one thing a caller must say about its payload.
 */
interface ProposalLifecycle<K, P extends { id: string }, R extends object> {
    stage(key: K, proposal: P): void;
    pending(key: K): P | undefined;
    open(): P[];
    state(id: string): ProposalDecision | undefined;
    /** Resolve the card. `expectedId` is the id of the card that was tapped: a
     *  pending proposal is superseded in place, so resolving by key alone
     *  could apply an OLD proposal while marking the NEW one decided. A
     *  mismatch is a no-op. */
    confirm(key: K, expectedId?: string): P | undefined;
    dismiss(key: K, expectedId?: string): boolean;
    /** Hydration: seed a mirrored card back after a reload, or the decision
     *  evidence says already landed. Pending keys on `keyOf(proposal)`, the
     *  decision on the proposal id. */
    seedForHydration(proposal: P, decidedState?: ProposalDecision): void;
    openRevert(id: string, payload: R, nowMs?: number): void;
    revertOf(id: string, nowMs?: number): (R & { msLeft: number }) | undefined;
    clearRevert(id: string): void;
    /** The newest live window, for a UI that offers one Undo. */
    latestRevert(nowMs?: number): ({ id: string; msLeft: number } & R) | undefined;
    clear(): void;
}

export const createProposalLifecycle = <K, P extends { id: string }, R extends object>(
    cap: number,
    keyOf: (proposal: P) => K,
    revertTtlMs: number,
): ProposalLifecycle<K, P, R> => {
    const store = createPendingDecisionStore<K, P, ProposalDecision>(cap);
    const revertWindows = createRevertWindowStore<R>();
    return {
        stage: (key, proposal) => store.stage(key, proposal),
        pending: key => store.pending(key),
        open: () => store.open(),
        state: id => store.state(id),
        confirm(key, expectedId) {
            const proposal = store.pending(key);
            if (!proposal) return undefined;
            if (expectedId !== undefined && proposal.id !== expectedId) return undefined;
            store.take(key);
            store.decide(proposal.id, 'confirmed');
            return proposal;
        },
        dismiss(key, expectedId) {
            const proposal = store.pending(key);
            if (!proposal) return false;
            if (expectedId !== undefined && proposal.id !== expectedId) return false;
            store.take(key);
            store.decide(proposal.id, 'dismissed');
            return true;
        },
        seedForHydration(proposal, decidedState) {
            if (decidedState) {
                store.seedDecided(proposal.id, decidedState);
                return;
            }
            store.seedPending(keyOf(proposal), proposal);
        },
        openRevert: (id, payload, nowMs) => revertWindows.open(id, payload, revertTtlMs, nowMs),
        revertOf: (id, nowMs) => revertWindows.read(id, nowMs),
        clearRevert: id => { revertWindows.clear(id); },
        latestRevert: nowMs => revertWindows.latest(nowMs),
        clear() {
            store.clear();
            revertWindows.clearAll();
        },
    };
};
