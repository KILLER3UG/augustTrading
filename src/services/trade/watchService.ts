/**
 * Watches the model sets with the watch_price and wake_me tools. When the price gets there, or the time is up, the
 * thread that set the watch gets a model turn. It never trades and never writes to the journal.
 * - A watch fires once and is then gone. If its deadline comes first, the thread is told that nothing happened.
 * - Watches are saved per trader, so they survive a reload. A clock runs every second while there is one.
 * - Prices come from the visible chart, and for other coins from Binance, about every 5 seconds.
 * - Only something that becomes true while August is watching counts. A condition that is already true is refused, and
 * one that came true while the app was closed is dropped silently.
 */

import { getActiveUsername } from '../../utils/activeUser';
import { fetchMarkPrice } from './markPricePoll';
import * as chatStore from './chatStore';
import {
    formatWatchEvictedForModel, formatWatchFiredForModel, formatWatchesLapsedForModel,
    watchConditionHolds, watchExpired,
    type WatchFired, type WatchItem,
} from './chartTriggers';
import type { ChartDrawing } from './chartDrawings';
import type { EvalCandle, PriceScaleMode } from './chartGeometry';
import {
    createWatchdogLatch,
    evaluateDrawingWatch,
    type DrawingWatchTriggerEvent,
    type WatchdogLatchState,
} from './watchdogCore';
import {
    drainSentinelNoticesWhenIdle,
    type SentinelMinimalContext,
    type SentinelNotice,
} from './sentinelLoop';
import { skillIndexRows, usableSkillRows, type SkillIndexRow } from '../learning/skills/skillIndex';

const WATCHES_KEY_PREFIX = 'trade_watches_v1';
const MAX_WATCHES = 10;
/** A price is only trusted while fresh: the visible-chart feed prints ~1s
 *  apart and the REST poll refreshes non-visible symbols every ~5s. Beyond
 *  this window a cached print is worse than none (the cross-symbol gate). */
const PRICE_MAX_AGE_MS = 10_000;
/** How often a coin that is not on screen is asked for, the same as in levelWatchService. */
import { PRICE_POLL_INTERVAL_MS } from './levelWatchService';

const storageKey = (user: string): string => `${WATCHES_KEY_PREFIX}_${user}`;

let watches = new Map<string, WatchItem>();
/**
 * Watches from an earlier session. The first fresh price decides: already there means dropped, otherwise they go on
 * normally.
 */
const hydrated = new Set<string>();
let loadedFor = '';
/** The last price of each coin and when it came. The chart sends only the visible coin. */
let priceBySymbol = new Map<string, { price: number; at: number }>();
const lastPollAttempt = new Map<string, number>();
const pollInFlight = new Set<string>();
const subscribers = new Set<(fired: WatchFired, remaining: WatchItem[]) => void>();
let clock: ReturnType<typeof setInterval> | null = null;

const persist = (): void => {
    try {
        localStorage.setItem(storageKey(loadedFor), JSON.stringify([...watches.values()].slice(-MAX_WATCHES)));
    } catch { /* private mode — watches live in memory this session */ }
};

/**
 * Asks for the price of every watched coin whose last one is too old, at most once per PRICE_POLL_INTERVAL_MS. Failed
 * tries count too, so a dead server isn't flooded.
 */
const pollStaleSymbols = (nowMs: number): void => {
    const targets = new Set<string>();
    for (const w of watches.values()) {
        if (w.kind !== 'price') continue;
        const entry = priceBySymbol.get(w.symbol);
        if (entry && nowMs - entry.at < PRICE_POLL_INTERVAL_MS) continue; // feed is fresh
        targets.add(w.symbol);
    }
    for (const symbol of targets) {
        if (pollInFlight.has(symbol)) continue;
        if (nowMs - (lastPollAttempt.get(symbol) ?? 0) < PRICE_POLL_INTERVAL_MS) continue;
        lastPollAttempt.set(symbol, nowMs);
        pollInFlight.add(symbol);
        void fetchMarkPrice(symbol).then(price => {
            if (price !== null) {
                priceBySymbol.set(symbol, { price, at: Date.now() });
                evaluateWatches(Date.now());
            }
        }).finally(() => pollInFlight.delete(symbol));
    }
};

const validWatch = (w: unknown): w is WatchItem => {
    const v = w as WatchItem & Record<string, unknown>;
    if (!v || typeof v !== 'object' || typeof v.id !== 'string' || typeof v.symbol !== 'string') return false;
    if (typeof v.createdAt !== 'number') return false;
    if (v.kind === 'price') {
        return (v.condition === 'above' || v.condition === 'below')
            && typeof v.price === 'number' && Number.isFinite(v.price)
            && typeof v.expiresAt === 'number' && Number.isFinite(v.expiresAt);
    }
    return v.kind === 'time' && typeof v.atMs === 'number' && Number.isFinite(v.atMs);
};

