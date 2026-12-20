/**
 * runCoordinator — per-session doorbell execution coordinator.
 *
 * Ported from OpenCode's `SessionRunCoordinator`:
 *  - Serializes execution per session key while allowing different sessions to
 *    run concurrently.
 *  - Uses a `pendingWake` doorbell to close the race window between a drain's
 *    last inbox check and transitioning to idle: if a steer or queued prompt
 *    arrives while the current run is settling, the doorbell automatically
 *    drains again (or spawns a successor execution after settlement).
 *  - Scope widening: `'input'` always subsumes `'steer'` when wakes coalesce.
 */

export type WakeScope = 'steer' | 'input';

interface Deferred<T> {
    promise: Promise<T>;
    resolve: (value: T) => void;
    reject: (reason: unknown) => void;
    settled: boolean;
}

const makeDeferred = <T>(): Deferred<T> => {
    let resolve!: (value: T) => void;
    let reject!: (reason: unknown) => void;
    const d: Deferred<T> = {
        promise: new Promise<T>((res, rej) => {
            resolve = res;
            reject = rej;
        }),
        resolve: (value: T) => {
            if (d.settled) return;
            d.settled = true;
            resolve(value);
        },
        reject: (reason: unknown) => {
            if (d.settled) return;
            d.settled = true;
            reject(reason);
        },
        settled: false,
    };
    return d;
};

interface Execution<Reason> {
    done: Deferred<void>;
    controller: AbortController;
    ownerActive: boolean;
    scope: WakeScope;
    pendingWake?: WakeScope;
    stopping: boolean;
    interruptionReason?: Reason;
}

export interface RunCoordinatorOptions<Key, Reason> {
    drain: (input: {
        key: Key;
        force: boolean;
        scope: WakeScope;
        signal: AbortSignal;
    }) => Promise<void>;
    started?: (key: Key) => void | Promise<void>;
    settled?: (key: Key, outcome: { ok: boolean; error?: unknown; reason?: Reason }) => void | Promise<void>;
}

export interface RunCoordinator<Key, Reason = 'user' | 'shutdown'> {
    isActive(key: Key): boolean;
    isDraining(key: Key): boolean;
    interruption(key: Key): Reason | undefined;
    run(key: Key): Promise<void>;
    wake(key: Key, scope?: WakeScope): void;
    interrupt(key: Key, reason?: Reason): boolean;
    awaitIdle(key: Key): Promise<void>;
    activeKeys(): ReadonlySet<Key>;
}

export function createRunCoordinator<Key, Reason = 'user' | 'shutdown'>(
    options: RunCoordinatorOptions<Key, Reason>,
): RunCoordinator<Key, Reason> {
    const executions = new Map<Key, Execution<Reason>>();

    const start = (key: Key, force: boolean, scope: WakeScope): Execution<Reason> => {
        const execution: Execution<Reason> = {
            done: makeDeferred<void>(),
            controller: new AbortController(),
            ownerActive: true,
            scope,
            stopping: false,
        };
        executions.set(key, execution);

        void (async () => {
            let ok = true;
            let caught: unknown;
            try {
                await options.started?.(key);
                let firstForce = force;
                while (true) {
                    await options.drain({
                        key,
                        force: firstForce,
                        scope: execution.scope,
                        signal: execution.controller.signal,
                    });
                    firstForce = false;
                    if (execution.stopping || execution.pendingWake === undefined) break;
                    execution.scope = execution.pendingWake;
                    execution.pendingWake = undefined;
                }
            } catch (err) {
                ok = false;
                caught = err;
            } finally {
                execution.ownerActive = false;
                try {
                    await options.settled?.(key, {
                        ok,
                        ...(ok ? {} : { error: caught }),
                        ...(execution.interruptionReason !== undefined ? { reason: execution.interruptionReason } : {}),
                    });
                } catch {
                    // Settled hook failure must never strand waiters.
                }
                const nextWake = execution.pendingWake;
                if (nextWake) {
                    start(key, false, nextWake);
                } else {
                    executions.delete(key);
                }
                if (ok) execution.done.resolve(undefined);
                else execution.done.reject(caught);
            }
        })();

        return execution;
    };

    const run = async (key: Key): Promise<void> => {
        const existing = executions.get(key);
        if (existing) {
            if (existing.stopping || !existing.ownerActive) {
                try { await existing.done.promise; } catch { /* wait out prior exit */ }
                return run(key);
            }
            return existing.done.promise;
        }
        return start(key, true, 'input').done.promise;
    };

    const wake = (key: Key, scope: WakeScope = 'input'): void => {
        const existing = executions.get(key);
        if (existing) {
            // Coalesced wakes keep the widest scope: 'input' subsumes 'steer'.
            existing.pendingWake = existing.pendingWake === 'input' ? 'input' : scope;
            return;
        }
        start(key, false, scope);
    };

    const interrupt = (key: Key, reason?: Reason): boolean => {
        const existing = executions.get(key);
        if (!existing || existing.stopping) return false;
        if (!existing.ownerActive) {
            // Settlement window: cancel recorded wakes from the interrupted intent.
            existing.pendingWake = undefined;
            return false;
        }
        existing.stopping = true;
        existing.pendingWake = undefined;
        existing.interruptionReason = reason;
        existing.controller.abort();
        return true;
    };

    const awaitIdle = async (key: Key): Promise<void> => {
        while (true) {
            const existing = executions.get(key);
            if (!existing) return;
            try { await existing.done.promise; } catch { /* idle after failure too */ }
        }
    };

    return {
        isActive: (key: Key) => executions.has(key),
        isDraining: (key: Key) => {
            const ex = executions.get(key);
            return Boolean(ex && ex.ownerActive && !ex.stopping);
        },
        interruption: (key: Key) => executions.get(key)?.interruptionReason,
        run,
        wake,
        interrupt,
        awaitIdle,
        activeKeys: () => new Set(executions.keys()),
    };
}
