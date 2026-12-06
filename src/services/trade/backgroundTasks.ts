/**
 * backgroundTasks — work the trader hands off and forgets: "watch SOL into
 * the New York open and tell me if it reclaims 180".
 *
 * A watch waits for one price. A background task is a named, visible,
 * cancellable job with an instruction in words: every few minutes until its
 * deadline, the BACKGROUND seat (the autonomy engine's model, on its call
 * budget) reads a compact market snapshot for the symbol plus its own notes
 * from earlier checks, and answers one question — is the job done? When it
 * is, or when the deadline passes, the result is posted back into the thread
 * that started it as a `[HARNESS TRIGGER …]` record, and the desk relays it
 * to the trader.
 *
 * Guardrails: at most MAX_RUNNING_TASKS at once; checks honour the autonomy
 * budget and Pause (a refused check is retried later, never skipped
 * silently); a task lives at most 24h; nothing here trades or writes memory.
 *
 * STORAGE. `background_tasks_v1:<user>` in localStorage.
 */
import { getActiveUsername } from '../../utils/activeUser';
import { noteWake, recordUsage } from '../learning/featureUsage';
import { normaliseTriggerSymbol } from './triggerCore';

export type TaskStatus = 'running' | 'done' | 'expired' | 'cancelled';

export interface TaskCheck { at: number; note: string }

export interface BackgroundTask {
    id: string;
    title: string;
    instruction: string;
    symbol: string;
    sid?: string;
    createdAt: number;
    untilAt: number;
    everyMs: number;
    nextAt: number;
    checks: TaskCheck[];
    status: TaskStatus;
    report?: string;
    endedAt?: number;
}

export const MAX_RUNNING_TASKS = 4;
export const TASK_MAX_HOURS = 24;
export const TASK_MIN_EVERY_MIN = 5;
export const TASK_MAX_EVERY_MIN = 60;
export const TASK_REFUSED_RETRY_MS = 5 * 60_000;
const TASKS_CAP = 30;
const CHECKS_KEPT = 8;
const TASK_TICK_MS = 60_000;

export const tasksKey = (user: string): string => `background_tasks_v1:${(user || 'default').trim() || 'default'}`;

const listeners = new Set<() => void>();
export const subscribeTasks = (fn: () => void): (() => void) => {
    listeners.add(fn);
    return () => { listeners.delete(fn); };
};
const emit = (): void => { for (const fn of [...listeners]) { try { fn(); } catch { /* presentation only */ } } };

export const readTasks = (user: string = getActiveUsername()): BackgroundTask[] => {
    try {
        const raw = globalThis.localStorage?.getItem(tasksKey(user));
        const parsed: unknown = raw ? JSON.parse(raw) : [];
        return Array.isArray(parsed) ? (parsed as BackgroundTask[]).filter(t => t && typeof t.id === 'string') : [];
    } catch {
        return [];
    }
};

const writeTasks = (tasks: BackgroundTask[], user: string): void => {
    const running = tasks.filter(t => t.status === 'running');
    const ended = tasks.filter(t => t.status !== 'running').sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0));
    try {
        globalThis.localStorage?.setItem(tasksKey(user), JSON.stringify([...running, ...ended].slice(0, Math.max(TASKS_CAP, running.length))));
    } catch { /* in memory only this session */ }
    emit();
};

export interface StartTaskInput {
    title: string;
    instruction: string;
    symbol: string;
    sid?: string;
    everyMin?: number;
    hours?: number;
}

export const startTask = (
    input: StartTaskInput,
    user: string = getActiveUsername(),
    nowMs = Date.now(),
): { ok: true; task: BackgroundTask } | { ok: false; error: string } => {
    const symbol = normaliseTriggerSymbol(input.symbol);
    const instruction = input.instruction.trim().slice(0, 400);
    const title = (input.title.trim() || instruction).slice(0, 80);
    if (!symbol) return { ok: false, error: 'a symbol is required' };
    if (instruction.length < 8) return { ok: false, error: 'an instruction is required: what to watch for and what counts as done' };
    const tasks = readTasks(user);
    if (tasks.filter(t => t.status === 'running').length >= MAX_RUNNING_TASKS) {
        return { ok: false, error: `${MAX_RUNNING_TASKS} tasks already running — cancel one first` };
    }
    const everyMin = Math.min(TASK_MAX_EVERY_MIN, Math.max(TASK_MIN_EVERY_MIN, Math.round(input.everyMin ?? 15)));
    const hours = Math.min(TASK_MAX_HOURS, Math.max(0.25, input.hours ?? 4));
    const task: BackgroundTask = {
        id: `bt-${nowMs.toString(36).slice(-5)}${Math.random().toString(36).slice(2, 4)}`,
        title,
        instruction,
        symbol,
        ...(input.sid ? { sid: input.sid } : {}),
        createdAt: nowMs,
        untilAt: nowMs + hours * 3_600_000,
        everyMs: everyMin * 60_000,
        nextAt: nowMs + 60_000, // first look within a minute
        checks: [],
        status: 'running',
    };
    writeTasks([task, ...tasks], user);
    ensureTaskClock();
    recordUsage('task.started', user, nowMs);
    return { ok: true, task };
};

