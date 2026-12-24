/**
 * triggerService — the stateful half of STANDING TRIGGERS (see triggerCore).
 *
 * Holds the trader's "whenever X, do Y" rules per user
 * (`standing_triggers_v1:<user>` in localStorage), runs one 15s clock while
 * any clock condition is armed, reads only what the armed triggers need (a
 * mark per symbol every 15s, funding every 5 minutes, a session range once
 * per session instance, the signal ledger), and on a fire WAKES THE DESK the
 * same way a watch does: a `[HARNESS TRIGGER …]` record queued into the
 * thread that set the rule, carrying the trader's own instruction.
 *
 * Advisory only, like watchService: it never trades, resolves or logs. It
 * runs while autonomy is Paused too — a trigger is the trader's explicit
 * instruction, not a background loop deciding on its own, and firing it
 * costs no background model call (the woken turn is a normal desk turn).
 */
import { getActiveUsername } from '../../utils/activeUser';
import { createEmitter } from '../../utils/emitter';
import { noteWake, recordUsage } from '../learning/featureUsage';
import {
    MAX_TRIGGERS, TRIGGER_DEFAULT_DAYS, TRIGGER_MAX_DAYS,
    describeTrigger, describeTriggerCondition, lastCompletedSession, normaliseTriggerSymbol,
    sessionRangeFrom, stepTrigger,
    type SessionRange, type StandingTrigger, type TriggerCondition, type TriggerObservation, type TriggerSession,
} from './triggerCore';
import { queueHarnessSignal } from './chatStore';
import type { MarketScanResult, MarketScanSpec } from './marketWatchCore';
import { raiseAlert, type AlertInput } from '../infrastructure/alertService';
import { fetchFundingRate } from '../analysis/MarketDataService';
import { readSignals } from '../signals/signalLedger';

const KEY_PREFIX = 'standing_triggers_v1';
export const TRIGGER_TICK_MS = 15_000;
const FUNDING_EVERY_MS = 5 * 60_000;

export const triggersKey = (user: string): string => `${KEY_PREFIX}:${(user || 'default').trim() || 'default'}`;

let loadedFor = '';
let triggers: StandingTrigger[] = [];
let clock: ReturnType<typeof setInterval> | null = null;
let ticking = false;
/** Standing triggers changed. Snapshot iteration; a listener's throw is contained. */
const triggerChanges = createEmitter();

export const subscribeTriggers = triggerChanges.subscribe;

const load = (user = getActiveUsername()): void => {
    if (user === loadedFor) return;
    loadedFor = user;
    try {
        const raw = globalThis.localStorage?.getItem(triggersKey(user));
        const parsed: unknown = raw ? JSON.parse(raw) : [];
        triggers = Array.isArray(parsed)
            ? (parsed as StandingTrigger[]).filter(t => t && typeof t.id === 'string' && t.condition && typeof t.instruction === 'string')
            : [];
    } catch {
        triggers = [];
    }
};

const persist = (): void => {
    try { globalThis.localStorage?.setItem(triggersKey(loadedFor), JSON.stringify(triggers)); } catch { /* in memory this session */ }
    triggerChanges.emit();
};

const pruneExpired = (nowMs: number): void => {
    const kept = triggers.filter(t => t.expiresAt > nowMs);
    if (kept.length === triggers.length) return;
    // The trader counts on this one while away: its end must not be silent.
    if (triggers.some(t => t.expiresAt <= nowMs && t.condition.kind === 'market_scan')) {
        void raiseAlert({ title: 'Market watch ended', body: 'It reached its end date. Start it again in the screener to keep getting alerts.' });
    }
    triggers = kept;
    persist();
};

export const listTriggers = (nowMs = Date.now()): StandingTrigger[] => {
    load();
    pruneExpired(nowMs);
    return [...triggers];
};

export interface CreateTriggerInput {
    condition: TriggerCondition;
    instruction: string;
    sid?: string;
    days?: number;
}

