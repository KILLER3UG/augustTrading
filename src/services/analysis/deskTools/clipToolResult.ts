/**
 * clipToolResult — shortening one desk-tool result without breaking or
 * misreporting it. `budgetToolContent` (guards.ts) owns the budgets and calls
 * this once a body outgrows its own.
 */

/** What gives way first, in order, for tools whose largest field is not their
 *  most important one: a long written reason must not outlive the trade it
 *  explains. Lists are halved down to one item before the next field is touched. */
export const GIVE_WAY: Readonly<Record<string, readonly string[]>> = {
    paper_account: ['reasons', 'riskLimits', 'pendingOrders', 'openPositions'],
    paper_order: ['pendingOrders', 'openPositions', 'settlements'],
    get_trade_log: ['simulatedView', 'rows'],
};

/** Fields this short cost as much to name in `_omitted` as to keep, and they
 *  are the facts a seat misreads when they vanish: a balance, a switch, `[]`. */
const SMALL_FIELD_CHARS = 24;

/** `_omitted` entries name their unit. A bare number read as a count:
 *  `pendingOrders: 2`, the length of `[]`, became "two pending orders". */
export const withheldItems = (withheld: number, total: number): string =>
    withheld === total ? `withheld all ${total} items` : `withheld ${withheld} of ${total} items`;
const withheldField = (value: unknown, chars: number): string =>
    Array.isArray(value) ? withheldItems(value.length, value.length) : `withheld (${chars} chars)`;

/**
 * Cut `body` to at most `visible` characters without breaking it.
 *
 * A raw `slice` can land mid-object and hand the model syntactically broken
 * JSON — the one outcome it cannot recover from, because it cannot tell a
 * clipped result from a broken one, so it never re-reads the rest. The
 * order-book path avoids this by down-sampling its own arrays before the cap
 * is applied; every other tool that outgrows the cap reaches here, so for a
 * JSON object we shed whole top-level fields and trim arrays, recording what
 * went in `_omitted` and the notice in `_clip`. Non-reshapable payloads keep
 * the long-standing text cut, and the caller appends the notice after.
 *
 * Order: middle-sized fields go smallest first, then the payload (the largest
 * field) loses array items, then the payload itself. Small fields go last.
 */
export function clipWithinBudget(
    body: string, visible: number, noteText: string, keepKeys: readonly string[] = [],
    /** Full lengths of arrays a caller already down-sampled, by field. */
    fullLengths: ReadonlyMap<string, number> = new Map(),
    giveWay: readonly string[] = [],
): string {
    if (body.length <= visible) return body;
    if (visible <= 0) return '';
    try {
        const parsed = JSON.parse(body) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            const obj = { ...(parsed as Record<string, unknown>) };
            const dropped: Record<string, unknown> = { ...(obj._omitted as Record<string, unknown> | undefined ?? {}) };
            const totals = new Map(fullLengths);
            /** Fields the caller cannot lose (a publish fence the model must
             *  copy verbatim): they are never the victim. */
            const protectedKeys = new Set(keepKeys);
            // A compact body stays compact: re-indenting it would spend the
            // budget on spaces and withhold more than the overflow needs.
            const indent = body.includes('\n') ? 2 : undefined;
            // Small fields share one entry: a line each would cost more than
            // keeping them.
            const smallGone: string[] = [];
            const smallNote = (names: readonly string[]): string => `withheld: ${names.join(', ')}`;
            const sizeOf = (key: string): number => JSON.stringify(obj[key] ?? null).length;
            /** Halve the payload's largest array: a degraded answer beats an
             *  empty one, and the spill receipt pages the rest anyway. */
            const trimPayload = (key: string): boolean => {
                const holder = obj[key];
                const halve = (path: string, arr: readonly unknown[]): unknown[] => {
                    const total = totals.get(path) ?? arr.length;
                    totals.set(path, total);
                    const kept = arr.slice(0, Math.ceil(arr.length / 2));
                    dropped[path] = withheldItems(total - kept.length, total);
                    return kept;
                };
                if (Array.isArray(holder)) {
                    if (holder.length <= 1) return false;
                    obj[key] = halve(key, holder);
                    return true;
                }
                if (!holder || typeof holder !== 'object') return false;
                const record = holder as Record<string, unknown>;
                const arrKey = Object.keys(record)
                    .filter(k => Array.isArray(record[k]) && (record[k] as unknown[]).length > 1)
                    .sort((x, y) => (record[y] as unknown[]).length - (record[x] as unknown[]).length)[0];
                if (!arrKey) return false;
                obj[key] = { ...record, [arrKey]: halve(`${key}.${arrKey}`, record[arrKey] as unknown[]) };
                return true;
            };
            // Track "we actually changed the shape" explicitly. Comparing the
            // shaped string against a re-serialization of the object we just
            // mutated used to decide this, which was true for the wrong reason.
            let changed = false;
            let shaped = JSON.stringify(obj, null, indent);
            while (shaped.length > visible) {
                const droppable = Object.keys(obj)
                    .filter(k => k !== '_omitted' && !protectedKeys.has(k))
                    .sort((x, y) => sizeOf(x) - sizeOf(y));
                if (droppable.length === 0) break;
                const large = droppable.filter(k => sizeOf(k) > SMALL_FIELD_CHARS);
                const next = giveWay.find(k => k in obj && !(Array.isArray(obj[k]) && (obj[k] as unknown[]).length <= 1));
                let victim = next ?? large[0] ?? droppable[0];
                if ((!next && large.length !== 1) || !trimPayload(victim)) {
                    // An untrimmable payload that fits once the small fields go
                    // is worth more than they are.
                    if (!next && large.length === 1 && droppable[0] !== victim
                        && JSON.stringify({
                            ...Object.fromEntries(Object.entries(obj).filter(([k]) => k === victim || protectedKeys.has(k))),
                            _omitted: { ...dropped, small_fields: smallNote([...smallGone, ...droppable.filter(k => k !== victim)]) },
                        }, null, indent).length <= visible) victim = droppable[0];
                    const total = totals.get(victim);
                    if (total !== undefined) dropped[victim] = withheldItems(total, total);
                    else if (sizeOf(victim) > SMALL_FIELD_CHARS) dropped[victim] = withheldField(obj[victim], sizeOf(victim));
                    else {
                        smallGone.push(victim);
                        dropped.small_fields = smallNote(smallGone);
                    }
                    for (const path of Object.keys(dropped)) {
                        if (path.startsWith(`${victim}.`) && totals.has(path)) delete dropped[path];
                    }
                    delete obj[victim];
                }
                changed = true;
                shaped = JSON.stringify({ ...obj, _omitted: dropped }, null, indent);
            }
            // Prefer the shape-preserving result whenever it actually reshaped
            // something. An earlier version also required it to fit `visible`,
            // and that condition abandoned a VALID result for a truncated one
            // the moment the `_clip`/`_omitted` metadata pushed it a few
            // characters over — trading a parseable body for broken JSON,
            // which is the exact failure this function exists to prevent.
            // Slightly over the visible budget is the caller's to bound.
            if (changed) {
                return JSON.stringify({ ...obj, _clip: noteText, _omitted: dropped }, null, indent);
            }
            // Nothing could be reshaped (e.g. one huge scalar like
            // `{"blob": "…"}`): the honest clip is the raw cut plus the
            // trailing notice the caller appends — the long-standing contract
            // for that case.
        }
    } catch {
        // Not a JSON object — fall through to the line-boundary cut.
    }
    const head = body.slice(0, visible);
    const lastBreak = head.lastIndexOf('\n');
    return lastBreak > 0 ? head.slice(0, lastBreak) : head;
}
