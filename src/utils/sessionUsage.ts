import { getPreferenceObject, setPreferenceObject } from '../services/infrastructure/PreferencesService';
import { estimateCostUsd } from './tokenUsage';
import type { TokenUsage } from './tokenUsage';

interface SessionUsageModelSlice {
    modelId: string;
    tokens: number;
    costUsd?: number;
}

export interface SessionUsageEntry {
    at: string;
    durationMs: number;
    promptTokens: number;
    completionTokens: number;
    /** Cached subset of promptTokens, when the provider reported it. */
    cachedPromptTokens?: number;
    tokensEst: number;
    analystCount: number;
    costUsd?: number;
    coin?: string;
    direction?: string;
    models?: SessionUsageModelSlice[];
}

const STORAGE_KEY = 'session_usage_v1';
const MAX_ENTRIES = 200;

export const loadSessionUsage = async (): Promise<SessionUsageEntry[]> => {
    const stored = await getPreferenceObject<SessionUsageEntry[]>(STORAGE_KEY);
    return Array.isArray(stored) ? stored : [];
};

// One write after another. Two runs that end together would otherwise lose one entry.
let queue: Promise<unknown> = Promise.resolve();
const enqueue = <T>(op: () => Promise<T>): Promise<T> => {
    const run = queue.then(op, op);
    queue = run.catch(() => undefined);
    return run;
};

const appendSessionUsage = async (entry: SessionUsageEntry): Promise<void> => {
    await enqueue(async () => {
        const next = [...(await loadSessionUsage()), entry].slice(-MAX_ENTRIES);
        await setPreferenceObject(STORAGE_KEY, next);
    });
};

/**
 * Notes what a turn used, for all places that answer. The token numbers are the provider's, over all rounds; 0 means it
 * gave none, see `usageCalls`. `costUsd` stays empty without real prices. `tokensEst` is August's own estimate.
 */
export const recordToolTurnUsage = (args: {
    startedAt: number;
    workedMs: number;
    modelId: string;
    usage: TokenUsage;
    usageCalls: number;
    answer: string;
    seats?: number;
    coin?: string;
    direction?: string;
    rates?: { inputUsdPer1k?: number; outputUsdPer1k?: number };
}): void => {
    const { usage, usageCalls, modelId } = args;
    void appendSessionUsage({
        at: new Date(args.startedAt + args.workedMs).toISOString(),
        durationMs: args.workedMs,
        promptTokens: usage.promptTokens,
        completionTokens: usage.completionTokens,
        ...(usage.cachedPromptTokens ? { cachedPromptTokens: usage.cachedPromptTokens } : {}),
        tokensEst: Math.round((args.answer || '').length / 4),
        analystCount: args.seats ?? 1,
        costUsd: estimateCostUsd(usage, args.rates),
        coin: args.coin,
        direction: args.direction,
        models: usageCalls > 0 ? [{ modelId, tokens: usage.totalTokens || usage.promptTokens + usage.completionTokens }] : undefined,
    }).catch(error => {
        // Nobody waits for this, so say it here when it fails.
        console.error('[SessionUsage] Could not record turn usage:', error);
    });
};

export const clearSessionUsage = async (): Promise<void> => {    await enqueue(async () => {
        await setPreferenceObject(STORAGE_KEY, []);
    });
};

interface PeriodUsageSummary {
    runs: number;
    durationMs: number;
    promptTokens: number;
    completionTokens: number;
    cachedPromptTokens: number;
    tokensEst: number;
    costUsd: number;
    tokensExact: boolean;
}

export const summarizeUsagePeriod = (entries: SessionUsageEntry[], sinceMs: number): PeriodUsageSummary => {
    const slice = entries.filter(e => Date.parse(e.at) >= sinceMs);
    return slice.reduce<PeriodUsageSummary>((acc, e) => ({
        runs: acc.runs + 1,
        durationMs: acc.durationMs + e.durationMs,
        promptTokens: acc.promptTokens + e.promptTokens,
        completionTokens: acc.completionTokens + e.completionTokens,
        cachedPromptTokens: acc.cachedPromptTokens + (e.cachedPromptTokens ?? 0),
        tokensEst: acc.tokensEst + e.tokensEst,
        costUsd: acc.costUsd + (e.costUsd ?? 0),
        tokensExact: acc.tokensExact || (e.promptTokens + e.completionTokens) > 0,
    }), { runs: 0, durationMs: 0, promptTokens: 0, completionTokens: 0, cachedPromptTokens: 0, tokensEst: 0, costUsd: 0, tokensExact: false });
};

interface ModelUsageSlice {
    modelId: string;
    tokens: number;
    costUsd: number;
    share: number;
}

export const summarizeModelUsage = (entries: SessionUsageEntry[], sinceMs: number): ModelUsageSlice[] => {
    const totals = new Map<string, { tokens: number; costUsd: number }>();
    for (const entry of entries.filter(e => Date.parse(e.at) >= sinceMs)) {
        if (entry.models && entry.models.length > 0) {
            for (const slice of entry.models) {
                const current = totals.get(slice.modelId) ?? { tokens: 0, costUsd: 0 };
                current.tokens += slice.tokens;
                current.costUsd += slice.costUsd ?? 0;
                totals.set(slice.modelId, current);
            }
            continue;
        }
        const fallback = entry.promptTokens + entry.completionTokens || entry.tokensEst;
        if (fallback <= 0) continue;
        const current = totals.get('unattributed') ?? { tokens: 0, costUsd: 0 };
        current.tokens += fallback;
        current.costUsd += entry.costUsd ?? 0;
        totals.set('unattributed', current);
    }
    const sum = [...totals.values()].reduce((n, s) => n + s.tokens, 0);
    return [...totals.entries()]
        .map(([modelId, value]) => ({
            modelId,
            tokens: value.tokens,
            costUsd: value.costUsd,
            share: sum > 0 ? value.tokens / sum : 0,
        }))
        .sort((a, b) => b.tokens - a.tokens);
};