export const createTrigger = (
    input: CreateTriggerInput,
    nowMs = Date.now(),
): { ok: true; trigger: StandingTrigger } | { ok: false; error: string } => {
    load();
    pruneExpired(nowMs);
    const instruction = input.instruction.trim().slice(0, 300);
    if (instruction.length < 4) return { ok: false, error: 'instruction is required: what should happen when it fires' };
    const same = triggers.find(t => describeTriggerCondition(t.condition) === describeTriggerCondition(input.condition));
    if (same) return { ok: false, error: `${same.id} already covers that condition — remove it first if the instruction changed` };
    if (triggers.length >= MAX_TRIGGERS) return { ok: false, error: `${MAX_TRIGGERS} triggers already armed — remove one first` };
    const days = Math.min(TRIGGER_MAX_DAYS, Math.max(1, Math.round(input.days ?? (input.condition.kind === 'market_scan' ? TRIGGER_MAX_DAYS : TRIGGER_DEFAULT_DAYS))));
    const trigger: StandingTrigger = {
        id: `tg-${nowMs.toString(36).slice(-5)}${Math.random().toString(36).slice(2, 4)}`,
        condition: input.condition,
        instruction,
        ...(input.sid ? { sid: input.sid } : {}),
        createdAt: nowMs,
        expiresAt: nowMs + days * 86_400_000,
        fires: 0,
        state: {},
    };
    triggers = [...triggers, trigger];
    persist();
    syncClock();
    recordUsage('trigger.created');
    return { ok: true, trigger };
};

export const removeTrigger = (id: string): StandingTrigger | null => {
    load();
    const hit = triggers.find(t => t.id === id) ?? null;
    if (!hit) return null;
    triggers = triggers.filter(t => t.id !== id);
    persist();
    syncClock();
    return hit;
};

/** Tools a standing `before_commit` rule requires before a commit. */
export const beforeCommitRequirements = (nowMs = Date.now()): { id: string; tool: string; instruction: string }[] =>
    listTriggers(nowMs).flatMap(t => (t.condition.kind === 'before_commit'
        ? [{ id: t.id, tool: t.condition.requireTool, instruction: t.instruction }]
        : []));

/** The block the seat reads with every message, beside the armed watches. */
export const describeTriggersForModel = (nowMs = Date.now()): string => {
    const list = listTriggers(nowMs);
    if (list.length === 0) return '';
    return [
        '[STANDING TRIGGERS — the trader\'s "whenever X, do Y" rules; the harness fires each one on its own and wakes you with the instruction]',
        ...list.map(t => `- ${describeTrigger(t, nowMs)}`),
        'Do not set a second trigger for the same condition; remove it with standing_trigger first.',
    ].join('\n');
};

export const formatTriggerFiredForModel = (t: StandingTrigger, detail: string, nowMs: number): string => {
    const when = new Date(nowMs).toISOString().slice(11, 16);
    return `[HARNESS TRIGGER — standing trigger fired, not the user] ${t.id}: ${detail} (${when} UTC). WHENEVER ${describeTriggerCondition(t.condition)}.
The trader's standing instruction: "${t.instruction}". Do it now, with fresh reads — then tell the trader in a few lines what you found. This rule stays armed; do not re-create it.`;
};

// ── the clock ────────────────────────────────────────────────────────────────

export interface TriggerIo {
    mark: (symbol: string) => Promise<number | null>;
    /** The last CLOSED 5m bar — what a close-confirmed price_cross reads —
     *  plus the same tape's ATR(14) for the clearance filter. */
    close5m: (symbol: string, nowMs: number) => Promise<{ time: number; close: number; atr?: number | null } | null>;
    funding: (symbol: string) => Promise<number | null>;
    range: (symbol: string, session: TriggerSession, nowMs: number) => Promise<SessionRange | null>;
    resolutions: (user: string) => Promise<NonNullable<TriggerObservation['resolutions']>>;
    /** The newest finished whole-market scan; null while one runs. */
    marketScan?: (spec: MarketScanSpec, nowMs: number) => Promise<MarketScanResult | null>;
    wake: (text: string, sid?: string) => void;
    /** Tell the trader: a banner and a sound. */
    alert?: (alert: AlertInput) => void;
}

const fundingCache = new Map<string, { at: number; value: number | null }>();
const closeCache = new Map<string, { time: number; close: number; atr: number | null }>();
const BAR_5M = 300_000;
const rangeCache = new Map<string, SessionRange | null>();

