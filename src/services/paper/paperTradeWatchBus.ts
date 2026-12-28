/**
 * Passes on what happens to open paper trades: to the Live watch tab, to August's own supervisor, and to outside agents
 * that wait for it (`paper_watch`, `august-cli watch-trades`). Also keeps each profile's watch settings and the BTC
 * prices of the last minutes. The events are in memory only, so a restart begins an empty list at 1.
 */
import { createEmitter } from '../../utils/emitter';
import { getActiveUsername } from '../../utils/activeUser';
import type { PaperAccount, PaperEvent, PaperSettledTrade } from './paperCore';
import {
    createProfileWatchTracker, DEFAULT_TRADE_WATCH_CONFIG, detectTradeWatchEvents, normalizeTradeWatchConfig,
    type NewTradeWatchEvent, type PaperTradeWatchConfig, type ProfileWatchTracker, type SupervisorAction,
    type TradeWatchEvent,
} from './paperTradeWatchCore';

const MAX_EVENTS = 160;

let lastSeq = 0;
const recent: TradeWatchEvent[] = [];
const newEvent = createEmitter<TradeWatchEvent>();
/** Also when the settings change, for the Live watch tab. */
const anyChange = createEmitter();

export const subscribeTradeWatchUi = anyChange.subscribe;

/** The number of the last event. */
export const currentWatchCursor = (): number => lastSeq;

const profileKey = (profile: string): string => (profile || 'default').trim().toLowerCase();

// ── each profile's settings ─────────────────────────────────────────────────

const configKey = (profile: string): string => `august_paper_trade_watch_cfg_v1:${profileKey(profile)}`;

export const readProfileWatchConfig = (profile: string = getActiveUsername()): PaperTradeWatchConfig => {
    try {
        const saved = globalThis.localStorage?.getItem(configKey(profile));
        return normalizeTradeWatchConfig(saved ? JSON.parse(saved) as Partial<PaperTradeWatchConfig> : null);
    } catch {
        return { ...DEFAULT_TRADE_WATCH_CONFIG };
    }
};

export const writeProfileWatchConfig = (
    patch: Partial<PaperTradeWatchConfig>,
    profile: string = getActiveUsername(),
): PaperTradeWatchConfig => {
    const next = normalizeTradeWatchConfig({ ...readProfileWatchConfig(profile), ...patch });
    try {
        globalThis.localStorage?.setItem(configKey(profile), JSON.stringify(next));
    } catch { /* storage is full or absent */ }
    anyChange.emit();
    return next;
};

// ── live prices ─────────────────────────────────────────────────────────────

const BTC = 'BTCUSDT';
const BTC_WINDOW_MS = 5 * 60_000;
/** Prices closer together than this replace each other, to keep the list short. */
const BTC_SAMPLE_GAP_MS = 1_000;
/** With less history than this there is no move to speak of yet. */
const BTC_MIN_HISTORY_MS = 30_000;
const BTC_STALE_MS = 90_000;

const liveMarks = new Map<string, number>();
const btcSamples: Array<{ at: number; price: number }> = [];

/** The last price seen for each watched coin. */
export const getTrackedLiveMarks = (): Record<string, number> => Object.fromEntries(liveMarks);

const addBtcSample = (price: number, at: number): void => {
    const last = btcSamples.at(-1);
    if (last && at < last.at) return;
    if (last && at - last.at < BTC_SAMPLE_GAP_MS) Object.assign(last, { at, price });
    else btcSamples.push({ at, price });
    const tooOld = at - BTC_WINDOW_MS - 30_000;
    while (btcSamples.length > 2 && btcSamples[0].at < tooOld) btcSamples.shift();
};

export const recordLiveMarkForWatch = (symbol: string, price: number, nowMs: number = Date.now()): void => {
    if (!Number.isFinite(price) || price <= 0) return;
    const coin = symbol.trim().toUpperCase();
    liveMarks.set(coin, price);
    if (coin === BTC) addBtcSample(price, nowMs);
};

/** How far BTC moved in the last 5 minutes, in percent, or in less time when there is less. Null when unknown. */
export const getBtcMove5mPct = (nowMs: number = Date.now()): number | null => {
    const latest = btcSamples.at(-1);
    if (!latest || nowMs - latest.at > BTC_STALE_MS) return null;
    const start = btcSamples.filter(s => s.at <= latest.at - BTC_WINDOW_MS).at(-1) ?? btcSamples[0];
    return latest.at - start.at < BTC_MIN_HISTORY_MS ? null : ((latest.price - start.price) / start.price) * 100;
};

// ── events ──────────────────────────────────────────────────────────────────

const publish = (event: NewTradeWatchEvent): TradeWatchEvent => {
    lastSeq += 1;
    const full: TradeWatchEvent = { ...event, seq: lastSeq, id: `tw-${lastSeq}-${event.at.toString(36).slice(-4)}` };
    recent.push(full);
    if (recent.length > MAX_EVENTS) recent.shift();
    newEvent.emit(full);
    anyChange.emit();
    return full;
};

interface WatchFilter {
    /** `all` or nothing for every profile. */
    profile?: string;
    symbol?: string;
}

const matches = (event: TradeWatchEvent, { profile, symbol }: WatchFilter): boolean =>
    (!profile || profileKey(profile) === 'all' || profileKey(event.profile) === profileKey(profile))
    && (!symbol || event.symbol === symbol.trim().toUpperCase());

