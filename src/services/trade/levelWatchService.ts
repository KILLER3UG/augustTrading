/**
 * Watches the entry, stop and targets of the plans that a model presented, and tells the chat when the price reaches
 * one. It only warns. `OutcomeAutopilotService` decides how a logged trade ended.
 */

import { getActiveUsername } from '../../utils/activeUser';
import { fetchMarkPrice } from './markPricePoll';
import * as chatStore from './chatStore';
import {
    buildPlanLevels, detectLevelHits, formatLevelHitForModel, formatPlanExpiryForModel, planValidityMs, staleLevelsAtArm,
    type LevelHit, type PlanLevel, type WatchPlan,
} from './tradePlanLevels';
import { shouldRearmEntryWithHysteresis } from './watchdogCore';

interface ArmedPlan {
    plan: WatchPlan;
    levels: PlanLevel[];
    /** Last accepted tick for this plan (crossing/dedup anchor). */
    prev: number | null;
}

const HITS_KEY_PREFIX = 'trade_level_hits_v1';
/** Levels that were already reported. */
const MAX_LATCHED = 200;
/** Armed plans persist under the sibling key so a reload doesn't silently
 *  un-watch a live trade (deep-dive Tier-1: the latch persisted, the armed
 *  set was memory-only). */
const ARMS_KEY_PREFIX = 'trade_level_arms_v1';
const MAX_ARMS = 10;
/**
 * How often to ask for a price that the chart doesn't deliver, for example of a coin that isn't on screen.
 * `watchService` uses the same number.
 */
export const PRICE_POLL_INTERVAL_MS = 5_000;

/**
 * Whether each plan's entry was reached or its time ran out. Without the second, the share of filled plans would look
 * too good.
 */
const FILLS_KEY_PREFIX = 'trade_plan_fills_v1';
const MAX_FILL_ROWS = 300;
export interface PlanFillRow {
    planId: string;
    symbol: string;
    direction: 'Long' | 'Short';
    armedAt: number;
    at: number;
    kind: 'filled' | 'expired';
}
const fillsKey = (user: string): string => `${FILLS_KEY_PREFIX}_${user}`;
const hitsKey = (user: string): string => `${HITS_KEY_PREFIX}_${user}`;
const armsKey = (user: string): string => `${ARMS_KEY_PREFIX}_${user}`;

let armed = new Map<string, ArmedPlan>();
let fired = new Set<string>();
let firedFor = '';
const subscribers = new Set<(hit: LevelHit, plan: WatchPlan) => void>();
/** The last price per coin and when it came, from the chart or from a request. */
let priceBySymbol = new Map<string, { price: number; at: number }>();
const lastPollAttempt = new Map<string, number>();
const pollInFlight = new Set<string>();
let clock: ReturnType<typeof setInterval> | null = null;

export const readPlanFills = (): PlanFillRow[] => {
    try {
        const raw = localStorage.getItem(fillsKey(getActiveUsername()));
        const parsed: unknown = raw ? JSON.parse(raw) : [];
        return Array.isArray(parsed)
            ? parsed.filter((r): r is PlanFillRow => !!r && typeof r === 'object'
                && typeof (r as PlanFillRow).planId === 'string'
                && ((r as PlanFillRow).kind === 'filled' || (r as PlanFillRow).kind === 'expired'))
            : [];
    } catch { return []; }
};

const recordFill = (plan: WatchPlan, kind: PlanFillRow['kind'], at: number): void => {
    try {
        const rows = readPlanFills();
        if (rows.some(r => r.planId === plan.planId)) return; // one row per plan
        rows.push({ planId: plan.planId, symbol: plan.symbol, direction: plan.direction, armedAt: plan.armedAt ?? at, at, kind });
        localStorage.setItem(fillsKey(firedFor), JSON.stringify(rows.slice(-MAX_FILL_ROWS)));
    } catch { /* The watch still works. */ }
};

/** `fillRate` is null below 5 finished plans. */
export const planFillStats = (): { filled: number; expired: number; fillRate: number | null } => {
    const rows = readPlanFills();
    const filled = rows.filter(r => r.kind === 'filled').length;
    const expired = rows.filter(r => r.kind === 'expired').length;
    const n = filled + expired;
    return { filled, expired, fillRate: n >= 5 ? filled / n : null };
};

/** Disarm every plan whose entry window closed with the entry never fired,
 *  record it as a no-fill, and tell the thread that armed it. A plan whose
 *  entry fired is a live position: SL/TP still matter, so it stays. */
const sweepExpired = (nowMs: number): void => {
    let changed = false;
    for (const [id, a] of armed) {
        const until = a.plan.validUntil;
        if (typeof until !== 'number' || nowMs < until) continue;
        const entry = a.levels.find(l => l.kind === 'entry');
        if (entry && fired.has(entry.id)) continue;
        if (readPlanFills().some(r => r.planId === id && r.kind === 'filled')) continue;
        armed.delete(id);
        changed = true;
        recordFill(a.plan, 'expired', nowMs);
        chatStore.queueHarnessSignal(formatPlanExpiryForModel(a.plan, nowMs), a.plan.sid);
    }
    if (changed) { persistArmed(); syncClock(); }
};

