/**
 * stepRecoveryCore — pure desk-tool step-recovery, malformed-JSON replay, and
 * last-step cutoff rules ported from OpenCode's `loop.ts` & `runner/step.ts`.
 */

import type { DeskToolCall, DeskToolDefinition, DeskToolResult } from './types';

/** Decision tools allowed on the final round (`lastStep`) so the desk can still
 *  emit a grounded signal/plan/refusal even when lookup rounds are exhausted. */
export const TERMINAL_DECISION_TOOLS: ReadonlySet<string> = new Set([
    'emit_signal',
    'present_trade',
    'decline_trade',
]);

/** Extract raw unparsed JSON text if a native tool call carried invalid JSON. */
export function invalidToolCallRawJson(call: DeskToolCall): string | null {
    const args = call.arguments;
    if (!args || typeof args !== 'object') return null;
    if (typeof (args as { _unparsed?: unknown })._unparsed === 'string') {
        return (args as { _unparsed: string })._unparsed;
    }
    if (typeof (args as { _invalidJsonRaw?: unknown })._invalidJsonRaw === 'string') {
        return (args as { _invalidJsonRaw: string })._invalidJsonRaw;
    }
    return null;
}

/** Build the self-healing tool result paired with an invalid-JSON native call
 *  so the model can correct its arguments on the very next step. */
export function buildInvalidJsonToolResult(call: DeskToolCall, raw: string): DeskToolResult {
    const snippet = raw.length > 400 ? `${raw.slice(0, 400)}…` : raw;
    return {
        toolCallId: call.id,
        name: call.name,
        ok: false,
        content: `Invalid tool arguments for ${call.name}: the input is not valid JSON. Received: ${snippet}\nRe-emit this tool call with a single valid JSON object (double-quoted keys and strings, no trailing commas).`,
    };
}

/** Filter offered tool schemas on the final round so only terminal decision
 *  tools remain available; lookup/write tools are disabled cleanly. */
export function filterToolsForLastStep(
    tools: readonly DeskToolDefinition[] | undefined,
): DeskToolDefinition[] | undefined {
    if (!tools || tools.length === 0) return tools as DeskToolDefinition[] | undefined;
    const terminal = tools.filter(t => TERMINAL_DECISION_TOOLS.has(t.function.name));
    return terminal.length > 0 ? terminal : undefined;
}

/** Rejection receipt when a non-terminal tool sneaks through on `lastStep`
 *  (e.g. via text-protocol tool tags). */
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
 * Classify a pre-output provider error into an actionable recovery path
 * before failing the turn:
 *  - `trim_media`: request rejected as payload too large / too many images
 *  - `require_signature`: route rejected missing/empty thinking signature
 *  - `overflow`: context window length exceeded
 *  - `none`: let normal retry/error handling take over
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