export const cancelTask = (id: string, user: string = getActiveUsername(), nowMs = Date.now()): BackgroundTask | null => {
    const tasks = readTasks(user);
    const hit = tasks.find(t => t.id === id && t.status === 'running');
    if (!hit) return null;
    const out: BackgroundTask = { ...hit, status: 'cancelled', endedAt: nowMs };
    writeTasks(tasks.map(t => (t.id === id ? out : t)), user);
    recordUsage('task.cancelled', user, nowMs);
    return out;
};

export const describeTask = (t: BackgroundTask, nowMs = Date.now()): string => {
    if (t.status !== 'running') return `${t.id} "${t.title}" — ${t.status}${t.report ? `: ${t.report}` : ''}`;
    const left = Math.max(0, Math.round((t.untilAt - nowMs) / 60_000));
    const last = t.checks[t.checks.length - 1];
    return `${t.id} "${t.title}" on ${t.symbol} — checks every ${Math.round(t.everyMs / 60_000)}m, ${left}m left, ${t.checks.length} check(s)${last ? `; last: ${last.note}` : ''}`;
};

export const describeTasksForModel = (user: string = getActiveUsername(), nowMs = Date.now()): string => {
    const running = readTasks(user).filter(t => t.status === 'running');
    if (running.length === 0) return '';
    return [
        '[BACKGROUND TASKS — jobs you started with background_task; the harness checks them and wakes you with the result]',
        ...running.map(t => `- ${describeTask(t, nowMs)}`),
    ].join('\n');
};

// ── the runner ───────────────────────────────────────────────────────────────

export interface TaskDeps {
    /** null = the check may run; a string = why it may not (budget, Pause). */
    refusal: () => Promise<string | null>;
    complete: (prompt: string, system: string) => Promise<string>;
    snapshot: (symbol: string) => Promise<string>;
    wake: (text: string, sid?: string) => void;
}

const TASK_SYSTEM = [
    'You are August\'s background watcher, checking one job the trader handed off. Judge ONLY from the market snapshot given — never invent a price.',
    'Return ONLY JSON: {"done":true|false,"report":"<when done: 1-3 sentences with the numbers that show it>","note":"<one line: what you see now>"}',
    'done=true only when the instruction\'s condition is clearly met (or clearly can no longer be met — say which).',
].join('\n');

export const parseTaskReply = (raw: string): { done: boolean; report: string; note: string } | null => {
    const m = raw.match(/\{[\s\S]*\}/);
    if (!m) return null;
    try {
        const o = JSON.parse(m[0]) as Record<string, unknown>;
        return {
            done: o.done === true,
            report: typeof o.report === 'string' ? o.report.trim().slice(0, 500) : '',
            note: typeof o.note === 'string' ? o.note.trim().slice(0, 200) : '',
        };
    } catch {
        return null;
    }
};

export const formatTaskEndedForModel = (t: BackgroundTask): string => {
    if (t.status === 'done') {
        return `[HARNESS TRIGGER — background task finished, not the user] ${t.id} "${t.title}" (${t.symbol}): ${t.report || 'condition met'}
Relay this to the trader in a few lines. Re-read the chart before you cite a level as current; the task's snapshot is minutes old.`;
    }
    const last = t.checks[t.checks.length - 1];
    return `[HARNESS TRIGGER — background task reached its deadline, not the user] ${t.id} "${t.title}" (${t.symbol}) ended without its condition being met after ${t.checks.length} check(s).${last ? ` Last read: ${last.note}` : ''}
Close the loop in one or two lines. Do not restart it unless the trader asks.`;
};

let running = false;

