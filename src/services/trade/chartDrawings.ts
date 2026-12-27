/**
 * Saves the drawings on the chart and describes them to the AI model. A drawing is stored by time and price, not by
 * pixels, so it stays in place when the chart moves. Each chat has its own drawings per coin.
 */

import { getActiveUsername } from '../../utils/activeUser';
import { phtStamp } from '../../utils/timezone';
import { fmtRiskReward, plannedRiskReward, plannedRiskRewardSigned, type PlannedRiskDirection } from '../../utils/riskReward';
import { priceArgError, usablePrice } from './tradePlanLevels';
import { parseJsonValue, readJsonRaw, removeJson, writeJson } from '../infrastructure/jsonStore';
import type { PatternAnchor } from '../../utils/patternDetection';
import { snapPriceToStructure } from '../../utils/patternDetection';
import {
    allocateDrawingShortId,
    ensureStableShortIds,
    evaluateChartDrawings,
    FIB_EXTENSION_RATIOS,
    type ChartEvaluationContext,
    type DrawingEvaluatedAtNow,
} from './chartGeometry';

/**
 * The trader's tools offer the first seven. A model also uses a channel for a range, an arrow for a level, and a
 * measured move for risk and reward.
 */
export type DrawKind =
    | 'trend' | 'hline' | 'hray' | 'vline' | 'ray' | 'rect' | 'price_range' | 'brush' | 'fib' | 'text'
    | 'channel' | 'arrow' | 'measured_move'
    | 'long_position' | 'short_position';

/** One anchor point in data space: t = unix seconds, p = price. */
export interface DrawPoint { t: number; p: number }

export interface ChartDrawing {
    id: string;
    /** A short name such as `#D1`, on the chart and in what the model reads. It stays the same when others are deleted. */
    shortId?: string;
    /** Who created the shape: `'user'` (manual canvas) or `'agent'` (tool). */
    origin?: 'user' | 'agent';
    /** Optional normalized symbol tag (`BTCUSDT`) so cross-symbol AI plan lines
     *  never leak onto another coin's chart inside the same chat thread. */
    symbol?: string;
    /** Timeframe the shape was originally anchored on (e.g. `'4h'`, `'15m'`). */
    createdOnTf?: string;
    /** Optional explicit list of timeframes on which the shape is visible. */
    visibleOnTfs?: string[];
    /**
     * For entry, stop and targets: they show on every timeframe. Other drawings stay on the timeframe where they were
     * made.
     */
    persistAcrossTf?: boolean;
    /** Monotonic edit version for optimistic updates / revision hashing. */
    version?: number;
    kind: DrawKind;
    points: DrawPoint[];
    /** CSS color the shape was drawn with. */
    color: string;
    /** Milliseconds when the user finished the shape (order for the model). */
    createdAt: number;
    /** Optional user label shown on the shape's first anchor. */
    label?: string;
    /** The price at the time of drawing. It shows how far the price has moved since. Null when it wasn't known. */
    drawnPrice?: number | null;
    /** Stroke weight in CSS px. Optional so every shape saved before the rail
     *  grew a width control still parses; `drawWidthOf` supplies the default. */
    width?: number;
    /** Drawings by a model are always dashed. */
    dash?: boolean;
    /** A locked drawing can be selected, but not moved or deleted. */
    locked?: boolean;
    /** Individually hidden via the Object Tree visibility eye. Still persisted
     *  so the trader can toggle it back on without recreating the shape. */
    hidden?: boolean;
}

/** Shapes with two points. Click twice, or press and drag. */
export const CLICK_CLICK_KINDS: ReadonlySet<DrawKind> = new Set([
    'trend', 'ray', 'rect', 'price_range', 'channel', 'fib', 'arrow', 'long_position', 'short_position',
]);

/** A pointer press-release inside this distance of its press point is a CLICK
 *  (arms click-click placement), not a drag (commits immediately). */
export const CLICK_COMMIT_THRESHOLD_PX = 6;

export const MAX_DRAWINGS_PER_SYMBOL = 40;
export const MAX_POINTS_PER_DRAWING = 200;

/**
 * The limit per chat, next to the one per coin. The coins with the newest drawings stay, and a dropped coin is
 * reported. It keeps the store near the 1 MB that a backup takes.
 */
export const MAX_COINS_PER_SESSION_DRAWINGS = 20;

const KINDS: readonly string[] = [
    'trend', 'hline', 'hray', 'vline', 'ray', 'rect', 'price_range', 'brush', 'fib', 'text',
    'channel', 'arrow', 'measured_move', 'long_position', 'short_position',
];

/** Fibonacci retracement ratios drawn between a fib's two anchors. */
export const FIB_RATIOS = [0, 0.236, 0.382, 0.5, 0.618, 0.705, 0.786, 1] as const;

/**
 * The colors of the drawing tools. Written out, because the tool bar reads them outside the page. The green and red
 * must match the candles.
 */
export const DRAW_COLORS = ['#e8a33d', '#22d3ee', '#10b981', '#f43f5e', '#e879f9', '#f4f1ea'] as const;

/** A fixed choice, so that a line can be drawn the same way again. The first one is for the inner lines of a Fibonacci. */
export const DRAW_WIDTHS = [1, 2, 3, 4] as const;
export const DRAW_WIDTH_DEFAULT = 2;

export const nextDrawWidth = (current: number): number => {
    const i = DRAW_WIDTHS.indexOf(current as (typeof DRAW_WIDTHS)[number]);
    return DRAW_WIDTHS[(i < 0 ? 1 : i + 1) % DRAW_WIDTHS.length];
};

/** A shape's stroke weight, with the default a pre-width drawing reads at. */
export const drawWidthOf = (d: ChartDrawing): number => d.width ?? DRAW_WIDTH_DEFAULT;

/** What the tool rail's pointer flow puts on the overlay: 'cursor' is the
 *  chart's native pan/zoom, 'erase' deletes a user shape, the rest are the
 *  DrawKinds themselves. */
export type DrawTool = 'cursor' | DrawKind | 'erase' | 'measure';

const storageKey = (username: string, symbol: string): string =>
    `trade_drawings_v1_${username}_${symbol.toUpperCase()}`;

const sessionStorageKey = (username: string, sessionId: string): string =>
    `trade_session_drawings_v1_${username}_${sessionId}`;

const sessionModelStorageKey = (username: string, sessionId: string): string =>
    `trade_session_model_v1_${username}_${sessionId}`;

const finiteNum = (v: unknown): number | null => {
    const n = typeof v === 'number' ? v : Number(v);
    return Number.isFinite(n) ? n : null;
};

