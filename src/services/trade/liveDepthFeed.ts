/**
 * liveDepthFeed — the order book's own live store.
 *
 * The book is pushed ten times a second. Held as React state in the feed hook, each
 * push re-rendered the whole trade screen, chart and dock included, to move one
 * line of text. Only the components that draw the book subscribe here.
 */
import type { LiveDepth } from './futuresStreams';

interface LiveDepthSnapshot {
    depth: LiveDepth | null;
    /** Whether the depth20 push itself is current. Deliberately NOT the same
     *  question as the feed's `status`: the book has its own socket and address,
     *  and one can be silent while the other flows. */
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