const validPlan = (p: unknown): p is WatchPlan => {
    const v = p as WatchPlan & Record<string, unknown>;
    return !!v && typeof v === 'object'
        && typeof v.planId === 'string' && typeof v.symbol === 'string'
        && (v.direction === 'Long' || v.direction === 'Short')
        && typeof v.entry === 'number' && Number.isFinite(v.entry)
        && typeof v.stopLoss === 'number' && Number.isFinite(v.stopLoss)
        && Array.isArray(v.takeProfits)
        && v.takeProfits.every(t => typeof t === 'number' && Number.isFinite(t));
};

/** Reads the plans again after a restart. What was reported before isn't reported again. */
const loadArmed = (): void => {
    try {
        const raw = localStorage.getItem(armsKey(firedFor));
        const parsed: unknown = raw ? JSON.parse(raw) : [];
        if (!Array.isArray(parsed)) return;
        const now = Date.now();
        for (const p of parsed.slice(-MAX_ARMS)) {
            if (!validPlan(p)) continue;
            // A plan persisted before the validity window existed gets one from
            // the moment it is adopted, never an instant expiry on reload.
            const plan: WatchPlan = typeof p.validUntil === 'number'
                ? p
                : { ...p, armedAt: p.armedAt ?? now, validUntil: now + planValidityMs(p.interval) };
            armed.set(plan.planId, { plan, levels: buildPlanLevels(plan), prev: null });
        }
    } catch { /* fresh arms set */ }
};

const persistArmed = (): void => {
    try {
        const plans = [...armed.values()].slice(-MAX_ARMS).map(a => a.plan);
        if (plans.length === 0) localStorage.removeItem(armsKey(firedFor));
        else localStorage.setItem(armsKey(firedFor), JSON.stringify(plans));
    } catch { /* The plans stay in memory until the app closes. */ }
};

/** Changes to the current user's plans. Without it, one user's plan would report into another's chat. */
const loadFired = (): void => {
    const user = getActiveUsername();
    if (user === firedFor) return;
    firedFor = user;
    armed = new Map();
    fired = new Set();
    try {
        const raw = localStorage.getItem(hitsKey(user));
        const parsed: unknown = raw ? JSON.parse(raw) : [];
        if (Array.isArray(parsed)) fired = new Set(parsed.filter((x): x is string => typeof x === 'string'));
    } catch { /* fresh latch */ }
    loadArmed();
    // There may now be more or fewer plans to watch.
    syncClock();
};

const persistFired = (): void => {
    try {
        localStorage.setItem(hitsKey(firedFor), JSON.stringify([...fired].slice(-MAX_LATCHED)));
    } catch { /* What was reported stays in memory until the app closes. */ }
};

/**
 * Asks for the price of coins that have none newer than 5 seconds. A failed request counts too, so a dead server isn't
 * asked all the time.
 */
const pollStaleSymbols = (nowMs: number): void => {
    loadFired(); // a user switch mid-watch replaces `armed` (and may end the clock)
    sweepExpired(nowMs);
    if (armed.size === 0) { syncClock(); return; }
    const targets = new Set<string>();
    for (const a of armed.values()) {
        const entry = priceBySymbol.get(a.plan.symbol);
        if (entry && nowMs - entry.at < PRICE_POLL_INTERVAL_MS) continue; // feed is fresh
        targets.add(a.plan.symbol);
    }
    for (const symbol of targets) {
        if (pollInFlight.has(symbol)) continue;
        if (nowMs - (lastPollAttempt.get(symbol) ?? 0) < PRICE_POLL_INTERVAL_MS) continue;
        lastPollAttempt.set(symbol, nowMs);
        pollInFlight.add(symbol);
        void fetchMarkPrice(symbol).then(price => {
            if (price !== null) tick(symbol, price);
        }).finally(() => pollInFlight.delete(symbol));
    }
};

/** Runs as long as there is a plan, even when all prices are fresh, because the chart may stop delivering them. */
const syncClock = (): void => {
    const needsClock = armed.size > 0;
    if (needsClock && !clock) {
        clock = setInterval(() => pollStaleSymbols(Date.now()), 1000);
    }
    if (!needsClock && clock) { clearInterval(clock); clock = null; }
};

