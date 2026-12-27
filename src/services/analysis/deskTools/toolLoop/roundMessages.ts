import { harnessTurn } from '../../../../utils/harnessMarks';
import type { ChatMessage, ChatTurnResult } from '../../../providers/GenericProviderService';
import { fencedToolResult, formatToolResultsForModel } from '../toolResults';
import { stripTextToolCalls } from '../parsers';
import type { DeskToolResult } from '../types';

/** Adds text to the end of the system prompt, unless it is already there. */
export function appendToSystemPrompt(messages: ChatMessage[], notice: string | undefined): void {
    const text = notice?.trim();
    if (!text) return;
    const at = messages.findIndex(m => m.role === 'system');
    if (at < 0) {
        messages.unshift({ role: 'system', content: text });
        return;
    }
    const content = messages[at].content;
    const before = typeof content === 'string' ? content : '';
    if (!before.includes(text)) messages[at] = { ...messages[at], content: `${before}\n\n${text}` };
}

/** Adds a round to the chat: what the model wrote, its tool calls and their results. */
export function appendRound(messages: ChatMessage[], turn: ChatTurnResult, results: DeskToolResult[], nativeTools: boolean): void {
    const appendWords = (): void => {
        const words = stripTextToolCalls(turn.text);
        if (words) messages.push({ role: 'assistant', content: words });
    };
    if (!nativeTools || !turn.assistantMessage?.tool_calls?.length) {
        appendWords();
        messages.push({
            role: 'user',
            content: harnessTurn(`${formatToolResultsForModel(results)}\n\nContinue. If you have enough, write the public Floor reply now.`),
        });
        return;
    }
    // Providers refuse a chat in which a tool call has no result, so keep only the calls that ran.
    const ran = new Set(results.map(r => r.toolCallId));
    const paired = turn.assistantMessage.tool_calls.filter(tc => ran.has(tc.id));
    if (paired.length === 0) {
        appendWords();
        return;
    }
    messages.push({ ...turn.assistantMessage, tool_calls: paired });
    for (const result of results) {
        messages.push({ role: 'tool', tool_call_id: result.toolCallId, content: fencedToolResult(result) });
    }
    // A tool result can't hold an image, so the chart image follows as a message of its own.
    const withImage = results.find(r => r.ok && r.imagePart?.image_url?.url);
    if (withImage?.imagePart) {
        messages.push({
            role: 'user',
            content: [
                { type: 'text', text: `[${withImage.name}] The chart image below was captured from the live canvas — visually inspect it alongside the tool data above.` },
                withImage.imagePart,
            ],
        });
    }
}

/**
 * Adds a notice to the newest message, which is the next thing the model reads. A message of its own could end up
 * between a tool call and its result, and some providers reject that.
 */
export const appendTurnNotice = (messages: ChatMessage[], text: string): void => {
    const at = messages.length - 1;
    const last = messages[at];
    if (!last) return;
    // Replace the message and don't change it, because the caller may still hold it.
    if (last.role === 'tool') {
        messages[at] = { ...last, content: `${String(last.content ?? '')}\n\n${text}` };
    } else if (last.role === 'user' && typeof last.content === 'string') {
        // Marked as August's words. Without the mark the model takes them for the trader's.
        messages[at] = { ...last, content: `${last.content}\n\n${harnessTurn(text)}` };
    }
};
