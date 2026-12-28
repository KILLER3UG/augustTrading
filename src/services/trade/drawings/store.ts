/** Saves the drawings. Each chat has its own per coin, and those of the trader and of the model are apart. */

import { getActiveUsername } from '../../../utils/activeUser';
import { parseJsonValue, readJsonRaw, removeJson, writeJson } from '../../infrastructure/jsonStore';
import { ensureStableShortIds } from './shortIds';
import {
    finiteNum, isDrawKind, MAX_COINS_PER_SESSION_DRAWINGS, MAX_DRAWINGS_PER_SYMBOL, MAX_POINTS_PER_DRAWING,
    type ChartDrawing, type DrawPoint,
} from './types';

const storageKey = (username: string, symbol: string): string =>
    `trade_drawings_v1_${username}_${symbol.toUpperCase()}`;

const sessionStorageKey = (username: string, sessionId: string): string =>
    `trade_session_drawings_v1_${username}_${sessionId}`;

const sessionModelStorageKey = (username: string, sessionId: string): string =>
    `trade_session_model_v1_${username}_${sessionId}`;

const validPoint = (p: unknown): p is DrawPoint => {
    const v = p as DrawPoint;
    return !!v && typeof v === 'object' && finiteNum(v.t) !== null && finiteNum(v.p) !== null;
};

const validDrawing = (d: unknown): d is ChartDrawing => {
    const v = d as ChartDrawing;
    if (!v || typeof v !== 'object') return false;
    if (typeof v.id !== 'string' || !isDrawKind(v.kind)) return false;
    if (!Array.isArray(v.points) || v.points.length === 0) return false;
    return typeof v.color === 'string';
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

/** Drops everything damaged and keeps the newest within the limits. */
const sanitizeDrawings = (parsed: unknown): ChartDrawing[] => {
    if (!Array.isArray(parsed)) return [];
    return (parsed as unknown[]).filter(validDrawing)
        .map(normalizeDrawingMetadata)
        .filter(d => d.points.length > 0)
        .slice(-MAX_DRAWINGS_PER_SYMBOL);
};

/** Drawings from before each chat had its own. They are in localStorage on the desktop too. */
export const loadDrawings = (symbol: string, username = getActiveUsername()): ChartDrawing[] => {
    try {
        return ensureStableShortIds(sanitizeDrawings(JSON.parse(localStorage.getItem(storageKey(username, symbol)) ?? '[]')), symbol);
    } catch {
        return [];
    }
};

type CoinMap = Record<string, ChartDrawing[]>;

/**
 * The drawings of a chat, by coin. The trader's and the model's are saved apart. On the desktop each is a file, in a
 * browser it is `localStorage`. Saves wait a moment, and until then a copy in memory has the newest state.
 */
const DRAWINGS_FLUSH_MS = 400;
const coinMapMirror = new Map<string, CoinMap>();
const pendingFlushes = new Map<string, ReturnType<typeof setTimeout>>();
/** Deleted since the start. A save that was already waiting must not bring them back. */
const deletedStores = new Set<string>();

/**
 * What the next save must not lose. `keep`: coins that got drawings, even old ones. `cleared`: coins that were emptied,
 * so the stored drawings must not come back. Both are forgotten once the save worked.
 */
interface FlushGuards { keep: Set<string>; cleared: Set<string> }
const flushGuards = new Map<string, FlushGuards>();
const guardsFor = (storeKey: string): FlushGuards => {
    let guards = flushGuards.get(storeKey);
    if (!guards) {
        guards = { keep: new Set(), cleared: new Set() };
        flushGuards.set(storeKey, guards);
    }
    return guards;
};

/** Stores that were read. A save to one that wasn't must read it first, or the drawings on other coins would be lost. */
const mirrorLoaded = new Set<string>();

const cancelPendingFlush = (storeKey: string): void => {
    clearTimeout(pendingFlushes.get(storeKey));
    pendingFlushes.delete(storeKey);
};

/** True only when the data is really saved, because the caller then deletes the old copy. */
const flushCoinMap = async (storeKey: string): Promise<boolean> => {
    cancelPendingFlush(storeKey);
    const mirror = coinMapMirror.get(storeKey);
    if (deletedStores.has(storeKey) || !mirror) return false;
    const save = async (store: CoinMap): Promise<boolean> => {
        const res = await writeJson(storeKey, store);
        if (res.ok) flushGuards.delete(storeKey);
        return res.ok;
    };
    if (mirrorLoaded.has(storeKey)) return save(mirror);
    try {
        const res = await readCoinMap(storeKey);
        if (deletedStores.has(storeKey)) return false;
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
        return await save(fitted.store);
    } catch {
        return false;
    }
};

/** For a change of chat and when the app closes. */
export const flushDrawings = (): Promise<unknown> =>
    Promise.all([...pendingFlushes.keys()].map(flushCoinMap));

if (typeof window !== 'undefined') {
    const flush = (): void => { void flushDrawings(); };
    window.addEventListener('beforeunload', flush);
    document.addEventListener('visibilitychange', () => { if (document.hidden) flush(); });
}

const parseCoinMapValue = (parsed: unknown): CoinMap => {
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const obj = parsed as Record<string, unknown>;
    const store: CoinMap = {};
    if (typeof obj.symbol === 'string' && Array.isArray(obj.drawings)) {
        // The old form, with one coin.
        store[obj.symbol.toUpperCase()] = sanitizeDrawings(obj.drawings);
    } else {
        for (const [coin, list] of Object.entries(obj)) {
            if (Array.isArray(list)) store[coin] = sanitizeDrawings(list);
        }
    }
    return store;
};

/** A failed read is reported. Damaged data counts as empty, so the next save replaces it. */
const readCoinMap = async (storeKey: string): Promise<{ ok: true; value: CoinMap } | { ok: false; error: string }> => {
    const res = await readJsonRaw(storeKey);
    if (!res.ok) return res;
    if (res.value === null) return { ok: true, value: {} };
    const parsed = parseJsonValue(res.value, 'drawings');
    return { ok: true, value: parsed.ok ? parseCoinMapValue(parsed.value) : {} };
};

/**
 * Keeps the coins with the newest drawings and names those it dropped. `mustKeep` lists coins that always stay. Only a
 * save drops coins, never a load.
 */
const fitCoinMap = (store: CoinMap, mustKeep?: Iterable<string>): { store: CoinMap; dropped: string[] } => {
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
    const next: CoinMap = {};
    for (const c of coins) if (keep.has(c)) next[c] = store[c];
    return { store: next, dropped };
};

const reportDroppedCoins = (dropped: string[]): void => {
    if (dropped.length > 0) {
        console.warn(`[chartDrawings] dropped ${dropped.length} oldest coin bucket(s) over the ${MAX_COINS_PER_SESSION_DRAWINGS}-coin cap: ${dropped.join(', ')}`);
    }
};

/** Reads the store once. After that the copy in memory answers. */
const loadCoinMap = async (storeKey: string): Promise<CoinMap> => {
    if (coinMapMirror.has(storeKey)) return coinMapMirror.get(storeKey)!;
    const res = await readCoinMap(storeKey);
    // A change made during the read wins.
    if (coinMapMirror.has(storeKey)) return coinMapMirror.get(storeKey)!;
    // The store couldn't be read. An empty copy would replace the file at the next save, so nothing is kept and the
    // next load tries again.
    if (!res.ok) return {};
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
        // Only the newest write is kept for sure. Without this, old drawings that move into a chat could be dropped at
        // once.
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
    cancelPendingFlush(storeKey);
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
        cancelPendingFlush(storeKey);
        deletedStores.add(storeKey);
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
