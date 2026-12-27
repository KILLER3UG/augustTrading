/** Shortens one tool result without breaking it. `budgetToolContent` decides how long it may be. */

/**
 * What goes first, in order, for tools whose largest field is not the least important one. Lists are halved down to one
 * item before the next field is touched.
 */
export const GIVE_WAY: Readonly<Record<string, readonly string[]>> = {
    paper_account: ['reasons', 'riskLimits', 'pendingOrders', 'openPositions'],
    paper_order: ['pendingOrders', 'openPositions', 'settlements'],
    get_trade_log: ['simulatedView', 'rows'],
};

/** Naming a field this short in `_omitted` takes as much room as keeping it, and it may be a balance or a switch. */
const SMALL_FIELD_CHARS = 24;

/** Always says what the numbers count. A bare `pendingOrders: 2` reads as two pending orders. */
export const withheldItems = (withheld: number, total: number): string =>
    withheld === total ? `withheld all ${total} items` : `withheld ${withheld} of ${total} items`;

type JsonObject = Record<string, unknown>;

const isObject = (value: unknown): value is JsonObject =>
    Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/**
 * Takes fields out of a JSON object, or halves their lists, until it is at most `visible` characters long. Returns null
 * when there was nothing to take out. What went is listed in `_omitted`, and the note is added as `_clip`, so the result
 * can be slightly longer than `visible`.
 *
 * The largest field is taken to be the data. The other fields go first, from small to large, but the very small ones go
 * last. Then the lists in the data are halved, and at the end the data goes too.
 */
function shortenObject(
    source: JsonObject,
    visible: number,
    noteText: string,
    keepKeys: readonly string[],
    fullLengths: ReadonlyMap<string, number>,
    giveWay: readonly string[],
    /** Indenting JSON that was compact would use up the room. */
    indent: number | undefined,
): string | null {
    const kept: JsonObject = { ...source };
    const omitted: JsonObject = { ...(source._omitted as JsonObject | undefined ?? {}) };
    /** The length each list had at the start, by field, or by `field.list` for a list inside a field. */
    const listLengths = new Map(fullLengths);
    /** Small fields that went. They share one entry in `_omitted`. */
    const smallGone: string[] = [];
    const smallNote = (names: readonly string[]): string => `withheld: ${names.join(', ')}`;

    const halve = (path: string, list: readonly unknown[]): unknown[] => {
        const total = listLengths.get(path) ?? list.length;
        listLengths.set(path, total);
        const half = list.slice(0, Math.ceil(list.length / 2));
        omitted[path] = withheldItems(total - half.length, total);
        return half;
    };
    /** Halves the field's list, or the longest list inside it. False when there is none with two items or more. */
    const halveListIn = (key: string): boolean => {
        const value = kept[key];
        if (Array.isArray(value)) {
            if (value.length <= 1) return false;
            kept[key] = halve(key, value);
            return true;
        }
        if (!isObject(value)) return false;
        const longest = Object.keys(value)
            .filter(k => Array.isArray(value[k]) && (value[k] as unknown[]).length > 1)
            .sort((a, b) => (value[b] as unknown[]).length - (value[a] as unknown[]).length)[0];
        if (!longest) return false;
        kept[key] = { ...value, [longest]: halve(`${key}.${longest}`, value[longest] as unknown[]) };
        return true;
    };
    const takeOut = (key: string, size: number): void => {
        const value = kept[key];
        const total = listLengths.get(key) ?? (Array.isArray(value) ? value.length : undefined);
        if (size <= SMALL_FIELD_CHARS && !listLengths.has(key)) {
            smallGone.push(key);
            omitted.small_fields = smallNote(smallGone);
        } else {
            omitted[key] = total !== undefined ? withheldItems(total, total) : `withheld (${size} chars)`;
        }
        // The entries of lists inside the field say nothing more once the field is gone.
        for (const path of Object.keys(omitted)) {
            if (path.startsWith(`${key}.`) && listLengths.has(path)) delete omitted[path];
        }
        delete kept[key];
    };
    /** Whether the data fits once every small field is gone. */
    const fitsWithoutSmallFields = (data: string, small: readonly string[]): boolean => {
        const rest = Object.fromEntries(Object.entries(kept).filter(([k]) => k === data || keepKeys.includes(k)));
        const note = { ...omitted, small_fields: smallNote([...smallGone, ...small]) };
        return JSON.stringify({ ...rest, _omitted: note }, null, indent).length <= visible;
    };

    let changed = false;
    let length = JSON.stringify(kept, null, indent).length;
    while (length > visible) {
        const sizes = new Map(Object.keys(kept)
            .filter(k => k !== '_omitted' && !keepKeys.includes(k))
            .map(k => [k, JSON.stringify(kept[k] ?? null).length]));
        const bySize = [...sizes.keys()].sort((a, b) => sizes.get(a)! - sizes.get(b)!);
        if (bySize.length === 0) break;
        const large = bySize.filter(k => sizes.get(k)! > SMALL_FIELD_CHARS);
        const first = giveWay.find(k => k in kept && !(Array.isArray(kept[k]) && (kept[k] as unknown[]).length <= 1));

        const onlyDataLeft = !first && large.length === 1;
        let next = first ?? large[0] ?? bySize[0];
        if (!((first || onlyDataLeft) && halveListIn(next))) {
            if (onlyDataLeft && bySize[0] !== next && fitsWithoutSmallFields(next, bySize.filter(k => k !== next))) {
                next = bySize[0];
            }
            takeOut(next, sizes.get(next) ?? JSON.stringify(kept[next] ?? null).length);
        }
        changed = true;
        length = JSON.stringify({ ...kept, _omitted: omitted }, null, indent).length;
    }
    return changed ? JSON.stringify({ ...kept, _clip: noteText, _omitted: omitted }, null, indent) : null;
}

/**
 * Cuts `body` to about `visible` characters. A JSON object stays valid JSON, with `noteText` inside. Anything else is
 * cut at the end of a line, and the caller adds the note.
 */
export function clipWithinBudget(
    body: string,
    visible: number,
    noteText: string,
    /** Top-level fields that must not go, such as a block that the model has to copy word for word. */
    keepKeys: readonly string[] = [],
    /** The full lengths of lists that the caller has already shortened, by field. */
    fullLengths: ReadonlyMap<string, number> = new Map(),
    giveWay: readonly string[] = [],
): string {
    if (body.length <= visible) return body;
    if (visible <= 0) return '';
    try {
        const parsed = JSON.parse(body) as unknown;
        const indent = body.includes('\n') ? 2 : undefined;
        const shortened = isObject(parsed)
            ? shortenObject(parsed, visible, noteText, keepKeys, fullLengths, giveWay, indent)
            : null;
        if (shortened !== null) return shortened;
    } catch {
        // Not JSON.
    }
    const head = body.slice(0, visible);
    const lineEnd = head.lastIndexOf('\n');
    return lineEnd > 0 ? head.slice(0, lineEnd) : head;
}