const defaultIo: TriggerIo = {
    mark: async (symbol) => (await import('./markPricePoll')).fetchMarkPrice(symbol),
    close5m: async (symbol, nowMs) => {
        // The bar that closed last; fetched once per bar, not every 15s tick.
        const want = Math.floor(nowMs / BAR_5M) * BAR_5M - BAR_5M;
        const hit = closeCache.get(symbol);
        if (hit && hit.time >= want) return hit;
        const { okxInstId, fetchOkxCandles, fetchBinanceCandles } = await import('../signals/signalMarketData');
        const { atrOf } = await import('./chartIndicators');
        const inst = okxInstId(symbol);
        // 50 bars in ONE call: ATR(14) is computable from the same closed tape
        // the close read comes from, and Wilder's smoothing has converged by
        // then (the benchmark replays the same period over a long tape).
        let bars: { time: number; high: number; low: number; close: number }[] | null = null;
        if (inst) {
            const r = await fetchOkxCandles(inst, '5m', 50);
            if (r.ok) bars = r.candles;
        }
        if (!bars || bars.length === 0) bars = await fetchBinanceCandles(symbol.replace(/USDT$/, ''), '5m', 50);
        const closed = (bars ?? []).filter(b => b.time + BAR_5M <= nowMs).sort((a, b) => a.time - b.time);
        const last = closed[closed.length - 1];
        if (!last) return null;
        const atr = atrOf(closed.map(b => b.high), closed.map(b => b.low), closed.map(b => b.close), 14);
        const out = { time: last.time, close: last.close, atr: atr !== null && atr > 0 ? atr : null };
        closeCache.set(symbol, out);
        return out;
    },
    funding: async (symbol) => {
        const hit = fundingCache.get(symbol);
        if (hit && Date.now() - hit.at < FUNDING_EVERY_MS) return hit.value;
        let value: number | null;
        try { value = await fetchFundingRate(symbol); } catch { value = null; }
        fundingCache.set(symbol, { at: Date.now(), value });
        return value;
    },
    range: async (symbol, session, nowMs) => {
        const win = lastCompletedSession(session, nowMs);
        const key = `${symbol}|${win.start}`;
        if (rangeCache.has(key)) return rangeCache.get(key) ?? null;
        const { okxInstId, fetchOkxCandles, fetchBinanceCandles } = await import('../signals/signalMarketData');
        const inst = okxInstId(symbol);
        let bars: { time: number; high: number; low: number }[] | null = null;
        if (inst) {
            const r = await fetchOkxCandles(inst, '5m', 300);
            if (r.ok) bars = r.candles;
        }
        if (!bars || bars.length === 0) bars = await fetchBinanceCandles(symbol.replace(/USDT$/, ''), '5m', 400);
        const range = bars ? sessionRangeFrom(bars, win) : null;
        // Only a found range is cached: a failed fetch retries next tick.
        if (range) rangeCache.set(key, range);
        return range;
    },
    resolutions: async (user) => {
        return readSignals(user)
            .filter(r => r.resolution && r.resolution.status !== 'never_triggered')
            .map(r => ({
                symbol: normaliseTriggerSymbol(r.signal.coin),
                status: r.resolution!.status,
                outcomeR: r.resolution!.outcomeR,
                at: r.resolution!.at,
            }))
            .sort((a, b) => a.at - b.at);
    },
    marketScan: async (spec, nowMs) => (await import('./marketWatchScan')).latestMarketScan(spec, nowMs),
    alert: (alert) => { void raiseAlert(alert); },
    wake: (text, sid) => {
        try { queueHarnessSignal(text, sid); } catch { /* a lost wake is a missed alert, never a crash */ }
    },
};

const needsMark = (c: TriggerCondition): string | null =>
    ((c.kind === 'price_cross' && c.confirm === 'touch') || c.kind === 'session_sweep') ? c.symbol : null;
const needsClose = (c: TriggerCondition): string | null =>
    (c.kind === 'price_cross' && c.confirm !== 'touch') ? c.symbol : null;