/** One pass: every due task gets at most one check. Exported for tests. */
export const runDueTasks = async (
    user: string = getActiveUsername(),
    nowMs = Date.now(),
    deps?: Partial<TaskDeps>,
): Promise<{ checked: number; ended: BackgroundTask[] }> => {
    if (running) return { checked: 0, ended: [] };
    running = true;
    try {
        const d = { ...defaultDeps(user), ...deps };
        let tasks = readTasks(user);
        const ended: BackgroundTask[] = [];
        let checked = 0;
        for (const t0 of tasks.filter(t => t.status === 'running' && t.nextAt <= nowMs)) {
            let t = t0;
            if (nowMs >= t.untilAt) {
                t = { ...t, status: 'expired', endedAt: nowMs };
            } else {
                const refusal = await d.refusal();
                if (refusal) {
                    t = { ...t, nextAt: nowMs + TASK_REFUSED_RETRY_MS };
                } else {
                    let parsed: ReturnType<typeof parseTaskReply> = null;
                    try {
                        const snap = await d.snapshot(t.symbol);
                        const prior = t.checks.slice(-3).map(c => `- ${new Date(c.at).toISOString().slice(11, 16)} UTC: ${c.note}`).join('\n') || '(first check)';
                        parsed = parseTaskReply(await d.complete(
                            `TASK: ${t.instruction}\nSYMBOL: ${t.symbol}\nYOUR EARLIER CHECKS:\n${prior}\n\nMARKET NOW (${new Date(nowMs).toISOString().slice(0, 16)} UTC):\n${snap}`,
                            TASK_SYSTEM,
                        ));
                    } catch { parsed = null; }
                    checked += 1;
                    const checks = parsed?.note ? [...t.checks, { at: nowMs, note: parsed.note }].slice(-CHECKS_KEPT) : t.checks;
                    t = parsed?.done
                        ? { ...t, checks, status: 'done', report: parsed.report || parsed.note, endedAt: nowMs }
                        : { ...t, checks, nextAt: nowMs + t.everyMs };
                }
            }
            // Re-read between tasks: a cancel that landed during the await wins
            // (no write, no wake for a job the trader already stopped).
            const fresh = readTasks(user);
            const current = fresh.find(x => x.id === t.id);
            if (current && current.status === 'running') {
                tasks = fresh.map(x => (x.id === t.id ? t : x));
                writeTasks(tasks, user);
                if (t.status !== 'running') {
                    ended.push(t);
                    d.wake(formatTaskEndedForModel(t), t.sid);
                    noteWake('task', user, nowMs);
                }
            }
        }
        return { checked, ended };
    } finally {
        running = false;
    }
};

/** A compact, numbers-only read of one symbol — no model in it. */
export const buildTaskSnapshot = async (symbol: string): Promise<string> => {
    const lines: string[] = [];
    try {
        const { fetchMarkPrice } = await import('./markPricePoll');
        const mark = await fetchMarkPrice(symbol);
        lines.push(`mark: ${mark ?? 'UNAVAILABLE'}`);
    } catch { lines.push('mark: UNAVAILABLE'); }
    try {
        const { okxInstId, fetchOkxCandles } = await import('../signals/signalMarketData');
        const inst = okxInstId(symbol);
        const r = inst ? await fetchOkxCandles(inst, '5m', 36) : null;
        if (r && r.ok && r.candles.length > 0) {
            const c = r.candles;
            const hi = Math.max(...c.map(x => x.high));
            const lo = Math.min(...c.map(x => x.low));
            const chg = ((c[c.length - 1].close - c[0].open) / c[0].open) * 100;
            lines.push(`last 3h (5m bars): high ${hi}, low ${lo}, change ${chg.toFixed(2)}%`);
            lines.push('last 6 bars (UTC time o/h/l/c):');
            for (const b of c.slice(-6)) lines.push(`  ${new Date(b.time).toISOString().slice(11, 16)} ${b.open}/${b.high}/${b.low}/${b.close}`);
        } else {
            lines.push('5m bars: UNAVAILABLE');
        }
    } catch { lines.push('5m bars: UNAVAILABLE'); }
    try {
        const { fetchFundingRate } = await import('../analysis/MarketDataService');
        const f = await fetchFundingRate(symbol);
        lines.push(`funding: ${f === null ? 'UNAVAILABLE' : `${(f * 100).toFixed(4)}%`}`);
    } catch { lines.push('funding: UNAVAILABLE'); }
    return lines.join('\n');
};

const defaultDeps = (user: string): TaskDeps => ({
    refusal: async () => (await import('./autonomyEngine')).backgroundCallRefusal(user),
    complete: async (prompt, system) => {
        const engine = await import('./autonomyEngine');
        const seat = await engine.resolveBackgroundSeat(user, 'maintenance');
        if (!seat) throw new Error('no background seat');
        try {
            const out = await seat.complete(prompt, system, { maxTokens: 300, temperature: 0.1 });
            await engine.recordCall(user);
            return out;
        } catch (e) {
            engine.noteProviderError();
            throw e;
        }
    },
    snapshot: buildTaskSnapshot,
    wake: (text, sid) => {
        void import('./chatStore').then(cs => cs.queueHarnessSignal(text, sid)).catch(() => { /* a lost wake is a missed report */ });
    },
});

let clock: ReturnType<typeof setInterval> | null = null;
let clockDisabled = false;

export const ensureTaskClock = (): void => {
    if (clock || clockDisabled || typeof setInterval !== 'function') return;
    clock = setInterval(() => {
        const user = getActiveUsername();
        const any = readTasks(user).some(t => t.status === 'running');
        if (!any) { if (clock) { clearInterval(clock); clock = null; } return; }
        void runDueTasks(user).catch(() => { /* next tick retries */ });
    }, TASK_TICK_MS);
};

export const stopTaskClock = (): void => {
    if (clock) { clearInterval(clock); clock = null; }
};

/** Test seam: never start a real interval. */
export const __disableTaskClockForTests = (): void => { clockDisabled = true; stopTaskClock(); };
