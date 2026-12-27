/**
 * Rows that change their order slide to the new place. The old places are read while drawing, when the page still shows
 * them, and the new ones afterwards (see docs/engineering/conventions.md). Rows need `data-flip-key`.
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
        // Only visible rows move. The list needs `position: relative`, so that places are measured inside it.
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
