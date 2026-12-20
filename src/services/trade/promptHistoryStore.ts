/**
 * promptHistoryStore — shell-style ↑/↓ composer prompt history with unsent
 * draft preservation and failed-send pruning (ported from OpenCode's
 * `features/composer-input/src/prompt_history.rs`).
 */

const STORAGE_KEY = 'august.composer.promptHistory.v1';
const MAX_ENTRIES = 80;
const MAX_PROMPT_CHARS = 4_000;

export interface PromptHistoryCursor {
    /** -1 = editing live unsent draft; 0..n-1 = index from newest to oldest. */
    readonly index: number;
    readonly savedDraft: string;
}

export const IDLE_HISTORY_CURSOR: PromptHistoryCursor = Object.freeze({ index: -1, savedDraft: '' });

let cache: string[] | null = null;

const readAll = (): string[] => {
    if (cache) return cache;
    try {
        if (typeof localStorage === 'undefined') {
            cache = [];
            return cache;
        }
        const raw = localStorage.getItem(STORAGE_KEY);
        if (!raw) {
            cache = [];
            return cache;
        }
        const parsed = JSON.parse(raw);
        cache = Array.isArray(parsed)
            ? parsed.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).slice(0, MAX_ENTRIES)
            : [];
    } catch {
        cache = [];
    }
    return cache;
};

const writeAll = (items: string[]): void => {
    cache = items.slice(0, MAX_ENTRIES);
    try {
        if (typeof localStorage !== 'undefined') {
            localStorage.setItem(STORAGE_KEY, JSON.stringify(cache));
        }
    } catch {
        // Quota failures are non-fatal for prompt history.
    }
};

export function getPromptHistory(): readonly string[] {
    return readAll();
}

/** Record a sent prompt at the top of history (deduplicates consecutive duplicates). */
export function recordPromptHistory(rawPrompt: string): void {
    const clean = rawPrompt.trim().slice(0, MAX_PROMPT_CHARS);
    if (!clean) return;
    const prev = readAll();
    if (prev[0] === clean) return;
    const next = [clean, ...prev.filter(item => item !== clean)].slice(0, MAX_ENTRIES);
    writeAll(next);
}

/** Prune a prompt whose send failed and bounced back into the composer. */
export function removePromptHistory(rawPrompt: string): void {
    const clean = rawPrompt.trim().slice(0, MAX_PROMPT_CHARS);
    if (!clean) return;
    const prev = readAll();
    const idx = prev.indexOf(clean);
    if (idx < 0) return;
    const next = prev.slice();
    next.splice(idx, 1);
    writeAll(next);
}

/** Pure step function for ↑ / ↓ recall with unsent draft preservation. */
export function stepPromptHistory(
    direction: 'up' | 'down',
    cursor: PromptHistoryCursor,
    currentDraft: string,
    entries: readonly string[],
): { readonly cursor: PromptHistoryCursor; readonly text: string } | null {
    if (entries.length === 0) return null;

    if (direction === 'up') {
        if (cursor.index === -1) {
            return {
                cursor: { index: 0, savedDraft: currentDraft },
                text: entries[0],
            };
        }
        const nextIdx = Math.min(entries.length - 1, cursor.index + 1);
        if (nextIdx === cursor.index) return null;
        return {
            cursor: { ...cursor, index: nextIdx },
            text: entries[nextIdx],
        };
    }

    // direction === 'down'
    if (cursor.index === -1) return null;
    if (cursor.index === 0) {
        return {
            cursor: IDLE_HISTORY_CURSOR,
            text: cursor.savedDraft,
        };
    }
    const nextIdx = cursor.index - 1;
    return {
        cursor: { ...cursor, index: nextIdx },
        text: entries[nextIdx],
    };
}

/** Test hook to reset in-memory + storage history. */
export function __resetPromptHistoryForTests(): void {
    cache = [];
    try {
        if (typeof localStorage !== 'undefined') localStorage.removeItem(STORAGE_KEY);
    } catch { /* noop */ }
}
