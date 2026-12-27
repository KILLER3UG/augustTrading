/**
 * The two short memory files August writes for itself:
 *
 *   USER.md    lasting facts about the trader: risk limits, favourite pairs and sessions, style, personal rules.
 *   MEMORY.md  lasting corrections to how August works, tool quirks and reminders.
 *
 * Lessons about the market are not kept here: the desk review writes those from graded trades (`deskReview`).
 * The longer list of facts, which has no size limit, is in `facts/`.
 *
 * Both files are hints and never the current state of the market.
 */

export const USER_MD_MAX_CHARS = 1_500;
export const MEMORY_MD_MAX_CHARS = 2_500;

export type CuratedMemoryTarget = 'user' | 'memory';

export const maxCharsForTarget = (target: CuratedMemoryTarget): number =>
    target === 'user' ? USER_MD_MAX_CHARS : MEMORY_MD_MAX_CHARS;

export const targetLabel = (target: CuratedMemoryTarget): string =>
    target === 'user' ? 'USER.md' : 'MEMORY.md';

/** The UTC day, YYYY-MM-DD. */
export const isoDayStamp = (nowMs: number = Date.now()): string =>
    new Date(nowMs).toISOString().slice(0, 10);

/** One entry as it is saved. `parseCuratedEntries` in `memoryDream/` reads this shape back. */
export const formatCuratedEntry = (content: string, nowMs: number = Date.now()): string =>
    `## [${isoDayStamp(nowMs)}]\n${content.trim()}`;

/** Removes the extra blank lines an edit can leave behind. */
export const tidy = (text: string): string =>
    text.replace(/\n{3,}/g, '\n\n').replace(/^\n+/, '').replace(/\s+$/, '');
