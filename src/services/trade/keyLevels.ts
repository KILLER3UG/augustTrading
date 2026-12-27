/**
 * Reads the levels a model writes at the end of an analysis: a `key-levels` block with one level per line, `LABEL |
 * PRICE | CONTEXT`. The dock shows them as a card, and the chart as lines. A switch shows all; a click pins one, so
 * that it stays when the switch is off; pointing at a row shows it briefly.
 */

import { parsePrice as parsePriceCanonical } from '../../utils/analysisUtils';

type KeyLevelKind = 'resistance' | 'support' | 'vwap' | 'level';

/** One level as the model expressed it. */
export interface ModelKeyLevel {
    /** Stable within one message: `kl0`, `kl1`, … by display order. */
    id: string;
    label: string;
    price: number;
    context: string;
    kind: KeyLevelKind;
    /** CSS color (theme palette) the line + row chip carry. */
    color: string;
}

/**
 * How a level looks on the chart:
 * - hidden: no line
 * - shown: a pale dashed line
 * - pinned: stays, also with the switch off
 * - preview: strong while the mouse is on the row
 */
type KeyLevelState = 'hidden' | 'shown' | 'pinned' | 'preview';

interface ChartLevelLine {
    id: string;
    label: string;
    price: number;
    color: string;
    state: KeyLevelState;
}

/** The levels of one message, with their coin. The chart ignores them for another coin. */
export interface MessageLevelLines {
    symbol: string;
    lines: ChartLevelLine[];
}

/** Theme colors (index.css semantics): rose = overhead, emerald = floor,
 *  violet = VWAP, amber = unlabeled structure. */
export const KEY_LEVEL_COLORS: Record<KeyLevelKind, string> = {
    resistance: '#f6465d',
    support: '#0bc67a',
    vwap: '#c084fc',
    level: '#f08800',
};

const MAX_LEVELS = 12;
const MAX_LABEL = 24;
const MAX_CONTEXT = 140;

/** A block without an end is still being written. The text is cut before it, so that it doesn't show. */
const OPEN_FENCE_RE = /```[ \t]*(?:august-)?key-levels[^\n]*\n?/i;

/** A price above zero, read as everywhere: a range is its middle, and "94500 4h" is 94500. */
const parsePrice = (raw: string): number | null => {
    const n = parsePriceCanonical(raw);
    return Number.isFinite(n) && n > 0 ? n : null;
};

/** Classify from the label first (R1/S2/VWAP), then the context. */
const kindForLevel = (label: string, context: string): KeyLevelKind => {
    const l = label.toLowerCase();
    const c = context.toLowerCase();
    if (l.includes('vwap')) return 'vwap';
    if (/^r\d/.test(l) || /\b(resistance|supply|ceiling|rejection|reject)\b/.test(l + ' ' + c)) return 'resistance';
    if (/^s\d/.test(l) || /\b(support|demand|floor)\b/.test(l + ' ' + c)) return 'support';
    return 'level';
};

const parseLine = (line: string, index: number): ModelKeyLevel | null => {
    const cells = line.split('|').map(s => s.trim()).filter(Boolean);
    if (cells.length < 2) return null;
    const [label, priceRaw, context = ''] = cells;
    const price = parsePrice(priceRaw);
    if (price === null || !label) return null;
    const kind = kindForLevel(label, context);
    return {
        id: `kl${index}`,
        label: label.slice(0, MAX_LABEL),
        price,
        context: context.slice(0, MAX_CONTEXT),
        kind,
        color: KEY_LEVEL_COLORS[kind],
    };
};

interface ParsedKeyLevels {
    /** The answer with the block(s) removed — this is what renders. */
    clean: string;
    /** Closed-block levels, high price first (the prototype's order). */
    levels: ModelKeyLevel[];
    /** True when ANY fence (closed or still-open) was cut out. */
    hadBlock: boolean;
}

/**
 * Finds all `key-levels` blocks in an answer. Bad lines are skipped. An unfinished block is removed from the text but
 * gives no levels. Results are remembered by text, because the dock draws every second and the card should only be
 * drawn when something changed.
 */
const PARSE_CACHE_MAX = 48;
const parseCache = new Map<string, ParsedKeyLevels>();
export const parseKeyLevels = (text: string): ParsedKeyLevels => {
    const hit = parseCache.get(text);
    if (hit) return hit;
    const out = parseKeyLevelsUncached(text);
    if (parseCache.size >= PARSE_CACHE_MAX) {
        const oldest = parseCache.keys().next();
        if (!oldest.done) parseCache.delete(oldest.value);
    }
    parseCache.set(text, out);
    return out;
};

const parseKeyLevelsUncached = (text: string): ParsedKeyLevels => {
    if (!text || !/```[ \t]*(?:august-)?key-levels/i.test(text)) return { clean: text, levels: [], hadBlock: false };
    // Levels: only ever from CLOSED blocks.
    const levels: ModelKeyLevel[] = [];
    const closedRe = /```[ \t]*(?:august-)?key-levels[^\n]*\n([\s\S]*?)```[ \t]*/gi;
    let m: RegExpExecArray | null;
    while ((m = closedRe.exec(text)) !== null && levels.length < MAX_LEVELS) {
        for (const rawLine of m[1].split('\n')) {
            const line = rawLine.trim();
            if (!line || line.startsWith('#')) continue; // allow comments
            const lvl = parseLine(line, levels.length);
            if (lvl) levels.push(lvl);
            if (levels.length >= MAX_LEVELS) break;
        }
    }
    levels.sort((a, b) => b.price - a.price);
    // Re-id after sorting so ids stay positional (kl0 = top row = top line).
    levels.forEach((l, i) => { l.id = `kl${i}`; });
    // First the finished blocks, then everything from an unfinished one on.
    let clean = text.replace(/```[ \t]*(?:august-)?key-levels[^\n]*\n[\s\S]*?```[ \t]*\n?/gi, '');
    const open = OPEN_FENCE_RE.exec(clean);
    if (open) clean = clean.slice(0, open.index);
    clean = clean.replace(/\n{3,}/g, '\n\n').trimEnd();
    return { clean, levels, hadBlock: true };
};

/**
 * Which lines are drawn. With the switch on, all of them, and those pinned or pointed at stronger. With it off, only
 * the pinned ones.
 */
export const deriveChartLines = (
    levels: ModelKeyLevel[],
    opts: { allOn: boolean; pinned: ReadonlySet<string>; hoverId?: string | null },
): ChartLevelLine[] => {
    const { allOn, pinned, hoverId } = opts;
    return levels.map(l => {
        const isPinned = pinned.has(l.id);
        const visible = allOn || isPinned;
        let state: KeyLevelState = isPinned ? 'pinned' : 'shown';
        if (!visible) state = 'hidden';
        else if (hoverId === l.id) state = 'preview';
        return { id: l.id, label: l.label, price: l.price, color: l.color, state };
    });
};
