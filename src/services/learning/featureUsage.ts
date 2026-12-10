/**
 * featureUsage — local counters for the harness features whose value is how
 * they get USED, not a number a replay can compute: the next-step strip,
 * standing triggers, background tasks, and the two pre-commit holds.
 *
 * Why counters and not a benchmark: a tap on a suggested next step, or the
 * trader answering a trigger's wake, happens in a live session — no past tape
 * replays it. `npm run bench:usage -- --backup <file>` reads these counters
 * (and the learning stores) out of an exported backup and applies the
 * pre-declared keep/cut lines in docs/engineering/benchmarks.md.
 *
 * Nothing here leaves the device: the counters live in localStorage under
 * `feature_usage_v1:<user>` and travel only inside the trader's own backup.
 * A write failure is swallowed on purpose — a lost count must never break the
 * feature it counts.
 *
 * "followed" = the trader sent a message within FOLLOW_UP_MS of the wake the
 * feature caused: the alert or report was worth answering.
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
    /** UTC day (YYYY-MM-DD) → event → count. */
    days: Record<string, Partial<Record<UsageEvent, number>>>;
    /** The last unanswered wake per feature. */
    lastWake: Partial<Record<UsageFeature, number>>;
}

export const featureUsageKey = (user: string): string => `feature_usage_v1:${(user || 'default').trim() || 'default'}`;

const empty = (): UsageEnvelope => ({ v: 1, days: {}, lastWake: {} });

/** Parse a stored envelope (also what bench:usage reads from a backup). */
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

/** One agent-bridge request (O-158 follow-up): counts the call, the first one
 *  of the UTC day as an active day, a write that landed, and a refusal. */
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

/** A feature woke the desk (trigger fired, task reported). */
export const noteWake = (feature: UsageFeature, user: string = getActiveUsername(), now = Date.now()): void => {
    const env = bump(readUsage(user), feature === 'trigger' ? 'trigger.fired' : 'task.reported', now);
    write({ ...env, lastWake: { ...env.lastWake, [feature]: now } }, user, now);
};

/** The trader sent a message: credit any wake it answers, then clear it. */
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

/** Totals over days >= sinceDay (inclusive, YYYY-MM-DD). */
export const usageTotals = (env: UsageEnvelope, sinceDay = ''): Record<UsageEvent, number> => {
    const out = Object.fromEntries(USAGE_EVENTS.map(e => [e, 0])) as Record<UsageEvent, number>;
    for (const [day, bucket] of Object.entries(env.days)) {
        if (day < sinceDay) continue;
        for (const e of USAGE_EVENTS) out[e] += bucket[e] ?? 0;
    }
    return out;
};

/** Did a held commit come back the same, or changed? Arguments compare as
 *  parsed JSON with keys sorted, so a reordered restatement is "same". */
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

// ── the pre-declared keep / cut lines (docs/engineering/benchmarks.md) ──────

export type UsageVerdict = 'KEEP' | 'ENHANCE' | 'CUT' | 'NOT ENOUGH USE' | 'UNUSED';

export interface UsageReportRow {
    feature: string;
    metric: string;
    value: number | null;
    n: number;
    verdict: UsageVerdict;
    why: string;
}

const rate = (k: number, n: number): number | null => (n > 0 ? k / n : null);
const pctOf = (x: number | null): string => (x === null ? '—' : `${Math.round(x * 100)}%`);

/** One row per feature, from 30-day totals. The lines are fixed here so the
 *  doc, the script and the tests read one source; a line moves only by an
 *  owner ruling, never after looking at a run. */
