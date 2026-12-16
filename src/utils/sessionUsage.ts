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

// Read-modify-write on one key, so two runs settling together (a detached eval
// beside the trader's own) would read the same base array and the second
// write would drop the first entry — Settings → Session Usage would quietly
// under-report. Same serialization shape as services/bots/BotRegistry.ts.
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
 * The tool turn's writer. One mapping, so every run that answers — Agents surface,
 * Chart AI dock, or a schedule — lands the same shape, and the Session Usage
 * panel stops depending on a verdict finalizer that stage 19 took out of the send
 * path (with that gone the panel had a reader and no writer: it rendered an empty
 * ledger for every run the trader made).
 *
 * `promptTokens`/`completionTokens` are what the PROVIDER reported, summed over
 * the turn's rounds. They stay 0 when the provider sent no usage frame — that is
 * a gap in the measurement, not a cheap run, and `usageCalls` says which.
 * `costUsd` is left undefined unless the caller has real rates: an invented price
 * is worse than no price. `tokensEst` is the volume this app itself saw.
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
        // Fire-and-forget, but never silently: the finalizer's own note says a
        // quota rejection here once surfaced as an unhandled rejection.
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
