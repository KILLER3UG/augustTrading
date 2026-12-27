import type { DeskToolCall, DeskToolContext, DeskToolResult } from './types';
import { budgetToolContent } from './budgetToolContent';
import { rejectedResult } from './toolResults';
import { seatAllows, spillReceiptAllowed } from './seatGrant';
import { TOOL_CACHE_TTL_MS, cacheAgeNote, cacheTool, cacheableResult, chartCacheScope, inFlightPrewarm, klineBackedCacheTtlMs, prewarmKey, toolCache, toolCacheKey } from './toolCache';
import { packetStamps, resolvedSymbolField } from './internal';
import { runMcpTool } from './handlers/mcpHandler';
import { findToolHandler } from './toolTable';
import { toolDeadlineMs } from './turnBudget';
import { withinToolDeadline } from './toolDeadline';
import { DEFAULT_SYMBOL } from '../../../config/exchangeEndpoints';
import { dataUnavailable, isDataUnavailable } from '../../../utils/harnessMarks';
import { isBlockedInPlanMode, MEMORY_OFF_TOOLS, STAMPED_TOOLS, STATEFUL_DESK_TOOLS } from '../../../utils/toolKinds';

/**
 * Runs the tools that a model calls. Checks first whether the call is allowed, then finds the tool in `toolTable.ts`, and
 * last fits the answer to its size budget. Tools made with ToolForge have their own, stricter runner.
 */

/**
 * Runs one call. Every call passes through here, also from models that write tool calls as plain text, so all permission
 * checks belong here. What a model was offered is no protection: it can type any name.
 */
