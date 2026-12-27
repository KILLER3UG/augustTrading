/**
 * Turns the app's messages into the form of OpenAI's `responses`, and joins the system messages. Google's is in
 * `utils/googleGeminiFormat`, Anthropic's in `shared/anthropicMessages.cjs`.
 */

import type { ChatMessage, ContentPart } from './GenericProviderService';

/** One OpenAI `responses` input item (system rows travel in `instructions`). */
export interface ResponsesInputItem {
    role: ChatMessage['role'];
    content: string | Array<{ type: 'input_text'; text: string } | { type: 'input_image'; image_url: string }>;
}

/** All system messages, in order. Later ones matter too, such as the summary of a long conversation. */
export function joinSystemMessages(messages: ChatMessage[]): string {
    return messages
        .filter(m => m.role === 'system')
        .map(m => m.content == null
            ? ''
            : typeof m.content === 'string'
                ? m.content
                : (m.content as ContentPart[]).map(p => p.type === 'text' ? p.text : '').join(''))
        .filter(text => text.length > 0)
        .join('\n\n');
}

export function toResponsesInput(messages: ChatMessage[]): ResponsesInputItem[] {
    // This API takes no system messages here; they go into `instructions`.
    return messages.filter(m => m.role !== 'system').map((m): ResponsesInputItem => ({
        role: m.role,
        content: m.content == null
            ? ''
            : typeof m.content === 'string'
            ? m.content
            : (m.content as ContentPart[]).map(p => p.type === 'text'
                ? { type: 'input_text' as const, text: p.text }
                : { type: 'input_image' as const, image_url: p.image_url.url }),
    }));
}
