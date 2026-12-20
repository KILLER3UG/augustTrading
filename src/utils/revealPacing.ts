/**
 * revealPacing — how fast streamed text is revealed, pure.
 *
 * `useLetterReveal` owns the timer and the safety rules; this owns the pace:
 * a steady base step, an eased catch-up on a backlog, a snap forward to the
 * end of the word in progress, AND Markdown-safe boundary clamping (ported
 * from OpenCode's `line_reveal.rs`) so streaming never flashes unclosed `**`,
 * backticks, `[label](url`, or dangling heading markers. No DOM, no imports —
 * testable in node.
 */

export const CHARS_PER_TICK = 3;
/** Catch-up rate: the share of the backlog revealed per tick. Low enough that a
 *  provider burst eases in over ~8 frames instead of landing as one block. */
const BACKLOG_SHARE = 0.12;
/** A word is revealed whole when its end is this close: half-words never sit
 *  on screen, so each fading chunk is made of complete words. */
const WORD_SNAP_CHARS = 12;

/**
 * Clamp `candidate` back to the nearest Markdown-safe prefix boundary while
 * streaming (`candidate < text.length`), never retreating below `floor`.
 * Avoids exposing half-typed `**bold`, `` `code ``, `[link](url`, or dangling
 * line-leading `#` / `>` markers mid-chunk.
 */
export const clampMarkdownSafeBoundary = (text: string, candidate: number, floor: number): number => {
    if (candidate >= text.length || candidate <= floor) return candidate;
    let safe = candidate;
    const lineStart = text.lastIndexOf('\n', safe - 1) + 1;
    const currentLine = text.slice(lineStart, safe);

    // Inside a fenced code block (odd number of ``` before lineStart) — pass through.
    const fencesBefore = (text.slice(0, lineStart).match(/```/g) ?? []).length;
    if (fencesBefore % 2 === 1) return safe;

    // 1. Dangling opening fence (` or `` at line start).
    if (/^\s*`{1,2}$/.test(currentLine)) {
        return Math.max(floor, lineStart);
    }

    // 2. Unclosed inline code backtick on the current line.
    const inlineTicks = (currentLine.match(/`/g) ?? []).length;
    if (inlineTicks % 2 === 1) {
        const lastTick = currentLine.lastIndexOf('`');
        if (lastTick >= 0) safe = Math.min(safe, lineStart + lastTick);
    }

    // 3. Incomplete Markdown link `[label](url` or `[label` at tail.
    const sliceAfterTick = text.slice(lineStart, safe);
    const openBracket = sliceAfterTick.lastIndexOf('[');
    if (openBracket >= 0) {
        const afterBracket = sliceAfterTick.slice(openBracket);
        const closedLink = /^\[[^\]]*\]\([^)]*\)/.test(afterBracket);
        const looksInProgressLink = !closedLink && (afterBracket.includes('](') || !afterBracket.includes(']'));
        if (looksInProgressLink && text.slice(lineStart + openBracket, Math.min(text.length, lineStart + openBracket + 120)).includes('](')) {
            safe = Math.min(safe, lineStart + openBracket);
        }
    }

    // 4. Unclosed `**` bold marker on the current line.
    const sliceNow = text.slice(lineStart, safe);
    const boldStars = (sliceNow.match(/\*\*/g) ?? []).length;
    if (boldStars % 2 === 1) {
        const lastBold = sliceNow.lastIndexOf('**');
        if (lastBold >= 0) safe = Math.min(safe, lineStart + lastBold);
    }

    // 5. Dangling single `*` or `#` marker right at the frontier.
    if (safe > floor && (text[safe - 1] === '*' || text[safe - 1] === '_')) {
        const prev = text[safe - 2] ?? ' ';
        if (/\s/.test(prev)) safe -= 1;
    }

    return Math.max(floor, safe);
};

/** The next revealed length, pure: a steady pace, an eased catch-up on a
 *  backlog, snapped forward to the end of the word in progress, and clamped to
 *  a Markdown-safe boundary while more text lies ahead. */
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
    const bounded = Math.min(target, next);
    if (bounded >= target) return target;
    const safe = clampMarkdownSafeBoundary(text, bounded, current);
    // Guarantee forward progress once a huge unclosed span exceeds 48 chars so
    // malformed model output can never stall the reveal cursor.
    if (safe === current && pending > 48) return bounded;
    return safe;
};
