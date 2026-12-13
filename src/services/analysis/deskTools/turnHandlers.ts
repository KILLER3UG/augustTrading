import { DeskStreamTurn } from './types';
import type { FinishReason } from '../../../utils/finishReason';
import { truncatesOutput } from '../../../utils/finishReason';
import { HARNESS_CONTRACT_PROMPT } from '../../../constants/prompts';
import { deskToolsMandateFor, TEXT_TOOL_FALLBACK_PROMPT } from '../deskToolShared';
import type { ChatMessage } from '../../providers/GenericProviderService';

/**
 * One tool-loop round over a STREAMING turn: text deltas are forwarded to
 * `onTextDelta` as they land (the caller renders them live) while the full
 * ChatTurnResult contract of the non-streaming sendTurn is preserved —
 * native tool calls arrive via the stream's onStreamToolCalls callback at
 * end-of-stream, and the assistant tool_calls message is rebuilt here so the
 * native-tool loop can push results back exactly as before.
 */
export const runStreamingTurn = async (
    streamTurn: DeskStreamTurn,
    config: import('../../../types/provider').ProviderConfig,
    messages: import('../../providers/GenericProviderService').ChatMessage[],
    options: import('../../providers/GenericProviderService').ChatRequestOptions,
    onTextDelta?: (delta: string) => void,
    onToken?: (delta: string) => void,
    onStreamReset?: () => void,
): Promise<import('../../providers/GenericProviderService').ChatTurnResult> => {
    let text = '';
    let reasoning = '';
    let toolCalls: Array<{ id: string; name: string; arguments: Record<string, unknown> }> = [];
    let suppressTextProtocolMarkup = false;
    const prevReasoning = options.onReasoning;
    // The stream reports its stop signal on the way through; a turn that hit
    // the token ceiling produced this text AND is incomplete, which the
    // CONVICTION probe on the final round has to know before it reads a tail.
    let finishReason: FinishReason = 'unknown';
    const prevFinish = options.onFinishReason;
    const stream = streamTurn(config, messages, {
        ...options,
        onReasoning: chunk => {
            reasoning += chunk;
            prevReasoning?.(chunk);
        },
        onOrphanThinkClose: () => {
            if (text) {
                reasoning += text;
                prevReasoning?.(text);
                text = '';
            }
            suppressTextProtocolMarkup = false;
            onStreamReset?.();
        },
        onFinishReason: reason => {
            finishReason = reason;
            prevFinish?.(reason);
        },
        onStreamToolCalls: calls => { toolCalls = calls; },
    });
    for await (const delta of stream) {
        const prevLen = text.length;
        text += delta;
        if (!suppressTextProtocolMarkup) {
            const tagAt = text.search(/<(?:tool_call\b|function\s*=|parameter\s*=)/i);
            if (tagAt >= 0) {
                suppressTextProtocolMarkup = true;
                if (tagAt > prevLen) {
                    const cleanPrefix = text.slice(prevLen, tagAt);
                    if (cleanPrefix) {
                        onTextDelta?.(cleanPrefix);
                        onToken?.(cleanPrefix);
                    }
                }
                continue;
            }
            onTextDelta?.(delta);
            onToken?.(delta);
        }
    }
    return {
        text,
        reasoning,
        toolCalls,
        finishReason,
        truncated: truncatesOutput(finishReason),
        assistantMessage: toolCalls.length > 0
            ? {
                role: 'assistant',
                content: text || null,
                tool_calls: toolCalls.map(c => ({
                    id: c.id,
                    type: 'function' as const,
                    function: { name: c.name, arguments: JSON.stringify(c.arguments) },
                })),
            }
            : undefined,
    };
};

/**
 * Add the desk-tool mandate to a turn's system prompt. The harness contract is
 * inserted when the caller's prompt does not already carry it: the desk loop is
 * one of the four live writers of a harness-authored user turn, so its seat has
 * to be told whose words those are. Analysis sends already compose the contract
 * and must not receive a second copy.
 */
export function withDeskToolsSystemPrompt(
    messages: ChatMessage[],
    nativeTools: boolean,
    offeredTools?: readonly string[],
    catalogue?: string,
): ChatMessage[] {
    const block = `${deskToolsMandateFor(offeredTools, Boolean(catalogue))}${nativeTools ? '' : TEXT_TOOL_FALLBACK_PROMPT}${catalogue ? `\n\n**TOOL CATALOGUE (call load_tools with these names)**\n${catalogue}` : ''}`;
    const out = messages.map(m => ({ ...m }));
    const sysIdx = out.findIndex(m => m.role === 'system');
    if (sysIdx >= 0) {
        const prev = out[sysIdx].content;
        const prevText = typeof prev === 'string' ? prev : '';
        if (!prevText.includes('DESK TOOLS')) {
            const contract = prevText.includes('HARNESS CONTRACT') ? '' : `${HARNESS_CONTRACT_PROMPT}\n\n`;
            out[sysIdx] = {
                ...out[sysIdx],
                content: `${contract}${prevText}\n\n${block}`.trim(),
            };
        } else if (catalogue && !prevText.includes('TOOL CATALOGUE')) {
            // The caller pre-composed a desk mandate (the analysis path uses the
            // static DESK_TOOLS_PROMPT). It cannot know which tools THIS turn
            // deferred, so the catalogue is appended here — without it the seat
            // sees the core schemas and has no way to name the rest.
            out[sysIdx] = {
                ...out[sysIdx],
                content: `${prevText}\n\n**TOOL CATALOGUE (call load_tools with these names)**\nOnly the core tools are loaded on this turn. Call \`load_tools\` with exact names from this list before you rely on one.\n${catalogue}`,
            };
        }
        return out;
    }
    return [{ role: 'system', content: `${HARNESS_CONTRACT_PROMPT}\n\n${block}` }, ...out];
}
