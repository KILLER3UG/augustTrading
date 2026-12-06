/**
 * revealPacing — how fast streamed text is revealed, pure.
 *
 * `useLetterReveal` owns the timer and the safety rules; this owns the pace:
 * a steady base step, an eased catch-up on a backlog, and a snap forward to
 * the end of the word in progress so half-words never sit on screen and each
 * fading chunk is made of whole words. No DOM, no imports — testable in node.
 */

export const CHARS_PER_TICK = 3;
/** Catch-up rate: the share of the backlog revealed per tick. Low enough that a
 *  provider burst eases in over ~8 frames instead of landing as one block. */
const BACKLOG_SHARE = 0.12;
/** A word is revealed whole when its end is this close: half-words never sit
 *  on screen, so each fading chunk is made of complete words. */
const WORD_SNAP_CHARS = 12;

/** The next revealed length, pure: a steady pace, an eased catch-up on a
 *  backlog, and snapped forward to the end of the word in progress. */
export const nextRevealLength = (current: number, text: string): number => {
    const target = text.length;
    if (current >= target) return target;
    const pending = target - current;
    let next = Math.min(target, current + Math.max(CHARS_PER_TICK, Math.ceil(pending * BACKLOG_SHARE)));
    if (next < target && !/\s/.test(text[next - 1] ?? ' ')) {
        const rest = text.slice(next, next + WORD_SNAP_CHARS + 1);
        const gap = rest.search(/\s/);
        if (gap >= 0) next += gap;
    }
    return Math.min(target, next);
};
