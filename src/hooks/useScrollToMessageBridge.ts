import { useCallback, useRef } from 'react';

/**
 * ── Scroll-to-message bridge (audit UI-shell fix, 2026-09-15) ──────────
 * The main transcript lives in the trade surface's Chart AI dock
 * (TradeChatPanel owns the scroll box and renders the rows through
 * react-virtuoso). The dock registers a scrollToMessage(id) function here on
 * mount (and null on unmount); "Jump to latest analysis" and the gallery's
 * Locate call it. Ids are the chatStore entry ids, which the dock resolves to
 * a row INDEX — the row being located is usually outside the mounted window.
 * Lifted out of `App` (O-105) unchanged.
 */
export function useScrollToMessageBridge() {
    const scrollToMessageRef = useRef<((messageId: string) => boolean) | null>(null);
    // A "Show the trade" pressed from another surface can only land the user
    // on Trade — the dock that owns the scroller is not mounted yet. The id
    // parks here and replays once the dock registers.
    const pendingLocateRef = useRef<string | null>(null);
    const registerScrollToMessage = useCallback((fn: ((messageId: string) => boolean) | null): void => {
        scrollToMessageRef.current = fn;
        if (fn && pendingLocateRef.current) {
            const id = pendingLocateRef.current;
            pendingLocateRef.current = null;
            fn(id);
        }
    }, []);
    return { scrollToMessageRef, pendingLocateRef, registerScrollToMessage };
}
