/** Finds the model names and context windows in a provider's list of models. Every provider shapes that list its own way. */

/** Where the list can be: `data` at OpenAI and Anthropic, `models` at Gemini and Ollama, the rest at gateways. */
const LIST_KEYS = ['data', 'models', 'result', 'model_list', 'items', 'list'] as const;

const listsIn = (body: unknown): unknown[][] => {
    if (Array.isArray(body)) return [body];
    if (!body || typeof body !== 'object') return [];
    return LIST_KEYS.map(key => (body as Record<string, unknown>)[key]).filter(Array.isArray);
};

/** Gemini puts "models/" in front of each name. */
const modelIdOf = (item: unknown): string | null => {
    const fields = item && typeof item === 'object' ? item as Record<string, unknown> : null;
    const name = fields ? fields.id ?? fields.name ?? fields.model ?? fields.model_name ?? fields.value : item;
    return typeof name === 'string' ? name.trim().replace(/^models\//, '') || null : null;
};

/** The names from the first list that has any, without duplicates, in the provider's order. */
export function parseDiscoveredModelIds(body: unknown): string[] {
    for (const list of listsIn(body)) {
        const ids = list.map(modelIdOf).filter((id): id is string => id !== null);
        if (ids.length > 0) return [...new Set(ids)];
    }
    return [];
}

/**
 * The names of the context window, the most specific first: `context_length` at OpenRouter, Together, llama.cpp and
 * Ollama, `context_window` at Groq, `max_model_len` at vLLM, `inputTokenLimit` at Gemini. `max_tokens` and `total_tokens`
 * are left out: they limit an answer or a request, not the window.
 */
const WINDOW_KEYS = [
    'context_length',
    'context_window',
    'context_size',
    'max_context_length',
    'model_context_window',
    'max_model_len',
    'inputTokenLimit',
    'input_token_limit',
] as const;

/** Some providers put it one level down, for example NVIDIA in `limits`. */
const WINDOW_GROUPS = ['limits', 'limit', 'details', 'metadata', 'model_limits'] as const;

const readWindow = (fields: Record<string, unknown>): number | null => {
    for (const key of WINDOW_KEYS) {
        const tokens = fields[key];
        if (typeof tokens === 'number' && tokens >= 512 && tokens <= 100_000_000) return Math.floor(tokens);
    }
    for (const key of WINDOW_GROUPS) {
        const group = fields[key];
        const tokens = group && typeof group === 'object' ? readWindow(group as Record<string, unknown>) : null;
        if (tokens) return tokens;
    }
    return null;
};

/** The context window of each model, only where the provider gave one. OpenAI, DeepSeek and Anthropic give none. */
export function parseDiscoveredModelWindows(body: unknown): Record<string, number> {
    const windows: Record<string, number> = {};
    for (const item of listsIn(body)[0] ?? []) {
        const id = modelIdOf(item);
        const tokens = id && item && typeof item === 'object' ? readWindow(item as Record<string, unknown>) : null;
        if (id && tokens) windows[id] = tokens;
    }
    return windows;
}
