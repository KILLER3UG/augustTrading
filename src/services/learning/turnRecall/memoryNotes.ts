/** Cuts MEMORY.md into single notes. */

const ENTRY_HEAD_RE = /^##\s+\[(\d{4}-\d{2}-\d{2})\]\s*$/;
const BULLET_LINE_RE = /^\s*[-*]\s+(.+)$/;

export interface MemoryNote {
    id: string;
    /** The date in the heading above it. Empty for a note without one. */
    day: string;
    body: string;
}

/** The lines under each "## [date]" heading. */
const splitByDay = (memoryMd: string): Array<{ day: string; lines: string[] }> => {
    const raw = (memoryMd || '').trim();
    if (!raw) return [];
    const lines = raw.split(/\r?\n/);
    const blocks: Array<{ day: string; lines: string[] }> = [];
    let current: { day: string; lines: string[] } | null = null;
    for (const line of lines) {
        const m = ENTRY_HEAD_RE.exec(line.trim());
        if (m) {
            current = { day: m[1], lines: [] };
            blocks.push(current);
            continue;
        }
        if (!current) {
            if (!line.trim()) continue;
            current = { day: '', lines: [] };
            blocks.push(current);
        }
        current.lines.push(line);
    }
    return blocks;
};

/** One note per bullet or paragraph. An indented line belongs to the bullet above it. */
const splitNotes = (lines: readonly string[]): string[] => {
    const chunks: string[] = [];
    let current = '';
    let inBullet = false;
    for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) {
            if (current.trim()) {
                chunks.push(current.trim());
                current = '';
                inBullet = false;
            }
            continue;
        }
        const bullet = BULLET_LINE_RE.exec(line);
        if (bullet) {
            if (current.trim()) chunks.push(current.trim());
            current = bullet[1].trim();
            inBullet = true;
        } else if (inBullet && /^\s+/.test(line)) {
            current += ` ${trimmed}`;
        } else if (!inBullet && current) {
            current += ` ${trimmed}`;
        } else {
            if (current.trim()) chunks.push(current.trim());
            current = trimmed;
            inBullet = false;
        }
    }
    if (current.trim()) chunks.push(current.trim());
    return chunks;
};

export const readMemoryNotes = (memoryMd: string): MemoryNote[] =>
    splitByDay(memoryMd).flatMap(({ day, lines }, dayIdx) =>
        splitNotes(lines).map((body, noteIdx) => ({ id: `memory:${day || 'preamble'}:${dayIdx}:${noteIdx}`, day, body })));