/** `priceAtArm` is the price now. A plan whose stop or target was already passed isn't watched. */
export const arm = (plan: WatchPlan, priceAtArm: number | null): void => {
    loadFired();
    const stale = staleLevelsAtArm(plan, priceAtArm);
    if (stale.length > 0) {
        stale.forEach(id => fired.add(id));
        persistFired();
        return;
    }
    // The window is stamped ONCE: a re-arm (an amended stop, an override)
    // keeps the original deadline, so editing a plan cannot extend its life.
    const now = Date.now();
    const prior = armed.get(plan.planId)?.plan;
    const armedAt = plan.armedAt ?? prior?.armedAt ?? now;
    const interval = plan.interval ?? prior?.interval;
    const validUntil = plan.validUntil ?? prior?.validUntil ?? armedAt + planValidityMs(interval);
    const stamped: WatchPlan = { ...plan, ...(interval ? { interval } : {}), armedAt, validUntil };
    armed.set(plan.planId, { plan: stamped, levels: buildPlanLevels(stamped), prev: null });
    persistArmed();
    // The chart may not deliver this coin.
    syncClock();
};

export const disarm = (planId: string): void => {
    loadFired();
    if (armed.delete(planId)) { persistArmed(); syncClock(); }
};

/** What was reported stays reported. */
export const disarmSymbol = (symbol: string): void => {
    loadFired();
    let changed = false;
    for (const [id, a] of armed) if (a.plan.symbol === symbol) { armed.delete(id); changed = true; }
    if (changed) { persistArmed(); syncClock(); }
};

/**
 * Whether the price is at or past the entry. When it moves away, the next touch is reported again. A stop or a target
 * is reported only once.
 */
const touchingEntry = (level: PlanLevel, price: number, direction: 'Long' | 'Short'): boolean => {
    if (!Number.isFinite(level.price) || level.price <= 0) return false;
    return direction === 'Long' ? price <= level.price : price >= level.price;
};

export interface LevelTickOptions {
    atr14?: number | null;
    tickSize?: number;
}

/** A new price for a coin. With `atr14` the price must move half an ATR away before the entry is reported again. */
export const tick = (symbol: string, price: number, opts?: LevelTickOptions): void => {
    loadFired(); // Before the check for an empty list.
    // may populate `armed` itself
    if (!Number.isFinite(price) || price <= 0) return; // never poison `prev`/freshness
    priceBySymbol.set(symbol, { price, at: Date.now() });
    if (armed.size === 0) return;
    const isFired = (id: string): boolean => fired.has(id);
    const atr14 = opts?.atr14 ?? null;
    const tickSize = opts?.tickSize ?? 0;
    for (const a of armed.values()) {
        if (a.plan.symbol !== symbol) continue;
        const hits = detectLevelHits(a.levels, a.plan.direction, a.prev, price, isFired);
        a.prev = price;
        for (const h of hits) fired.add(h.levelId);
        if (hits.some(h => h.kind === 'entry')) recordFill(a.plan, 'filled', Date.now());
        // ENTRY re-touch: require ATR-scaled hysteresis (`>= 0.5 * ATR(14)`)
        // when ATR is available so chop near entry never storms alerts; fall
        // back to plain far-side check when ATR is unknown.
        let rearmed = false;
        const entry = a.levels.find(l => l.kind === 'entry');
        if (entry && fired.has(entry.id)) {
            const canRearm = atr14 !== null && Number.isFinite(atr14) && atr14 > 0
                ? shouldRearmEntryWithHysteresis(entry.price, price, a.plan.direction, atr14, tickSize)
                : !touchingEntry(entry, price, a.plan.direction);
            if (canRearm) {
                fired.delete(entry.id);
                rearmed = true;
            }
        }
        if (hits.length === 0 && !rearmed) continue;
        persistFired(); // latch mutations (fires AND re-arms) persist at once
        for (const h of hits) {
            // Written into the chat here and not by the page, which may not be open. A level is reported only once, so
            // the message would be lost.
            chatStore.queueHarnessSignal(formatLevelHitForModel(a.plan, h, firedLevelsFor(a.plan.planId)), a.plan.sid);
            for (const cb of subscribers) {
                try { cb(h, a.plan); } catch (e) {
                    console.warn('[levelWatchService] subscriber threw:', e);
                }
            }
        }
    }
};

export const subscribe = (cb: (hit: LevelHit, plan: WatchPlan) => void): (() => void) => {
    subscribers.add(cb);
    return () => { subscribers.delete(cb); };
};

/** Plans currently under watch (the dock renders their levels into the
 *  model's context via describePlanForModel). loadFired() first so a
 *  user switch adopted here re-reads the incoming user's persisted arms. */
export const getArmedPlans = (): WatchPlan[] => {
    loadFired();
    sweepExpired(Date.now());
    return [...armed.values()].map(a => a.plan);
};

/** Which of an armed plan's levels have already fired. */
export const firedLevelsFor = (planId: string): string[] => {
    loadFired();
    const a = armed.get(planId);
    return a ? a.levels.map(l => l.id).filter(id => fired.has(id)) : [];
};

/** The saved data stays, as in a restart. */
export const __resetForTests = (): void => {
    armed = new Map();
    fired = new Set();
    firedFor = '';
    subscribers.clear();
    priceBySymbol = new Map();
    lastPollAttempt.clear();
    pollInFlight.clear();
    if (clock) { clearInterval(clock); clock = null; }
};