export const usageReport = (t: Record<UsageEvent, number>): UsageReportRow[] => {
    const rows: UsageReportRow[] = [];

    const taps = t['next_step.reply'] + t['next_step.watch'];
    const tapRate = rate(taps, t['next_step.shown']);
    rows.push({
        feature: 'next-step strip', metric: 'tap rate (reply + watch) / shown', value: tapRate, n: t['next_step.shown'],
        ...(t['next_step.shown'] === 0 ? { verdict: 'UNUSED' as const, why: 'never shown — the seat is not calling suggest_next' }
            : t['next_step.shown'] < 30 ? { verdict: 'NOT ENOUGH USE' as const, why: 'under 30 strips shown' }
                : tapRate! >= 0.15 ? { verdict: 'KEEP' as const, why: `${pctOf(tapRate)} of strips tapped (line: 15%)` }
                    : tapRate! < 0.05 ? { verdict: 'CUT' as const, why: `${pctOf(tapRate)} tapped (under 5%) — the trader types instead` }
                        : { verdict: 'ENHANCE' as const, why: `${pctOf(tapRate)} tapped (5–15%) — sharpen the options` }),
    });

    const wakeRow = (feature: string, created: number, fired: number, followed: number, minN: number): UsageReportRow => {
        const r = rate(followed, fired);
        return {
            feature, metric: 'wakes the trader answered within 10 min', value: r, n: fired,
            ...(created === 0 && fired === 0 ? { verdict: 'UNUSED' as const, why: 'none set up in the window' }
                : fired < minN ? { verdict: 'NOT ENOUGH USE' as const, why: `under ${minN} wakes` }
                    : r! >= 0.3 ? { verdict: 'KEEP' as const, why: `${pctOf(r)} of wakes answered (line: 30%)` }
                        : r! < 0.1 ? { verdict: 'CUT' as const, why: `${pctOf(r)} answered (under 10%) — the wakes are noise to the trader` }
                            : { verdict: 'ENHANCE' as const, why: `${pctOf(r)} answered (10–30%) — fewer, better wakes` }),
        };
    };
    rows.push(wakeRow('standing triggers', t['trigger.created'], t['trigger.fired'], t['trigger.followed'], 20));
    const tasks = wakeRow('background tasks', t['task.started'], t['task.reported'], t['task.followed'], 10);
    const cancelRate = rate(t['task.cancelled'], t['task.started']);
    if (tasks.verdict === 'KEEP' && cancelRate !== null && cancelRate > 0.5) {
        tasks.verdict = 'ENHANCE';
        tasks.why += `; but ${pctOf(cancelRate)} of tasks were cancelled (line: 50%)`;
    }
    rows.push(tasks);

    const holdRow = (feature: string, held: number, same: number, changed: number, minN: number): UsageReportRow => {
        const dropped = Math.max(0, held - same - changed);
        const impact = rate(changed + dropped, held);
        return {
            feature, metric: 'held commits that came back changed or not at all', value: impact, n: held,
            ...(held === 0 ? { verdict: 'UNUSED' as const, why: 'never held a commit in the window' }
                : held < minN ? { verdict: 'NOT ENOUGH USE' as const, why: `under ${minN} holds` }
                    : impact! >= 0.2 ? { verdict: 'KEEP' as const, why: `${pctOf(impact)} of holds changed the call (line: 20%)` }
                        : impact! < 0.05 ? { verdict: 'CUT' as const, why: `${pctOf(impact)} changed (under 5%) — a round spent to re-issue the same call` }
                            : { verdict: 'ENHANCE' as const, why: `${pctOf(impact)} changed (5–20%) — hold less often, on stronger records` }),
        };
    };
    const recall = holdRow('recall hold', t['recall_hold.held'], t['recall_hold.committed_same'], t['recall_hold.committed_changed'], 10);
    const holdRate = rate(t['recall_hold.held'], t['commit.attempted']);
    if (holdRate !== null) recall.why += `; held ${pctOf(holdRate)} of ${t['commit.attempted']} commit(s)`;
    rows.push(recall);
    rows.push(holdRow('before-commit trigger', t['before_commit.held'], t['before_commit.committed_same'], t['before_commit.committed_changed'], 10));

    // Agent access (O-158): an access path earns its place by being USED on
    // enough days, and by agents mostly getting what they ask for. A refusal
    // share over half means the scope or the catalogue does not fit the work.
    const agentRequests = t['agent.call'] + t['agent.ask'];
    const refused = rate(t['agent.refused'], agentRequests);
    rows.push({
        feature: 'agent access', metric: 'active days (an agent called the desk)', value: null, n: t['agent.day'],
        ...(agentRequests === 0 ? { verdict: 'UNUSED' as const, why: 'no agent called the desk in the window' }
            : t['agent.day'] < 4 ? { verdict: 'NOT ENOUGH USE' as const, why: `${t['agent.day']} active day(s) (under 4)` }
                : refused! > 0.5 ? { verdict: 'ENHANCE' as const, why: `${pctOf(refused)} of ${agentRequests} requests refused (line: 50%) — widen the scope or fix the catalogue` }
                    : { verdict: 'KEEP' as const, why: `${t['agent.day']} active days, ${agentRequests} requests, ${t['agent.write']} writes, ${pctOf(refused)} refused` }),
    });

    // Synonym search (utils/searchSynonyms): the lexicon earns its place when
    // it finds turns the trader's own words would have missed. A query counts
    // once; a synonym hit counts once per query that returned at least one
    // turn matched ONLY through a synonym.
    const queries = t['search.query'];
    const rescued = rate(t['search.synonym_hit'], queries);
    rows.push({
        feature: 'synonym search', metric: 'session searches with a turn found only through a synonym', value: rescued, n: queries,
        ...(queries === 0 ? { verdict: 'UNUSED' as const, why: 'the seat never searched past chats in the window' }
            : queries < 20 ? { verdict: 'NOT ENOUGH USE' as const, why: `${queries} search(es) (under 20)` }
                : rescued! >= 0.1 ? { verdict: 'KEEP' as const, why: `${pctOf(rescued)} of searches found a turn only a synonym reached (line: 10%)` }
                    : rescued! < 0.02 ? { verdict: 'CUT' as const, why: `${pctOf(rescued)} (under 2%) — the lexicon adds noise, not recall` }
                        : { verdict: 'ENHANCE' as const, why: `${pctOf(rescued)} (2–10%) — the groups miss the words actually used` }),
    });
    return rows;
};