const validPoint = (p: unknown): p is DrawPoint => {
    const v = p as DrawPoint;
    return !!v && typeof v === 'object' && finiteNum(v.t) !== null && finiteNum(v.p) !== null;
};

const validDrawing = (d: unknown): d is ChartDrawing => {
    const v = d as ChartDrawing;
    if (!v || typeof v !== 'object') return false;
    if (typeof v.id !== 'string' || !KINDS.includes(v.kind)) return false;
    if (!Array.isArray(v.points) || v.points.length === 0) return false;
    if (typeof v.color !== 'string') return false;
    return true;
};

const normalizeDrawingMetadata = (d: ChartDrawing): ChartDrawing => ({
    ...d,
    shortId: typeof d.shortId === 'string' && /^#D\d+$/.test(d.shortId.trim()) ? d.shortId.trim() : undefined,
    origin: d.origin === 'user' || d.origin === 'agent' ? d.origin : undefined,
    createdOnTf: typeof d.createdOnTf === 'string' && d.createdOnTf.trim() ? d.createdOnTf.trim() : undefined,
    visibleOnTfs: Array.isArray(d.visibleOnTfs)
        ? d.visibleOnTfs.filter((tf): tf is string => typeof tf === 'string' && tf.trim().length > 0)
        : undefined,
    version: typeof d.version === 'number' && Number.isInteger(d.version) && d.version > 0 ? d.version : undefined,
    drawnPrice: finiteNum(d.drawnPrice) ?? undefined,
    hidden: d.hidden === true ? true : undefined,
    points: d.points.filter(validPoint).slice(0, MAX_POINTS_PER_DRAWING),
});

/** Read + validate + bound the stored shapes for one symbol; garbage → []. */
export const loadDrawings = (symbol: string, username = getActiveUsername()): ChartDrawing[] => {
    try {
        const raw = localStorage.getItem(storageKey(username, symbol));
        if (!raw) return [];
        const parsed: unknown = JSON.parse(raw);
        if (!Array.isArray(parsed)) return [];
        const cleaned = parsed.filter(validDrawing)
            .map(normalizeDrawingMetadata)
            .filter(d => d.points.length > 0)
            .slice(-MAX_DRAWINGS_PER_SYMBOL);
        return ensureStableShortIds(cleaned, symbol);
    } catch {
        return [];
    }
};

/** Shared validation/bounding for a parsed drawing array (garbage → []). */
const sanitizeDrawings = (parsed: unknown): ChartDrawing[] => {
    if (!Array.isArray(parsed)) return [];
    return (parsed as unknown[]).filter(validDrawing)
        .map(normalizeDrawingMetadata)
        .filter(d => d.points.length > 0)
        .slice(-MAX_DRAWINGS_PER_SYMBOL);
};

/**
 * The drawings of a chat, by coin. The trader's and the model's are saved apart. On the desktop each is a file, in a
 * browser it is `localStorage`. Saves wait a moment, and until then a copy in memory has the newest state.
 */
const DRAWINGS_FLUSH_MS = 400;
const coinMapMirror = new Map<string, Record<string, ChartDrawing[]>>();
const pendingFlushes = new Map<string, ReturnType<typeof setTimeout>>();
/** Deleted since the start. A save that was already waiting must not bring them back. */
const deletedStores = new Set<string>();

/**
 * What the next save must not lose. `keep`: coins that got drawings, even old ones. `cleared`: coins that were emptied,
 * so the stored drawings must not come back. Both are forgotten once the save worked.
 */
const flushGuards = new Map<string, { keep: Set<string>; cleared: Set<string> }>();
const guardsFor = (storeKey: string): { keep: Set<string>; cleared: Set<string> } => {
    let guards = flushGuards.get(storeKey);
    if (!guards) {
        guards = { keep: new Set(), cleared: new Set() };
        flushGuards.set(storeKey, guards);
    }
    return guards;
};

/** Stores that were read. A save to one that wasn't must read it first, or the drawings on other coins would be lost. */
const mirrorLoaded = new Set<string>();

/** True only when the data is really saved, because the caller then deletes the old copy. */
const flushCoinMap = (storeKey: string): Promise<boolean> => {
    const timer = pendingFlushes.get(storeKey);
    if (timer !== undefined) { clearTimeout(timer); pendingFlushes.delete(storeKey); }
    if (deletedStores.has(storeKey)) return Promise.resolve(false);
    const mirror = coinMapMirror.get(storeKey);
    if (!mirror) return Promise.resolve(false);
    if (mirrorLoaded.has(storeKey)) {
        return writeJson(storeKey, mirror).then(res => {
            if (res.ok) flushGuards.delete(storeKey);
            return res.ok;
        });
    }
    return readCoinMap(storeKey).then(res => {
        if (deletedStores.has(storeKey)) return false; // deleted mid-read
        // The store couldn't be read, which doesn't mean it is empty. A save now would drop the other coins. The next
        // load tries again.
        if (!res.ok) return false;
        const guards = flushGuards.get(storeKey);
        const merged = { ...res.value, ...mirror };
        for (const coin of guards?.cleared ?? []) delete merged[coin];
        const fitted = fitCoinMap(merged, guards?.keep);
        reportDroppedCoins(fitted.dropped);
        mirrorLoaded.add(storeKey);
        coinMapMirror.set(storeKey, fitted.store);
        return writeJson(storeKey, fitted.store).then(r => {
            if (r.ok) flushGuards.delete(storeKey);
            return r.ok;
        });
    }).catch(() => false);
};

/** For a change of chat and when the app closes. */
export const flushDrawings = (): Promise<unknown> =>
    Promise.all([...pendingFlushes.keys()].map(flushCoinMap));

if (typeof window !== 'undefined') {
    const flush = (): void => { void flushDrawings(); };
    window.addEventListener('beforeunload', flush);
    document.addEventListener('visibilitychange', () => { if (document.hidden) flush(); });
}

const parseCoinMapValue = (parsed: unknown): Record<string, ChartDrawing[]> | null => {
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const obj = parsed as Record<string, unknown>;
    const store: Record<string, ChartDrawing[]> = {};
    if (typeof obj.symbol === 'string' && Array.isArray(obj.drawings)) {
        // Earlier single-symbol shape → migrate that one coin.
        store[(obj.symbol as string).toUpperCase()] = sanitizeDrawings(obj.drawings);
    } else {
        for (const [coin, list] of Object.entries(obj)) {
            if (Array.isArray(list)) store[coin] = sanitizeDrawings(list);
        }
    }
    return store;
};

