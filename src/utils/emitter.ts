/**
 * emitter — the one pub/sub pair behind the app's in-memory stores.
 *
 * A store keeps a Set of listeners, hands out `subscribe` (which returns the
 * unsubscribe closure `useSyncExternalStore` expects) and calls `emit` after a
 * write. This module owns that arithmetic so a store never grows a second copy
 * of the add/delete/notify loop.
 *
 * Dependency-free and generic: `T` is the payload a listener receives (`void`
 * for a store that only says "something changed").
 */

export interface Emitter<T = void> {
    /** Add a listener; the returned closure removes it. */
    subscribe: (listener: (value: T) => void) => () => void;
    /** Call every listener with the value. */
    emit: (value: T) => void;
}

export interface EmitterOptions {
    /**
     * Contain a listener's throw so the remaining listeners still run.
     * Off matches a plain `Set` loop, where the error escapes to the writer.
     */
    isolateErrors?: boolean;
    /**
     * Notify a copy of the set, so a listener added during an emit waits for
     * the next one. Off matches `Set` iteration, which visits added entries.
     */
    snapshot?: boolean;
}

export const createEmitter = <T = void>(options: EmitterOptions = {}): Emitter<T> => {
    const listeners = new Set<(value: T) => void>();
    const { isolateErrors = true, snapshot = true } = options;

    const call = (listener: (value: T) => void, value: T): void => {
        if (!isolateErrors) {
            listener(value);
            return;
        }
        try {
            listener(value);
        } catch { /* one bad subscriber must not break the channel */ }
    };

    return {
        subscribe: (listener) => {
            listeners.add(listener);
            return () => { listeners.delete(listener); };
        },
        emit: (value) => {
            if (snapshot) {
                for (const listener of [...listeners]) call(listener, value);
            } else {
                listeners.forEach(listener => call(listener, value));
            }
        },
    };
};
