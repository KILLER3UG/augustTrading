/**
 * The only place that changes stored drawings. It loads, adds, limits the number and stores, per chat and coin. The
 * trader's drawings and the model's are stored apart and never overwrite each other.
 */
import {
    saveSessionDrawings,
    saveSessionModelDrawings,
    readSessionDrawingsSync,
    MAX_DRAWINGS_PER_SYMBOL,
    MAX_POINTS_PER_DRAWING,
    type ChartDrawing,
} from './chartDrawings';
import { getActiveUsername } from '../../utils/activeUser';

export type DrawingBucket = 'user' | 'model';

interface BucketIo {
    /**
     * From memory, already loaded. Reading the store each time would be slow and could miss a change that isn't written
     * yet.
     */
    load: (sessionId: string, symbol: string, username?: string) => ChartDrawing[];
    save: (sessionId: string, symbol: string, drawings: ChartDrawing[], username?: string) => void;
}

const BUCKETS: Record<DrawingBucket, BucketIo> = {
    // Each kind reads its own store, or the model's would be overwritten with the trader's.
    user: { load: (sid, sym, user) => readSessionDrawingsSync('user', sid, sym, user), save: saveSessionDrawings },
    model: { load: (sid, sym, user) => readSessionDrawingsSync('model', sid, sym, user), save: saveSessionModelDrawings },
};

/** Trim to the storage contract: newest N drawings, newest N points each. */
export const capDrawings = (drawings: ChartDrawing[]): ChartDrawing[] =>
    drawings
        .slice(-MAX_DRAWINGS_PER_SYMBOL)
        .map(d => (d.points.length > MAX_POINTS_PER_DRAWING
            ? { ...d, points: d.points.slice(0, MAX_POINTS_PER_DRAWING) }
            : d));

/** For one chat, coin and kind. Create it where the coin is known; a later look could find another coin already open. */
export interface DrawingsControl {
    readonly bucket: DrawingBucket;
    readonly sessionId: string;
    readonly symbol: string;
    list(): ChartDrawing[];
    add(drawings: ChartDrawing[]): ChartDrawing[];
    replace(drawings: ChartDrawing[]): ChartDrawing[];
    remove(ids: string[]): ChartDrawing[];
    clear(): void;
    /** Rename a shape's label/color in place — the control's `update`. */
    update(id: string, patch: Partial<Pick<ChartDrawing, 'label' | 'color'>>): ChartDrawing | null;
}

export const drawingsControl = (
    bucket: DrawingBucket,
    sessionId: string,
    symbol: string,
    username = getActiveUsername(),
): DrawingsControl => {
    const io = BUCKETS[bucket];
    const persist = (next: ChartDrawing[]): ChartDrawing[] => {
        const capped = capDrawings(next);
        io.save(sessionId, symbol, capped, username);
        return capped;
    };
    return {
        bucket,
        sessionId,
        symbol,
        list: () => io.load(sessionId, symbol, username),
        add: incoming => persist([...io.load(sessionId, symbol, username), ...incoming]),
        replace: persist,
        remove: ids => persist(io.load(sessionId, symbol, username).filter(d => !ids.includes(d.id))),
        clear: () => persist([]),
        update: (id, patch) => {
            const current = io.load(sessionId, symbol, username);
            let updated: ChartDrawing | null = null;
            const next = current.map(d => {
                if (d.id !== id) return d;
                updated = { ...d, ...patch };
                return updated;
            });
            persist(next);
            return updated;
        },
    };
};