export interface TokenUsage {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    /** How many of the promptTokens came from the provider's cache. Left out when it didn't say. */
    cachedPromptTokens?: number;
}

export const emptyTokenUsage = (): TokenUsage => ({
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    cachedPromptTokens: 0,
});

export const mergeTokenUsage = (a: TokenUsage, b: TokenUsage): TokenUsage => ({
    promptTokens: a.promptTokens + b.promptTokens,
    completionTokens: a.completionTokens + b.completionTokens,
    totalTokens: a.totalTokens + b.totalTokens,
    cachedPromptTokens: (a.cachedPromptTokens ?? 0) + (b.cachedPromptTokens ?? 0),
});

const objectField = (value: unknown, key: string): Record<string, unknown> | undefined => {
    if (!value || typeof value !== 'object') return undefined;
    const field = (value as Record<string, unknown>)[key];
    return field && typeof field === 'object' ? field as Record<string, unknown> : undefined;
};

export const extractTokenUsage = (data: unknown): TokenUsage | null => {
    if (!data || typeof data !== 'object') return null;
    const usage = (data as { usage?: Record<string, unknown> }).usage;
    const meta = (data as { usageMetadata?: Record<string, unknown> }).usageMetadata;
    if (usage && typeof usage === 'object') {
        // Anthropic counts the cache apart, OpenAI includes it. Here promptTokens is always the whole prompt.
        const cacheRead = Number(usage.cache_read_input_tokens ?? 0) || 0;
        const cacheWritten = Number(usage.cache_creation_input_tokens ?? 0) || 0;
        const cached = cacheRead
            || Number(objectField(usage, 'prompt_tokens_details')?.cached_tokens ?? 0)
            || Number(objectField(usage, 'input_tokens_details')?.cached_tokens ?? 0)
            || Number(usage.prompt_cache_hit_tokens ?? 0) // DeepSeek spelling
            || 0;
        const prompt = (Number(usage.prompt_tokens ?? usage.input_tokens ?? 0) || 0) + cacheRead + cacheWritten;
        const completion = Number(usage.completion_tokens ?? usage.output_tokens ?? 0) || 0;
        const total = Number(usage.total_tokens ?? 0) || prompt + completion;
        if (prompt === 0 && completion === 0 && total === 0) return null;
        return {
            promptTokens: prompt,
            completionTokens: completion,
            totalTokens: total || prompt + completion,
            ...(cached > 0 ? { cachedPromptTokens: cached } : {}),
        };
    }
    if (meta && typeof meta === 'object') {
        const prompt = Number(meta.promptTokenCount ?? 0) || 0;
        const completion = Number(meta.candidatesTokenCount ?? 0) || 0;
        const cached = Number(meta.cachedContentTokenCount ?? 0) || 0;
        const total = Number(meta.totalTokenCount ?? prompt + completion) || 0;
        if (prompt === 0 && completion === 0 && total === 0) return null;
        return {
            promptTokens: prompt,
            completionTokens: completion,
            totalTokens: total || prompt + completion,
            ...(cached > 0 ? { cachedPromptTokens: cached } : {}),
        };
    }
    return null;
};

export const estimateCostUsd = (
    usage: TokenUsage,
    rates?: { inputUsdPer1k?: number; outputUsdPer1k?: number },
): number | undefined => {
    const input = rates?.inputUsdPer1k;
    const output = rates?.outputUsdPer1k;
    if (input === undefined && output === undefined) return undefined;
    const cost =
        (usage.promptTokens / 1000) * (input ?? 0) +
        (usage.completionTokens / 1000) * (output ?? 0);
    return Number.isFinite(cost) ? cost : undefined;
};