/** Read one coin-map bucket. A read failure is reported; corrupt bytes read
 *  as an empty map, so the mirror can repair them on the next flush. */
const readCoinMap = async (storeKey: string): Promise<{ ok: true; value: Record<string, ChartDrawing[]> } | { ok: false; error: string }> => {
    const res = await readJsonRaw(storeKey);
    if (!res.ok) return res;
    if (res.value === null) return { ok: true, value: {} };
    const parsed = parseJsonValue(res.value, 'drawings');
    return { ok: true, value: parsed.ok ? (parseCoinMapValue(parsed.value) ?? {}) : {} };
};

/**
 * Keeps the coins with the newest drawings and names those it dropped. `mustKeep` lists coins that always stay. Only a
 * save drops coins, never a load.
 */
const fitCoinMap = (store: Record<string, ChartDrawing[]>, mustKeep?: Iterable<string>): { store: Record<string, ChartDrawing[]>; dropped: string[] } => {
    const coins = Object.keys(store);
    if (coins.length <= MAX_COINS_PER_SESSION_DRAWINGS) return { store, dropped: [] };
    const newestAt = (coin: string): number => store[coin].reduce((n, d) => Math.max(n, d.createdAt || 0), 0);
    const ranked = [...coins].sort((a, b) => newestAt(b) - newestAt(a));
    const keep = new Set(ranked.slice(0, MAX_COINS_PER_SESSION_DRAWINGS));
    const pinned = new Set([...(mustKeep ?? [])].filter(c => (store[c]?.length ?? 0) > 0));
    for (const coin of pinned) {
        if (keep.has(coin)) continue;
        for (let i = ranked.length - 1; i >= 0; i--) {
            const victim = ranked[i];
            if (keep.has(victim) && !pinned.has(victim)) {
                keep.delete(victim);
                break;
            }
        }
        keep.add(coin);
    }
    const dropped = coins.filter(c => !keep.has(c));
    const next: Record<string, ChartDrawing[]> = {};
    for (const c of coins) if (keep.has(c)) next[c] = store[c];
    return { store: next, dropped };
};

const reportDroppedCoins = (dropped: string[]): void => {
    if (dropped.length > 0) {
        console.warn(`[chartDrawings] dropped ${dropped.length} oldest coin bucket(s) over the ${MAX_COINS_PER_SESSION_DRAWINGS}-coin cap: ${dropped.join(', ')}`);
    }
};

/** Reads the store once. After that the copy in memory answers. */
const loadCoinMap = async (storeKey: string): Promise<Record<string, ChartDrawing[]>> => {
    if (coinMapMirror.has(storeKey)) return coinMapMirror.get(storeKey)!;
    const res = await readCoinMap(storeKey);
    // A write that happened while the read was in flight wins.
    if (coinMapMirror.has(storeKey)) return coinMapMirror.get(storeKey)!;
    if (!res.ok) {
        // The store couldn't be read. An empty copy would replace the file at the next save, so nothing is kept and the
        // next load tries again.
        return {};
    }
    coinMapMirror.set(storeKey, res.value);
    mirrorLoaded.add(storeKey);
    return coinMapMirror.get(storeKey)!;
};

const saveCoinMap = (storeKey: string, symbol: string, drawings: ChartDrawing[]): void => {
    const wanted = symbol.toUpperCase();
    const store = coinMapMirror.get(storeKey) ?? {};
    store[wanted] = drawings.slice(-MAX_DRAWINGS_PER_SYMBOL)
        .map(d => ({ ...d, points: d.points.slice(0, MAX_POINTS_PER_DRAWING) }));
    const guards = guardsFor(storeKey);
    if (store[wanted].length > 0) {
        // Only the LATEST write is pinned: the cap still ranks everything else
        // by recency, while the legacy migration's coin survives its own flush.
        guards.keep.clear();
        guards.keep.add(wanted);
        guards.cleared.delete(wanted);
    } else {
        guards.cleared.add(wanted);
        guards.keep.delete(wanted);
    }
    const fitted = fitCoinMap(store, guards.keep);
    reportDroppedCoins(fitted.dropped);
    coinMapMirror.set(storeKey, fitted.store);
    if (pendingFlushes.has(storeKey)) clearTimeout(pendingFlushes.get(storeKey)!);
    pendingFlushes.set(storeKey, setTimeout(() => { pendingFlushes.delete(storeKey); void flushCoinMap(storeKey); }, DRAWINGS_FLUSH_MS));
};

/** From the copy in memory. Empty before the first load. */
export const readSessionDrawingsSync = (bucket: 'user' | 'model', sessionId: string, symbol: string, username = getActiveUsername()): ChartDrawing[] =>
    coinMapMirror.get(bucket === 'user'
        ? sessionStorageKey(username, sessionId)
        : sessionModelStorageKey(username, sessionId))?.[symbol.toUpperCase()] ?? [];

const hydrateBucketDrawings = (
    list: ChartDrawing[],
    symbol: string,
    defaultOrigin: 'user' | 'agent',
): ChartDrawing[] => {
    if (list.length === 0) return list;
    const withOrigin = list.map(d => (d.origin ? d : { ...d, origin: defaultOrigin }));
    return ensureStableShortIds(withOrigin, symbol);
};

/** The trader's drawings on one coin. A new chat starts empty. */
export const loadSessionDrawings = async (sessionId: string, symbol: string, username = getActiveUsername()): Promise<ChartDrawing[]> => {
    const raw = (await loadCoinMap(sessionStorageKey(username, sessionId)))[symbol.toUpperCase()] ?? [];
    return hydrateBucketDrawings(raw, symbol, 'user');
};

/**
 * The drawings of a chat. The first time, it also takes over drawings from before each chat had its own. A coin that
 * already has drawings is left alone. The old copy is deleted only after the save worked.
 */
export const loadSessionDrawingsWithLegacy = async (sessionId: string, symbol: string, username = getActiveUsername()): Promise<ChartDrawing[]> => {
    const wanted = symbol.toUpperCase();
    const sessionKey = sessionStorageKey(username, sessionId);
    const existing = (await loadCoinMap(sessionKey))[wanted];
    if (existing && existing.length > 0) return hydrateBucketDrawings(existing, symbol, 'user');
    const legacy = hydrateBucketDrawings(loadDrawings(symbol, username), symbol, 'user');
    if (legacy.length === 0) return existing ?? [];
    saveCoinMap(sessionKey, wanted, legacy);
    void flushCoinMap(sessionKey).then(ok => {
        if (!ok) return;
        try { localStorage.removeItem(storageKey(username, wanted)); } catch { /* nothing left to clean */ }
    });
    return legacy;
};