/** Loads the current trader's watches and drops those of the one before. */
const loadWatches = (): void => {
    const user = getActiveUsername();
    if (user === loadedFor) return;
    loadedFor = user;
    watches = new Map();
    hydrated.clear();
    try {
        const raw = localStorage.getItem(storageKey(user));
        const parsed: unknown = raw ? JSON.parse(raw) : [];
        if (Array.isArray(parsed)) {
            const nowMs = Date.now();
            const lapsedWhileClosed: WatchItem[] = [];
            for (const w of parsed) {
                if (validWatch(w) && !watchExpired(w, nowMs) && (w.kind === 'price' || w.atMs > nowMs - 60_000)) {
                    watches.set(w.id, w);
                    if (w.kind === 'price') hydrated.add(w.id);
                } else if (validWatch(w) && watchExpired(w, nowMs)) {
                    // The time ran out while the app was closed. The report was promised, so it still comes.
                    lapsedWhileClosed.push(w);
                }
            }
            if (lapsedWhileClosed.length > 0) {
                // The watches that SURVIVED this load are still armed; the
                // record must count them or it tells the seat nothing is
                // waiting when nine other waits are.
                recordLapses(lapsedWhileClosed.map(w => ({ watch: w, price: null, at: nowMs, expired: true })), [...watches.values()]);
                persist();
            }
        }
    } catch { /* fresh slate */ }
    syncClock();
};

const syncClock = (): void => {
    // Both kinds need the clock: reminders to fire, price watches to ask for prices. It stops when nothing is left.
    const needsClock = watches.size > 0;
    if (needsClock && !clock) {
        clock = setInterval(() => {
            const now = Date.now();
            pollStaleSymbols(now);
            evaluateWatches(now);
        }, 1000);
    }
    if (!needsClock && clock) { clearInterval(clock); clock = null; }
};

/**
 * Queues the report for the thread that set the watch. It happens here and not in a component, so that it isn't lost
 * when none is on screen.
 */
const recordWatch = (fired: WatchFired, remaining: WatchItem[]): void => {
    chatStore.queueHarnessSignal(formatWatchFiredForModel(fired, remaining.length), fired.watch.sid);
};

/** A watch that was pushed out by the limit. Its thread was promised a report, so it learns the real reason. */
const recordEviction = (evicted: WatchItem, remaining: WatchItem[]): void => {
    chatStore.queueHarnessSignal(formatWatchEvictedForModel(evicted, remaining.length), evicted.sid);
};

/** One report per session for watches that end together. The queue holds only 8, so more would push out the oldest. */
const recordLapses = (lapses: WatchFired[], remaining: WatchItem[]): void => {
    if (lapses.length === 0) return;
    const bySid = new Map<string | undefined, WatchFired[]>();
    for (const f of lapses) {
        const list = bySid.get(f.watch.sid) ?? [];
        list.push(f);
        bySid.set(f.watch.sid, list);
    }
    for (const [sid, group] of bySid) {
        chatStore.queueHarnessSignal(formatWatchesLapsedForModel(group, remaining.length), sid);
    }
};

const emit = (fired: WatchFired, remaining: WatchItem[]): void => {
    for (const cb of subscribers) {
        try { cb(fired, remaining); } catch (e) {
            // Only the notification is lost; the report is already queued.
            console.warn('[watchService] subscriber threw:', e);
        }
    }
};

/** The newest price of the coin, or null when it is older than PRICE_MAX_AGE_MS. */
const priceFor = (symbol: string, nowMs: number): number | null => {
    const entry = priceBySymbol.get(symbol);
    if (!entry || nowMs - entry.at > PRICE_MAX_AGE_MS) return null;
    return entry.price;
};

/** Evaluate every watch against the given clock + last known price; fire the
 *  ones whose condition holds (each at most once, then removed). */
