/**
 * What is sent when the trader writes while a model is working. Every tool call the model has announced needs an
 * answer, or the provider refuses the request. So the calls that didn't run are answered with "Skipped: user steered
 * mid-turn", and then the trader's message follows.
 */

import type { ChatMessage } from '../providers/GenericProviderService';

/** The literal every skipped call carries — the contract the tests pin. */
export const STEER_SKIPPED_TEXT = 'Skipped: user steered mid-turn.';

interface ExecutedRound {
    /** The model's message with its tool calls, null when they are in the text. */
    assistantMessage: import('../providers/GenericProviderService').ChatMessage | null;
    /** The round's raw text (tags included) — used on the text protocol. */
    text: string;
}

/** The messages to add: the model's, an answer for each call, and the trader's. */
export const buildSteerSyntheticMessages = (round: ExecutedRound, steeringText: string): ChatMessage[] => {
    const out: ChatMessage[] = [];
    if (round.assistantMessage?.tool_calls?.length) {
        out.push({ role: 'assistant', content: round.assistantMessage.content, tool_calls: round.assistantMessage.tool_calls } as ChatMessage);
        for (const tc of round.assistantMessage.tool_calls) {
            if (!tc.id) continue;
            out.push({
                role: 'tool',
                tool_call_id: tc.id,
                content: `Skipped: user steered mid-turn.`,
            } as ChatMessage);
        }
    } else {
        // When calls are in the text, remove them and say that nothing ran.
        out.push({ role: 'assistant', content: round.text.replace(/<tool_call[\s\S]*?<\/tool_call>/g, '').trim() });
        out.push({
            role: 'user',
            content: `[HARNESS] ${STEER_SKIPPED_TEXT} Your pending tool call did not run. The trader says: ${steeringText}`,
        });
        return out;
    }
    out.push({ role: 'user', content: steeringText });
    return out;
};
