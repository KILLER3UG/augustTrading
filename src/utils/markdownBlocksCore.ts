/**
 * Splits growing markdown into finished blocks and the part that still grows, so that only the last part is drawn
 * again.
 */

interface MarkdownBlocksSplit {
    /** Finished blocks. */
    stableBlocks: string[];
    /** The block that still grows. Empty after a blank line. */
    activeTail: string;
}

export interface StreamFadeChunk {
    /** 0 is the text that has finished fading in. */
    id: number;
    text: string;
    /** In milliseconds. */
    createdAt: number;
}

const FENCE_OPEN_RE = /^[ \t]{0,3}(`{3,}|~{3,})/;
const BLOCK_SYNTAX_RE = /(?:^|\n)[ \t]{0,3}(?:#{1,6}\s|[-*+]\s|\d+\.\s|>\s?|```|~~~|\|)/;
const INLINE_SYNTAX_RE = /[*_`[\]\\<$]/;

const isClosingFenceLine = (line: string, char: string, minLen: number): boolean => {
    const trimmed = line.trim();
    if (trimmed.length < minLen) return false;
    for (let i = 0; i < trimmed.length; i += 1) {
        if (trimmed[i] !== char) return false;
    }
    return true;
};

const isListLine = (line: string): boolean => {
    let i = 0;
    while (i < line.length && (line[i] === ' ' || line[i] === '\t')) i += 1;
    if (i >= line.length) return false;
    const ch = line[i];
    if ((ch === '-' || ch === '*' || ch === '+') && line[i + 1] === ' ') return true;
    if (ch >= '0' && ch <= '9') {
        let j = i;
        while (j < line.length && line[j] >= '0' && line[j] <= '9') j += 1;
        if (j > i && (line[j] === '.' || line[j] === ')') && line[j + 1] === ' ') return true;
    }
    return false;
};

const isBlockquoteLine = (line: string): boolean => {
    let i = 0;
    while (i < line.length && (line[i] === ' ' || line[i] === '\t')) i += 1;
    return line[i] === '>';
};

const isTableLine = (line: string): boolean => {
    const t = line.trim();
    return t.length > 0 && t.includes('|');
};

/**
 * An open code block stays in `activeTail`. Tables, lists and quotes stay whole until a blank line that isn't followed
 * by more of the same.
 */
export const splitStableMarkdownBlocks = (markdown: string): MarkdownBlocksSplit => {
    if (!markdown) return { stableBlocks: [], activeTail: '' };

    const lines = markdown.split('\n');
    const stableBlocks: string[] = [];
    let current: string[] = [];
    let fence: { char: string; len: number } | null = null;
    let inTable = false;

    for (let idx = 0; idx < lines.length; idx += 1) {
        const line = lines[idx];
        const trimmed = line.trim();

        if (fence) {
            current.push(line);
            if (isClosingFenceLine(line, fence.char, fence.len)) {
                fence = null;
            }
            continue;
        }

        const fenceMatch = FENCE_OPEN_RE.exec(line);
        if (fenceMatch) {
            const marker = fenceMatch[1];
            // A code block can start without a blank line.
            if (current.length > 0) {
                stableBlocks.push(current.join('\n'));
                current = [];
                inTable = false;
            }
            fence = { char: marker[0], len: marker.length };
            current.push(line);
            continue;
        }

        if (trimmed === '') {
            if (current.length === 0) continue;

            // A list or quote may go on after a blank line.
            let nextIdx = idx + 1;
            while (nextIdx < lines.length && lines[nextIdx].trim() === '') nextIdx += 1;
            const nextLine = nextIdx < lines.length ? lines[nextIdx] : null;
            const lastLine = current[current.length - 1];

            if (nextLine !== null) {
                const keepListTogether = isListLine(lastLine) && isListLine(nextLine);
                const keepQuoteTogether = isBlockquoteLine(lastLine) && isBlockquoteLine(nextLine);
                if (keepListTogether || keepQuoteTogether) {
                    current.push(line);
                    continue;
                }
            }

            stableBlocks.push(current.join('\n'));
            current = [];
            inTable = false;
            continue;
        }

        if (inTable && !isTableLine(line)) {
            // A table can end without a blank line.
            stableBlocks.push(current.join('\n'));
            current = [line];
            inTable = false;
            continue;
        }

        if (current.length === 0 && isTableLine(line)) {
            inTable = true;
        }
        current.push(line);
    }

    return {
        stableBlocks,
        activeTail: current.join('\n'),
    };
};

/** Whether the block is plain text that needs no markdown yet. */
export const canRenderPlainStreamingProse = (block: string): boolean => {
    if (!block) return false;
    return !BLOCK_SYNTAX_RE.test(block) && !INLINE_SYNTAX_RE.test(block);
};

/**
 * How many characters two texts share from the start. When markdown marks are removed during a stream, only the text
 * after the change is drawn again.
 */
export const commonPrefixLength = (a: string, b: string): number => {
    const n = Math.min(a.length, b.length);
    let i = 0;
    while (i < n && a.charCodeAt(i) === b.charCodeAt(i)) i += 1;
    return i;
};

/**
 * Adds new text as pieces that fade in. Pieces within `windowMs` become one, and above `maxChunks` the oldest join the
 * finished text. Text that is already on screen never fades in again. A different text starts over.
 */
export const appendStreamChunk = (
    chunks: readonly StreamFadeChunk[],
    fullText: string,
    nowMs: number,
    windowMs = 60,
    maxChunks = 8,
): StreamFadeChunk[] => {
    if (!fullText) return [];

    const cap = Math.max(2, maxChunks);
    const prevJoined = chunks.length === 0 ? '' : chunks.map(c => c.text).join('');

    if (fullText === prevJoined) {
        return chunks as StreamFadeChunk[];
    }

    if (chunks.length === 0 || !fullText.startsWith(prevJoined)) {
        const nextId = chunks.length > 0 ? Math.max(1, chunks[chunks.length - 1].id + 1) : 1;
        // A shared start means the same text was edited, so that part stays.
        const kept = chunks.length > 0 ? commonPrefixLength(prevJoined, fullText) : 0;
        if (kept > 0) {
            const rest = fullText.slice(kept);
            return rest
                ? [{ id: 0, text: fullText.slice(0, kept), createdAt: nowMs }, { id: nextId, text: rest, createdAt: nowMs }]
                : [{ id: 0, text: fullText, createdAt: nowMs }];
        }
        return [{ id: nextId, text: fullText, createdAt: nowMs }];
    }

    const delta = fullText.slice(prevJoined.length);
    if (!delta) return chunks as StreamFadeChunk[];

    const out = chunks.slice();
    const last = out[out.length - 1];

    // Never into the finished text.
    if (last && last.id !== 0 && nowMs - last.createdAt < windowMs) {
        out[out.length - 1] = {
            id: last.id,
            text: last.text + delta,
            createdAt: last.createdAt,
        };
        return out;
    }

    const nextId = Math.max(1, (last?.id ?? 0) + 1);
    out.push({ id: nextId, text: delta, createdAt: nowMs });

    // Keeps the number of elements on the page small.
    if (out.length > cap) {
        const overflowCount = out.length - cap;
        let folded = '';
        let firstCreated = out[0].createdAt;
        if (out[0].id === 0) {
            folded = out[0].text;
            for (let i = 1; i <= overflowCount; i += 1) {
                folded += out[i].text;
            }
            return [{ id: 0, text: folded, createdAt: firstCreated }, ...out.slice(overflowCount + 1)];
        }
        firstCreated = out[0].createdAt;
        for (let i = 0; i <= overflowCount; i += 1) {
            folded += out[i].text;
        }
        return [{ id: 0, text: folded, createdAt: firstCreated }, ...out.slice(overflowCount + 1)];
    }

    return out;
};
