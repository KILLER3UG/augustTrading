import { useCallback, useRef } from 'react';

/**
 * Scrolls the chat to a message, from anywhere. The dock gives its function here when it opens, and null when it
 * closes. It goes by the ids of chatStore, because the message may not be drawn yet.
 */
export function useScrollToMessageBridge() {
    const scrollToMessageRef = useRef<((messageId: string) => boolean) | null>(null);
    // When the dock isn't open yet, the id waits until it is.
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
