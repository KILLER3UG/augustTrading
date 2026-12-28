/** What a drawing on the chart is, its limits and its colors. */

/**
 * The trader's tools offer the first seven. A model also uses a channel for a range, an arrow for a level, and a
 * measured move for risk and reward.
 */
export type DrawKind =
    | 'trend' | 'hline' | 'hray' | 'vline' | 'ray' | 'rect' | 'price_range' | 'brush' | 'fib' | 'text'
    | 'channel' | 'arrow' | 'measured_move'
    | 'long_position' | 'short_position';

/** t = unix seconds, p = price. */
export interface DrawPoint { t: number; p: number }

export interface ChartDrawing {
    id: string;
    /** A short name such as `#D1`, on the chart and in what the model reads. It stays the same when others are deleted. */
    shortId?: string;
    /** Who drew it. */
    origin?: 'user' | 'agent';
    /** The coin, such as `BTCUSDT`. The levels of a plan have it, so that they never show on another coin's chart. */
    symbol?: string;
    /** The timeframe it was drawn on, such as `4h`. */
    createdOnTf?: string;
    /** Show it on these timeframes only. */
    visibleOnTfs?: string[];
    /**
     * For entry, stop and targets: they show on every timeframe. Other drawings stay on the timeframe where they were
     * made.
     */
    persistAcrossTf?: boolean;
    /** Goes up with each edit. */
    version?: number;
    kind: DrawKind;
    points: DrawPoint[];
    color: string;
    /** Milliseconds. */
    createdAt: number;
    label?: string;
    /** The price at the time of drawing. It shows how far the price has moved since. Null when it wasn't known. */
    drawnPrice?: number | null;
    /** In CSS pixels. Old drawings have none; use `drawWidthOf`. */
    width?: number;
    /** Drawings by a model are always dashed. */
    dash?: boolean;
    /** A locked drawing can be selected, but not moved or deleted. */
    locked?: boolean;
    /** Hidden with the eye in the list of drawings. */
    hidden?: boolean;
}

/** Shapes with two points. Click twice, or press and drag. */
export const CLICK_CLICK_KINDS: ReadonlySet<DrawKind> = new Set([
    'trend', 'ray', 'rect', 'price_range', 'channel', 'fib', 'arrow', 'long_position', 'short_position',
]);

/** A pointer that moved less than this was a click, so the shape waits for a second one. */
export const CLICK_COMMIT_THRESHOLD_PX = 6;

export const MAX_DRAWINGS_PER_SYMBOL = 40;
export const MAX_POINTS_PER_DRAWING = 200;

/**
 * The limit per chat, next to the one per coin. The coins with the newest drawings stay, and a dropped coin is
 * reported. It keeps the store near the 1 MB that a backup takes.
 */
export const MAX_COINS_PER_SESSION_DRAWINGS = 20;

/** How far the price has come back from the end of the move towards its start. */
export const FIB_RATIOS = [0, 0.236, 0.382, 0.5, 0.618, 0.705, 0.786, 1] as const;
/** How far the price goes on past the end, as a part of the move. */
export const FIB_EXTENSION_RATIOS = [1.272, 1.618, 2] as const;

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

export const drawWidthOf = (d: ChartDrawing): number => d.width ?? DRAW_WIDTH_DEFAULT;

/** The tool in use. With 'cursor' the pointer moves the chart, and 'erase' deletes a drawing of the trader. */
export type DrawTool = 'cursor' | DrawKind | 'erase' | 'measure';

/** Colors a model can ask for by name. */
export const MODEL_COLOR_NAMES = {
    emerald: '#0bc67a', rose: '#f6465d', amber: '#f08800', sky: '#4d9fff', violet: '#c084fc',
} as const;

/** How many points each kind has. A brush has any number from two. */
const POINTS_NEEDED: Record<DrawKind, number> = {
    hline: 1, hray: 1, vline: 1, text: 1,
    trend: 2, ray: 2, rect: 2, price_range: 2, fib: 2, channel: 2, arrow: 2, brush: 2,
    // Entry, stop, target.
    measured_move: 3, long_position: 3, short_position: 3,
};

export const isDrawKind = (kind: unknown): kind is DrawKind => typeof kind === 'string' && Object.hasOwn(POINTS_NEEDED, kind);

/** Null when the shape has too few points. */
export const pointsForKind = (kind: DrawKind, points: DrawPoint[]): DrawPoint[] | null => {
    const needed = POINTS_NEEDED[kind];
    if (needed === undefined || points.length < needed) return null;
    return points.slice(0, kind === 'brush' ? MAX_POINTS_PER_DRAWING : needed);
};

export const createDrawingId = (): string => `d-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

/** Null when it is no number. */
export const finiteNum = (v: unknown): number | null => {
    const n = typeof v === 'number' ? v : Number(v);
    return Number.isFinite(n) ? n : null;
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

/** How many were made on this timeframe. */
export const activeTfDrawingCount = (
    drawings: ReadonlyArray<{ createdOnTf?: string }>,
    interval: string,
): number => drawings.filter(d => d.createdOnTf === interval).length;
