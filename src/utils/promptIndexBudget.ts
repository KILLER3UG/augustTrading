/**
 * How many lines the lists of skills and memories may have in a prompt. From 131k tokens on there is no limit, because
 * the model needs the list to know what it can read. Smaller models get fewer lines.
 */

import { DEFAULT_CONTEXT_WINDOW_TOKENS } from './contextWindow';

/** The smallest window this app designs for (owner ruling, 2026-11-10). */
const ASSUMED_MIN_CONTEXT_WINDOW_TOKENS = 131_000;

/** `slice(-N)` with this number returns the whole list. */
export const UNBOUNDED_INDEX_LINES = Number.MAX_SAFE_INTEGER;

interface IndexBudget {
    /** Skills catalogue lines (L0). */
    skills: number;
    /** Profile-memory index lines. */
    memory: number;
    /** Notebook topics index lines. */
    topics: number;
    /** Goal environments (a goal is the seat's work context). */
    goals: number;
}

/** Everything the seat can afford to be told about, with no line cap. */
const UNBOUNDED: IndexBudget = {
    skills: UNBOUNDED_INDEX_LINES,
    memory: UNBOUNDED_INDEX_LINES,
    topics: UNBOUNDED_INDEX_LINES,
    goals: UNBOUNDED_INDEX_LINES,
};

/** The limits for a model with this many tokens. */
export const indexBudgetFor = (windowTokens: number): IndexBudget => {
    const w = Number.isFinite(windowTokens) ? Math.max(0, windowTokens) : DEFAULT_CONTEXT_WINDOW_TOKENS;
    if (w >= ASSUMED_MIN_CONTEXT_WINDOW_TOKENS) return UNBOUNDED;
    // One line per 1,400 tokens, but at least 8, so that a small model also knows its memories and skills.
    const lines = Math.max(8, Math.floor(w / 1_400));
    return { skills: lines, memory: lines, topics: Math.max(4, Math.floor(lines / 2)), goals: Math.max(2, Math.floor(lines / 5)) };
};
