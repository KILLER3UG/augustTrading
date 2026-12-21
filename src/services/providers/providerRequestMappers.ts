/**
 * Per-provider request mappers: the app-level `ChatMessage` shape → the wire
 * shape each provider's request body expects. The Google mapper lives in
 * `utils/googleGeminiFormat` (`chatMessagesToGemini`); this module owns the
 * Anthropic `messages` and OpenAI `responses` shapes plus the system-message
 * join they share. Moved verbatim out of GenericProviderService, which
 * re-exports them so its public surface is unchanged.
 */

import type { ChatMessage, ContentPart } from './GenericProviderService';

/** One Anthropic `messages` content block, as this module emits them. */
export type AnthropicContentBlock =
    | { type: 'text'; text: string }
    | { type: 'image'; source: { type: 'base64'; media_type: string; data: string } | { type: 'url'; url: string } };

/** One OpenAI `responses` input item (system rows travel in `instructions`). */
export interface ResponsesInputItem {
    role: ChatMessage['role'];
    content: string | Array<{ type: 'input_text'; text: string } | { type: 'input_image'; image_url: string }>;
}

/** Convert a ChatMessage's content to Anthropic message content blocks. */
export function toAnthropicContent(content: string | ContentPart[] | null): AnthropicContentBlock[] {
    if (content == null) return [];
    if (typeof content === 'string') {
        return content ? [{ type: 'text', text: content }] : [];
    }
    return content.map((part): AnthropicContentBlock => {
        if (part.type === 'text') return { type: 'text', text: part.text };
        const url = part.image_url.url;
        const commaIdx = url.indexOf(',');
        if (url.startsWith('data:') && commaIdx !== -1) {
            // data:image/png;base64,<payload> — carry the real media type
            // (JPEG/WebP screenshots were previously hardcoded as PNG).
            const header = url.slice(5, commaIdx);
            const mimeMatch = header.match(/^image\/(png|jpeg|webp|gif)\b/i);
            const mediaType = mimeMatch ? mimeMatch[1].toLowerCase() : 'png';
            return { type: 'image', source: { type: 'base64', media_type: `image/${mediaType}`, data: url.slice(commaIdx + 1) } };
        }
        // Non-data URL — pass through as a URL source instead of silently
        // emitting an empty base64 payload.
        return { type: 'image', source: { type: 'url', url } };
    });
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
