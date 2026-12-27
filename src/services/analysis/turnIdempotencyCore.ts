/**
 * Remembers which changes a turn has already made, so that a retry of the same turn gets the earlier result and doesn't
 * place a second paper order or save a memory twice. In memory only.
 */

import { canonicalizeArgsForHash, coerceToolArguments } from './toolArgCoercionCore';

const REMEMBERED_TOOLS: ReadonlySet<string> = new Set([
    'paper_order',
    'watch_price',
    'memory',
    'skill_manage',
    'draw_on_chart',
]);

interface TurnIdempotencyReceipt {
    ok: boolean;
    content: string;
    recordedAt: number;
}

const MAX_LEDGER_ENTRIES = 256;
const ledger = new Map<string, TurnIdempotencyReceipt>();

/** The same for the same turn, tool and arguments, also when the arguments are written in another accepted way. */
export const buildTurnIdempotencyKey = (
    turnIntentKey: string,
    toolName: string,
    args: unknown,
): string => {
    const normalizedArgs = args && typeof args === 'object' && !Array.isArray(args)
        ? coerceToolArguments(toolName, args as Record<string, unknown>).args
        : (args ?? {});
    return `${turnIntentKey.trim()}::${toolName}::${canonicalizeArgsForHash(normalizedArgs)}`;
};

/** The earlier result of the same call in the same turn, or null. */
export const checkTurnIdempotency = (
    turnIntentKey: string | undefined,
    toolName: string,
    args: unknown,
): TurnIdempotencyReceipt | null => {
    const intent = (turnIntentKey ?? '').trim();
    if (!intent || !REMEMBERED_TOOLS.has(toolName)) return null;
    const key = buildTurnIdempotencyKey(intent, toolName, args);
    return ledger.get(key) ?? null;
};

/** Failed calls are not remembered, so they can be tried again. */
export const recordTurnIdempotency = (
    turnIntentKey: string | undefined,
    toolName: string,
    args: unknown,
    result: { ok: boolean; content: string },
    nowMs = Date.now(),
): void => {
    const intent = (turnIntentKey ?? '').trim();
    if (!intent || !result.ok || !REMEMBERED_TOOLS.has(toolName)) return;
    const key = buildTurnIdempotencyKey(intent, toolName, args);
    // Deleting first moves the entry to the end, away from the oldest ones that are dropped below.
    ledger.delete(key);
    ledger.set(key, {
        ok: true,
        content: result.content,
        recordedAt: nowMs,
    });
    while (ledger.size > MAX_LEDGER_ENTRIES) {
        const oldest = ledger.keys().next();
        if (oldest.done) break;
        ledger.delete(oldest.value);
    }
};

/** Forgets one turn, or everything, which is for tests. */
export const clearTurnIdempotency = (turnIntentKey?: string): void => {
    if (!turnIntentKey) {
        ledger.clear();
        return;
    }
    const prefix = `${turnIntentKey.trim()}::`;
    for (const key of [...ledger.keys()]) {
        if (key.startsWith(prefix)) ledger.delete(key);
    }
};
