/**
 * Keeps the entries a clean-up removed, in `profile/memory-history.md`, for the trader to read. No model reads or
 * writes this file: an entry the trade record proved wrong must not come back as a belief.
 */

import type { DreamCoreResult } from './consolidateMemory';
import { createMemoryFileUnlocked, updateMemoryFileUnlocked } from '../notebook/notebookFiles';
import { getMemoryFiles } from '../notebook/notebookState';
import { withSilentMemoryPersist } from '../notebook/saveNotebook';

export const MEMORY_HISTORY_FILE_NAME = 'memory-history.md';
/** Room for about 40 busy runs. The notebook has a size limit of its own, and history must not fill it. */
export const MEMORY_HISTORY_MAX_CHARS = 40_000;

const HEADER = '# Memory history';
const PREAMBLE = '> Lines the memory consolidation (Dream) removed from USER.md / MEMORY.md, newest first. '
    + 'Kept for you to read — no model reads this file, and nothing here is a current belief.';

const FILE_LABEL: Record<'user' | 'memory', string> = { user: 'USER.md', memory: 'MEMORY.md' };

const quote = (body: string): string =>
    body.trim().split(/\r?\n/).map(l => `  > ${l}`).join('\n');

/** The section for one run. Empty when the run removed nothing. */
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

/** Puts `section` on top. When the file is too long, the oldest sections go and the file says how many. */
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
    // The new section always stays, however long it is.
    while (sections.length > 1 && render().length > maxChars) {
        sections.pop();
        rolled += 1;
    }
    return render();
};

/** Saves one run's section. An error is returned, not thrown, so the clean-up can report it. */
export const appendMemoryHistory = async (
    section: string,
    username: string,
): Promise<{ ok: true } | { ok: false; error: string }> => {
    if (!section.trim()) return { ok: true };
    try {
        const folder = getMemoryFiles().folders.find(f => f.name === 'profile');
        if (!folder) return { ok: false, error: 'the notebook has no profile folder' };
        // Silent, so that this does not start a review of the notebook.
        await withSilentMemoryPersist(async () => {
            const existing = getMemoryFiles().files.find(f => f.folderId === folder.id && f.name === MEMORY_HISTORY_FILE_NAME);
            const content = mergeMemoryHistory(existing?.content ?? '', section);
            if (existing) {
                await updateMemoryFileUnlocked(existing.id, { content, enabled: false }, username);
            } else {
                // A new file starts enabled, which would put it in prompts, so it is switched off right away.
                const created = await createMemoryFileUnlocked(folder.id, MEMORY_HISTORY_FILE_NAME, content, username, true);
                await updateMemoryFileUnlocked(created.id, { enabled: false }, username);
            }
        });
        return { ok: true };
    } catch (e) {
        return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
};
