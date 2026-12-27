/**
 * memoryHistory — where a removed memory line goes instead of vanishing.
 *
 * The Dream (`memoryDream.ts`) keeps USER.md and MEMORY.md small: it removes
 * entries the settled ledger contradicts and drops the oldest entries to fit
 * the caps. Before this file, those lines survived only in the LAST run's undo
 * snapshot, so "we believed X until the record disproved it" was gone after
 * the next pass. Claude's memory review moves outdated lines under a History
 * heading; August does the same, in a file of its own:
 *
 *   profile/memory-history.md
 *
 * Three rules, the same ones `profile/suggestions.md` lives by:
 *   - OUTSIDE THE CAPS. History is not part of the curated files, so keeping it
 *     never pushes a live belief out.
 *   - OUTSIDE RETRIEVAL. Written `enabled: false`, listed in `SKIP_INDEX_DUMP`
 *     and in the harness-regenerated set: no prompt reads it and no model tool
 *     may write it. A contradicted belief fed back to the seat would undo the
 *     contradiction check that removed it. Its reader is the trader.
 *   - APPEND, NEWEST FIRST, BOUNDED. One `## <ISO time>` section per run. Past
 *     `MEMORY_HISTORY_MAX_CHARS` the OLDEST whole sections roll off and the
 *     file's header says how many — a bound that is stated, not a silent trim.
 *
 * The formatter is pure; `appendMemoryHistory` is the one writer.
 */

import type { DreamCoreResult } from './memoryDream';
import { createMemoryFileUnlocked, updateMemoryFileUnlocked } from './notebook/notebookFiles';
import { getMemoryFiles } from './notebook/notebookState';
import { withSilentMemoryPersist } from './notebook/saveNotebook';

export const MEMORY_HISTORY_FILE_NAME = 'memory-history.md';
/** About 40 runs of a busy Dream. A notebook blob has a byte ceiling; history
 *  must not be the thing that fills it. */
export const MEMORY_HISTORY_MAX_CHARS = 40_000;

const HEADER = '# Memory history';
const PREAMBLE = '> Lines the memory consolidation (Dream) removed from USER.md / MEMORY.md, newest first. '
    + 'Kept for you to read — no model reads this file, and nothing here is a current belief.';

const FILE_LABEL: Record<'user' | 'memory', string> = { user: 'USER.md', memory: 'MEMORY.md' };

const quote = (body: string): string =>
    body.trim().split(/\r?\n/).map(l => `  > ${l}`).join('\n');

/** One run's section, or '' when the run removed nothing. */
export const formatDreamHistorySection = (
    core: Pick<DreamCoreResult, 'entriesRemoved' | 'capDropped'>,
    nowMs: number,
): string => {
    const lines: string[] = [];
    for (const r of core.entriesRemoved) {
        lines.push(`- **Contradicted by the record** · ${FILE_LABEL[r.target]}${r.day ? ` · entry of ${r.day}` : ''} — ${r.reason}`);
        lines.push(quote(r.body || r.excerpt));
    }
    for (const d of core.capDropped) {
        lines.push(`- **Oldest entry, removed to fit the size limit** · ${FILE_LABEL[d.target]} · entry of ${d.day}`);
        lines.push(quote(d.body || d.excerpt));
    }
    if (lines.length === 0) return '';
    return `## ${new Date(nowMs).toISOString()}\n${lines.join('\n')}`;
};

const SECTION_SPLIT = /\n(?=## \d{4}-\d{2}-\d{2}T)/;
const ROLLED_RE = /^> (\d+) older run\(s\) rolled off/m;

/** Put `section` on top of the existing file and enforce the bound by whole
 *  sections, oldest first. Pure, so the bound is testable without a store. */
export const mergeMemoryHistory = (existing: string, section: string, maxChars = MEMORY_HISTORY_MAX_CHARS): string => {
    const prevRolled = Number(ROLLED_RE.exec(existing)?.[1] ?? 0);
    const bodyStart = existing.search(/^## \d{4}-\d{2}-\d{2}T/m);
    const priorSections = bodyStart >= 0
        ? existing.slice(bodyStart).split(SECTION_SPLIT).map(s => s.trim()).filter(Boolean)
        : [];
    const sections = [section.trim(), ...priorSections];
    let rolled = prevRolled;
    const render = (): string => [
        HEADER,
        PREAMBLE,
        ...(rolled > 0 ? [`> ${rolled} older run(s) rolled off to keep this file under ${maxChars.toLocaleString('en-US')} characters.`] : []),
        '',
        sections.join('\n\n'),
    ].join('\n').trim() + '\n';
    // Never roll off the section being written — one huge run still lands.
    while (sections.length > 1 && render().length > maxChars) {
        sections.pop();
        rolled += 1;
    }
    return render();
};

/** Append one run's section to `profile/memory-history.md`. The notebook's own
 *  persist path records a refused write (`getNotebookWriteFailure`); this
 *  returns the error too so the Dream's receipt can say it. */
export const appendMemoryHistory = async (
    section: string,
    username: string,
): Promise<{ ok: true } | { ok: false; error: string }> => {
    if (!section.trim()) return { ok: true };
    try {
        const folder = getMemoryFiles().folders.find(f => f.name === 'profile');
        if (!folder) return { ok: false, error: 'the notebook has no profile folder' };
        // Silent: writing history must not wake the notebook review that
        // watches for changes — this file is not a belief to review.
        await withSilentMemoryPersist(async () => {
            const existing = getMemoryFiles().files.find(f => f.folderId === folder.id && f.name === MEMORY_HISTORY_FILE_NAME);
            const content = mergeMemoryHistory(existing?.content ?? '', section);
            if (existing) {
                await updateMemoryFileUnlocked(existing.id, { content, enabled: false }, username);
            } else {
                // `enabled: false` on the create too: a fresh file defaults to
                // enabled and would start injecting before the update lands.
                const created = await createMemoryFileUnlocked(folder.id, MEMORY_HISTORY_FILE_NAME, content, username, true);
                await updateMemoryFileUnlocked(created.id, { enabled: false }, username);
            }
        });
        return { ok: true };
    } catch (e) {
        return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
};
