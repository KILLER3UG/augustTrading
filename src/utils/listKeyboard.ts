/**
 * listKeyboard — the ONE cursor rule for keyboard-driven picker lists, the
 * contract `ModelMenu` set: ArrowDown / ArrowUp step (clamped, no wrap),
 * Home / End jump to the ends. Anything else returns null so the caller
 * keeps its own handling (Enter selects, Escape closes with
 * `stopPropagation()` so a picker never aborts the turn or closes a parent).
 *
 * Pure: no React, no DOM.
 */
export const listCursorFor = (key: string, cursor: number, length: number): number | null => {
    if (length <= 0) return null;
    const last = length - 1;
    const at = Math.min(Math.max(cursor, 0), last);
    switch (key) {
        case 'ArrowDown': return Math.min(at + 1, last);
        case 'ArrowUp': return Math.max(at - 1, 0);
        case 'Home': return 0;
        case 'End': return last;
        default: return null;
    }
};
