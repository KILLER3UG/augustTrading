/** Splits a memory file into its dated entries, and the clean-up steps that work on those entries. */

import { maxCharsForTarget, type CuratedMemoryTarget } from '../curatedMemory/curatedFiles';

export interface DreamEntry {
    /** YYYY-MM-DD, or empty for text above the first dated heading. */
    day: string;
    body: string;
}

const DAY_MS = 86_400_000;

/** The heading `formatCuratedEntry` writes. */
const ENTRY_HEADING = /^##\s+\[(\d{4}-\d{2}-\d{2})\]\s*$/;

export const isoDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

export const parseCuratedEntries = (text: string): DreamEntry[] => {
    const entries: DreamEntry[] = [];
    let current: DreamEntry | null = null;
    for (const line of (text || '').split('\n')) {
        const heading = ENTRY_HEADING.exec(line.trim());
        if (heading) {
            current = { day: heading[1], body: '' };
            entries.push(current);
            continue;
        }
        if (!current) {
            if (!line.trim()) continue;
            current = { day: '', body: '' };
            entries.push(current);
        }
        current.body += (current.body ? '\n' : '') + line;
    }
    for (const e of entries) e.body = e.body.trim();
    return entries.filter(e => e.body.length > 0);
};

export const serializeEntries = (entries: DreamEntry[]): string =>
    entries.map(e => (e.day ? `## [${e.day}]\n${e.body}` : e.body)).join('\n\n').trim();

export interface DreamResolvedDate {
    expression: string;
    isoDay: string;
}

/** Relative dates and how many days back each one means. Where a pattern captures a number, `daysAgo` gets it. */
const RELATIVE_DATES: Array<{ pattern: RegExp; daysAgo: (n: number) => number; label: (n: string) => string }> = [
    { pattern: /\byesterday\b/gi, daysAgo: () => 1, label: () => 'yesterday' },
    { pattern: /\btoday\b/gi, daysAgo: () => 0, label: () => 'today' },
    { pattern: /\blast\s+week\b/gi, daysAgo: () => 7, label: () => 'last week' },
    { pattern: /\blast\s+month\b/gi, daysAgo: () => 30, label: () => 'last month' },
    { pattern: /\b(\d{1,3})\s+days?\s+ago\b/gi, daysAgo: n => n, label: n => `${n} days ago` },
    { pattern: /\b(\d{1,2})\s+weeks?\s+ago\b/gi, daysAgo: n => n * 7, label: n => `${n} weeks ago` },
];

/** Replaces words like "yesterday" and "3 days ago" with the date, because they stop being true the next day. */
export const resolveRelativeDates = (
    text: string,
    nowMs: number,
): { text: string; resolved: DreamResolvedDate[] } => {
    const resolved: DreamResolvedDate[] = [];
    let out = text;
    for (const { pattern, daysAgo, label } of RELATIVE_DATES) {
        // For a pattern that captures nothing, the second argument is the position, which `daysAgo` and `label` ignore.
        out = out.replace(pattern, (_match, captured: string) => {
            const day = isoDay(nowMs - daysAgo(Number(captured)) * DAY_MS);
            resolved.push({ expression: label(captured), isoDay: day });
            return day;
        });
    }
    return { text: out, resolved };
};

/** Merges entries that say the same thing, ignoring case, spacing and date. The newest date is kept. */
export const mergeDuplicateEntries = (entries: DreamEntry[]): { entries: DreamEntry[]; removed: number } => {
    const byText = new Map<string, DreamEntry>();
    let removed = 0;
    for (const entry of entries) {
        const key = entry.body.toLowerCase().replace(/\s+/g, ' ').trim();
        const existing = byText.get(key);
        if (!existing) {
            byText.set(key, entry);
            continue;
        }
        removed += 1;
        if (entry.day >= existing.day) {
            byText.set(key, {
                day: entry.day || existing.day,
                body: entry.body.length >= existing.body.length ? entry.body : existing.body,
            });
        }
    }
    return { entries: [...byText.values()], removed };
};

/** Drops whole entries, oldest first, until the file fits its size limit. Text without a date is never dropped. */
export const enforceCuratedCap = (
    entries: DreamEntry[],
    target: CuratedMemoryTarget,
): { entries: DreamEntry[]; dropped: Array<{ day: string; excerpt: string; body: string }> } => {
    const max = maxCharsForTarget(target);
    const dropped: Array<{ day: string; excerpt: string; body: string }> = [];
    const kept = [...entries];
    while (serializeEntries(kept).length > max) {
        const oldest = kept.reduce((best, e, i) =>
            (e.day && (kept[best].day === '' || e.day < kept[best].day) ? i : best), 0);
        const victim = kept[oldest];
        if (!victim || (!victim.day && kept.length === 1)) break;
        dropped.push({ day: victim.day || '(preamble)', excerpt: victim.body.slice(0, 100), body: victim.body });
        kept.splice(oldest, 1);
    }
    return { entries: kept, dropped };
};
