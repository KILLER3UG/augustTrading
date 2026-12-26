/**
 * Per-provider request mappers: the app-level `ChatMessage` shape → the wire
 * shape each provider's request body expects. The Google mapper lives in
 * `utils/googleGeminiFormat` (`chatMessagesToGemini`) and the Anthropic one in
 * `shared/anthropicMessages.cjs`; this module owns the OpenAI `responses` shape
 * plus the system-message join. Moved verbatim out of GenericProviderService, which
 * re-exports them so its public surface is unchanged.
 */

import type { ChatMessage, ContentPart } from './GenericProviderService';

/** One OpenAI `responses` input item (system rows travel in `instructions`). */
export interface ResponsesInputItem {
    role: ChatMessage['role'];
    content: string | Array<{ type: 'input_text'; text: string } | { type: 'input_image'; image_url: string }>;
}

/** Every system message, in order, joined ONCE. The messages and responses
 *  transports used to keep only the FIRST system row, silently dropping any
 *  later one — the 90% compaction digest or a quick-response prefix rides a
 *  second system message, so it never reached the model. */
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
    // The Responses API only accepts user/assistant roles in `input` — system
    // content belongs in the top-level `instructions` field (see responsesCall).
    // Passing role:'system' here gets a 400-class rejection.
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
