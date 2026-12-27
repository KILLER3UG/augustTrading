/** The list of steps a model shows while it works (`update_plan`). It exists only during a turn and is kept per session. */

export type TurnPlanStepStatus = 'pending' | 'in_progress' | 'completed';

export interface TurnPlanStep {
    id: string;
    label: string;
    status: TurnPlanStepStatus;
}

export interface TurnPlan {
    steps: TurnPlanStep[];
    updatedAt: number;
}

export interface NormalizedPlan {
    ok: true;
    steps: TurnPlanStep[];
}

export interface RefusedPlan {
    ok: false;
    error: string;
}

export const PLAN_MIN_STEPS = 1;
export const PLAN_MAX_STEPS = 12;
export const PLAN_LABEL_MAX_CHARS = 80;
export const PLAN_ID_MAX_CHARS = 40;
const STATUSES: readonly TurnPlanStepStatus[] = ['pending', 'in_progress', 'completed'];

/** Checks the steps: not too many, each id once, only known states. */
export const normalizePlanSteps = (raw: unknown): NormalizedPlan | RefusedPlan => {
    const steps = (raw as { steps?: unknown } | null)?.steps;
    if (!Array.isArray(steps)) {
        return { ok: false, error: 'update_plan needs { steps: [...] }.' };
    }
    if (steps.length < PLAN_MIN_STEPS || steps.length > PLAN_MAX_STEPS) {
        return { ok: false, error: `update_plan needs ${PLAN_MIN_STEPS}–${PLAN_MAX_STEPS} steps (got ${steps.length}).` };
    }
    const seen = new Set<string>();
    const normalized: TurnPlanStep[] = [];
    for (const [i, step] of steps.entries()) {
        const row = (step ?? {}) as Record<string, unknown>;
        const id = typeof row.id === 'string' ? row.id.trim().slice(0, PLAN_ID_MAX_CHARS) : '';
        const label = typeof row.label === 'string' ? row.label.replace(/\s+/g, ' ').trim() : '';
        const status = typeof row.status === 'string' && STATUSES.includes(row.status as TurnPlanStepStatus)
            ? row.status as TurnPlanStepStatus
            : 'pending';
        if (!id || !label) return { ok: false, error: `steps[${i}] needs a non-empty id and label.` };
        if (label.length > PLAN_LABEL_MAX_CHARS) {
            return { ok: false, error: `steps[${i}].label is over ${PLAN_LABEL_MAX_CHARS} chars — use a concise step.` };
        }
        if (seen.has(id)) return { ok: false, error: `steps[${i}].id "${id}" is duplicated — ids must be unique.` };
        seen.add(id);
        normalized.push({ id, label, status });
    }
    return { ok: true, steps: normalized };
};

// The lists of the running sessions

type Listener = (sessionId: string, plan: TurnPlan | null) => void;
/** Is only told about its own session. */
type KeyedListener = (plan: TurnPlan | null) => void;
const plans = new Map<string, TurnPlan>();
const listeners = new Set<Listener>();
const keyedListeners = new Map<string, Set<KeyedListener>>();
const PLAN_MAP_CAP = 8;

const notify = (sessionId: string): void => {
    const plan = plans.get(sessionId) ?? null;
    for (const listener of listeners) {
        try { listener(sessionId, plan); } catch { /* a render listener never breaks a tool call */ }
    }
    const keyListeners = keyedListeners.get(sessionId);
    if (keyListeners) {
        for (const listener of keyListeners) {
            try { listener(plan); } catch { /* a render listener never breaks a tool call */ }
        }
    }
};

export const setTurnPlan = (sessionId: string, steps: TurnPlanStep[]): TurnPlan => {
    const key = sessionId || 'default';
    const plan: TurnPlan = { steps, updatedAt: Date.now() };
    plans.set(key, plan);
    while (plans.size > PLAN_MAP_CAP) {
        const oldest = plans.keys().next().value;
        if (oldest === undefined) break;
        plans.delete(oldest);
    }
    notify(key);
    return plan;
};

export const getTurnPlan = (sessionId: string): TurnPlan | null => plans.get(sessionId || 'default') ?? null;

/** The newest list of any session. The composer doesn't use it. */
export const getLatestTurnPlan = (): TurnPlan | null => {
    let latest: TurnPlan | null = null;
    for (const plan of plans.values()) {
        if (!latest || plan.updatedAt >= latest.updatedAt) latest = plan;
    }
    return latest;
};

export const clearTurnPlan = (sessionId: string): void => {
    const key = sessionId || 'default';
    if (!plans.delete(key)) return;
    notify(key);
};

/** Removes all lists at the end of a turn, for a caller that doesn't know the session. */
export const clearAllTurnPlans = (): void => {
    const keys = [...plans.keys()];
    if (keys.length === 0) return;
    plans.clear();
    for (const key of keys) notify(key);
};

export const subscribeTurnPlan = (listener: Listener): (() => void) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
};

/** Listens to one session only, so that two sessions at once don't mix. */
export const subscribeTurnPlanKey = (key: string, listener: KeyedListener): (() => void) => {
    const k = key || 'default';
    let set = keyedListeners.get(k);
    if (!set) { set = new Set<KeyedListener>(); keyedListeners.set(k, set); }
    set.add(listener);
    return () => {
        const current = keyedListeners.get(k);
        if (!current) return;
        current.delete(listener);
        if (current.size === 0) keyedListeners.delete(k);
    };
};

/**
 * Where the list of a composer can be: under the conversation's id, or under the dock session's own. Both are returned,
 * the conversation first.
 */
export const resolveTurnPlanKeys = (
    sessionId: string | null | undefined,
    sessions: ReadonlyArray<{ id: string; conversationId?: string }>,
): string[] => {
    const sid = (sessionId ?? '').trim();
    if (!sid) return [];
    const conversationId = sessions.find(s => s.id === sid)?.conversationId?.trim();
    return conversationId && conversationId !== sid ? [conversationId, sid] : [sid];
};

/** The first live plan across `keys` (conversation key wins). */
export const getTurnPlanForKeys = (keys: readonly string[]): TurnPlan | null => {
    for (const key of keys) {
        const plan = plans.get(key);
        if (plan) return plan;
    }
    return null;
};