/** One evaluation pass over every armed trigger. Exported for tests. */
export const tickTriggers = async (nowMs = Date.now(), io: TriggerIo = defaultIo): Promise<number> => {
    if (ticking) return 0;
    ticking = true;
    try {
        load();
        pruneExpired(nowMs);
        const armed = triggers.filter(t => t.condition.kind !== 'before_commit');
        if (armed.length === 0) return 0;
        const marks = new Map<string, number | null>();
        for (const sym of new Set(armed.map(t => needsMark(t.condition)).filter((s): s is string => !!s))) {
            try { marks.set(sym, await io.mark(sym)); } catch { marks.set(sym, null); }
        }
        const closes = new Map<string, { time: number; close: number; atr?: number | null } | null>();
        for (const sym of new Set(armed.map(t => needsClose(t.condition)).filter((s): s is string => !!s))) {
            try { closes.set(sym, await io.close5m(sym, nowMs)); } catch { closes.set(sym, null); }
        }
        let resolutions: TriggerObservation['resolutions'] | undefined;
        if (armed.some(t => t.condition.kind === 'signal_resolved')) {
            try { resolutions = await io.resolutions(loadedFor); } catch { resolutions = undefined; }
        }
        let fired = 0;
        let changed = false;
        const next: StandingTrigger[] = [];
        for (const t of triggers) {
            if (t.condition.kind === 'before_commit') { next.push(t); continue; }
            const c = t.condition;
            const obs: TriggerObservation = { nowMs };
            const sym = needsMark(c);
            if (sym) obs.mark = marks.get(sym) ?? null;
            const closeSym = needsClose(c);
            if (closeSym) {
                const bar = closes.get(closeSym) ?? null;
                obs.close5m = bar ? { time: bar.time, close: bar.close } : null;
                // No usable ATR is an honest absence, not a zero: triggerCore
                // then falls back to the close confirmation alone.
                obs.atr5m = bar?.atr ?? null;
            }
            try {
                if (c.kind === 'funding') obs.funding = await io.funding(c.symbol);
                if (c.kind === 'market_scan') obs.scan = await io.marketScan?.(c, nowMs) ?? null;
                if (c.kind === 'session_sweep') obs.range = await io.range(c.symbol, c.session, nowMs);
            } catch { /* an unread input is no observation, never a guess */ }
            if (c.kind === 'signal_resolved') {
                if (!resolutions) { next.push(t); continue; }
                obs.resolutions = resolutions;
            }
            const step = stepTrigger(t, obs);
            let out: StandingTrigger = { ...t, state: step.state };
            if (step.fire) {
                out = { ...out, fires: t.fires + 1, lastFiredAt: nowMs, lastFire: step.fire.detail.slice(0, 1200) };
                io.alert?.({ title: 'August alert', body: step.fire.detail, ...step.fire.banner, tag: t.id });
                if (!step.fire.quiet) {
                    io.wake(formatTriggerFiredForModel(out, step.fire.detail, nowMs), t.sid);
                    noteWake('trigger', undefined, nowMs);
                }
                fired += 1;
            }
            if (JSON.stringify(out) !== JSON.stringify(t)) changed = true;
            next.push(out);
        }
        // A create/remove that landed while this pass awaited wins: merge by id.
        const ids = new Set(triggers.map(t => t.id));
        const byId = new Map(next.map(t => [t.id, t]));
        triggers = triggers.map(t => byId.get(t.id) ?? t).filter(t => ids.has(t.id));
        if (changed) persist();
        return fired;
    } finally {
        ticking = false;
    }
};

const syncClock = (): void => {
    const needs = triggers.some(t => t.condition.kind !== 'before_commit');
    if (needs && !clock && typeof setInterval === 'function' && !testMode) {
        clock = setInterval(() => { void tickTriggers().catch(() => { /* next tick retries */ }); }, TRIGGER_TICK_MS);
    }
    if (!needs && clock) { clearInterval(clock); clock = null; }
};

/** Adopt the active user's triggers and start the clock (heartbeat calls it). */
export const startTriggerService = (user = getActiveUsername()): void => {
    load(user);
    syncClock();
    if (clock) void tickTriggers().catch(() => { /* next tick retries */ });
};

export const stopTriggerService = (): void => {
    if (clock) { clearInterval(clock); clock = null; }
};

let testMode = false;
/** Test seam: no real clock; forget the loaded user and caches. */
export const __resetTriggersForTests = (): void => {
    testMode = true;
    stopTriggerService();
    loadedFor = '';
    triggers = [];
    fundingCache.clear();
    rangeCache.clear();
};
