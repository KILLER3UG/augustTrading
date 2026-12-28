/** What was cut from a chat, and the line about it for the trader. */

export interface CompactAction {
    kind: 'image-prune' | 'tool-payload' | 'assistant-text' | 'turn-drop';
    /** Where the message was at that moment. Dropping a turn moves the ones after it. */
    index: number;
    /** The tool, for its result. */
    name?: string;
    /** Characters kept, and how many there were. For a whole turn and for images, tokens. */
    kept: number;
    total: number;
}

/** `640k`, `1.2M`. */
const shortCount = (n: number): string => {
    if (n >= 1_000_000) return `${Math.round(n / 100_000) / 10}M`;
    return n >= 1_000 ? `${Math.round(n / 1_000)}k` : String(n);
};

const whatWasCut = (actions: readonly CompactAction[], before: number, after: number): string => {
    if (actions.length === 0) return '';
    const count = (kind: CompactAction['kind'], one: string, many: string): string => {
        const n = actions.filter(a => a.kind === kind).length;
        return n > 0 ? `${n} ${n === 1 ? one : many}` : '';
    };
    const parts = [
        count('tool-payload', 'old tool result', 'old tool results'),
        count('turn-drop', 'older turn', 'older turns'),
        count('assistant-text', 'earlier reply', 'earlier replies'),
        count('image-prune', 'older chart snapshot', 'older chart snapshots'),
    ].filter(Boolean);
    return `Compacted ${parts.join(', ')} · ${shortCount(before)} → ${shortCount(after)} estimated tokens`;
};

/** When the chat still doesn't fit, the trader can act on this message, but not on the provider's error. */
export const compactNotice = (
    actions: readonly CompactAction[], before: number, after: number, ceiling: number,
): string => {
    const over = after - ceiling;
    const full = over > 0
        ? `CONTEXT FULL: even after compaction this request is ${over.toLocaleString()} estimated tokens over a ${ceiling.toLocaleString()}-token ceiling, so the oldest of it cannot be sent at all. `
        : '';
    return full + whatWasCut(actions, before, after);
};
