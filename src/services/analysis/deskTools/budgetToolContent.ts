import { clipNote, clipReceipt, MINIMAL_CLIP_NOTE } from '../../../utils/harnessMarks';
import { RECEIPT_CHARS, isReadBackTool, storeToolArtifact } from '../toolArtifactStore';
import { GIVE_WAY, clipWithinBudget, withheldItems } from './clipToolResult';
import { MAX_TOOL_CONTENT_CHARS, TOOL_BUDGETS } from './toolBudgets';

/** Skill texts are instructions, so they always arrive whole. */
const NEVER_SHORTENED: ReadonlySet<string> = new Set(['skill_index', 'skill_view', 'skill_reader', 'read_skill']);

const BOOK_WALLS = 5;
/** The levels nearest to the price. More than 8 a side would not fit the result limit. */
const BOOK_LEVELS = 8;
const LIQUIDATION_EVENTS = 10;

const firstOf = (list: unknown, count: number): unknown => Array.isArray(list) ? list.slice(0, count) : list;

const usdOf = (row: unknown): number => Number((row as { usdValue?: unknown })?.usdValue) || 0;
const largestOf = (list: unknown, count: number): unknown =>
    Array.isArray(list) ? [...list].sort((a, b) => usdOf(b) - usdOf(a)).slice(0, count) : list;

/**
 * Shortens the long lists of the order book and the liquidations. How much was left out goes in `_omitted`, so the model
 * can tell a thin book from a shortened one.
 */
const shortenMarketLists = (name: string, content: string): { text: string; fullLengths: Map<string, number> } => {
    const fullLengths = new Map<string, number>();
    if (name !== 'get_order_book' && name !== 'get_liquidations') return { text: content, fullLengths };
    try {
        const parsed = JSON.parse(content) as Record<string, unknown>;
        const omitted: Record<string, string> = {};
        const shorten = (field: string, count: number, pick: typeof firstOf): void => {
            const list = parsed[field];
            if (Array.isArray(list) && list.length > count) {
                omitted[field] = withheldItems(list.length - count, list.length);
                fullLengths.set(field, list.length);
            }
            parsed[field] = pick(list, count);
        };
        if (name === 'get_order_book') {
            shorten('buyWalls', BOOK_WALLS, largestOf);
            shorten('sellWalls', BOOK_WALLS, largestOf);
            shorten('bids', BOOK_LEVELS, firstOf);
            shorten('asks', BOOK_LEVELS, firstOf);
        } else {
            shorten('recentEvents', LIQUIDATION_EVENTS, firstOf);
        }
        if (Object.keys(omitted).length > 0) parsed._omitted = omitted;
        return { text: JSON.stringify(parsed, null, 2), fullLengths };
    } catch {
        // An error message instead of JSON. The length limit still applies to it.
        return { text: content, fullLengths };
    }
};

const isJson = (text: string): boolean => {
    try {
        JSON.parse(text);
        return true;
    } catch {
        return false;
    }
};

/**
 * Fits a tool result into the tool's limit and says what was left out. JSON stays valid JSON.
 *
 * `tailReserve` keeps room for text that the caller adds afterwards, such as the live price. With `canReadBack`, a
 * shortened result ends with an id that `read_tool_output` accepts, and only `artifactOwner` can read it. `keepKeys`
 * are top-level fields that must survive.
 */
export const budgetToolContent = (
    name: string,
    content: string,
    tailReserve = 0,
    canReadBack = true,
    artifactOwner = '',
    keepKeys: readonly string[] = [],
): string => {
    if (NEVER_SHORTENED.has(name)) return content;
    const offersRest = canReadBack && !isReadBackTool(name);
    const { text, fullLengths } = shortenMarketLists(name, content);

    // Everything that is added later comes out of the limit first, so the total never passes it.
    const limit = TOOL_BUDGETS[name] ?? MAX_TOOL_CONTENT_CHARS;
    const cap = Math.max(0, limit - Math.max(0, tailReserve) - (offersRest ? RECEIPT_CHARS : 0));
    if (text.length <= cap) return text;

    const note = (kept: number): string => clipNote({
        source: name,
        kept,
        total: text.length,
        guidance: 'treat unlisted levels as unknown, not zero',
    });
    const visible = Math.max(0, cap - `\n${note(cap)}`.length);
    const clipped = clipWithinBudget(text, visible, note(visible), keepKeys, fullLengths, GIVE_WAY[name]);

    // Check by parsing: JSON that was cut as text also starts with `{`. Whole JSON carries the note inside, as `_clip`.
    const whole = isJson(clipped);
    let out = whole ? clipped : `${clipped}\n${note(visible)}`;
    if (out.length > cap) {
        // Shorten the note and leave the JSON alone, or it would break again.
        out = whole
            ? JSON.stringify({ ...JSON.parse(out) as Record<string, unknown>, _clip: MINIMAL_CLIP_NOTE }, null, out.includes('\n') ? 2 : undefined)
            : `${out.slice(0, visible)}\n${MINIMAL_CLIP_NOTE}`;
    }

    // Store the original, so that reading on also reaches the rows that `shortenMarketLists` left out.
    const id = offersRest ? storeToolArtifact(name, content, visible, Date.now(), artifactOwner) : null;
    return id ? `${out}\n${clipReceipt(id)}` : out;
};
