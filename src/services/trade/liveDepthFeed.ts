/** The live order book. It changes ten times a second, so only the parts that show it listen here. */
import type { LiveDepth } from './futuresStreams';

interface LiveDepthSnapshot {
    depth: LiveDepth | null;
    /** Is the order book itself current? It has its own connection, so the other prices can be live while it isn't. */
    live: boolean;
}

export interface LiveDepthFeed {
    subscribe: (listener: () => void) => () => void;
    getSnapshot: () => LiveDepthSnapshot;
    publish: (depth: LiveDepth) => void;
    setLive: (live: boolean) => void;
}

/** One coin's book. A new coin gets a new feed, so it can never show the last one's. */
export const createLiveDepthFeed = (): LiveDepthFeed => {
    let snapshot: LiveDepthSnapshot = { depth: null, live: false };
    const listeners = new Set<() => void>();
    const set = (next: LiveDepthSnapshot): void => {
        snapshot = next;
        listeners.forEach(listener => listener());
    };
    return {
        subscribe: listener => {
            listeners.add(listener);
            return () => { listeners.delete(listener); };
        },
        getSnapshot: () => snapshot,
        publish: depth => set({ depth, live: true }),
        setLive: live => { if (live !== snapshot.live) set({ ...snapshot, live }); },
    };
};
