/**
 * motion — the ONE gate for motion played from script.
 *
 * CSS motion is silenced by the `prefers-reduced-motion` media query and by
 * `body.motion-reduced` (Settings → Analysis, written by services/desk/idleMotion).
 * A Web Animations call bypasses both, so every scripted animation goes
 * through `playMotion`, which checks both first. Only transform and opacity
 * are ever passed in (DESIGN.md › Motion law).
 */

/** The shared curve, as a string the Web Animations API accepts. Mirrors
 *  `--ease-out-quart` in src/index.css. */
export const MOTION_EASE_OUT = 'cubic-bezier(0.22, 1, 0.36, 1)';

/** FLIP slide duration — a re-rank or a reflow, inside the 150–220ms band. */
export const FLIP_MS = 180;

export const motionAllowed = (): boolean => {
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

/** The FLIP "invert" step, pure: for every key present in both snapshots, the
 *  translate that puts the item back where it WAS. Items that did not move
 *  (under a pixel), are new, or left are omitted; a jump larger than
 *  `maxDistance` is a re-layout rather than a re-rank and is omitted too. */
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