const evaluateWatches = (nowMs: number): void => {
    loadWatches();
    if (watches.size === 0) return;
    const lapses: WatchFired[] = [];
    for (const w of [...watches.values()]) {
        if (watchExpired(w, nowMs)) {
            watches.delete(w.id);
            persist();
            // The report is queued here. A watch that ran out shows no system notification.
            lapses.push({ watch: w, price: null, at: nowMs, expired: true });
            continue;
        }
        // Only the price of this very coin.
        const price = priceFor(w.symbol, nowMs);
        if (hydrated.has(w.id)) {
            if (price === null) continue;            // still no fresh sight of it
            hydrated.delete(w.id);                  // THIS is the first one
            if (watchConditionHolds(w, price, nowMs)) {
                // The level was reached while the app was closed, so it is dropped silently. A watch that passes this
                // first look goes on normally.
                watches.delete(w.id);
                persist();
                continue;
            }
        }
        if (!watchConditionHolds(w, price, nowMs)) continue;
        watches.delete(w.id);
        persist();
        const remaining = [...watches.values()];
        recordWatch({ watch: w, price, at: nowMs }, remaining);
        emit({ watch: w, price, at: nowMs }, remaining);
    }
    recordLapses(lapses, [...watches.values()]);
    syncClock();
};

/**
 * Sets a watch. `liveMark` is the chart's price, when the chart shows this coin. Returns 'refused' when the condition
 * is already true; then nothing is set.
 */
export const arm = (w: WatchItem, liveMark: number | null = null): 'armed' | 'refused' => {
    loadWatches();
    if (w.kind === 'price') {
        const mark = Number.isFinite(liveMark as number) ? liveMark : priceFor(w.symbol, Date.now());
        if (mark !== null && watchConditionHolds(w, mark, Date.now())) return 'refused';
    }
    let evicted: WatchItem | null = null;
    if (watches.size >= MAX_WATCHES) {
        // The oldest goes first.
        const oldest = [...watches.values()].sort((a, b) => a.createdAt - b.createdAt)[0];
        if (oldest) {
            watches.delete(oldest.id);
            evicted = oldest;
        }
    }
    watches.set(w.id, w);
    persist();
    // Recorded AFTER the arm so the count is the set the model will actually
    // see next turn (the eviction freed one slot; the new watch took it).
    if (evicted) recordEviction(evicted, [...watches.values()]);
    syncClock();
    // A reminder whose time has already passed still gets its turn.
    evaluateWatches(Date.now());
    return 'armed';
};

/**
 * A price watch the trader sets on a level, from the chart or from Key Levels. It waits from the side the price is on
 * now, for 24 hours.
 */
export const LEVEL_WATCH_TTL_MS = 24 * 60 * 60 * 1000;

export interface LevelWatchRequest {
    symbol: string;
    price: number;
    liveMark: number | null;
    note: string;
    sid?: string;
    nowMs?: number;
}

export const buildLevelWatch = (req: LevelWatchRequest): Extract<WatchItem, { kind: 'price' }> | null => {
    if (!Number.isFinite(req.price) || req.price <= 0) return null;
    const now = req.nowMs ?? Date.now();
    const mark = req.liveMark !== null && Number.isFinite(req.liveMark) ? req.liveMark : null;
    return {
        kind: 'price',
        id: `w-${now}-${Math.random().toString(36).slice(2, 6)}`,
        symbol: req.symbol.toUpperCase(),
        condition: mark !== null && req.price < mark ? 'below' : 'above',
        price: req.price,
        note: req.note,
        expiresAt: now + LEVEL_WATCH_TTL_MS,
        createdAt: now,
        ...(req.sid ? { sid: req.sid } : {}),
    };
};

/** Arm `buildLevelWatch`. Returns the outcome and the side it chose, or null
 *  for a price that cannot be watched. */
export const armLevelWatch = (req: LevelWatchRequest): { result: 'armed' | 'refused'; condition: 'above' | 'below' } | null => {
    const w = buildLevelWatch(req);
    if (!w) return null;
    return { result: arm(w, req.liveMark), condition: w.condition };
};

export const cancel = (id: string): boolean => {
    loadWatches();
    const had = watches.delete(id);
    if (had) { persist(); syncClock(); }
    return had;
};

/** Cancel by prefix (w-cancel-all helper for the model: every watch on a
 *  symbol, or everything). */
export const cancelWhere = (pred: (w: WatchItem) => boolean): number => {
    loadWatches();
    let n = 0;
    for (const w of [...watches.values()]) {
        if (pred(w)) { watches.delete(w.id); n += 1; }
    }
    if (n > 0) { persist(); syncClock(); }
    return n;
};

export const list = (symbol?: string): WatchItem[] => {
    loadWatches();
    const all = [...watches.values()];
    return symbol ? all.filter(w => w.symbol === symbol) : all;
};

/** The live-feed tick (TradeView calls it with its mark price, ~1s): records
 *  the price and lets price watches fire the moment it touches. */
export const tick = (symbol: string, price: number): void => {
    if (!Number.isFinite(price) || price <= 0) return;
    priceBySymbol.set(symbol, { price, at: Date.now() });
    evaluateWatches(Date.now());
};