export const saveSessionDrawings = (sessionId: string, symbol: string, drawings: ChartDrawing[], username = getActiveUsername()): void =>
    saveCoinMap(sessionStorageKey(username, sessionId), symbol, hydrateBucketDrawings(drawings, symbol, 'user'));

/** The model's drawings are saved apart, so clearing one side leaves the other. */
export const loadSessionModelDrawings = async (sessionId: string, symbol: string, username = getActiveUsername()): Promise<ChartDrawing[]> => {
    const raw = (await loadCoinMap(sessionModelStorageKey(username, sessionId)))[symbol.toUpperCase()] ?? [];
    return hydrateBucketDrawings(raw, symbol, 'agent');
};

export const saveSessionModelDrawings = (sessionId: string, symbol: string, drawings: ChartDrawing[], username = getActiveUsername()): void =>
    saveCoinMap(sessionModelStorageKey(username, sessionId), symbol, hydrateBucketDrawings(drawings, symbol, 'agent'));

/** Both kinds, and the copy in memory too, or they would come back. */
export const deleteSessionDrawings = async (sessionId: string, username = getActiveUsername()): Promise<void> => {
    for (const storeKey of [sessionStorageKey(username, sessionId), sessionModelStorageKey(username, sessionId)]) {
        const timer = pendingFlushes.get(storeKey);
        if (timer !== undefined) { clearTimeout(timer); pendingFlushes.delete(storeKey); }
        deletedStores.add(storeKey); // an in-flight flush must not resurrect this
        coinMapMirror.delete(storeKey);
        mirrorLoaded.delete(storeKey);
        await removeJson(storeKey);
    }
};

/** After a restore, the next read must come from the store. */
export const resetDrawingsCache = (): void => {
    for (const timer of pendingFlushes.values()) clearTimeout(timer);
    pendingFlushes.clear();
    coinMapMirror.clear();
    mirrorLoaded.clear();
    deletedStores.clear();
};

