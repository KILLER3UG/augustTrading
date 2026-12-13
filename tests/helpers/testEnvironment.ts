/**
 * Shared environment shims for the offline `node:test` suites.
 *
 * Each test file runs in its own process (`tsx --test`), so installing a shim
 * here cannot leak into another file. Within a file the tests share the
 * process: the returned backing map lets a test seed or restore
 * `last_active_user`.
 *
 * Install the shims at the TOP of a test file, before any production import
 * that reaches storage at module load.
 */

const globals = (): Record<string, unknown> => globalThis as unknown as Record<string, unknown>;

export interface StorageShim {
    storage: Storage;
    backing: Map<string, string>;
}

/** A `Storage` backed by a Map, plus the Map itself for direct seeding. */
export const createStorageShim = (
    initial: Iterable<readonly [string, string]> = [],
): StorageShim => {
    const backing = new Map<string, string>(initial);
    const storage: Storage = {
        get length() { return backing.size; },
        clear: () => { backing.clear(); },
        getItem: (k: string) => (backing.has(k) ? (backing.get(k) as string) : null),
        key: (i: number) => Array.from(backing.keys())[i] ?? null,
        removeItem: (k: string) => { backing.delete(k); },
        setItem: (k: string, v: string) => { backing.set(k, String(v)); },
    };
    return { storage, backing };
};

export interface InstallStorageOptions {
    /** Entries the backing map starts with. */
    initial?: Iterable<readonly [string, string]>;
    /** Install the same shim as `sessionStorage` too. */
    session?: boolean;
}

/**
 * Install a fresh storage shim as `localStorage` (and optionally
 * `sessionStorage`), replacing whatever was there. Call once at module load.
 */
export const installStorageShim = (options: InstallStorageOptions = {}): StorageShim => {
    const g = globals();
    const shim = createStorageShim(options.initial);
    g.localStorage = shim.storage;
    if (options.session) g.sessionStorage = shim.storage;
    return shim;
};

export interface WindowShimOptions {
    /** Attach this storage as `window.localStorage`. */
    localStorage?: Storage;
    /** Attach this storage as `window.sessionStorage`. */
    sessionStorage?: Storage;
    /** Also provide `requestAnimationFrame` / `cancelAnimationFrame`. */
    animationFrame?: boolean;
    /** Timer wrappers that forward their extra arguments to the callback. */
    forwardTimerArgs?: boolean;
    /** Provide `setInterval` / `clearInterval` (default true). */
    intervals?: boolean;
    /** Provide the timer functions at all (default true). */
    timers?: boolean;
    /** Provide the no-op event listener trio (default true). */
    events?: boolean;
}

/** The window object the suites run against: node timers plus no-op events. */
export const createWindowShim = (options: WindowShimOptions = {}): Record<string, unknown> => {
    const forward = options.forwardTimerArgs === true;
    const timeouts = forward
        ? {
            setTimeout: (fn: (...a: unknown[]) => void, ms?: number, ...a: unknown[]) => setTimeout(fn, ms, ...a),
            clearTimeout: (id: number) => clearTimeout(id),
        }
        : { setTimeout, clearTimeout };
    const intervals = options.intervals === false
        ? {}
        : forward
            ? {
                setInterval: (fn: (...a: unknown[]) => void, ms?: number, ...a: unknown[]) => setInterval(fn, ms, ...a),
                clearInterval: (id: number) => clearInterval(id),
            }
            : { setInterval, clearInterval };
    const animationFrame = options.animationFrame
        ? {
            requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(performance.now()), 16),
            cancelAnimationFrame: (id: number) => clearTimeout(id),
        }
        : {};
    return {
        ...(options.timers === false ? {} : { ...timeouts, ...intervals }),
        ...animationFrame,
        ...(options.events === false
            ? {}
            : { addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => true }),
        ...(options.localStorage ? { localStorage: options.localStorage } : {}),
        ...(options.sessionStorage ? { sessionStorage: options.sessionStorage } : {}),
    };
};

/** Install the window shim, replacing whatever was there. */
export const installWindowShim = (options: WindowShimOptions = {}): void => {
    globals().window = createWindowShim(options);
};

export interface DocumentShimOptions {
    /** Expose `visibilityState: 'visible'` (default false). */
    visibilityState?: boolean;
    /** Expose a `createElement` that answers `getContext()` with null (canvas probes). */
    canvas?: boolean;
}

/** The document object the suites run against: no-op events, never hidden. */
export const createDocumentShim = (options: DocumentShimOptions = {}): Record<string, unknown> => ({
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
    hidden: false,
    ...(options.visibilityState ? { visibilityState: 'visible' } : {}),
    ...(options.canvas ? { createElement: () => ({ getContext: () => null }) } : {}),
});

/** Install the document shim, replacing whatever was there. */
export const installDocumentShim = (options: DocumentShimOptions = {}): void => {
    globals().document = createDocumentShim(options);
};

/**
 * Replace properties on `target` with the given values, returning a restore
 * that puts each one back exactly as it was (a key that did not exist is
 * deleted again). Restores run in reverse order of the swaps, so nested swaps
 * of the same key unwind correctly.
 */
export const swapProperties = <T extends object>(
    target: T,
    values: Record<string, unknown>,
): (() => void) => {
    const record = target as Record<string, unknown>;
    const saved = Object.entries(values).map(([key, value]) => {
        const had = Object.prototype.hasOwnProperty.call(record, key);
        const previous = record[key];
        record[key] = value;
        return { key, had, previous };
    });
    return () => {
        for (let i = saved.length - 1; i >= 0; i -= 1) {
            const { key, had, previous } = saved[i];
            if (had) record[key] = previous;
            else delete record[key];
        }
    };
};

/** Swap globals for the duration of a block; call the result to restore them. */
export const swapGlobals = (values: Record<string, unknown>): (() => void) =>
    swapProperties(globals(), values);

/** Swap globals, run the body (sync or async), always restore. */
export const withSwappedGlobals = async <T>(
    values: Record<string, unknown>,
    body: () => T | Promise<T>,
): Promise<T> => {
    const restore = swapGlobals(values);
    try {
        return await body();
    } finally {
        restore();
    }
};

export interface TestEnvironmentOptions extends InstallStorageOptions, WindowShimOptions, DocumentShimOptions {
    /** Install a document shim (default false). */
    document?: boolean;
    /** Attach the storage shim to `window.localStorage` (default false). */
    windowLocalStorage?: boolean;
}

/** Storage + window (+ document) in one call; returns the storage shim. */
export const installTestEnvironment = (options: TestEnvironmentOptions = {}): StorageShim => {
    const shim = installStorageShim(options);
    installWindowShim({
        ...options,
        ...(options.windowLocalStorage ? { localStorage: shim.storage } : {}),
    });
    if (options.document) installDocumentShim(options);
    return shim;
};
