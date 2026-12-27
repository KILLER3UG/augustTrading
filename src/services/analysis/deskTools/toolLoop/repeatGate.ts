import { isDataUnavailable } from '../../../../utils/harnessMarks';
import { toolLabel } from '../../../../utils/toolKinds';
import { TOOL_CACHE_TTL_MS, isRepeatGatedTool, repeatCallNotice, toolCacheKey } from '../toolCache';
import type { DeskToolCall, DeskToolResult } from '../types';

export interface RepeatGate {
    /** Splits off the calls that were already answered. */
    split: (calls: DeskToolCall[]) => { fresh: DeskToolCall[]; replays: DeskToolResult[] };
    /** Call with the results, so that a failed call can be tried again. */
    settle: (results: DeskToolResult[]) => void;
}

/**
 * Answers a repeated read with a short note that the data is above. Sending the same data again makes a model think that
 * it has no answer yet, and it keeps asking. Only for reads whose answer can't have changed within the cache time.
 */
export function createRepeatGate(chartScope: string | undefined): RepeatGate {
    const answeredAt = new Map<string, number>();
    let waiting = new Map<string, string>();

    return {
        split(calls) {
            const fresh: DeskToolCall[] = [];
            const replays: DeskToolResult[] = [];
            waiting = new Map();
            for (const call of calls) {
                if (!isRepeatGatedTool(call.name)) { fresh.push(call); continue; }
                const key = toolCacheKey(call, chartScope);
                const at = answeredAt.get(key);
                if (at !== undefined && Date.now() - at < TOOL_CACHE_TTL_MS) {
                    replays.push({
                        toolCallId: call.id, name: call.name, ok: true,
                        content: repeatCallNotice(call.name, toolLabel(call.name), Date.now() - at),
                    });
                    continue;
                }
                if (call.id) waiting.set(call.id, key);
                // Marked before the answer comes, to catch the same call twice in one round.
                answeredAt.set(key, Date.now());
                fresh.push(call);
            }
            return { fresh, replays };
        },
        settle(results) {
            for (const r of results) {
                const key = waiting.get(r.toolCallId);
                if (!key) continue;
                if (r.ok && !isDataUnavailable(r.content)) answeredAt.set(key, Date.now());
                else answeredAt.delete(key);
            }
        },
    };
}
