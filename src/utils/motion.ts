/**
 * Plays animations from code, unless the system or the setting in August wants less motion. Animations from code would
 * ignore both, so always use `playMotion`. Only `transform` and `opacity` (DESIGN.md).
 */

/** The shared curve, as a string the Web Animations API accepts. Mirrors
 *  `--ease-out-quart` in src/index.css. */
const MOTION_EASE_OUT = 'cubic-bezier(0.22, 1, 0.36, 1)';

/** FLIP slide duration — a re-rank or a reflow, inside the 150–220ms band. */
export const FLIP_MS = 180;

const motionAllowed = (): boolean => {
    if (typeof window === 'undefined') return false;
    if (typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return false;
    if (typeof document !== 'undefined' && document.body?.classList.contains('motion-reduced')) return false;
    return true;
};

export const playMotion = (
    el: Element | null | undefined,
    keyframes: Keyframe[],
    options: KeyframeAnimationOptions,
): Animation | null => {
    if (!el || typeof (el as HTMLElement).animate !== 'function' || !motionAllowed()) return null;
    return (el as HTMLElement).animate(keyframes, { easing: MOTION_EASE_OUT, ...options });
};

/** One item's offset inside its list, by key. */
export type FlipPositions = ReadonlyMap<string, { top: number; left: number }>;

/**
 * How far each item must be moved back to be where it was. Left out are items that didn't move, are new, or moved more
 * than `maxDistance`.
 */
export const flipDeltas = (
    before: FlipPositions,
    after: FlipPositions,
    maxDistance = 2000,
): Map<string, { dx: number; dy: number }> => {
    const out = new Map<string, { dx: number; dy: number }>();
    for (const [key, next] of after) {
        const prev = before.get(key);
        if (!prev) continue;
        const dx = prev.left - next.left;
        const dy = prev.top - next.top;
        if (Math.abs(dx) < 1 && Math.abs(dy) < 1) continue;
        if (Math.abs(dx) > maxDistance || Math.abs(dy) > maxDistance) continue;
        out.set(key, { dx, dy });
    }
    return out;
};
