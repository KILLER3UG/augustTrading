import { getPreferenceArray, setPreferenceObject } from '../infrastructure/PreferencesService';
import { withSerializedPref } from '../infrastructure/serializedPrefs';
import { getActiveUsername } from '../../utils/activeUser';

export interface InjectedSource {
    path: string;
    kind: string;
    /** How many characters of the prompt it took. Old records lack it. */
    chars?: number;
    /** Tells versions of a block apart when its text changes but its `path` does not. */
    fingerprint?: string;
}

export interface MemoryInjectionRecord {
    ts: string;
    stage: string;
    audience: string;
    coin?: string;
    sources: InjectedSource[];
    runId?: string;
}

const KEY_PREFIX = 'memory_injections_v1_';
export const MAX_INJECTION_RECORDS = 400;

const keyFor = (username: string): string =>
    `${KEY_PREFIX}${(username || 'default').trim() || 'default'}`;

/** Checks a saved record, so the screens that read it do not break on a damaged one. */
const isInjectionRecord = (item: unknown): item is MemoryInjectionRecord => {
    const r = item as MemoryInjectionRecord | null;
    return !!r && typeof r === 'object'
        && typeof r.ts === 'string'
        && typeof r.stage === 'string'
        && Array.isArray(r.sources);
};

export const recordMemoryInjection = async (
    username: string,
    record: Omit<MemoryInjectionRecord, 'ts'>,
): Promise<void> => {
    const key = keyFor(username);
    try {
        await withSerializedPref(key, async () => {
            const prev = await getRecentMemoryInjections(username);
            const next = [
                { ...record, ts: new Date().toISOString() },
                ...prev,
            ].slice(0, MAX_INJECTION_RECORDS);
            await setPreferenceObject(key, next);
        });
    } catch {
        // A lost record must not stop the prompt from being built.
    }
};

/**
 * Notes what a prompt really contained, for the "what did August remember" line under an answer. Call it after the prompt is
 * built, with only what went in. It does not wait and does not throw.
 */
export const recordSeatInjections = (
    opts: { runId?: string; coin?: string; skills?: string[]; hasRules?: boolean; hasMemoryIndex?: boolean; hasStrategies?: boolean },
): void => {
    const sources: InjectedSource[] = [
        ...(opts.skills ?? []).map(slug => ({ kind: 'skill' as const, path: `skills/${slug}.md` })),
        ...(opts.hasRules ? [{ kind: 'rules' as const, path: 'rules/learning-index' }] : []),
        ...(opts.hasMemoryIndex ? [{ kind: 'identity' as const, path: 'profile/memory-index' }] : []),
        ...(opts.hasStrategies ? [{ kind: 'playbook' as const, path: 'strategies/active' }] : []),
    ];
    if (sources.length === 0) return;
    void (async () => {
        try {
            await recordMemoryInjection(getActiveUsername(), {
                stage: 'seat-prompt',
                audience: 'seat',
                coin: opts.coin,
                sources,
                runId: opts.runId,
            });
        } catch { /* telemetry must never break prompt assembly */ }
    })();
};

export const getRecentMemoryInjections = async (
    username: string,
): Promise<MemoryInjectionRecord[]> => {
    try {
        return await getPreferenceArray<MemoryInjectionRecord>(keyFor(username), isInjectionRecord);
    } catch {
        return [];
    }
};
