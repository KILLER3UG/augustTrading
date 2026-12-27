/** Judges each counted feature: keep it, improve it or cut it. */
import type { UsageEvent } from './featureUsage';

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

const nextStepRow = (t: Record<UsageEvent, number>): UsageReportRow => {
    const taps = t['next_step.reply'] + t['next_step.watch'];
    const tapRate = rate(taps, t['next_step.shown']);
    return {
        feature: 'next-step strip', metric: 'tap rate (reply + watch) / shown', value: tapRate, n: t['next_step.shown'],
        ...(t['next_step.shown'] === 0 ? { verdict: 'UNUSED' as const, why: 'never shown — the seat is not calling suggest_next' }
            : t['next_step.shown'] < 30 ? { verdict: 'NOT ENOUGH USE' as const, why: 'under 30 strips shown' }
                : tapRate! >= 0.15 ? { verdict: 'KEEP' as const, why: `${pctOf(tapRate)} of strips tapped (line: 15%)` }
                    : tapRate! < 0.05 ? { verdict: 'CUT' as const, why: `${pctOf(tapRate)} tapped (under 5%) — the trader types instead` }
                        : { verdict: 'ENHANCE' as const, why: `${pctOf(tapRate)} tapped (5–15%) — sharpen the options` }),
    };
};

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

const backgroundTasksRow = (t: Record<UsageEvent, number>): UsageReportRow => {
    const tasks = wakeRow('background tasks', t['task.started'], t['task.reported'], t['task.followed'], 10);
    const cancelRate = rate(t['task.cancelled'], t['task.started']);
    if (tasks.verdict === 'KEEP' && cancelRate !== null && cancelRate > 0.5) {
        tasks.verdict = 'ENHANCE';
        tasks.why += `; but ${pctOf(cancelRate)} of tasks were cancelled (line: 50%)`;
    }
    return tasks;
};

/** A held commit that never came back counts as changed: the hold stopped it. */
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

const recallHoldRow = (t: Record<UsageEvent, number>): UsageReportRow => {
    const recall = holdRow('recall hold', t['recall_hold.held'], t['recall_hold.committed_same'], t['recall_hold.committed_changed'], 10);
    const holdRate = rate(t['recall_hold.held'], t['commit.attempted']);
    if (holdRate !== null) recall.why += `; held ${pctOf(holdRate)} of ${t['commit.attempted']} commit(s)`;
    return recall;
};

/** Refusing more than half the requests means that the agents' access does not fit their work. */
const agentAccessRow = (t: Record<UsageEvent, number>): UsageReportRow => {
    const agentRequests = t['agent.call'] + t['agent.ask'];
    const refused = rate(t['agent.refused'], agentRequests);
    return {
        feature: 'agent access', metric: 'active days (an agent called the desk)', value: null, n: t['agent.day'],
        ...(agentRequests === 0 ? { verdict: 'UNUSED' as const, why: 'no agent called the desk in the window' }
            : t['agent.day'] < 4 ? { verdict: 'NOT ENOUGH USE' as const, why: `${t['agent.day']} active day(s) (under 4)` }
                : refused! > 0.5 ? { verdict: 'ENHANCE' as const, why: `${pctOf(refused)} of ${agentRequests} requests refused (line: 50%) — widen the scope or fix the catalogue` }
                    : { verdict: 'KEEP' as const, why: `${t['agent.day']} active days, ${agentRequests} requests, ${t['agent.write']} writes, ${pctOf(refused)} refused` }),
    };
};

/** A search counts as rescued when at least one of its results was found only through a synonym. */
const synonymSearchRow = (t: Record<UsageEvent, number>): UsageReportRow => {
    const queries = t['search.query'];
    const rescued = rate(t['search.synonym_hit'], queries);
    return {
        feature: 'synonym search', metric: 'session searches with a turn found only through a synonym', value: rescued, n: queries,
        ...(queries === 0 ? { verdict: 'UNUSED' as const, why: 'the seat never searched past chats in the window' }
            : queries < 20 ? { verdict: 'NOT ENOUGH USE' as const, why: `${queries} search(es) (under 20)` }
                : rescued! >= 0.1 ? { verdict: 'KEEP' as const, why: `${pctOf(rescued)} of searches found a turn only a synonym reached (line: 10%)` }
                    : rescued! < 0.02 ? { verdict: 'CUT' as const, why: `${pctOf(rescued)} (under 2%) — the lexicon adds noise, not recall` }
                        : { verdict: 'ENHANCE' as const, why: `${pctOf(rescued)} (2–10%) — the groups miss the words actually used` }),
    };
};

/**
 * One row per feature, from 30 days of counts. Only the owner may move a limit, and never after seeing results: they
 * were set before there was any data (docs/engineering/benchmarks.md).
 */
export const usageReport = (t: Record<UsageEvent, number>): UsageReportRow[] => [
    nextStepRow(t),
    wakeRow('standing triggers', t['trigger.created'], t['trigger.fired'], t['trigger.followed'], 20),
    backgroundTasksRow(t),
    recallHoldRow(t),
    holdRow('before-commit trigger', t['before_commit.held'], t['before_commit.committed_same'], t['before_commit.committed_changed'], 10),
    agentAccessRow(t),
    synonymSearchRow(t),
];
