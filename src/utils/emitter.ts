/**
 * Tells others that something changed. `subscribe` returns the function to stop, as `useSyncExternalStore` wants it.
 * `T` is what a listener gets.
 */

interface Emitter<T = void> {
    /** Add a listener; the returned closure removes it. */
    subscribe: (listener: (value: T) => void) => () => void;
    /** Call every listener with the value. */
    emit: (value: T) => void;
}

interface EmitterOptions {
    /** An error in one listener doesn't stop the others. Off: the error goes to the caller. */
    isolateErrors?: boolean;
    /** A listener added meanwhile waits for the next time. Off: it is called at once. */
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