export const createDrawingId = (): string =>
    `d-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

/** Palette names the model may use in draw_on_chart (mapped to the chart's
 *  TradingView-style DRAW_COLORS). Same values as the tool palette above, so a
 *  line the model draws and a line the trader draws are the same green. */
export const MODEL_COLOR_NAMES = { emerald: '#0bc67a', rose: '#f6465d', amber: '#f08800', sky: '#4d9fff', violet: '#c084fc' } as const;
export type ModelColorName = keyof typeof MODEL_COLOR_NAMES;

/** Default anchors: a line spans the last 40 bars → now. */
const DEFAULT_START_BARS_AGO = 40;

/**
 * Turns a model's drawing into times and prices. A model gives prices and "bars ago", because it doesn't know the exact
 * times.
 */
/** Past this gap the level is far enough from price that the model was not
 *  reading the current market. Generous on purpose - see the draw site.
 */
export const PRICE_ALREADY_PAST_PCT = 2;

export const drawingFromChartTool = (
    args: {
        kind?: unknown;
        prices?: unknown;
        startBarsAgo?: unknown;
        endBarsAgo?: unknown;
        color?: unknown;
        label?: unknown;
    },
    ctx: {
        lastBarTime: number;
        barSeconds: number;
        drawnPrice?: number | null;
        klines?: readonly { high: number; low: number }[];
        symbol?: string;
        interval?: string;
        existing?: ReadonlyArray<Pick<ChartDrawing, 'shortId'>>;
    },
): { drawings: ChartDrawing[]; error?: string; note?: string } => {
    const kindRaw = typeof args.kind === 'string' ? args.kind : '';
    const kindMap: Record<string, DrawKind> = {
        hline: 'hline', horizontal: 'hline', level: 'hline',
        trend: 'trend', trendline: 'trend', line: 'trend', diagonal: 'trend',
        ray: 'ray',
        zone: 'rect', rect: 'rect', rectangle: 'rect', box: 'rect',
        fib: 'fib', retracement: 'fib', 'fib-retracement': 'fib',
        text: 'text', note: 'text', annotation: 'text',
        // A band between two parallel lines, e.g. a support/resistance range.
        channel: 'channel', range: 'channel', band: 'channel', corridor: 'channel',
        // A directed pointer at a level ("the close is here").
        arrow: 'arrow', pointer: 'arrow', marker: 'arrow',
        // The TradingView measured move: entry → stop (risk) and entry → first
        // target (reward), labelled with both distances.
        measured_move: 'measured_move', 'measured-move': 'measured_move',
        measuredmove: 'measured_move', riskreward: 'measured_move',
        'risk-reward': 'measured_move', rr: 'measured_move',
    };
    const kind = kindMap[kindRaw.toLowerCase().replace(/\s+/g, '_')] ?? kindMap[kindRaw];
    if (!kind) {
        return {
            drawings: [],
            error: `unknown kind "${kindRaw}" — use hline, trend, ray, rect/zone, channel, fib, arrow, measured_move or text`,
        };
    }

    // 0 and -1 are numbers, but no prices.
    const rawPrices = Array.isArray(args.prices) ? args.prices : [];
    // hline/text are a single level; measured_move is entry + stop + target;
    // everything else is two anchors.
    const need = kind === 'hline' || kind === 'text' ? 1
        : kind === 'measured_move' ? 3
            : 2;
    if (rawPrices.length < need) {
        return {
            drawings: [],
            error: kind === 'measured_move'
                ? 'measured_move needs 3 prices in "prices": [entry, stop, firstTarget]'
                : `${kind} needs ${need} price(s) in "prices"`,
        };
    }
    const prices: number[] = [];
    for (let i = 0; i < need; i++) {
        const bad = priceArgError(rawPrices[i], `prices[${i}]`);
        if (bad) return { drawings: [], error: bad };
        prices.push(Number(rawPrices[i]));
    }

    const barAt = (barsAgo: number): number => Math.round(ctx.lastBarTime - barsAgo * ctx.barSeconds);
    const start = Number.isFinite(Number(args.startBarsAgo)) ? Math.max(0, Number(args.startBarsAgo)) : DEFAULT_START_BARS_AGO;
    const end = Number.isFinite(Number(args.endBarsAgo)) ? Math.max(0, Number(args.endBarsAgo)) : 0;
    // A measured move is a vertical stack at one bar, so it has no start/end
    // ordering to violate; every other two-anchor shape needs one.
    const needsOrdering = kind !== 'hline' && kind !== 'text' && kind !== 'measured_move';
    if (needsOrdering && start <= end) {
        return { drawings: [], error: 'startBarsAgo must be greater than endBarsAgo (start is the older anchor)' };
    }

    const colorName = typeof args.color === 'string' && args.color in MODEL_COLOR_NAMES ? args.color as ModelColorName : 'sky';
    const color = MODEL_COLOR_NAMES[colorName];
    const label = typeof args.label === 'string' && args.label.trim() ? args.label.trim().slice(0, 40) : undefined;

    const points: DrawPoint[] = kind === 'hline' || kind === 'text'
        ? [{ t: barAt(end), p: prices[0] }]
        : kind === 'measured_move'
            // Entry, stop and first target all read as three points on the
            // same bar: the measured move is a vertical stack at one moment,
            // not a shape spanning time.
            ? [
                { t: barAt(end), p: prices[0] },
                { t: barAt(end), p: prices[1] },
                { t: barAt(end), p: prices[2] },
            ]
            : [{ t: barAt(start), p: prices[0] }, { t: barAt(end), p: prices[1] }];

    // Moves a level to the swing it meant, because a model reads prices off slightly wrong. Only for a horizontal line:
    // moving one end of a slanted line would change its slope.
    let snapNote = '';
    let throughNote = '';
    if (kind === 'hline') {
        const drawn = finiteNum(ctx.drawnPrice);
        if (drawn !== null && drawn > 0 && ctx.klines && ctx.klines.length > 0) {
            const snapped = snapPriceToStructure(prices[0], ctx.klines);
            if (snapped.snapped) {
                snapNote = ` (snapped to the swing at ${snapped.price}, ${Math.abs(((snapped.price - prices[0]) / prices[0]) * 100).toFixed(2)}% from your ${prices[0]})`;
                points[0].p = snapped.price;
            }
            // Says how far the price is from the level, without calling it wrong. Below 2% it says nothing, or the
            // model would stop reading the note.
            const gapPct = Math.abs((points[0].p - drawn) / drawn) * 100;
            if (gapPct > PRICE_ALREADY_PAST_PCT) {
                throughNote = ` NOTE: price is ${drawn}, ${gapPct.toFixed(1)}% ${drawn < points[0].p ? 'above' : 'below'} your level at ${points[0].p}. If you meant a level price is currently holding, this is not it.`;
            }
        } else if (drawn === null || drawn <= 0) {
            // A missing, zero or negative mark must never reach the percentage
            // math: |(level − 0) / 0| printed "Infinity% above your level" and
            // read like a harness bug. Say the mark is unavailable instead.
            throughNote = ' NOTE: live mark unavailable — the distance/staleness note for this level was skipped.';
        }
    }

    const shortId = allocateDrawingShortId(ctx.symbol, ctx.existing);
    return {
        drawings: [{
            id: createDrawingId(),
            shortId,
            origin: 'agent',
            createdOnTf: ctx.interval,
            version: 1,
            kind,
            points,
            color,
            createdAt: Date.now(),
            label,
            drawnPrice: finiteNum(ctx.drawnPrice ?? undefined) ?? undefined,
        }],
        note: `${snapNote}${throughNote}`,
    };
};

const parseOptionalDirection = (raw: unknown): { direction?: PlannedRiskDirection; error?: string } => {
    if (raw === undefined || raw === null || raw === '') return {};
    if (typeof raw !== 'string') return { error: 'direction must be "Long" or "Short"' };
    const norm = raw.trim().toLowerCase();
    if (norm === 'long') return { direction: 'Long' };
    if (norm === 'short') return { direction: 'Short' };
    return { error: `invalid direction "${raw}" — use "Long" or "Short"` };
};

/**
 * Lines for entry, stop and targets. The stop and the targets must be on opposite sides of the entry, and must fit
 * `direction` when it is given.
 */
export const drawingsFromLevelTool = (
    args: { entry?: unknown; stopLoss?: unknown; takeProfits?: unknown; direction?: unknown },
    ctx?: {
        drawnPrice?: number | null;
        symbol?: string;
        interval?: string;
        existing?: ReadonlyArray<Pick<ChartDrawing, 'shortId'>>;
    },
): { drawings: ChartDrawing[]; error?: string } => {
    const dirParsed = parseOptionalDirection(args.direction);
    if (dirParsed.error) return { drawings: [], error: dirParsed.error };

    const num = (v: unknown): number | null => usablePrice(v);
    const entry = num(args.entry);
    const stop = num(args.stopLoss);
    // One bad target doesn't drop the good ones.
    const tps = (Array.isArray(args.takeProfits) ? args.takeProfits : [])
        .map((raw, i) => {
            const bad = priceArgError(raw, `takeProfits[${i}]`);
            if (bad) return null;
            return Number(raw);
        })
        .filter((n): n is number => n !== null)
        .slice(0, 5);
    if (entry === null) {
        // A missing entry and an entry of 0 are different mistakes, so the model gets different messages.
        const absent = args.entry === undefined || args.entry === null || args.entry === '';
        return {
            drawings: [],
            error: absent ? 'entry price is required' : priceArgError(args.entry, 'entry') ?? 'entry price is required',
        };
    }
    if (stop === null && tps.length === 0) return { drawings: [], error: 'provide stopLoss and/or takeProfits' };

    if (stop !== null && stop === entry) {
        return { drawings: [], error: `stopLoss (${stop}) cannot equal entry (${entry})` };
    }
    const equalTp = tps.find(tp => tp === entry);
    if (equalTp !== undefined) {
        return { drawings: [], error: `takeProfit (${equalTp}) cannot equal entry (${entry})` };
    }

    const effectiveDir: PlannedRiskDirection | null = dirParsed.direction
        ?? (stop !== null ? (stop < entry ? 'Long' : 'Short') : null);

    if (effectiveDir === 'Long') {
        if (stop !== null && stop >= entry) {
            return { drawings: [], error: `inverted Long bracket: stopLoss (${stop}) must be below entry (${entry})` };
        }
        const badTp = tps.find(tp => tp <= entry);
        if (badTp !== undefined) {
            return { drawings: [], error: `inverted Long bracket: takeProfit (${badTp}) must be above entry (${entry})` };
        }
        if (stop !== null && tps.length > 0) {
            const signed = plannedRiskRewardSigned({ entry, stopLoss: stop, takeProfits: tps, direction: 'Long' });
            if (signed.inverted) {
                return { drawings: [], error: `inverted Long bracket: ${signed.fixes.join('; ') || 'stopLoss and takeProfits contradict direction'}` };
            }
        }
    } else if (effectiveDir === 'Short') {
        if (stop !== null && stop <= entry) {
            return { drawings: [], error: `inverted Short bracket: stopLoss (${stop}) must be above entry (${entry})` };
        }
        const badTp = tps.find(tp => tp >= entry);
        if (badTp !== undefined) {
            return { drawings: [], error: `inverted Short bracket: takeProfit (${badTp}) must be below entry (${entry})` };
        }
        if (stop !== null && tps.length > 0) {
            const signed = plannedRiskRewardSigned({ entry, stopLoss: stop, takeProfits: tps, direction: 'Short' });
            if (signed.inverted) {
                return { drawings: [], error: `inverted Short bracket: ${signed.fixes.join('; ') || 'stopLoss and takeProfits contradict direction'}` };
            }
        }
    } else if (tps.length > 1) {
        // No direction and no stopLoss: all takeProfits must at least agree on side of entry.
        const firstAbove = tps[0] > entry;
        if (tps.some(tp => (tp > entry) !== firstAbove)) {
            return { drawings: [], error: `takeProfits sit on both sides of entry (${entry}); specify direction or keep all targets on one side` };
        }
    }

    const drawnPrice = finiteNum(ctx?.drawnPrice ?? undefined) ?? undefined;
    const normSym = ctx?.symbol?.trim().toUpperCase() || undefined;
    const seen: Array<Pick<ChartDrawing, 'shortId'>> = [...(ctx?.existing ?? [])];
    const mk = (price: number, label: string, color: string): ChartDrawing => {
        const shortId = allocateDrawingShortId(ctx?.symbol, seen);
        seen.push({ shortId });
        return {
            id: createDrawingId(),
            shortId,
            origin: 'agent',
            ...(normSym ? { symbol: normSym } : {}),
            createdOnTf: ctx?.interval,
            // An Entry/SL/TP plan is an EXECUTION annotation, not micro-
            // structure: the stop drawn on 15m is still the stop on 1h/4h, so
            // these lines persist across timeframe switches.
            persistAcrossTf: true,
            version: 1,
            kind: 'hline',
            points: [{ t: Date.now() / 1000, p: price }],
            color,
            createdAt: Date.now(),
            label,
            drawnPrice,
        };
    };
    const drawings: ChartDrawing[] = [mk(entry, 'Entry', MODEL_COLOR_NAMES.sky)];
    if (stop !== null) drawings.push(mk(stop, 'SL', MODEL_COLOR_NAMES.rose));
    tps.forEach((tp, i) => drawings.push(mk(tp, `TP${i + 1}`, MODEL_COLOR_NAMES.amber)));
    return { drawings };
};

/** Hides drawings that belong to another coin. One without a coin is always shown. */
export const filterDrawingsForSymbol = <T extends Pick<ChartDrawing, 'symbol'>>(
    drawings: readonly T[],
    activeSymbol: string,
): T[] => {
    const active = activeSymbol.trim().toUpperCase();
    if (!active) return [...drawings];
    return drawings.filter(d => {
        const tag = d.symbol?.trim().toUpperCase();
        return !tag || tag === active;
    });
};

/**
 * Draws a pattern from the points that the detector found. The model only says which pattern it means. If it gave the
 * prices itself, they could be slightly wrong.
 */
export const drawingsFromDetectedPattern = (
    pattern: {
        name: string;
        touches: number;
        anchors?: PatternAnchor[];
        line?: { a: PatternAnchor; b: PatternAnchor };
    },
    ctx?: {
        drawnPrice?: number | null;
        symbol?: string;
        interval?: string;
        existing?: ReadonlyArray<Pick<ChartDrawing, 'shortId'>>;
    },
): { drawings: ChartDrawing[]; error?: string } => {
    const pair = pattern.line
        ? [pattern.line.a, pattern.line.b]
        : (pattern.anchors && pattern.anchors.length >= 2
            ? [pattern.anchors[0], pattern.anchors[pattern.anchors.length - 1]]
            : null);
    if (!pair) {
        return {
            drawings: [],
            error: `"${pattern.name}" has no drawable line — the detector found the shape but kept no anchors. Re-run the scan, or place it by hand with draw_on_chart.`,
        };
    }
    const drawnPrice = finiteNum(ctx?.drawnPrice ?? undefined) ?? undefined;
    const label = `${pattern.name} · ${pattern.touches} touch${pattern.touches === 1 ? '' : 'es'}`;
    // Green when it has enough touches, blue when it doesn't.
    const color = pattern.touches >= TOUCHES_TO_CONFIRM_FOR_DRAWING
        ? MODEL_COLOR_NAMES.emerald
        : MODEL_COLOR_NAMES.sky;
    const mkPoint = (a: PatternAnchor): DrawPoint => ({ t: a.time, p: a.price });
    // With the same price at both ends it is a level, so it becomes a horizontal line.
    const flat = Math.abs(pair[1].price - pair[0].price) / Math.max(1e-9, pair[0].price) < 0.0005;
    const kind: DrawKind = flat ? 'hline' : 'trend';
    const shortId = allocateDrawingShortId(ctx?.symbol, ctx?.existing);
    return {
        drawings: [{
            id: createDrawingId(),
            shortId,
            origin: 'agent',
            createdOnTf: ctx?.interval,
            version: 1,
            kind,
            points: flat ? [mkPoint(pair[0])] : [mkPoint(pair[0]), mkPoint(pair[1])],
            color,
            createdAt: Date.now(),
            label,
            drawnPrice,
        }],
    };
};

/** The touch count at which a drawn pattern is coloured as confirmed. Mirrors
 *  patternStatus' threshold; kept here so this pure module does not have to
 *  import the detector. */
const TOUCHES_TO_CONFIRM_FOR_DRAWING = 3;

/** Null when the shape has too few points. */
export const pointsForKind = (kind: DrawKind, points: DrawPoint[]): DrawPoint[] | null => {
    if (kind === 'hline' || kind === 'hray' || kind === 'vline' || kind === 'text') {
        return points.length >= 1 ? [points[0]] : null;
    }
    if (kind === 'trend' || kind === 'ray') return points.length >= 2 ? points.slice(0, 2) : null;
    if (kind === 'rect' || kind === 'price_range' || kind === 'fib' || kind === 'channel' || kind === 'arrow') {
        return points.length >= 2 ? points.slice(0, 2) : null;
    }
    // Three anchors: entry, stop, target.
    if (kind === 'measured_move' || kind === 'long_position' || kind === 'short_position') {
        return points.length >= 3 ? points.slice(0, 3) : null;
    }
    if (kind === 'brush') return points.length >= 2 ? points.slice(0, MAX_POINTS_PER_DRAWING) : null;
    return null;
};

const fmt = (n: number): string => Number.isInteger(n) ? String(n) : n.toFixed(2);

/** How long ago a drawing was made, in the same coarse units spanName uses. */
const agoLabel = (ms: number): string => {
    const mins = Math.max(0, ms) / 60_000;
    if (mins < 1) return 'moments';
    if (mins < 60) return `${Math.round(mins)} min`;
    if (mins < 24 * 60) return `${(mins / 60).toFixed(1)} hr`;
    return `${(mins / (60 * 24)).toFixed(1)} days`;
};

/** A drawing may be out of date when the price moved 1% or 4 hours have passed. The model gets a note, no verdict. */
export const DRAWING_STALE_DRIFT_PCT = 1;
export const DRAWING_STALE_AGE_MS = 4 * 60 * 60 * 1000;

/** When it was drawn, and with `fresh` also how long ago that was and how far the price moved since. */
const freshnessNote = (d: ChartDrawing, fresh?: { priceNow: number | null; nowMs: number }): string => {
    if (!fresh) return ` (drawn ${phtStamp(d.createdAt)})`;
    const ageMs = fresh.nowMs - d.createdAt;
    const bits = [`drawn ${phtStamp(d.createdAt)}, ${agoLabel(ageMs)} ago`];
    const now = fresh.priceNow;
    const driftPct = d.drawnPrice != null && now != null && Number.isFinite(now) && d.drawnPrice !== 0
        ? ((now - d.drawnPrice) / d.drawnPrice) * 100
        : null;
    if (driftPct !== null) {
        const sign = driftPct >= 0 ? '+' : '';
        bits.push(`mark ${fmt(d.drawnPrice as number)}→${fmt(now as number)} (${sign}${driftPct.toFixed(1)}%) since`);
    }
    const stale = Math.abs(driftPct ?? 0) >= DRAWING_STALE_DRIFT_PCT || ageMs >= DRAWING_STALE_AGE_MS;
    if (stale) bits.push('POSSIBLY STALE — re-anchor against current price');
    return ` (${bits.join('; ')})`;
};

/** A rough duration name for a trendline/ray's time span, so the model
 *  knows how wide a shape is without counting seconds. */
const spanName = (seconds: number): string => {
    const mins = seconds / 60;
    if (mins < 5) return 'a few minutes';
    if (mins < 60) return `${Math.round(mins)}m`;
    if (mins < 24 * 60) return `${(mins / 60).toFixed(1)}h`;
    return `${(mins / (60 * 24)).toFixed(1)}d`;
};

const formatEvalTail = (ev: DrawingEvaluatedAtNow | undefined): string => {
    if (!ev) return '';
    const bits: string[] = [];
    if (ev.projectedPrice !== null) bits.push(`now=${fmt(ev.projectedPrice)}`);
    if (ev.bounds) bits.push(`band=${fmt(ev.bounds.lower)}–${fmt(ev.bounds.upper)}`);
    if (ev.sideRelativeToMark !== 'unknown') {
        const dist = ev.distanceAtr !== null
            ? `${ev.distanceAtr.toFixed(2)} ATR`
            : ev.distanceBps !== null
                ? `${Math.abs(ev.distanceBps).toFixed(0)} bps`
                : '';
        bits.push(dist ? `${ev.sideRelativeToMark} (${dist})` : ev.sideRelativeToMark);
    }
    if (ev.touchesCount > 0) bits.push(`${ev.touchesCount} touch${ev.touchesCount === 1 ? '' : 'es'}`);
    if (ev.fibLevels && ev.fibLevels.length > 0) {
        const keyFibs = ev.fibLevels
            .filter(f => f.ratio === 0 || f.ratio === 0.382 || f.ratio === 0.5 || f.ratio === 0.618 || f.ratio === 1)
            .map(f => `${(f.ratio * 100).toFixed(1).replace(/\.0$/, '')}%=${fmt(f.price)}`)
            .join(', ');
        if (keyFibs) bits.push(`fibs[${keyFibs}]`);
    }
    return bits.length > 0 ? ` [${bits.join(' | ')}]` : '';
};

/**
 * One line per drawing: its name, who made it, the kind and the prices. With `evalCtx` also where a line stands now,
 * how far that is in ATR and how often the price touched it.
 */
export const describeDrawingsForModel = (
    drawings: ChartDrawing[],
    fresh?: { priceNow: number | null; nowMs: number },
    evalCtx?: ChartEvaluationContext,
): string => {
    if (drawings.length === 0) return '';
    const evalById = new Map<string, DrawingEvaluatedAtNow>();
    if (evalCtx) {
        for (const ev of evaluateChartDrawings(drawings, evalCtx)) {
            evalById.set(ev.id, ev);
        }
    }
    // In the Philippines' time, like the chart.
    const describeOne = (d: ChartDrawing): string | null => {
        const ev = evalById.get(d.id);
        const handle = d.shortId ? `${d.shortId} ` : ev?.shortId ? `${ev.shortId} ` : '';
        const tfTag = d.createdOnTf ? ` [${d.createdOnTf}]` : '';
        const tag = d.label ? ` "${d.label}"` : '';
        const evalTail = formatEvalTail(ev);
        const suffix = freshnessNote(d, fresh);
        const stamp = (unixSeconds: number): string => phtStamp(unixSeconds * 1000);
        switch (d.kind) {
            case 'hline':
                return `- ${handle}horizontal line${tfTag}${tag} at price ${fmt(d.points[0].p)}${evalTail}${suffix}`;
            case 'hray':
                return `- ${handle}horizontal ray${tfTag}${tag} at price ${fmt(d.points[0].p)} from ${stamp(d.points[0].t)} extending right${evalTail}${suffix}`;
            case 'vline':
                return `- ${handle}vertical time marker${tfTag}${tag} at ${stamp(d.points[0].t)}${evalTail}${suffix}`;
            case 'trend':
            case 'ray': {
                const [a, b] = d.points;
                const slope = b.p > a.p ? 'rising' : b.p < a.p ? 'falling' : 'flat';
                const kindName = d.kind === 'trend' ? 'trendline' : 'ray';
                return `- ${handle}${slope} ${kindName}${tfTag}${tag} from ${fmt(a.p)} (${stamp(a.t)}) through ${fmt(b.p)} (${stamp(b.t)}), spans ${spanName(Math.abs(b.t - a.t))}${d.kind === 'ray' ? ', extends right' : ''}${evalTail}${suffix}`;
            }
            case 'rect': {
                const [a, b] = d.points;
                const top = Math.max(a.p, b.p);
                const bottom = Math.min(a.p, b.p);
                const left = Math.min(a.t, b.t);
                const right = Math.max(a.t, b.t);
                return `- ${handle}supply/demand zone${tfTag}${tag} between prices ${fmt(bottom)} and ${fmt(top)}, from ${stamp(left)} to ${stamp(right)}${evalTail}${suffix}`;
            }
            case 'price_range': {
                const [a, b] = d.points;
                const delta = b.p - a.p;
                const pct = a.p > 0 ? ((delta / a.p) * 100).toFixed(2) : '0.00';
                return `- ${handle}price range${tfTag}${tag} from ${fmt(a.p)} to ${fmt(b.p)} (${delta >= 0 ? '+' : ''}${pct}%)${evalTail}${suffix}`;
            }
            case 'brush': {
                const first = d.points[0];
                const last = d.points[d.points.length - 1];
                return `- ${handle}freehand sketch${tfTag}${tag} (${d.points.length} points) starting at price ${fmt(first.p)} (${stamp(first.t)}), ending at ${fmt(last.p)}${evalTail}${suffix}`;
            }
            case 'fib': {
                const [a, b] = d.points;
                const high = Math.max(a.p, b.p);
                const low = Math.min(a.p, b.p);
                const concreteFibs = ev?.fibLevels
                    ? ev.fibLevels.map(f => `${(f.ratio * 100).toFixed(1).replace(/\.0$/, '')}%=${fmt(f.price)}`).join(', ')
                    : [
                        ...FIB_RATIOS.map(r => ({ r, price: b.p - (b.p - a.p) * r })),
                        ...FIB_EXTENSION_RATIOS.map(r => ({ r, price: a.p + (b.p - a.p) * r })),
                    ]
                        // chartGeometry omits levels at/below zero on deep legs;
                        // the no-evalCtx description must make the same call.
                        .filter(x => x.price > 0)
                        .map(x => `${(x.r * 100).toFixed(1).replace(/\.0$/, '')}%=${fmt(x.price)}`)
                        .join(', ');
                return `- ${handle}fibonacci retracement${tfTag}${tag} from ${fmt(low)} to ${fmt(high)}, levels [${concreteFibs}], spans ${spanName(Math.abs(b.t - a.t))}${evalTail}${suffix}`;
            }
            case 'channel': {
                const [a, b] = d.points;
                const rising = b.p > a.p;
                return `- ${handle}${rising ? 'rising' : 'falling'} channel${tfTag}${tag} running from ${fmt(a.p)} (${stamp(a.t)}) to ${fmt(b.p)} (${stamp(b.t)}), spans ${spanName(Math.abs(b.t - a.t))}${evalTail}${suffix}`;
            }
            case 'arrow': {
                const [a, b] = d.points;
                const up = b.p > a.p;
                return `- ${handle}arrow${tfTag}${tag} pointing ${up ? 'up' : 'down'} from ${fmt(a.p)} (${stamp(a.t)}) to ${fmt(b.p)} (${stamp(b.t)})${evalTail}${suffix}`;
            }
            case 'measured_move': {
                const [entry, stop, target] = d.points;
                const risk = Math.abs(entry.p - stop.p);
                const reward = Math.abs(target.p - entry.p);
                const ratio = plannedRiskReward({
                    entry: entry.p, stopLoss: stop.p, takeProfits: [target.p],
                });
                const fmtPct = (from: number, to: number): string =>
                    (entry.p > 0 ? ` ${(((to - from) / from) * 100).toFixed(2)}%` : '');
                return `- ${handle}measured move${tfTag}${tag}: entry ${fmt(entry.p)}, stop ${fmt(stop.p)} (risk ${fmt(risk)}${fmtPct(entry.p, stop.p)}), first target ${fmt(target.p)} (reward ${fmt(reward)}${fmtPct(entry.p, target.p)}), ${fmtRiskReward(ratio, 2)}${evalTail}${suffix}`;
            }
            case 'long_position':
            case 'short_position': {
                if (d.points.length < 3) return null;
                const [entry, stop, target] = d.points;
                const dir: PlannedRiskDirection = d.kind === 'long_position' ? 'Long' : 'Short';
                const signed = plannedRiskRewardSigned({
                    entry: entry.p,
                    stopLoss: stop.p,
                    takeProfits: [target.p],
                    direction: dir,
                });
                const rrStr = signed.inverted ? 'INVERTED' : fmtRiskReward(signed.ratio, 2);
                return `- ${handle}${dir.toLowerCase()} position box${tfTag}${tag}: entry ${fmt(entry.p)}, SL ${fmt(stop.p)}, TP ${fmt(target.p)} (${rrStr})${evalTail}${suffix}`;
            }
            case 'text':
                return `- ${handle}text note${tfTag}${tag} at price ${fmt(d.points[0].p)} (${stamp(d.points[0].t)})${d.label ? `: ${d.label}` : ''}${evalTail}${suffix}`;
            default:
                return null;
        }
    };

    const hasExplicitOrigins = drawings.some(d => d.origin === 'agent');
    if (hasExplicitOrigins) {
        const userList = drawings.filter(d => d.origin !== 'agent');
        const aiList = drawings.filter(d => d.origin === 'agent');
        const blocks: string[] = [
            `DRAWINGS ON THE CHART (${drawings.length} shape${drawings.length === 1 ? '' : 's'} — ${userList.length} user, ${aiList.length} AI), times in Philippine time (UTC+8):`,
        ];
        if (userList.length > 0) {
            blocks.push('USER DRAWINGS:');
            for (const d of userList) {
                const line = describeOne(d);
                if (line) blocks.push(line);
            }
        }
        if (aiList.length > 0) {
            blocks.push('AI DRAWINGS:');
            for (const d of aiList) {
                const line = describeOne(d);
                if (line) blocks.push(line);
            }
        }
        return blocks.join('\n');
    }

    const lines = drawings.map(describeOne).filter((l): l is string => Boolean(l));
    return [`DRAWINGS ON THE CHART (user + model — ${drawings.length} shape${drawings.length === 1 ? '' : 's'}), times in Philippine time (UTC+8):`, ...lines].join('\n');
};

/** The header's Active-TF Drawing Pill count: drawings the trader made ON this
 *  timeframe (`createdOnTf`), so "3 on 15m" never counts a 4h line. */
export const activeTfDrawingCount = (
    drawings: ReadonlyArray<{ createdOnTf?: string }>,
    interval: string,
): number => drawings.filter(d => d.createdOnTf === interval).length;
