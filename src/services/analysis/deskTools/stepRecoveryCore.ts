/** Rules for the tool loop: broken arguments, the last round, and which errors can be repaired. */

import type { DeskToolCall, DeskToolDefinition, DeskToolResult } from './types';

/** The only tools left in the last round, so the model can still give its decision. */
export const TERMINAL_DECISION_TOOLS: ReadonlySet<string> = new Set([
    'emit_signal',
    'present_trade',
    'decline_trade',
]);

/** The arguments as the model wrote them when they were not valid JSON, else null. The provider code puts them there. */
export function invalidToolCallRawJson(call: DeskToolCall): string | null {
    const args = call.arguments;
    if (!args || typeof args !== 'object') return null;
    const raw = [args._unparsed, args._invalidJsonRaw].find(value => typeof value === 'string');
    return typeof raw === 'string' ? raw : null;
}

/** Shows the model its broken arguments, so it can correct them in the next round. */
export function buildInvalidJsonToolResult(call: DeskToolCall, raw: string): DeskToolResult {
    const snippet = raw.length > 400 ? `${raw.slice(0, 400)}…` : raw;
    return {
        toolCallId: call.id,
        name: call.name,
        ok: false,
        content: `Invalid tool arguments for ${call.name}: the input is not valid JSON. Received: ${snippet}\nRe-emit this tool call with a single valid JSON object (double-quoted keys and strings, no trailing commas).`,
    };
}

/** The tools to offer in the last round, or undefined for none. */
export function filterToolsForLastStep(
    tools: readonly DeskToolDefinition[] | undefined,
): DeskToolDefinition[] | undefined {
    if (!tools || tools.length === 0) return tools as DeskToolDefinition[] | undefined;
    const terminal = tools.filter(t => TERMINAL_DECISION_TOOLS.has(t.function.name));
    return terminal.length > 0 ? terminal : undefined;
}

/** For a tool that is called in the last round anyway. Calls written as text are possible without an offer. */
export function buildLastStepToolRejection(call: DeskToolCall): DeskToolResult {
    return {
        toolCallId: call.id,
        name: call.name,
        ok: false,
        content: `Tools are disabled on the last step (${call.name} did not run). Emit your final decision now (emit_signal / present_trade / decline_trade) or answer directly from the evidence already gathered.`,
    };
}

export type StepRecoveryKind =
    | 'overflow'
    | 'trim_media'
    | 'require_signature'
    | 'none';

/**
 * What can be repaired after the provider refused a request:
 *  - `trim_media`: too large, or too many images
 *  - `require_signature`: the signature of the thinking text is missing
 *  - `overflow`: longer than the context window
 *  - `none`: the normal error handling applies
 */
export function classifyStepRecovery(error: unknown): StepRecoveryKind {
    const status = (error as { status?: unknown } | null)?.status;
    const msg = error instanceof Error ? error.message : String(error ?? '');
    if (status === 413 || /payload too large|request entity too large|too many images|image.*too large|media.*limit/i.test(msg)) {
        return 'trim_media';
    }
    if (/thinking.*signature|invalid.*signature.*thinking|signature.*required.*thinking|empty.*thinking.*signature/i.test(msg)) {
        return 'require_signature';
    }
    if (/context_length_exceeded|maximum context length|prompt is too long|too many tokens|context window/i.test(msg)) {
        return 'overflow';
    }
    return 'none';
}
