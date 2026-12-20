/**
 * useAutoScrollMachine — React binding for `utils/autoScrollMachine.ts`.
 *
 * Drives auto-scroll on a transcript scroller with:
 *  - programmatic `flight` tracking (own `scrollTop` writes never trigger pause),
 *  - 300ms post-stream `settling` tail,
 *  - instant pause on `selectionchange` while streaming (`selectPausesOnSelection`),
 *  - dynamic `overflow-anchor` (`auto` while paused, `none` while following).
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import {
    AUTO_SCROLL_SETTLE_MS,
    createAutoScrollState,
    selectOverflowAnchor,
    selectPausesOnSelection,
    selectUserScrolled,
    transitionAutoScroll,
    type AutoScrollEffect,
    type AutoScrollEvent,
    type AutoScrollState,
} from '../utils/autoScrollMachine';

export interface UseAutoScrollOptions {
    scrollerRef: React.RefObject<HTMLElement | null>;
    working: boolean;
    thresholdPx?: number;
    onUserInteracted?: () => void;
}

export interface UseAutoScrollResult {
    userScrolled: boolean;
    overflowAnchor: 'auto' | 'none';
    scrollToBottom: (force?: boolean) => void;
    onScroll: () => void;
    notifyContentResize: () => void;
}

export function useAutoScrollMachine({
    scrollerRef,
    working,
    thresholdPx = 48,
    onUserInteracted,
}: UseAutoScrollOptions): UseAutoScrollResult {
    const [state, setState] = useState<AutoScrollState>(() => createAutoScrollState(working));
    const stateRef = useRef(state);
    stateRef.current = state;
    const attemptRef = useRef(0);
    const settleTimerRef = useRef<number | null>(null);
    const onInteractedRef = useRef(onUserInteracted);
    onInteractedRef.current = onUserInteracted;

    const clearSettleTimer = useCallback(() => {
        if (settleTimerRef.current !== null) {
            window.clearTimeout(settleTimerRef.current);
            settleTimerRef.current = null;
        }
    }, []);

    const pinBottom = useCallback(() => {
        const el = scrollerRef.current;
        if (!el || el.dataset.followPinned === 'false') return;
        const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
        if (Math.abs(el.scrollTop - maxScroll) <= 1) return;
        const next = transitionAutoScroll(stateRef.current, { type: 'flight.started', top: maxScroll });
        stateRef.current = next.state;
        setState(next.state);
        el.scrollTop = maxScroll;
    }, [scrollerRef]);

    const applyEffects = useCallback((effects: readonly AutoScrollEffect[]) => {
        for (const eff of effects) {
            switch (eff.type) {
                case 'pin.bottom':
                    pinBottom();
                    break;
                case 'notify.interacted':
                    onInteractedRef.current?.();
                    break;
                case 'settle.start':
                    clearSettleTimer();
                    settleTimerRef.current = window.setTimeout(() => {
                        settleTimerRef.current = null;
                        const tr = transitionAutoScroll(stateRef.current, { type: 'settle.elapsed', attempt: eff.attempt });
                        stateRef.current = tr.state;
                        setState(tr.state);
                    }, AUTO_SCROLL_SETTLE_MS);
                    break;
                case 'settle.stop':
                    clearSettleTimer();
                    break;
            }
        }
    }, [clearSettleTimer, pinBottom]);

    const dispatch = useCallback((event: AutoScrollEvent) => {
        const tr = transitionAutoScroll(stateRef.current, event);
        stateRef.current = tr.state;
        setState(tr.state);
        if (tr.effects.length > 0) applyEffects(tr.effects);
    }, [applyEffects]);

    useEffect(() => {
        attemptRef.current += 1;
        dispatch({ type: 'working.changed', working, attempt: attemptRef.current });
    }, [working, dispatch]);

    useEffect(() => {
        const onSelectionChange = (): void => {
            if (!selectPausesOnSelection(stateRef.current)) return;
            const el = scrollerRef.current;
            if (!el) return;
            const sel = typeof window !== 'undefined' ? window.getSelection() : null;
            if (!sel || sel.isCollapsed) return;
            const anchor = sel.anchorNode;
            if (anchor && el.contains(anchor)) {
                const overflow = el.scrollHeight - el.clientHeight > 1;
                dispatch({ type: 'pause', overflow });
            }
        };
        document.addEventListener('selectionchange', onSelectionChange);
        return () => document.removeEventListener('selectionchange', onSelectionChange);
    }, [scrollerRef, dispatch]);

    useEffect(() => () => {
        clearSettleTimer();
        dispatch({ type: 'disposed' });
    }, [clearSettleTimer, dispatch]);

    const onScroll = useCallback(() => {
        const el = scrollerRef.current;
        if (!el) return;
        const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
        dispatch({
            type: 'scroll',
            overflow: maxScroll > 1,
            scrollTop: el.scrollTop,
            maxScroll,
            threshold: thresholdPx,
        });
    }, [scrollerRef, thresholdPx, dispatch]);

    const scrollToBottom = useCallback((force = true) => {
        dispatch({ type: 'scroll.bottom', force });
    }, [dispatch]);

    const notifyContentResize = useCallback(() => {
        const el = scrollerRef.current;
        if (!el) return;
        dispatch({ type: 'resize', overflow: el.scrollHeight - el.clientHeight > 1 });
    }, [scrollerRef, dispatch]);

    return {
        userScrolled: selectUserScrolled(state),
        overflowAnchor: selectOverflowAnchor(state, 'dynamic'),
        scrollToBottom,
        onScroll,
        notifyContentResize,
    };
}