/** `sinceSeq`, or 0 when it is from before a restart: it is then higher than any number so far. */
const startAfter = (sinceSeq: number | undefined, fallback: number): number => {
    const asked = Number.isFinite(sinceSeq) ? sinceSeq as number : fallback;
    return asked > lastSeq ? 0 : asked;
};

const eventsAfter = (seq: number, filter: WatchFilter): TradeWatchEvent[] =>
    recent.filter(event => event.seq > seq && matches(event, filter));

/** Oldest first. */
export const getRecentTradeWatchEvents = (
    { sinceSeq, limit = 40, ...filter }: WatchFilter & { sinceSeq?: number; limit?: number } = {},
): TradeWatchEvent[] => eventsAfter(startAfter(sinceSeq, 0), filter).slice(-Math.max(1, limit));

export const emitSupervisorWatchEvent = (event: {
    profile: string;
    symbol: string;
    positionId: string;
    action: SupervisorAction;
    executed: boolean;
    markPrice: number;
    unrealizedR?: number;
    summary: string;
}): TradeWatchEvent => publish({
    ...event,
    at: Date.now(),
    symbol: event.symbol.trim().toUpperCase(),
    kind: 'supervisor_action',
    severity: event.action === 'CUT_EARLY' ? 'urgent' : event.action === 'HOLD' ? 'info' : 'warning',
});

// ── from the paper account ──────────────────────────────────────────────────

const trackers = new Map<string, ProfileWatchTracker>();

const trackerOf = (profile: string): ProfileWatchTracker => {
    const key = profileKey(profile);
    const tracker = trackers.get(key) ?? createProfileWatchTracker();
    trackers.set(key, tracker);
    return tracker;
};

type SupervisorSink = (events: TradeWatchEvent[]) => void;
let supervisorSink: SupervisorSink | null = null;

/** The one supervisor that gets the events of each update together. */
export const registerTradeSupervisorSink = (sink: SupervisorSink | null): void => { supervisorSink = sink; };

/**
 * The paper account tells of every live price and every order here, once the account is saved. `markPrice` must be the
 * market's own price, or null: never the price of a limit order, and never one from a past candle.
 */
export const ingestPaperWatchTick = (update: {
    profile: string;
    account: PaperAccount;
    symbol: string;
    markPrice: number | null;
    tickEvents?: readonly PaperEvent[];
    settlements?: readonly PaperSettledTrade[];
    nowMs?: number;
}): TradeWatchEvent[] => {
    const nowMs = update.nowMs ?? Date.now();
    if (update.markPrice !== null) recordLiveMarkForWatch(update.symbol, update.markPrice, nowMs);
    const events = detectTradeWatchEvents(trackerOf(update.profile), {
        ...update,
        nowMs,
        btcMove5mPct: getBtcMove5mPct(nowMs),
        config: readProfileWatchConfig(update.profile),
    }).map(publish);
    if (events.length > 0) {
        try { supervisorSink?.(events); } catch { /* the supervisor must not break the paper account */ }
    }
    return events;
};

// ── waiting for the next event ──────────────────────────────────────────────

const DEFAULT_WAIT_MS = 45_000;
/** Below the 55 seconds that the tool may take (`turnBudget.ts`). */
const MAX_WAIT_MS = 48_000;
const MAX_EVENTS_AT_ONCE = 20;

export interface WaitForWatchEventsResult {
    /** Pass it as `sinceSeq` next time. */
    cursor: number;
    timedOut: boolean;
    /** August restarted since the caller's last cursor. */
    cursorReset?: boolean;
    /** How many older events were left out. */
    missedCount?: number;
    events: TradeWatchEvent[];
}

/** Answers at once when there are events after `sinceSeq`, and otherwise with the next one. */
export const waitForTradeWatchEvents = async (
    { sinceSeq, timeoutMs = DEFAULT_WAIT_MS, signal, ...filter }: WatchFilter & {
        sinceSeq?: number;
        timeoutMs?: number;
        signal?: AbortSignal;
    },
): Promise<WaitForWatchEventsResult> => {
    const reset = sinceSeq !== undefined && sinceSeq > lastSeq ? { cursorReset: true } : {};
    const waiting = eventsAfter(startAfter(sinceSeq, lastSeq), filter);
    if (waiting.length > 0) {
        const missedCount = Math.max(0, waiting.length - MAX_EVENTS_AT_ONCE);
        return {
            cursor: lastSeq,
            timedOut: false,
            ...reset,
            ...(missedCount > 0 ? { missedCount } : {}),
            events: waiting.slice(-MAX_EVENTS_AT_ONCE),
        };
    }
    const next = await new Promise<TradeWatchEvent | null>(resolve => {
        if (signal?.aborted) { resolve(null); return; }
        const finish = (event: TradeWatchEvent | null): void => {
            clearTimeout(timer);
            unsubscribe();
            signal?.removeEventListener('abort', onAbort);
            resolve(event);
        };
        const onAbort = (): void => finish(null);
        const unsubscribe = newEvent.subscribe(event => { if (matches(event, filter)) finish(event); });
        const timer = setTimeout(() => finish(null), Math.min(MAX_WAIT_MS, Math.max(1_000, timeoutMs)));
        signal?.addEventListener('abort', onAbort, { once: true });
    });
    // The event's own number: another may have followed it before the caller gets this.
    return { cursor: next?.seq ?? lastSeq, timedOut: next === null, ...reset, events: next ? [next] : [] };
};

export const __resetTradeWatchBusForTests = (): void => {
    lastSeq = 0;
    recent.length = 0;
    trackers.clear();
    btcSamples.length = 0;
    liveMarks.clear();
    supervisorSink = null;
};
