/**
 * useFlipList — rows that change order SLIDE to their new place.
 *
 * A list that re-sorts (a filter, a status change, a dismissed toast) used to
 * jump-cut, so the eye lost the row it was following. This is FLIP: the "first"
 * positions are read from the DOM during render — before React commits, the DOM
 * still shows the previous order (the deliberate render-time ref idiom, see
 * docs/engineering/conventions.md) — the "last" positions after commit, and
 * each moved row plays the inverse translate back to zero. Transform only, so
 * the list's layout is never animated.
 *
 * Rows opt in with `data-flip-key`. Positions are offsets inside the list
 * (offsetTop/offsetLeft), so scrolling the container never reads as a move.
 */
import { useLayoutEffect, useRef } from 'react';
import { FLIP_MS, flipDeltas, playMotion, type FlipPositions } from '../utils/motion';

const measure = (container: HTMLElement | null): Map<string, { top: number; left: number }> => {
    const out = new Map<string, { top: number; left: number }>();
    if (!container) return out;
    container.querySelectorAll<HTMLElement>(':scope > [data-flip-key]').forEach(el => {
        const key = el.dataset.flipKey;
        if (key) out.set(key, { top: el.offsetTop, left: el.offsetLeft });
    });
    return out;
};

export const useFlipList = <T extends HTMLElement>(signature: string) => {
    const containerRef = useRef<T | null>(null);
    const lastSignatureRef = useRef(signature);
    const beforeRef = useRef<FlipPositions | null>(null);

    if (lastSignatureRef.current !== signature) {
        lastSignatureRef.current = signature;
        beforeRef.current = measure(containerRef.current);
    }

    useLayoutEffect(() => {
        const before = beforeRef.current;
        beforeRef.current = null;
        const container = containerRef.current;
        if (!before || !container) return;
        const deltas = flipDeltas(before, measure(container));
        // Only rows on screen animate: a 400-row list that re-filters must not
        // start 400 animations nobody can see. Offsets are inside the list
        // when it is the rows' offsetParent (give it `position: relative`).
        const top = container.scrollTop;
        const bottom = top + (container.clientHeight || Number.POSITIVE_INFINITY);
        for (const [key, { dx, dy }] of deltas) {
            const el: HTMLElement | null = container.querySelector<HTMLElement>(`:scope > [data-flip-key="${CSS.escape(key)}"]`);
            if (!el) continue;
            if (el.offsetParent === container && (el.offsetTop + el.offsetHeight < top || el.offsetTop > bottom)) continue;
            playMotion(el, [
                { transform: `translate3d(${dx}px, ${dy}px, 0)` },
                { transform: 'translate3d(0, 0, 0)' },
            ], { duration: FLIP_MS });
        }
    }, [signature]);

    return containerRef;
};
