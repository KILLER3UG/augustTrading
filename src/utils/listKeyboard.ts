/**
 * Which row the arrow keys, Home and End move to in a list. It stops at the ends. Null for other keys, which the caller
 * handles.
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
