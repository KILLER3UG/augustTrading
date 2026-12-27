/**
 * The notebook as a list of topics, each with a name, one line that sums it up, and when it was last changed. Also the
 * words all memory screens share for names and dates.
 *
 * Skills, empty notes and files that August rebuilds itself are not topics.
 */

import type { MemoryFile } from '../../types';
import { isHiddenNote } from './hiddenNote';
import { phtDay, phtDayKey } from '../../utils/timezone';
import { ageMinutes, roundAgoDaysLabel } from '../../utils/relativeTime';

export interface MemoryTopic {
    file: MemoryFile;
    /** The note's first line of plain text. */
    summary: string;
    folderName: string;
}

export const topicSummaryOf = (content: string): string =>
    topicParts(content).summary;

/**
 * Splits a note after its first line of plain text. The summary keeps the whole line, so nothing is missing from the page of
 * the note. A list cuts it short itself.
 */
export const topicParts = (content: string): { summary: string; details: string } => {
    const lines = content.split('\n');
    for (let i = 0; i < lines.length; i += 1) {
        const raw = lines[i].trim();
        if (!raw) continue;
        if (raw.startsWith('#') || raw.startsWith('>') || raw.startsWith('---')) continue;
        const text = raw
            .replace(/^[-*+]\s+/, '')                  // list bullets
            .replace(/^\*\*(.+?)\*\*:?/, '$1')         // bold lead-ins
            .replace(/[*_`]/g, '')                     // inline marks
            .trim();
        if (!text) continue;
        return {
            summary: text,
            details: lines.slice(i + 1).join('\n').trim(),
        };
    }
    return { summary: 'No summary yet — this entry has only headings.', details: lines.join('\n').trim() };
};

const clampLine = (text: string, max = 140): string =>
    text.length > max ? `${text.slice(0, max - 1)}…` : text;

/** Capitals already there stay as they are, and "vlm" does not become "VLM", because that would be a guess. */
const titleWords = (raw: string): string => {
    const words = raw.replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (!words) return '';
    return words
        .split(' ')
        .map(w => (w.length ? w.charAt(0).toUpperCase() + w.slice(1) : w))
        .join(' ');
};

/** The name a reader sees: "Recurring Mistakes" for `recurring-mistakes.md`. The file name stays the identity. */
export const memoryEntryLabel = (name: string): string => {
    const trimmed = (name ?? '').trim();
    if (!trimmed) return 'Untitled';
    const withoutExt = trimmed.replace(/\.(md|markdown)$/i, '');
    return titleWords(withoutExt) || 'Untitled';
};

/** The saved title, or a readable form of the slug when there is none. */
export const memoryEntryTitle = (entry: { slug: string; title?: string }): string => {
    const title = (entry.title ?? '').trim();
    return title || memoryEntryLabel(entry.slug);
};

/** The folder name as a reader sees it. */
export const memorySectionLabel = (folderName: string): string => {
    const trimmed = (folderName ?? '').trim();
    if (!trimmed) return 'Notebook';
    return titleWords(trimmed) || 'Notebook';
};

const isSkillFile = (file: MemoryFile, folderNamesById: Map<string, string>): boolean =>
    folderNamesById.get(file.folderId) === 'skills';

/** Newest first. The caller passes the notebook in. */
export const memoryTopicsFromStore = (
    files: MemoryFile[],
    folders: Array<{ id: string; name: string }>,
): MemoryTopic[] => {
    const folderNamesById = new Map(folders.map(f => [f.id, f.name]));
    return files
        // A note that is switched off is left out too, because this list also goes to the model.
        .filter(file => file.enabled !== false && !file.autoManaged && !isSkillFile(file, folderNamesById))
        .filter(file => file.content.trim().length > 0)
        .map(file => ({
            file,
            summary: clampLine(topicSummaryOf(file.content)),
            folderName: folderNamesById.get(file.folderId) ?? 'notebook',
        }))
        .sort((a, b) => (memoryTimestamp(b.file.updatedAt) ?? 0) - (memoryTimestamp(a.file.updatedAt) ?? 0));
};

/** Milliseconds, also when a restored notebook holds the date as text. Null when there is none. */
const memoryTimestamp = (at: number | string | undefined | null): number | null => {
    if (at === undefined || at === null || at === '') return null;
    if (typeof at === 'number') return Number.isFinite(at) ? at : null;
    const parsed = Date.parse(at);
    return Number.isFinite(parsed) ? parsed : null;
};

/** "now", "45m ago", "6h ago" or "8d ago". Every memory screen uses this one, so they agree. */
export const relativeElapsed = (at: number | undefined | null, now = Date.now()): string =>
    at ? (roundAgoDaysLabel(ageMinutes(at, now)) || 'now') : '';

/** The number of the day in the trader's time zone, so a late evening does not count as two days. */
const dayIndex = (ms: number): number =>
    Math.floor(Date.parse(`${phtDayKey(ms)}T00:00:00Z`) / 86_400_000);

export const memoryUpdatedLabel = (at: number | string | undefined | null, now = Date.now()): string => {
    const ms = memoryTimestamp(at);
    if (ms === null || ms === 0) return 'Updated unknown';
    const days = dayIndex(now) - dayIndex(ms);
    if (days <= 0) return 'Updated today';
    if (days < 7) return `Updated ${days} day${days === 1 ? '' : 's'} ago`;
    return `Updated ${phtDay(ms)}`;
};

/**
 * The topics as a short list for the prompt. The model opens a note with a tool when it needs one. Private notes are left
 * out. Empty when there are no topics.
 */
export const buildNotebookTopicsIndex = (
    files: MemoryFile[],
    folders: Array<{ id: string; name: string }>,
    maxLines = 12,
): string => {
    const topics = memoryTopicsFromStore(files.filter(f => !isHiddenNote(f.content)), folders);
    if (topics.length === 0) return '';
    const shown = topics.slice(0, maxLines);
    const lines = shown.map(t => {
        const slug = t.file.name.replace(/\.md$/i, '');
        const summary = t.summary.length > 150 ? `${t.summary.slice(0, 149)}…` : t.summary;
        return `- ${slug} (${t.folderName}) — ${summary}`;
    });
    const dropped = topics.length - shown.length;
    return [
        `## Notebook topics — ${topics.length} subject${topics.length === 1 ? '' : 's'}. One line each; the full note is one recall/get_notebook_map away.`,
        ...lines,
        dropped > 0 ? `…and ${dropped} more — get_notebook_map lists every file.` : '',
    ].filter(Boolean).join('\n');
};
