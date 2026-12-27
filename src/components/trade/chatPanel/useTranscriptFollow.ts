/**
 * Scrolling in the chat transcript: follow the answer while it streams, stop the moment the reader scrolls
 * up, and jump back to the newest message or to a given one.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type { FollowOutput, VirtuosoHandle } from 'react-virtuoso';
import { useAutoScrollMachine } from '../../../hooks/useAutoScrollMachine';
import type { LiveEntry } from '../../../services/trade/chatStore';

interface TranscriptFollowInputs {
    entries: LiveEntry[];
    activeId: string;
    busy: boolean;
    /** False while the pane is hidden. */
    paneVisible: boolean;
    registerScrollToMessage?: (fn: ((messageId: string) => boolean) | null) => void;
}

export const useTranscriptFollow = ({ entries, activeId, busy, paneVisible, registerScrollToMessage }: TranscriptFollowInputs) => {
    /** The scrolling box. The list needs it as a prop, so it is kept in state as well as in a ref. */
    const scrollRef = useRef<HTMLDivElement | null>(null);
    const [scrollEl, setScrollEl] = useState<HTMLDivElement | null>(null);
    const setScrollerRef = useCallback((node: HTMLDivElement | null): void => {
        scrollRef.current = node;
        setScrollEl(node);
    }, []);
    /** Reaches rows that are not on the page. The list only mounts the ones in view. */
    const virtuosoRef = useRef<VirtuosoHandle | null>(null);
    // True while following the newest line. This hook alone moves the box: `onAtBottomChange` and
    // `onTotalHeightChanged` follow content that grew, and the scroll and wheel listeners stop following.
    // Do not add a MutationObserver. The list recycles rows on every scroll, so it would fight the reader.
    const stickToBottomRef = useRef(true);
    /** Shows the jump button. */
    const [scrolledAway, setScrolledAway] = useState(false);
    /** The list loops for ever in a box with no size, so it is mounted only while the box has one. */
    const [scrollerVisible, setScrollerVisible] = useState(false);
    useEffect(() => {
        // A hidden pane can still report its old height, so check `offsetParent` too.
        const measurable = (el: HTMLElement): boolean => el.clientHeight > 0 && el.offsetParent !== null;
        if (!scrollEl) { setScrollerVisible(false); return; }
        setScrollerVisible(measurable(scrollEl));
        const ro = new ResizeObserver(() => {
            setScrollerVisible(measurable(scrollEl));
        });
        ro.observe(scrollEl);
        return () => ro.disconnect();
    }, [scrollEl]);
    const setPinned = useCallback((pinned: boolean): void => {
        stickToBottomRef.current = pinned;
        const el = scrollRef.current;
        if (el) el.dataset.followPinned = pinned ? 'true' : 'false';
    }, []);
    /** Where the box was last seen. The reader moves it; new content does not. */
    const lastScrollTopRef = useRef(0);
    /** Until this time, an upward move is the list measuring its rows, not the reader. A real gesture ends it. */
    const initialMountUntilRef = useRef(0);
    const isInitialMountSettling = useCallback((): boolean =>
        typeof performance !== 'undefined' && performance.now() < initialMountUntilRef.current, []);
    const scrollToNewest = useCallback((behavior: 'auto' | 'smooth' = 'auto'): void => {
        virtuosoRef.current?.scrollToIndex({ index: 'LAST', align: 'end', behavior });
    }, []);
    /** Follow on the next frame, once for many calls. Calling the list back from its own layout loops. */
    const pendingScrollRafRef = useRef<number | null>(null);
    const scheduleScrollToNewest = useCallback((): void => {
        if (pendingScrollRafRef.current !== null) return;
        pendingScrollRafRef.current = requestAnimationFrame(() => {
            pendingScrollRafRef.current = null;
            // The reader may have scrolled up since.
            if (!stickToBottomRef.current) return;
            const el = scrollRef.current;
            if (el) {
                el.scrollTop = el.scrollHeight;
                lastScrollTopRef.current = el.scrollTop;
            } else {
                scrollToNewest();
            }
        });
    }, [scrollToNewest]);
    const cancelPendingScroll = useCallback((): void => {
        if (pendingScrollRafRef.current === null) return;
        cancelAnimationFrame(pendingScrollRafRef.current);
        pendingScrollRafRef.current = null;
    }, []);
    useEffect(() => cancelPendingScroll, [cancelPendingScroll]);
    /** The reader took over. */
    const stopFollowing = useCallback((): void => {
        setPinned(false);
        cancelPendingScroll();
        setScrolledAway(true);
    }, [cancelPendingScroll, setPinned]);
    /** Whether the reader scrolled up since the last check. Also records where the box is now. */
    const readerMoved = useCallback((): boolean => {
        const top = scrollRef.current?.scrollTop ?? 0;
        if (isInitialMountSettling()) {
            lastScrollTopRef.current = top;
            return false;
        }
        // Moving down is this hook following, or the reader coming back.
        const moved = top < lastScrollTopRef.current - 1;
        lastScrollTopRef.current = top;
        return moved;
    }, [isInitialMountSettling]);
    const onAtBottomChange = useCallback((atBottom: boolean): void => {
        // A hidden box has no bottom.
        const el = scrollRef.current;
        if (!el || el.clientHeight === 0 || el.offsetParent === null) return;
        const moved = readerMoved();
        if (atBottom) {
            // The list calls it the bottom from 240 px away. Follow again only at the real bottom.
            const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
            if (dist <= 4) {
                setPinned(true);
                setScrolledAway(false);
            }
            return;
        }
        // The content grew. The reader did not move.
        if (stickToBottomRef.current && !moved) {
            scheduleScrollToNewest();
            return;
        }
        setPinned(false);
        setScrolledAway(true);
    }, [readerMoved, scheduleScrollToNewest, setPinned]);
    /** The list's own follow is off. It reads React state, which is a render late, so it pulls back a reader who
     *  has just scrolled up. */
    const followOutput: FollowOutput = false;
    /** Follows growth too small for `onAtBottomChange` to notice, such as a card opening. */
    const onTotalHeightChanged = useCallback((): void => {
        const el = scrollRef.current;
        if (!el || el.clientHeight === 0 || el.offsetParent === null) return;
        const moved = readerMoved();
        if (moved || !stickToBottomRef.current) return;
        if (isInitialMountSettling()) {
            scrollToNewest();
        }
        scheduleScrollToNewest();
    }, [isInitialMountSettling, readerMoved, scheduleScrollToNewest, scrollToNewest]);
    /** A new question follows again. Counted by the trader's rows, because a retry removes answers. */
    const prevUserCountRef = useRef(0);
    const prevActiveIdRef = useRef(activeId);
    const transcriptMounted = Boolean(scrollEl && scrollerVisible && paneVisible && entries.length > 0);
    const prevTranscriptMountedRef = useRef(false);
    useEffect(() => {
        // Before the list is mounted there is nothing to scroll.
        if (!transcriptMounted) {
            prevTranscriptMountedRef.current = false;
            return;
        }
        let repin = false;
        let newlyMountedOrSwitched = false;
        if (!prevTranscriptMountedRef.current) {
            prevTranscriptMountedRef.current = true;
            if (stickToBottomRef.current) {
                repin = true;
                newlyMountedOrSwitched = true;
            }
        }
        const userCount = entries.reduce((n, e) => n + (e.role === 'user' ? 1 : 0), 0);
        if (userCount > prevUserCountRef.current) repin = true;
        prevUserCountRef.current = userCount;
        if (prevActiveIdRef.current !== activeId) {
            prevActiveIdRef.current = activeId;
            repin = true;
            newlyMountedOrSwitched = true;
        }
        // A retry keeps the question and adds an empty answer.
        const last = entries[entries.length - 1];
        const beforeLast = entries[entries.length - 2];
        if (last?.role === 'ai' && last.streaming && !last.text?.trim() && beforeLast?.role === 'user') {
            repin = true;
        }
        if (!repin) return;
        if (newlyMountedOrSwitched && typeof performance !== 'undefined') {
            // The first rows take a few frames to get their real height.
            initialMountUntilRef.current = performance.now() + 1800;
        }
        setPinned(true);
        lastScrollTopRef.current = scrollRef.current?.scrollTop ?? 0;
        setScrolledAway(false);
        scrollToNewest();
        scheduleScrollToNewest();
    }, [entries, activeId, transcriptMounted, scrollToNewest, scheduleScrollToNewest, setPinned]);
    const jumpToLatest = useCallback((): void => {
        setPinned(true);
        lastScrollTopRef.current = scrollRef.current?.scrollTop ?? 0;
        setScrolledAway(false);
        scrollToNewest();
    }, [scrollToNewest, setPinned]);
    /** The reader's own scrolling. The box moving up while the content did not shrink is the reader, so stop
     *  following at once. Reaching the bottom starts it again. */
    useEffect(() => {
        const el = scrollEl;
        if (!el) return;
        el.dataset.followPinned = stickToBottomRef.current ? 'true' : 'false';
        let prevTop = el.scrollTop;
        let prevHeight = el.scrollHeight;
        const clearMountGrace = (): void => {
            initialMountUntilRef.current = 0;
        };
        const onScroll = (): void => {
            const top = el.scrollTop;
            const height = el.scrollHeight;
            const previousTop = prevTop;
            const wentUp = top < previousTop - 1 && height >= prevHeight;
            prevTop = top;
            prevHeight = height;
            if (wentUp) {
                const jumpedToTop = top <= 1 && previousTop > 40;
                if (isInitialMountSettling() && !jumpedToTop) {
                    if (stickToBottomRef.current) {
                        scrollToNewest();
                        scheduleScrollToNewest();
                    }
                    return;
                }
                if (jumpedToTop) clearMountGrace();
                stopFollowing();
                return;
            }
            if (!stickToBottomRef.current && height - top - el.clientHeight <= 4) {
                setPinned(true);
                lastScrollTopRef.current = top;
                setScrolledAway(false);
            }
        };
        /** The first wheel up while following is scrolled here, not by the browser. Following writes an absolute
         *  position, which could overwrite the browser's own scroll before any listener saw it. After that the
         *  wheel is the browser's again. */
        const onWheel = (e: WheelEvent): void => {
            clearMountGrace();
            if (e.deltaY >= 0 || e.ctrlKey || !stickToBottomRef.current) return;
            if (el.scrollHeight <= el.clientHeight + 1) return;
            e.preventDefault();
            stopFollowing();
            const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? el.clientHeight : 1;
            el.scrollBy({ top: e.deltaY * unit });
        };
        el.addEventListener('scroll', onScroll, { passive: true });
        el.addEventListener('wheel', onWheel, { passive: false });
        el.addEventListener('pointerdown', clearMountGrace, { passive: true });
        el.addEventListener('touchstart', clearMountGrace, { passive: true });
        el.addEventListener('keydown', clearMountGrace, { passive: true });
        return () => {
            el.removeEventListener('scroll', onScroll);
            el.removeEventListener('wheel', onWheel);
            el.removeEventListener('pointerdown', clearMountGrace);
            el.removeEventListener('touchstart', clearMountGrace);
            el.removeEventListener('keydown', clearMountGrace);
        };
    }, [scrollEl, setPinned, stopFollowing, isInitialMountSettling, scrollToNewest, scheduleScrollToNewest]);

    // Selecting text while an answer streams also stops the follow.
    const autoScrollMachine = useAutoScrollMachine({
        scrollerRef: scrollRef,
        working: busy,
        onUserInteracted: stopFollowing,
    });
    useEffect(() => {
        if (scrollEl) scrollEl.style.overflowAnchor = autoScrollMachine.overflowAnchor;
    }, [scrollEl, autoScrollMachine.overflowAnchor]);

    // Scroll to a message by its place in the chat, since its row may not be mounted. An id from another chat
    // does nothing. The ref is written during render because App can ask as soon as this registers.
    const entriesRef = useRef(entries);
    entriesRef.current = entries;
    useEffect(() => {
        if (!registerScrollToMessage) return;
        registerScrollToMessage((messageId: string): boolean => {
            if (!messageId) return false;
            const index = entriesRef.current.findIndex(e => e.id === messageId);
            if (index < 0) return false;
            virtuosoRef.current?.scrollToIndex({ index, align: 'center', behavior: 'smooth' });
            return true;
        });
        return () => { registerScrollToMessage(null); };
    }, [registerScrollToMessage]);

    const forgetScrolledAway = useCallback((): void => { setScrolledAway(false); }, []);
    return {
        scrollRef, scrollEl, setScrollerRef, virtuosoRef,
        followOutput, onAtBottomChange, onTotalHeightChanged, transcriptMounted,
        scrolledAway, forgetScrolledAway, jumpToLatest,
    };
};