export async function executeDeskTool(
    call: DeskToolCall,
    context: DeskToolContext = {},
): Promise<DeskToolResult> {
    const fallback = context.defaultSymbol || DEFAULT_SYMBOL;
    if (context.planMode === true && isBlockedInPlanMode(call.name)) {
        return {
            toolCallId: call.id,
            name: call.name,
            ok: false,
            content: JSON.stringify({
                ok: false,
                error: 'plan_mode_locked',
                tool: call.name,
                reason: `${call.name} is locked on a /plan turn (read-only). Send the request without /plan to execute or write.`,
            }),
        };
    }
    if (call.name.startsWith('mcp__')) return runMcpTool(call, context);
    if (!seatAllows(context.allowedTools, call.name)) {
        return rejectedResult(call, `${call.name} rejected: this tool is not available on this seat.`
            + ` The catalogue in your system prompt lists what THIS seat may load — call load_tools from it instead of retrying this name.`);
    }
    if (context.memoryEnabled === false && MEMORY_OFF_TOOLS.has(call.name)) {
        return rejectedResult(call, `${call.name} rejected: memory is OFF for this turn — nothing is read or saved.`);
    }
    if (call.name === 'forget' && typeof context.lastUserMessage === 'string') {
        const asked = /\b(?:forget|delete|remove|drop|erase|wipe|stop\s+(?:remembering|saving)|don['’]?t\s+remember)\b/i
            .test(context.lastUserMessage);
        if (!asked) {
            return rejectedResult(call, "forget rejected: the trader's latest message did not ask to forget anything; ask before deleting a memory.");
        }
    }
    // Market reads are kept for a short time, since several models ask the same. The key includes the chart's coin and
    // timeframe, because a call without arguments means "the coin on the chart".
    const cacheKey = toolCacheKey(call, chartCacheScope(context.defaultSymbol, context.chartInterval));
    const cacheable = cacheableResult(call.name);
    const existingCached = cacheable ? toolCache.get(cacheKey) : undefined;
    if (cacheable && (!existingCached || Date.now() - existingCached.at >= existingCached.ttl)) {
        const pending = context.prewarmScope
            ? inFlightPrewarm.get(prewarmKey(context.prewarmScope, cacheKey))
            : undefined;
        if (pending) {
            try { await pending; } catch { /* run it now instead */ }
        }
    }
    const cached = cacheable ? toolCache.get(cacheKey) : undefined;
    if (cached && Date.now() - cached.at < cached.ttl) {
        // The live price is added to every reply, never cached.
        const hitContent = STAMPED_TOOLS.has(call.name)
            ? cached.content + packetStamps(call, context)
            : cached.content;
        return { toolCallId: call.id, name: call.name, ok: true, content: `${cacheAgeNote(Date.now() - cached.at, cached.ttl)}
${hitContent}`, ...resolvedSymbolField(call, fallback) };
    }
    try {
        const handler = findToolHandler(call.name);
        if (!handler) {
            return {
                toolCallId: call.id,
                name: call.name,
                ok: false,
                content: `Unknown tool: ${call.name}. It is not a desk tool — the catalogue in your system prompt lists the names this seat may load; call load_tools to read a name's full schema before calling it.`,
            };
        }
        const body = await handler(call, context, fallback);
        if ('toolCallId' in body) return body;
        const { content, pagingTail = '' } = body;
        // The live price and the paging line go on after the budget, with room kept for them, so they are never cut off.
        const withTail = STAMPED_TOOLS.has(call.name);
        const tail = (withTail ? packetStamps(call, context) : '') + pagingTail;
        const budgeted = budgetToolContent(call.name, content, tail.length,
            spillReceiptAllowed(context.allowedTools), context.artifactOwner,
            // Parts that shortening must keep: the block that the model has to copy, and the paper order's events.
            call.name === 'get_key_levels' ? ['keyLevelsBlock', 'publish'] : call.name === 'paper_order' ? ['events'] : []);
        // Never keep a failure, or an answer that arrives after its deadline: the model was already told that call failed.
        if (cacheable && !isDataUnavailable(budgeted) && !context.signal?.aborted) {
            // Candle data is good until the next candle closes, not for a fixed time.
            cacheTool(cacheKey, budgeted, STAMPED_TOOLS.has(call.name) ? klineBackedCacheTtlMs(Date.now()) : TOOL_CACHE_TTL_MS);
        }
        const contentOut = budgeted + tail;
        return { toolCallId: call.id, name: call.name, ok: true, content: contentOut, ...resolvedSymbolField(call, fallback) };
    } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        return {
            toolCallId: call.id,
            name: call.name,
            ok: false,
            content: dataUnavailable(call.name, message),
            ...resolvedSymbolField(call, fallback),
        };
    }
}

/**
 * Runs the calls of one round. Reads run at the same time; calls that change something run one after another, in order.
 * The results come back in the order of the calls.
 */
export async function executeDeskTools(
    calls: DeskToolCall[],
    context: DeskToolContext = {},
): Promise<DeskToolResult[]> {
    // One stop cancels every call that is still running.
    const batchController = new AbortController();
    const onParentAbort = (): void => batchController.abort();
    if (context.signal) {
        if (context.signal.aborted) batchController.abort();
        else context.signal.addEventListener('abort', onParentAbort, { once: true });
    }
    const batchContext: DeskToolContext = { ...context, signal: batchController.signal };

    const runOne = async (call: DeskToolCall): Promise<DeskToolResult> => {
        // A person can't answer within a tool deadline.
        const work = call.name === 'ask_user_input'
            ? executeDeskTool(call, batchContext)
            : withinToolDeadline(
                call,
                (signal) => executeDeskTool(call, { ...batchContext, signal }),
                batchController.signal,
                toolDeadlineMs(call.name),
                batchContext.onSlowCall,
            );
        return batchContext.onResult
            ? work.then(res => {
                // An error in the display must not lose the other results.
                try { batchContext.onResult?.(res); } catch { /* display only */ }
                return res;
            })
            : work;
    };

    const indexed = calls.map((call, index) => ({ call, index }));
    const parallelBatch = indexed.filter(item => !STATEFUL_DESK_TOOLS.has(item.call.name));
    const sequentialBatch = indexed.filter(item => STATEFUL_DESK_TOOLS.has(item.call.name));
    const results = new Array<DeskToolResult>(calls.length);

    try {
        const parallelPromise = Promise.all(
            parallelBatch.map(async ({ call, index }) => {
                results[index] = await runOne(call);
            }),
        );

        const sequentialPromise = (async () => {
            for (const { call, index } of sequentialBatch) {
                if (batchController.signal.aborted && call.name !== 'ask_user_input') {
                    results[index] = rejectedResult(call, `${call.name} rejected: the turn was stopped before this action ran.`);
                    continue;
                }
                results[index] = await runOne(call);
            }
        })();

        await Promise.all([parallelPromise, sequentialPromise]);
        return results;
    } finally {
        context.signal?.removeEventListener('abort', onParentAbort);
    }
}