export const subscribe = (cb: (fired: WatchFired, remaining: WatchItem[]) => void): (() => void) => {
    subscribers.add(cb);
    return () => { subscribers.delete(cb); };
};

// Watches on drawings, and their quiet notes
const drawingLatchStates = new Map<string, WatchdogLatchState>();

export interface TickDrawingWatchesInput {
    symbol: string;
    drawings: ReadonlyArray<ChartDrawing>;
    activeTf: string;
    barSeconds: number;
    priceScaleMode: PriceScaleMode;
    candles: ReadonlyArray<EvalCandle>;
    livePrice: number;
    atr14: number | null;
    tickSize?: number;
    isCandleClose?: boolean;
    cooldownBars?: number;
    sid?: string;
    sentinelContext?: SentinelMinimalContext;
}

/**
 * The one skill that fits what fired (coin or kind of drawing), found the same way as for the trader's own turns. Only
 * its name is given.
 */
const sentinelSkillHint = (input: TickDrawingWatchesInput): string | undefined => {
    try {
        const tokens = [...new Set([input.symbol, ...input.drawings.map(d => d.kind)])]
            .filter((t): t is string => !!t);
        if (tokens.length === 0) return undefined;
        let best: { row: SkillIndexRow; score: number } | null = null;
        for (const row of usableSkillRows(skillIndexRows())) {
            const hay = `${row.name} ${row.description}`.toLowerCase();
            const score = tokens.reduce((n, tk) => n + (hay.includes(tk.toLowerCase()) ? 1 : 0), 0);
            if (score > 0 && (!best || score > best.score)) best = { row, score };
        }
        if (!best) return undefined;
        return `skill "${best.row.slug}" — ${best.row.description} (call skill_view {"skill":"${best.row.slug}"} before acting)`;
    } catch {
        return undefined;
    }
};

/** Checks every watched drawing against the current price or the closed candle, and returns the alerts it caused. It also
 *  clears away August's own drawings that are out of date. */
export const tickDrawingWatches = async (
    input: TickDrawingWatchesInput,
): Promise<{ events: DrawingWatchTriggerEvent[]; notices: SentinelNotice[] }> => {
    const events: DrawingWatchTriggerEvent[] = [];
    const notices: SentinelNotice[] = [];
    const ctx: SentinelMinimalContext = input.sentinelContext ?? {
        traderProfileSlice: 'Risk guard active.',
        chartManifestSummary: `${input.symbol} ${input.activeTf} mark ${input.livePrice}`,
        atr14: input.atr14,
        matchedSkillExcerpt: sentinelSkillHint(input),
    };
    const { evaluateSentinelTrigger } = await import('./sentinelRun');
    for (const drawing of input.drawings) {
        const key = `${input.symbol}:${drawing.id}`;
        const prev = drawingLatchStates.get(key) ?? createWatchdogLatch();
        const { event, nextState } = evaluateDrawingWatch({
            symbol: input.symbol,
            drawing,
            activeTf: input.activeTf,
            barSeconds: input.barSeconds,
            priceScaleMode: input.priceScaleMode,
            candles: input.candles,
            livePrice: input.livePrice,
            isCandleClose: input.isCandleClose,
            atr14: input.atr14,
            tickSize: input.tickSize,
            cooldownBars: input.cooldownBars,
            state: prev,
        });
        drawingLatchStates.set(key, nextState);
        if (!event) continue;
        events.push(event);
        const res = await evaluateSentinelTrigger(
            { source: 'drawing_watch', symbol: input.symbol, sid: input.sid, event },
            ctx,
            { sessionId: input.sid, drawings: input.drawings },
        );
        if (res.notice) notices.push(res.notice);
    }
    if (input.sid) {
        try {
            const { maintainAgentDrawings } = await import('./agentDrawings');
            await maintainAgentDrawings(input.sid, input.symbol, input.livePrice);
        } catch { /* an old drawing stays, and the watches still answer */ }
    }
    return { events, notices };
};

/** Sends the waiting notes, but only while the thread isn't answering. */
export const drainIdleSentinelNotices = (isIdle: boolean, sid?: string): SentinelNotice[] =>
    drainSentinelNoticesWhenIdle(
        isIdle,
        (signalText, targetSid) => { chatStore.queueHarnessSignal(signalText, targetSid); },
        sid,
    );

/** For tests: starts over. What is saved stays, as after a reload. */
export const __resetForTests = (): void => {
    watches = new Map();
    hydrated.clear();
    loadedFor = '';
    priceBySymbol = new Map();
    lastPollAttempt.clear();
    pollInFlight.clear();
    subscribers.clear();
    drawingLatchStates.clear();
    if (clock) { clearInterval(clock); clock = null; }
};
