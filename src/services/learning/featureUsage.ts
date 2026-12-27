/**
 * Counts how often some features are used, such as the suggested next steps and the standing triggers. Their worth shows
 * only in real use, so no replay of old data can measure it.
 *
 * The counts stay on the device and leave it only inside the trader's own backup. `npm run bench:usage` reads them there,
 * and `usageReport.ts` judges them. "Followed" means that the trader wrote soon after the feature woke August.
 */
import { getActiveUsername } from '../../utils/activeUser';

export type UsageFeature = 'trigger' | 'task';

export type UsageEvent =
    | 'next_step.shown' | 'next_step.reply' | 'next_step.watch'
    | 'trigger.created' | 'trigger.fired' | 'trigger.followed'
    | 'task.started' | 'task.reported' | 'task.cancelled' | 'task.followed'
    | 'commit.attempted'
    | 'before_commit.held' | 'before_commit.committed_same' | 'before_commit.committed_changed'
    | 'recall_hold.held' | 'recall_hold.committed_same' | 'recall_hold.committed_changed'
    | 'agent.day' | 'agent.call' | 'agent.ask' | 'agent.write' | 'agent.refused'
    | 'search.query' | 'search.synonym_hit';

export const USAGE_EVENTS: readonly UsageEvent[] = [
    'next_step.shown', 'next_step.reply', 'next_step.watch',
    'trigger.created', 'trigger.fired', 'trigger.followed',
    'task.started', 'task.reported', 'task.cancelled', 'task.followed',
    'commit.attempted',
    'before_commit.held', 'before_commit.committed_same', 'before_commit.committed_changed',
    'recall_hold.held', 'recall_hold.committed_same', 'recall_hold.committed_changed',
    'agent.day', 'agent.call', 'agent.ask', 'agent.write', 'agent.refused',
    'search.query', 'search.synonym_hit',
];

export const FOLLOW_UP_MS = 10 * 60_000;
export const USAGE_DAYS_KEPT = 120;

export interface UsageEnvelope {
    v: 1;
    /** UTC day (YYYY-MM-DD), then event, then count. */
    days: Record<string, Partial<Record<UsageEvent, number>>>;
    /** When each feature last woke August without an answer yet. */
    lastWake: Partial<Record<UsageFeature, number>>;
}

export const featureUsageKey = (user: string): string => `feature_usage_v1:${(user || 'default').trim() || 'default'}`;

const empty = (): UsageEnvelope => ({ v: 1, days: {}, lastWake: {} });

/** Takes a saved value or its text, as a backup has it. Anything unusable counts as empty. */
export const parseUsage = (raw: unknown): UsageEnvelope => {
    try {
        const p = (typeof raw === 'string' ? JSON.parse(raw) : raw) as Partial<UsageEnvelope> | null;
        if (!p || typeof p !== 'object') return empty();
        return {
            v: 1,
            days: p.days && typeof p.days === 'object' ? p.days : {},
            lastWake: p.lastWake && typeof p.lastWake === 'object' ? p.lastWake : {},
        };
    } catch {
        return empty();
    }
};

export const readUsage = (user: string = getActiveUsername()): UsageEnvelope =>
    parseUsage(globalThis.localStorage?.getItem(featureUsageKey(user)) ?? null);

const write = (env: UsageEnvelope, user: string, now: number): void => {
    const floor = new Date(now - USAGE_DAYS_KEPT * 86_400_000).toISOString().slice(0, 10);
    const days = Object.fromEntries(Object.entries(env.days).filter(([d]) => d >= floor));
    try {
        globalThis.localStorage?.setItem(featureUsageKey(user), JSON.stringify({ ...env, days }));
    } catch { /* a lost count never breaks the feature it counts */ }
};

const bump = (env: UsageEnvelope, event: UsageEvent, now: number): UsageEnvelope => {
    const day = new Date(now).toISOString().slice(0, 10);
    const bucket = { ...(env.days[day] ?? {}) };
    bucket[event] = (bucket[event] ?? 0) + 1;
    return { ...env, days: { ...env.days, [day]: bucket } };
};

export const recordUsage = (event: UsageEvent, user: string = getActiveUsername(), now = Date.now()): void => {
    write(bump(readUsage(user), event, now), user, now);
};

/** Counts one request from an outside agent. The first one of the day also counts as an active day. */
export const noteAgentRequest = (
    kind: 'call' | 'ask',
    outcome: { ok: boolean; write?: boolean },
    user: string = getActiveUsername(),
    now = Date.now(),
): void => {
    let env = readUsage(user);
    const day = new Date(now).toISOString().slice(0, 10);
    const today = env.days[day] ?? {};
    if (!today['agent.call'] && !today['agent.ask'] && !today['agent.refused']) env = bump(env, 'agent.day', now);
    env = bump(env, kind === 'ask' ? 'agent.ask' : 'agent.call', now);
    if (!outcome.ok) env = bump(env, 'agent.refused', now);
    else if (outcome.write) env = bump(env, 'agent.write', now);
    write(env, user, now);
};

/** A trigger fired or a task reported. */
export const noteWake = (feature: UsageFeature, user: string = getActiveUsername(), now = Date.now()): void => {
    const env = bump(readUsage(user), feature === 'trigger' ? 'trigger.fired' : 'task.reported', now);
    write({ ...env, lastWake: { ...env.lastWake, [feature]: now } }, user, now);
};

/** The trader wrote: any recent wake counts as answered, and all are cleared. */
export const noteTraderTurn = (user: string = getActiveUsername(), now = Date.now()): void => {
    let env = readUsage(user);
    const pending = (Object.entries(env.lastWake) as [UsageFeature, number][])
        .filter(([, at]) => typeof at === 'number');
    if (pending.length === 0) return;
    for (const [feature, at] of pending) {
        if (now - at <= FOLLOW_UP_MS) env = bump(env, feature === 'trigger' ? 'trigger.followed' : 'task.followed', now);
    }
    write({ ...env, lastWake: {} }, user, now);
};

/** From `sinceDay` (YYYY-MM-DD) on. */
export const usageTotals = (env: UsageEnvelope, sinceDay = ''): Record<UsageEvent, number> => {
    const out = Object.fromEntries(USAGE_EVENTS.map(e => [e, 0])) as Record<UsageEvent, number>;
    for (const [day, bucket] of Object.entries(env.days)) {
        if (day < sinceDay) continue;
        for (const e of USAGE_EVENTS) out[e] += bucket[e] ?? 0;
    }
    return out;
};

/** Compares the arguments of two calls. The order of the keys does not matter. */
export const sameCommitArgs = (a: unknown, b: unknown): boolean => {
    const sort = (v: unknown): unknown => Array.isArray(v) ? v.map(sort)
        : v && typeof v === 'object'
            ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([x], [y]) => x.localeCompare(y)).map(([k, x]) => [k, sort(x)]))
            : v;
    const norm = (v: unknown): string => {
        if (typeof v === 'string') {
            try { return JSON.stringify(sort(JSON.parse(v))); } catch { return v.trim(); }
        }
        return JSON.stringify(sort(v));
    };
    return norm(a) === norm(b);
};
